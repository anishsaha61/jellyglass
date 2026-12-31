//! The subset of Jellyfin DTOs the app uses. Everything optional is defaulted, so an unexpected or
//! missing field never breaks a whole page.

use serde::{Deserialize, Deserializer, Serialize};
use std::collections::HashMap;

/// Jellyfin time unit: 100 ns.
pub const TICKS_PER_MS: i64 = 10_000;

/// Jellyfin sends `null` for many collections; treat it as empty.
fn nullable<'de, D: Deserializer<'de>, T: Default + Deserialize<'de>>(d: D) -> Result<T, D::Error> {
    Ok(Option::<T>::deserialize(d)?.unwrap_or_default())
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(rename_all = "PascalCase", default)]
pub struct PublicInfo {
    pub id: String,
    pub server_name: String,
    pub version: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct User {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct AuthResult {
    pub user: User,
    pub access_token: String,
    pub server_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "PascalCase", bound(deserialize = "T: Deserialize<'de>"))]
pub struct Page<T> {
    #[serde(default = "Vec::new")]
    pub items: Vec<T>,
    #[serde(default)]
    pub total_record_count: usize,
    #[serde(default)]
    pub start_index: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Kind {
    Movie,
    Series,
    Season,
    Episode,
    BoxSet,
    Library,
    Other,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(rename_all = "PascalCase", default)]
pub struct UserData {
    pub playback_position_ticks: i64,
    pub played_percentage: Option<f32>,
    pub played: bool,
    pub is_favorite: bool,
    pub unplayed_item_count: Option<u32>,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(rename_all = "PascalCase", default)]
pub struct Person {
    pub id: String,
    pub name: String,
    pub role: Option<String>,
    #[serde(rename = "Type", deserialize_with = "nullable")]
    pub kind: String,
    pub primary_image_tag: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(rename_all = "PascalCase", default)]
pub struct MediaStream {
    #[serde(rename = "Type", deserialize_with = "nullable")]
    pub kind: String,
    pub index: i32,
    pub codec: Option<String>,
    pub language: Option<String>,
    pub title: Option<String>,
    pub display_title: Option<String>,
    pub is_default: bool,
    pub is_forced: bool,
    pub is_external: bool,
    pub is_text_subtitle_stream: bool,
    pub delivery_url: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub channels: Option<u32>,
    pub video_range: Option<String>,
    /// "HDR10", "DOVIWithHDR10", "HLG", ...
    pub video_range_type: Option<String>,
    pub profile: Option<String>,
    pub level: Option<f64>,
    pub bit_rate: Option<i64>,
    pub bit_depth: Option<u32>,
    pub average_frame_rate: Option<f32>,
    pub real_frame_rate: Option<f32>,
    pub channel_layout: Option<String>,
    pub sample_rate: Option<u32>,
}

impl MediaStream {
    /// Widescreen films are cropped in height, so judge by width too.
    pub fn is_4k(&self) -> bool {
        self.width.unwrap_or(0) >= 3200 || self.height.unwrap_or(0) >= 2000
    }

    pub fn label(&self) -> String {
        [&self.display_title, &self.title, &self.language]
            .into_iter()
            .flatten()
            .find(|s| !s.trim().is_empty())
            .cloned()
            .unwrap_or_else(|| format!("Track {}", self.index))
    }
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(rename_all = "PascalCase", default)]
pub struct MediaSource {
    pub id: String,
    pub name: Option<String>,
    pub container: Option<String>,
    pub size: Option<i64>,
    pub bitrate: Option<i64>,
    pub supports_direct_play: bool,
    pub supports_transcoding: bool,
    pub transcoding_url: Option<String>,
    pub default_audio_stream_index: Option<i32>,
    pub default_subtitle_stream_index: Option<i32>,
    #[serde(deserialize_with = "nullable")]
    pub media_streams: Vec<MediaStream>,
}

impl MediaSource {
    pub fn streams<'a>(&'a self, kind: &'a str) -> impl Iterator<Item = &'a MediaStream> + 'a {
        self.media_streams.iter().filter(move |s| s.kind == kind)
    }

    /// Short technical badges: "4K", "HDR", "HEVC", "5.1".
    pub fn badges(&self) -> Vec<String> {
        let mut out = Vec::new();
        if let Some(v) = self.streams("Video").next() {
            match (v.width.unwrap_or(0), v.height.unwrap_or(0)) {
                _ if v.is_4k() => out.push("4K".into()),
                (w, h) if w >= 1800 || h >= 1000 => out.push("1080p".into()),
                (w, h) if w >= 1200 || h >= 700 => out.push("720p".into()),
                (_, h) if h > 0 => out.push(format!("{h}p")),
                _ => {}
            }
            if v.video_range.as_deref() == Some("HDR") {
                out.push("HDR".into());
            }
            if let Some(c) = &v.codec {
                out.push(c.to_uppercase());
            }
        }
        if let Some(a) = self.streams("Audio").find(|a| a.is_default).or_else(|| self.streams("Audio").next()) {
            match a.channels {
                Some(8) => out.push("7.1".into()),
                Some(6) => out.push("5.1".into()),
                _ => {}
            }
        }
        out
    }
}

/// Audio and subtitle streams are dropped at once: a page of a library would hold thousands.
fn video_only<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<MediaStream>, D::Error> {
    let mut all = Option::<Vec<MediaStream>>::deserialize(d)?.unwrap_or_default();
    all.retain(|s| s.kind == "Video");
    all.shrink_to_fit();
    Ok(all)
}

impl Item {
    /// "4K", "HDR", "DV" (Dolby Vision) or two of them, as far as the video stream says so.
    /// `None` without stream data, as for a series.
    pub fn quality_label(&self) -> Option<&'static str> {
        let v = self.media_streams.first().or_else(|| self.media_sources.first()?.streams("Video").next())?;
        let dolby = v.video_range_type.as_deref().is_some_and(|t| t.starts_with("DOVI") && t != "DOVIInvalid");
        let hdr = v.video_range.as_deref() == Some("HDR");
        match (v.is_4k(), dolby, hdr) {
            (true, true, _) => Some("4K \u{00b7} DV"),
            (true, false, true) => Some("4K \u{00b7} HDR"),
            (true, false, false) => Some("4K"),
            (false, true, _) => Some("DV"),
            (false, false, true) => Some("HDR"),
            (false, false, false) => None,
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "PascalCase", default)]
pub struct PlaybackInfo {
    #[serde(deserialize_with = "nullable")]
    pub media_sources: Vec<MediaSource>,
    pub play_session_id: Option<String>,
    pub error_code: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(rename_all = "PascalCase", default)]
pub struct Item {
    pub id: String,
    #[serde(deserialize_with = "nullable")]
    pub name: String,
    #[serde(rename = "Type", deserialize_with = "nullable")]
    pub type_name: String,
    pub collection_type: Option<String>,
    pub overview: Option<String>,
    #[serde(deserialize_with = "nullable")]
    pub taglines: Vec<String>,
    #[serde(deserialize_with = "nullable")]
    pub genres: Vec<String>,
    #[serde(deserialize_with = "nullable")]
    pub people: Vec<Person>,
    pub production_year: Option<i32>,
    pub official_rating: Option<String>,
    pub community_rating: Option<f32>,
    pub run_time_ticks: Option<i64>,
    pub index_number: Option<i32>,
    pub parent_index_number: Option<i32>,
    pub child_count: Option<u32>,
    pub series_id: Option<String>,
    pub series_name: Option<String>,
    pub season_id: Option<String>,
    pub series_primary_image_tag: Option<String>,
    pub parent_backdrop_item_id: Option<String>,
    #[serde(deserialize_with = "nullable")]
    pub parent_backdrop_image_tags: Vec<String>,
    pub parent_logo_item_id: Option<String>,
    pub parent_logo_image_tag: Option<String>,
    #[serde(deserialize_with = "nullable")]
    pub image_tags: HashMap<String, String>,
    #[serde(deserialize_with = "nullable")]
    pub backdrop_image_tags: Vec<String>,
    #[serde(deserialize_with = "nullable")]
    pub user_data: UserData,
    #[serde(deserialize_with = "nullable")]
    pub media_sources: Vec<MediaSource>,
    /// Only the video streams, for the quality label. Lists carry no `media_sources`.
    #[serde(deserialize_with = "video_only")]
    pub media_streams: Vec<MediaStream>,
    #[serde(deserialize_with = "nullable")]
    pub chapters: Vec<ChapterInfo>,
    /// By media source id, then by width.
    #[serde(deserialize_with = "nullable")]
    pub trickplay: HashMap<String, HashMap<String, TrickplayInfo>>,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(rename_all = "PascalCase", default)]
pub struct ChapterInfo {
    pub start_position_ticks: i64,
    pub name: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(rename_all = "PascalCase", default)]
pub struct TrickplayInfo {
    /// Of one thumbnail, in pixels.
    pub width: u32,
    pub height: u32,
    /// Of a sheet, in thumbnails.
    pub tile_width: u32,
    pub tile_height: u32,
    pub thumbnail_count: u32,
    /// Milliseconds.
    pub interval: u32,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
#[serde(rename_all = "PascalCase", default)]
pub struct MediaSegment {
    #[serde(rename = "Type", deserialize_with = "nullable")]
    pub kind: String,
    pub start_ticks: i64,
    pub end_ticks: i64,
}

/// Points at one image on the server. `tag` changes when the image does, so it is a cache key.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize)]
pub struct ImageRef {
    pub item_id: String,
    pub kind: &'static str,
    pub tag: String,
}

impl Item {
    pub fn kind(&self) -> Kind {
        match self.type_name.as_str() {
            "Movie" | "Video" | "MusicVideo" => Kind::Movie,
            "Series" => Kind::Series,
            "Season" => Kind::Season,
            "Episode" => Kind::Episode,
            "BoxSet" => Kind::BoxSet,
            "CollectionFolder" | "UserView" => Kind::Library,
            _ => Kind::Other,
        }
    }

    pub fn is_playable(&self) -> bool {
        matches!(self.kind(), Kind::Movie | Kind::Episode)
    }

    /// Portrait artwork. Episodes fall back to the series poster.
    pub fn poster(&self) -> Option<ImageRef> {
        if self.kind() == Kind::Episode {
            if let (Some(id), Some(tag)) = (&self.series_id, &self.series_primary_image_tag) {
                return Some(ImageRef { item_id: id.clone(), kind: "Primary", tag: tag.clone() });
            }
        }
        self.primary().or_else(|| {
            let (id, tag) = (self.series_id.as_ref()?, self.series_primary_image_tag.as_ref()?);
            Some(ImageRef { item_id: id.clone(), kind: "Primary", tag: tag.clone() })
        })
    }

    fn primary(&self) -> Option<ImageRef> {
        self.image_tags.get("Primary").map(|t| ImageRef { item_id: self.id.clone(), kind: "Primary", tag: t.clone() })
    }

    pub fn backdrop(&self) -> Option<ImageRef> {
        if let Some(t) = self.backdrop_image_tags.first() {
            return Some(ImageRef { item_id: self.id.clone(), kind: "Backdrop", tag: t.clone() });
        }
        let (id, tag) = (self.parent_backdrop_item_id.as_ref()?, self.parent_backdrop_image_tags.first()?);
        Some(ImageRef { item_id: id.clone(), kind: "Backdrop", tag: tag.clone() })
    }

    /// The title as a picture with a transparent background. Episodes have their series'.
    pub fn logo(&self) -> Option<ImageRef> {
        if let Some(t) = self.image_tags.get("Logo") {
            return Some(ImageRef { item_id: self.id.clone(), kind: "Logo", tag: t.clone() });
        }
        let (id, tag) = (self.parent_logo_item_id.as_ref()?, self.parent_logo_image_tag.as_ref()?);
        Some(ImageRef { item_id: id.clone(), kind: "Logo", tag: tag.clone() })
    }

    /// Landscape artwork: an episode's own still, else thumb, else backdrop, else the poster.
    pub fn wide(&self) -> Option<ImageRef> {
        if matches!(self.kind(), Kind::Episode | Kind::Library) {
            if let Some(p) = self.primary() {
                return Some(p);
            }
        }
        if let Some(t) = self.image_tags.get("Thumb") {
            return Some(ImageRef { item_id: self.id.clone(), kind: "Thumb", tag: t.clone() });
        }
        self.backdrop().or_else(|| self.poster())
    }

    /// 0..=1, or None when there is nothing to resume.
    pub fn progress(&self) -> Option<f32> {
        let pos = self.user_data.playback_position_ticks;
        if pos <= 0 {
            return None;
        }
        let p = match (self.user_data.played_percentage, self.run_time_ticks) {
            (Some(p), _) => p / 100.0,
            (None, Some(total)) if total > 0 => pos as f32 / total as f32,
            _ => return None,
        };
        Some(p.clamp(0.0, 1.0))
    }

    /// "S1:E3" for episodes.
    pub fn episode_code(&self) -> Option<String> {
        match (self.parent_index_number, self.index_number) {
            (Some(s), Some(e)) => Some(format!("S{s}:E{e}")),
            (None, Some(e)) => Some(format!("E{e}")),
            _ => None,
        }
    }

    pub fn runtime_label(&self) -> Option<String> {
        self.run_time_ticks.filter(|t| *t > 0).map(format_duration)
    }

    pub fn remaining_label(&self) -> Option<String> {
        let left = self.run_time_ticks? - self.user_data.playback_position_ticks;
        (self.user_data.playback_position_ticks > 0 && left > 0).then(|| format!("{} left", format_duration(left)))
    }
}

pub fn format_duration(ticks: i64) -> String {
    let minutes = (ticks / (TICKS_PER_MS * 60_000)).max(1);
    match (minutes / 60, minutes % 60) {
        (0, m) => format!("{m}m"),
        (h, 0) => format!("{h}h"),
        (h, m) => format!("{h}h {m}m"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(json: &str) -> Item {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn tolerates_nulls_and_unknown_fields() {
        let i = item(r#"{"Id":"1","Name":null,"Type":"Movie","Genres":null,"ImageTags":null,"UserData":null,"MediaSources":null,"Whatever":{"a":1}}"#);
        assert_eq!(i.name, "");
        assert_eq!(i.kind(), Kind::Movie);
        assert!(i.poster().is_none() && i.wide().is_none());
    }

    #[test]
    fn episode_artwork_falls_back_to_series() {
        let i = item(r#"{"Id":"e","Name":"x","Type":"Episode","SeriesId":"s","SeriesPrimaryImageTag":"sp","ParentBackdropItemId":"s","ParentBackdropImageTags":["b"],"ParentLogoItemId":"s","ParentLogoImageTag":"l","ParentIndexNumber":1,"IndexNumber":3}"#);
        assert_eq!(i.poster().unwrap().item_id, "s");
        assert_eq!(i.logo().unwrap(), ImageRef { item_id: "s".into(), kind: "Logo", tag: "l".into() });
        assert_eq!(i.wide().unwrap(), ImageRef { item_id: "s".into(), kind: "Backdrop", tag: "b".into() });
        assert_eq!(i.episode_code().unwrap(), "S1:E3");
    }

    #[test]
    fn progress_and_labels() {
        let i = item(r#"{"Id":"m","Type":"Movie","RunTimeTicks":72000000000,"UserData":{"PlaybackPositionTicks":18000000000}}"#);
        assert_eq!(i.progress(), Some(0.25));
        assert_eq!(i.runtime_label().unwrap(), "2h");
        assert_eq!(i.remaining_label().unwrap(), "1h 30m left");
        assert_eq!(item(r#"{"Id":"m"}"#).progress(), None);
    }

    #[test]
    fn badges_describe_the_file() {
        let s: MediaSource = serde_json::from_str(r#"{"Id":"a","MediaStreams":[{"Type":"Video","Index":0,"Codec":"hevc","Width":3840,"Height":1600,"VideoRange":"HDR"},{"Type":"Audio","Index":1,"Channels":6,"IsDefault":true}]}"#).unwrap();
        assert_eq!(s.badges(), ["4K", "HDR", "HEVC", "5.1"]);
    }

    #[test]
    fn quality_labels_follow_the_video_stream() {
        let label = |width: u32, height: u32, range: &str, kind: &str| {
            let json = format!(r#"{{"MediaStreams":[{{"Type":"Audio","Channels":6}},{{"Type":"Video","Width":{width},"Height":{height},"VideoRange":"{range}","VideoRangeType":"{kind}"}}]}}"#);
            serde_json::from_str::<Item>(&json).unwrap().quality_label()
        };
        assert_eq!(label(3840, 1600, "SDR", "SDR"), Some("4K"));
        assert_eq!(label(3840, 2160, "HDR", "HDR10"), Some("4K \u{00b7} HDR"));
        assert_eq!(label(3840, 2160, "HDR", "DOVIWithHDR10"), Some("4K \u{00b7} DV"));
        assert_eq!(label(1920, 1080, "HDR", "HLG"), Some("HDR"));
        assert_eq!(label(1920, 1080, "SDR", "DOVIWithSDR"), Some("DV"));
        assert_eq!(label(1920, 1080, "HDR", "DOVIInvalid"), Some("HDR"));
        assert_eq!(label(1920, 1080, "SDR", "SDR"), None);
    }

    #[test]
    fn lists_keep_only_video_streams_and_series_have_no_label() {
        let film: Item = serde_json::from_str(r#"{"MediaStreams":[{"Type":"Audio"},{"Type":"Video","Width":3840},{"Type":"Subtitle"}]}"#).unwrap();
        assert_eq!(film.media_streams.len(), 1);
        for text in [r#"{"Type":"Series"}"#, r#"{"Type":"Series","MediaStreams":null,"MediaSources":null}"#] {
            assert_eq!(serde_json::from_str::<Item>(text).unwrap().quality_label(), None);
        }
        // A detail answer or a download made earlier has the sources only.
        let old: Item = serde_json::from_str(r#"{"MediaSources":[{"MediaStreams":[{"Type":"Video","Width":3840,"VideoRange":"HDR"}]}]}"#).unwrap();
        assert_eq!(old.quality_label(), Some("4K \u{00b7} HDR"));
    }
}
