//! Items as versioned JSON, for the page cache and `DownloadSpec::metadata`. Uses Jellyfin's own
//! field names, so core's `Deserialize` reads it back. (Core's models have no `Serialize`.)

use crate::state::*;
use jellyglass_core::{
    details::Segment,
    models::{Item, MediaSource, MediaStream},
};
use serde_json::{json, Value};

const VERSION: u64 = 1;

fn stream(s: &MediaStream) -> Value {
    json!({
        "Type": s.kind, "Index": s.index, "Codec": s.codec, "Language": s.language, "Title": s.title,
        "DisplayTitle": s.display_title, "IsDefault": s.is_default, "IsForced": s.is_forced, "IsExternal": s.is_external,
        "IsTextSubtitleStream": s.is_text_subtitle_stream, "Width": s.width, "Height": s.height, "Channels": s.channels,
        "VideoRange": s.video_range, "VideoRangeType": s.video_range_type, "Profile": s.profile, "Level": s.level, "BitRate": s.bit_rate,
        "BitDepth": s.bit_depth, "AverageFrameRate": s.average_frame_rate, "RealFrameRate": s.real_frame_rate,
        "ChannelLayout": s.channel_layout, "SampleRate": s.sample_rate,
    })
}

/// Leaves out the delivery and transcoding URLs: they expire and carry the token.
fn source(s: &MediaSource) -> Value {
    json!({
        "Id": s.id, "Name": s.name, "Container": s.container, "Size": s.size, "Bitrate": s.bitrate,
        "SupportsDirectPlay": s.supports_direct_play, "SupportsTranscoding": s.supports_transcoding,
        "DefaultAudioStreamIndex": s.default_audio_stream_index, "DefaultSubtitleStreamIndex": s.default_subtitle_stream_index,
        "MediaStreams": s.media_streams.iter().map(stream).collect::<Vec<_>>(),
    })
}

/// Without `Trickplay`: thumbnails need the server, which describes them anew.
pub(crate) fn item(i: &Item) -> Value {
    let people = i.people.iter().map(|p| json!({ "Id": p.id, "Name": p.name, "Role": p.role, "Type": p.kind, "PrimaryImageTag": p.primary_image_tag }));
    let u = &i.user_data;
    json!({
        "Id": i.id, "Name": i.name, "Type": i.type_name, "CollectionType": i.collection_type, "Overview": i.overview,
        "Taglines": i.taglines, "Genres": i.genres, "People": people.collect::<Vec<_>>(), "ProductionYear": i.production_year,
        "OfficialRating": i.official_rating, "CommunityRating": i.community_rating, "RunTimeTicks": i.run_time_ticks,
        "IndexNumber": i.index_number, "ParentIndexNumber": i.parent_index_number, "ChildCount": i.child_count,
        "SeriesId": i.series_id, "SeriesName": i.series_name, "SeasonId": i.season_id,
        "SeriesPrimaryImageTag": i.series_primary_image_tag, "ParentBackdropItemId": i.parent_backdrop_item_id,
        "ParentBackdropImageTags": i.parent_backdrop_image_tags, "ParentLogoItemId": i.parent_logo_item_id,
        "ParentLogoImageTag": i.parent_logo_image_tag, "ImageTags": i.image_tags, "BackdropImageTags": i.backdrop_image_tags,
        "UserData": {
            "PlaybackPositionTicks": u.playback_position_ticks, "PlayedPercentage": u.played_percentage, "Played": u.played,
            "IsFavorite": u.is_favorite, "UnplayedItemCount": u.unplayed_item_count,
        },
        "MediaSources": i.media_sources.iter().map(source).collect::<Vec<_>>(),
        "MediaStreams": i.media_streams.iter().map(stream).collect::<Vec<_>>(),
        "Chapters": i.chapters.iter().map(|c| json!({ "StartPositionTicks": c.start_position_ticks, "Name": c.name })).collect::<Vec<_>>(),
    })
}

fn items(v: &[Item]) -> Value {
    v.iter().map(item).collect()
}

fn read_items(v: &mut Value, key: &str) -> Option<Vec<Item>> {
    serde_json::from_value(v.get_mut(key)?.take()).ok()
}

/// What a download needs to be shown and played without server or database.
#[derive(Debug, Clone, PartialEq)]
pub struct OfflineItem {
    pub item: Item,
    pub source_id: String,
    /// Intro, credits: empty in downloads made before they were kept.
    pub segments: Vec<Segment>,
}

impl OfflineItem {
    pub fn encode(&self) -> String {
        json!({ "v": VERSION, "item": item(&self.item), "source_id": self.source_id, "segments": self.segments }).to_string()
    }

    pub fn decode(text: &str) -> Option<Self> {
        let mut v: Value = serde_json::from_str(text).ok()?;
        if v["v"] != VERSION {
            return None;
        }
        Some(Self {
            source_id: v["source_id"].as_str()?.to_owned(),
            segments: serde_json::from_value(v["segments"].take()).unwrap_or_default(),
            item: serde_json::from_value(v["item"].take()).ok()?,
        })
    }

    pub fn source(&self) -> Option<&MediaSource> {
        self.item
            .media_sources
            .iter()
            .find(|s| s.id == self.source_id)
    }
}

/// Database key of a page.
pub(crate) fn page_key(key: &PageKey) -> String {
    match key {
        PageKey::Home => "home".into(),
        PageKey::Library { id, sort, .. } => format!("library/{id}/{sort:?}"),
        PageKey::Item { id } => format!("item/{id}"),
        PageKey::Season { season_id, .. } => format!("season/{season_id}"),
    }
}

pub(crate) fn encode_page(page: &PageData) -> String {
    let mut v = match page {
        PageData::Home(h) => json!({
            "libraries": items(&h.libraries), "resume": items(&h.resume), "next_up": items(&h.next_up),
            "latest": h.latest.iter().map(|(id, v)| json!({ "id": id, "items": items(v) })).collect::<Vec<_>>(),
        }),
        PageData::Library(l) => json!({ "items": items(&l.items), "total": l.total }),
        PageData::Item(d) => json!({
            "item": item(&d.item), "seasons": items(&d.seasons), "next_up": d.next_up.as_ref().map(item),
            "children": items(&d.children), "similar": items(&d.similar),
        }),
        PageData::Season(e) => json!({ "episodes": items(e) }),
    };
    v["v"] = VERSION.into();
    v.to_string()
}

/// `None` for anything unreadable: a cached page is only ever a head start.
pub(crate) fn decode_page(key: &PageKey, text: &str) -> Option<PageData> {
    let mut v: Value = serde_json::from_str(text).ok()?;
    if v["v"] != VERSION {
        return None;
    }
    Some(match key {
        PageKey::Home => {
            let latest = v["latest"]
                .as_array_mut()?
                .iter_mut()
                .map(|l| Some((l["id"].as_str()?.to_owned(), read_items(l, "items")?)));
            let latest = latest.collect::<Option<_>>()?;
            PageData::Home(Home {
                latest,
                libraries: read_items(&mut v, "libraries")?,
                resume: read_items(&mut v, "resume")?,
                next_up: read_items(&mut v, "next_up")?,
            })
        }
        PageKey::Library { .. } => PageData::Library(Library {
            total: v["total"].as_u64()? as usize,
            items: read_items(&mut v, "items")?,
        }),
        PageKey::Item { .. } => PageData::Item(Box::new(Detail {
            item: serde_json::from_value(v["item"].take()).ok()?,
            seasons: read_items(&mut v, "seasons")?,
            next_up: serde_json::from_value(v["next_up"].take()).ok()?,
            children: read_items(&mut v, "children")?,
            similar: read_items(&mut v, "similar")?,
        })),
        PageKey::Season { .. } => PageData::Season(read_items(&mut v, "episodes")?),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every field core reads has a non-default value, so a forgotten one fails the comparison.
    /// Extend this when core's models grow.
    const FULL: &str = r#"{"Id":"i","Name":"N","Type":"Episode","CollectionType":"movies","Overview":"o","Taglines":["t"],"Genres":["g"],
        "People":[{"Id":"p","Name":"P","Role":"r","Type":"Actor","PrimaryImageTag":"x"}],"ProductionYear":2001,"OfficialRating":"PG",
        "CommunityRating":7.5,"RunTimeTicks":600000000,"IndexNumber":3,"ParentIndexNumber":1,"ChildCount":2,"SeriesId":"s","SeriesName":"S",
        "SeasonId":"se","SeriesPrimaryImageTag":"sp","ParentBackdropItemId":"pb","ParentBackdropImageTags":["b"],"ParentLogoItemId":"pl","ParentLogoImageTag":"lt","ImageTags":{"Primary":"a"},
        "BackdropImageTags":["c"],"UserData":{"PlaybackPositionTicks":5,"PlayedPercentage":12.5,"Played":true,"IsFavorite":true,"UnplayedItemCount":4},
        "MediaSources":[{"Id":"m","Name":"mn","Container":"mkv","Size":99,"SupportsDirectPlay":true,"SupportsTranscoding":true,
        "DefaultAudioStreamIndex":1,"DefaultSubtitleStreamIndex":2,"MediaStreams":[{"Type":"Video","Index":1,"Codec":"hevc","Language":"en",
        "Title":"T","DisplayTitle":"D","IsDefault":true,"IsForced":true,"IsExternal":true,"IsTextSubtitleStream":true,"Width":1,"Height":2,
        "Channels":6,"VideoRange":"HDR","VideoRangeType":"HDR10","Profile":"Main 10","Level":153,"BitRate":9,"BitDepth":10,"AverageFrameRate":24,
        "RealFrameRate":25,"ChannelLayout":"5.1","SampleRate":48000}],"Bitrate":7}],"MediaStreams":[{"Type":"Video","Width":3840,"VideoRangeType":"DOVI"}],"Chapters":[{"StartPositionTicks":3,"Name":"C"}]}"#;

    #[test]
    fn items_survive_a_round_trip() {
        let i: Item = serde_json::from_str(FULL).unwrap();
        assert_eq!(serde_json::from_value::<Item>(item(&i)).unwrap(), i);
        let empty = Item::default();
        assert_eq!(serde_json::from_value::<Item>(item(&empty)).unwrap(), empty);
        let o = OfflineItem {
            item: i,
            source_id: "m".into(),
            segments: vec![Segment {
                kind: "intro".into(),
                start_ms: 1,
                end_ms: 2,
            }],
        };
        assert_eq!(OfflineItem::decode(&o.encode()), Some(o.clone()));
        assert!(o.source().is_some());
        let mut old: Value = serde_json::from_str(&o.encode()).unwrap();
        old.as_object_mut().unwrap().remove("segments");
        let old = OfflineItem::decode(&old.to_string()).unwrap();
        assert!(old.segments.is_empty() && old.item == o.item);
        assert_eq!(
            OfflineItem::decode(&o.encode().replace("\"v\":1", "\"v\":2")),
            None
        );
        assert_eq!(OfflineItem::decode(""), None);
    }

    #[test]
    fn urls_with_tokens_are_not_stored() {
        let text = r#"{"Id":"i","MediaSources":[{"Id":"m","TranscodingUrl":"/x?ApiKey=SECRET","MediaStreams":[{"DeliveryUrl":"/y?ApiKey=SECRET"}]}]}"#;
        assert!(!item(&serde_json::from_str(text).unwrap())
            .to_string()
            .contains("SECRET"));
    }

    #[test]
    fn pages_survive_a_round_trip() {
        let i: Item = serde_json::from_str(FULL).unwrap();
        let one = || vec![i.clone()];
        let library = PageKey::Library {
            id: "l".into(),
            collection: Collection::Movies,
            sort: Sort::Added,
        };
        for (key, page) in [
            (
                PageKey::Home,
                PageData::Home(Home {
                    libraries: one(),
                    resume: one(),
                    next_up: vec![],
                    latest: vec![("l".into(), one())],
                }),
            ),
            (
                library,
                PageData::Library(Library {
                    items: one(),
                    total: 7,
                }),
            ),
            (
                PageKey::Item { id: "i".into() },
                PageData::Item(Box::new(Detail {
                    item: i.clone(),
                    seasons: one(),
                    next_up: Some(i.clone()),
                    children: one(),
                    similar: vec![],
                })),
            ),
            (
                PageKey::Item { id: "i".into() },
                PageData::Item(Box::new(Detail {
                    item: i.clone(),
                    ..Default::default()
                })),
            ),
            (
                PageKey::Season {
                    series_id: "s".into(),
                    season_id: "se".into(),
                },
                PageData::Season(one()),
            ),
        ] {
            assert_eq!(decode_page(&key, &encode_page(&page)), Some(page));
            assert_eq!(decode_page(&key, "{\"v\":1}"), None);
        }
    }
}
