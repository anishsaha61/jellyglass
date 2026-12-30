//! Deciding how to play an item, describing it for the native player, and reporting progress.

use crate::{
    models::*,
    server_url::{build, encode},
    Client, Error, Result,
};
use serde::Serialize;
use serde_json::json;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Track {
    /// Jellyfin stream index.
    pub index: i32,
    pub label: String,
    pub language: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExternalSubtitle {
    pub index: i32,
    pub url: String,
    pub mime: &'static str,
    pub label: String,
    pub language: Option<String>,
}

/// Everything the Kotlin player Activity needs, passed as JSON. Contains the access token (in
/// `authorization`), so it goes through JNI, never through an Intent or a log.
#[derive(Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PlayRequest {
    pub title: String,
    pub subtitle: String,
    pub url: String,
    pub authorization: String,
    pub start_ms: i64,
    pub transcoding: bool,
    /// Audio streams in file order.
    pub audio: Vec<Track>,
    /// Embedded subtitle streams in file order.
    pub embedded_subtitles: Vec<Track>,
    pub external_subtitles: Vec<ExternalSubtitle>,
    /// Jellyfin stream indexes to start with.
    pub audio_index: Option<i32>,
    pub subtitle_index: Option<i32>,
}

/// One playback, kept on the Rust side so that every report carries the right ids.
#[derive(Debug, Clone)]
pub struct Playback {
    pub item: Item,
    pub media_source_id: String,
    pub play_session_id: String,
    pub transcoding: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Report {
    Start,
    Progress,
    Stop,
}

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct PlayerState {
    pub position_ms: i64,
    pub paused: bool,
    pub audio_index: Option<i32>,
    pub subtitle_index: Option<i32>,
}

/// What ExoPlayer can take. Containers and codecs it demuxes are direct played; if the phone turns
/// out to lack a decoder the player asks again with `force_transcode`.
fn device_profile() -> serde_json::Value {
    json!({
        "Name": "Jellyglass Android",
        "MaxStreamingBitrate": 200_000_000,
        "MaxStaticBitrate": 200_000_000,
        "DirectPlayProfiles": [{
            "Type": "Video",
            "Container": "mp4,m4v,mov,mkv,webm,ts,mpegts,m2ts,avi,flv,3gp",
            "VideoCodec": "h264,hevc,vp8,vp9,av1,mpeg4,mpeg2video,h263",
            "AudioCodec": "aac,mp3,ac3,eac3,dts,truehd,flac,opus,vorbis,alac,pcm_s16le,pcm_s24le,mp2"
        }],
        "TranscodingProfiles": [{
            "Type": "Video", "Context": "Streaming", "Protocol": "hls", "Container": "ts",
            "VideoCodec": "h264", "AudioCodec": "aac,mp3", "MaxAudioChannels": "2",
            "MinSegments": 1, "BreakOnNonKeyFrames": true
        }],
        "CodecProfiles": [],
        "SubtitleProfiles": [
            {"Format": "srt", "Method": "Embed"}, {"Format": "subrip", "Method": "Embed"},
            {"Format": "ass", "Method": "Embed"}, {"Format": "ssa", "Method": "Embed"},
            {"Format": "webvtt", "Method": "Embed"}, {"Format": "vtt", "Method": "Embed"},
            {"Format": "pgssub", "Method": "Embed"}, {"Format": "dvdsub", "Method": "Embed"},
            {"Format": "dvbsub", "Method": "Embed"}, {"Format": "mov_text", "Method": "Embed"},
            {"Format": "vtt", "Method": "External"}, {"Format": "srt", "Method": "External"},
            {"Format": "pgssub", "Method": "Encode"}
        ]
    })
}

#[derive(Debug, Clone, Copy, Default)]
pub struct PlayOptions {
    /// None: resume where the item was left.
    pub start_ms: Option<i64>,
    pub force_transcode: bool,
    pub audio_index: Option<i32>,
    pub subtitle_index: Option<i32>,
}

pub fn prepare(client: &Client, item_id: &str, opts: PlayOptions) -> Result<(Playback, PlayRequest)> {
    let item = client.item(item_id)?;
    let start_ms = opts.start_ms.unwrap_or(item.user_data.playback_position_ticks / TICKS_PER_MS).max(0);
    let mut body = json!({
        "DeviceProfile": device_profile(),
        "StartTimeTicks": start_ms * TICKS_PER_MS,
        "MaxStreamingBitrate": 200_000_000,
        "AutoOpenLiveStream": true,
        "EnableDirectPlay": !opts.force_transcode,
        "EnableDirectStream": !opts.force_transcode,
        "EnableTranscoding": true,
        "AllowVideoStreamCopy": true,
        "AllowAudioStreamCopy": !opts.force_transcode
    });
    if let Some(a) = opts.audio_index {
        body["AudioStreamIndex"] = a.into();
    }
    if let Some(s) = opts.subtitle_index {
        body["SubtitleStreamIndex"] = s.into();
    }
    if let Some(s) = item.media_sources.first().filter(|s| !s.id.is_empty()) {
        body["MediaSourceId"] = s.id.clone().into();
    }
    let info = client.playback_info(item_id, &body)?;
    describe(client, item, info, start_ms, opts)
}

fn describe(client: &Client, item: Item, info: PlaybackInfo, start_ms: i64, opts: PlayOptions) -> Result<(Playback, PlayRequest)> {
    let base = client.base()?;
    let refused = || Error::Http { status: 415, path: info.error_code.clone().unwrap_or_else(|| "PlaybackInfo".into()) };
    let source = info.media_sources.first().ok_or_else(refused)?;
    let play_session_id = info.play_session_id.clone().unwrap_or_default();

    let direct = source.supports_direct_play && !opts.force_transcode;
    let url = if direct {
        build(base, &format!("/Videos/{}/stream", encode(&item.id)), &[("static", "true".into()), ("mediaSourceId", source.id.clone()), ("playSessionId", play_session_id.clone())])
    } else {
        // Server-relative, already carries its own token for the HLS segments.
        format!("{base}{}", source.transcoding_url.as_ref().ok_or_else(refused)?)
    };

    let track = |s: &MediaStream| Track { index: s.index, label: s.label(), language: s.language.clone() };
    let external_subtitles = source
        .streams("Subtitle")
        .filter(|s| s.is_text_subtitle_stream && (s.is_external || !direct))
        .map(|s| ExternalSubtitle {
            index: s.index,
            url: format!("{base}/Videos/{}/{}/Subtitles/{}/0/Stream.vtt", encode(&item.id), encode(&source.id), s.index),
            mime: "text/vtt",
            label: s.label(),
            language: s.language.clone(),
        })
        .collect();

    let request = PlayRequest {
        title: item.series_name.clone().unwrap_or_else(|| item.name.clone()),
        subtitle: match item.episode_code() {
            Some(code) if item.kind() == Kind::Episode => format!("{code} \u{00b7} {}", item.name),
            _ => String::new(),
        },
        url,
        authorization: client.auth_header(),
        start_ms,
        transcoding: !direct,
        audio: source.streams("Audio").map(track).collect(),
        embedded_subtitles: if direct { source.streams("Subtitle").filter(|s| !s.is_external).map(track).collect() } else { Vec::new() },
        external_subtitles,
        audio_index: opts.audio_index.or(source.default_audio_stream_index),
        subtitle_index: opts.subtitle_index.or(source.default_subtitle_stream_index).filter(|i| *i >= 0),
    };
    Ok((Playback { media_source_id: source.id.clone(), play_session_id, transcoding: !direct, item }, request))
}

pub fn report(client: &Client, p: &Playback, kind: Report, state: PlayerState) -> Result<()> {
    let path = match kind {
        Report::Start => "/Sessions/Playing",
        Report::Progress => "/Sessions/Playing/Progress",
        Report::Stop => "/Sessions/Playing/Stopped",
    };
    client.post_empty(
        path,
        &json!({
            "ItemId": p.item.id,
            "MediaSourceId": p.media_source_id,
            "PlaySessionId": p.play_session_id,
            "PositionTicks": state.position_ms.max(0) * TICKS_PER_MS,
            "IsPaused": state.paused,
            "IsMuted": false,
            "CanSeek": true,
            "PlayMethod": if p.transcoding { "Transcode" } else { "DirectPlay" },
            "AudioStreamIndex": state.audio_index,
            "SubtitleStreamIndex": state.subtitle_index,
        }),
    )
}
