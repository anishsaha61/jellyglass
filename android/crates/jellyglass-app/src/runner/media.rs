//! What to download for an item, and how to play the result.

use crate::codec::OfflineItem;
use jellyglass_core::{
    details::{self, Method, Segment},
    models::{Item, Kind, MediaStream},
    playback::{ExternalSubtitle, PlayRequest, Track},
    server_url::encode,
};
use jellyglass_downloads::{DownloadSpec, Snapshot, SubtitleStatus};
use std::path::Path;

fn title(i: &Item) -> String {
    match (&i.series_name, i.episode_code()) {
        (Some(series), Some(code)) => format!("{series} \u{00b7} {code} \u{00b7} {}", i.name),
        (Some(series), None) => format!("{series} \u{00b7} {}", i.name),
        _ => i.name.clone(),
    }
}

/// The original file of the first version, with subtitles that are separate files on the server.
/// Embedded ones come with the video.
pub(super) fn download_spec(
    server_id: &str,
    item: Item,
    segments: Vec<Segment>,
) -> Option<DownloadSpec> {
    let source = item
        .media_sources
        .first()
        .filter(|s| item.is_playable() && !s.id.is_empty())?;
    let mut spec = DownloadSpec::jellyfin_video(
        server_id,
        &item.id,
        &source.id,
        source.container.as_deref().unwrap_or("mkv"),
        title(&item),
    );
    for s in source
        .streams("Subtitle")
        .filter(|s| s.is_external && s.is_text_subtitle_stream)
    {
        spec =
            spec.with_jellyfin_subtitle(&item.id, &source.id, u32::try_from(s.index).ok()?, "vtt");
    }
    let source_id = source.id.clone();
    spec.metadata = OfflineItem {
        item,
        source_id,
        segments,
    }
    .encode();
    Some(spec)
}

fn file_url(path: &Path) -> String {
    let parts: Vec<String> = path.to_string_lossy().split('/').map(encode).collect();
    format!("file://{}", parts.join("/"))
}

/// Same shape as core's request for a stream, so that the player needs no second code path.
pub(super) fn local_request(
    o: &OfflineItem,
    job: &Snapshot,
    start_ms: i64,
    audio: Option<i32>,
    subtitle: Option<i32>,
) -> Option<PlayRequest> {
    let media = job.media_path.as_ref().filter(|p| p.is_file())?;
    let source = o.source();
    let streams = |kind: &'static str| source.into_iter().flat_map(move |s| s.streams(kind));
    let track = |s: &MediaStream| Track {
        index: s.index,
        label: s.label(),
        details: details::track_details(s),
        language: s.language.clone(),
    };
    let external_subtitles: Vec<_> = job
        .subtitles
        .iter()
        .filter(|s| s.status == SubtitleStatus::Done)
        .filter_map(|file| {
            let index: i32 = file.key.parse().ok()?;
            let s = streams("Subtitle").find(|s| s.index == index)?;
            Some(ExternalSubtitle {
                index,
                url: file_url(&file.path),
                mime: "text/vtt",
                label: s.label(),
                details: details::track_details(s),
                language: s.language.clone(),
            })
        })
        .collect();
    let embedded_subtitles: Vec<_> = streams("Subtitle")
        .filter(|s| !s.is_external)
        .map(track)
        .collect();
    let offered = |i: &i32| {
        embedded_subtitles.iter().any(|s| s.index == *i)
            || external_subtitles.iter().any(|s| s.index == *i)
    };
    Some(PlayRequest {
        title: o
            .item
            .series_name
            .clone()
            .unwrap_or_else(|| o.item.name.clone()),
        subtitle: match o.item.episode_code() {
            Some(code) if o.item.kind() == Kind::Episode => {
                format!("{code} \u{00b7} {}", o.item.name)
            }
            _ => String::new(),
        },
        url: file_url(media),
        authorization: String::new(),
        start_ms,
        transcoding: false,
        audio: streams("Audio")
            .filter(|s| !s.is_external)
            .map(track)
            .collect(),
        audio_index: audio.or(source.and_then(|s| s.default_audio_stream_index)),
        subtitle_index: subtitle
            .or(source.and_then(|s| s.default_subtitle_stream_index))
            .filter(offered),
        embedded_subtitles,
        external_subtitles,
        details: source
            .map(|s| details::details(s, Method::Local))
            .unwrap_or_default(),
        chapters: details::chapters(&o.item),
        segments: o.segments.clone(),
        // The thumbnails are not downloaded.
        trickplay: None,
    })
}
