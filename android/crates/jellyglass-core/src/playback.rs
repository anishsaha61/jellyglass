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

/// What this phone can decode, in Jellyfin's codec names.
#[derive(Debug, Clone, PartialEq)]
pub struct Decoders {
    pub video: Vec<&'static str>,
    pub audio: Vec<&'static str>,
}

impl Default for Decoders {
    /// What every Android 8+ phone must have.
    fn default() -> Self {
        Self::from_mime_types(["video/avc", "video/hevc", "video/x-vnd.on2.vp8", "video/x-vnd.on2.vp9", "audio/mp4a-latm", "audio/mpeg", "audio/flac", "audio/opus", "audio/vorbis"])
    }
}

impl Decoders {
    /// From the MIME types of `MediaCodecList`'s decoders.
    pub fn from_mime_types<'a>(types: impl IntoIterator<Item = &'a str>) -> Self {
        let mut d = Self { video: Vec::new(), audio: vec!["pcm_s16le", "pcm_s24le"] }; // PCM needs no decoder
        for t in types {
            let (video, audio): (&[&str], &[&str]) = match t.trim().to_ascii_lowercase().as_str() {
                "video/avc" => (&["h264"], &[]),
                "video/hevc" => (&["hevc"], &[]),
                "video/av01" => (&["av1"], &[]),
                "video/x-vnd.on2.vp8" => (&["vp8"], &[]),
                "video/x-vnd.on2.vp9" => (&["vp9"], &[]),
                "video/mp4v-es" => (&["mpeg4"], &[]),
                "video/mpeg2" => (&["mpeg2video"], &[]),
                "audio/mp4a-latm" => (&[], &["aac"]),
                "audio/mpeg" => (&[], &["mp3"]),
                "audio/flac" => (&[], &["flac"]),
                "audio/opus" => (&[], &["opus"]),
                "audio/vorbis" => (&[], &["vorbis"]),
                "audio/alac" => (&[], &["alac"]),
                "audio/ac3" => (&[], &["ac3"]),
                "audio/eac3" | "audio/eac3-joc" => (&[], &["eac3"]),
                "audio/true-hd" => (&[], &["truehd"]),
                "audio/vnd.dts" | "audio/vnd.dts.hd" => (&[], &["dts"]),
                _ => (&[], &[]),
            };
            for (list, new) in [(&mut d.video, video), (&mut d.audio, audio)] {
                for c in new {
                    if !list.contains(c) {
                        list.push(c);
                    }
                }
            }
        }
        d
    }
}

/// How far the server may go. Each step costs it more.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Conversion {
    /// The original file, or the video copied with the audio converted if this phone needs that.
    #[default]
    AsNeeded,
    /// The phone failed on the original audio: convert it, copy the video.
    Audio,
    /// Re-encode the video too. Heavy, so only after the user agreed.
    Video,
}

fn device_profile(d: &Decoders) -> serde_json::Value {
    // Only codecs that may be copied into fragmented MP4.
    let copyable: Vec<_> = d.video.iter().copied().filter(|c| matches!(*c, "h264" | "hevc" | "av1")).collect();
    json!({
        "Name": "Jellyglass Android",
        "MaxStreamingBitrate": 200_000_000,
        "MaxStaticBitrate": 200_000_000,
        "DirectPlayProfiles": [{
            "Type": "Video",
            "Container": "mp4,m4v,mov,mkv,webm,ts,mpegts,m2ts,avi,flv,3gp",
            "VideoCodec": d.video.join(","),
            "AudioCodec": d.audio.join(",")
        }],
        "TranscodingProfiles": [{
            "Type": "Video", "Context": "Streaming", "Protocol": "hls", "Container": "mp4",
            "VideoCodec": copyable.join(","), "AudioCodec": "aac", "MaxAudioChannels": "6",
            "MinSegments": 1, "BreakOnNonKeyFrames": true
        }],
        // Phone hardware does not decode 10-bit H.264.
        "CodecProfiles": [{
            "Type": "Video", "Codec": "h264",
            "Conditions": [{"Condition": "LessThanEqual", "Property": "VideoBitDepth", "Value": "8", "IsRequired": false}]
        }],
        "SubtitleProfiles": (["srt", "subrip", "ass", "ssa", "webvtt", "vtt", "mov_text", "pgssub", "dvbsub", "dvdsub"].iter().map(|f| json!({"Format": f, "Method": "Embed"})))
            .chain(["vtt", "srt", "subrip", "ass", "ssa", "webvtt", "mov_text"].iter().map(|f| json!({"Format": f, "Method": "External"})))
            .collect::<Vec<_>>()
    })
}

/// Whether the server's conversion offer includes re-encoding the picture.
fn re_encodes_video(transcoding_url: &str) -> bool {
    let reasons = transcoding_url.split(['?', '&']).find_map(|p| p.strip_prefix("TranscodeReasons=")).unwrap_or("");
    reasons.split("%2C").flat_map(|r| r.split(',')).filter(|r| !r.is_empty()).any(|r| {
        !(r.starts_with("Audio") || matches!(r, "ContainerNotSupported" | "SecondaryAudioNotSupported" | "DirectPlayError" | "StreamCountExceedsLimit" | "UnknownAudioStreamInfo"))
    })
}

#[derive(Debug, Clone, Copy, Default)]
pub struct PlayOptions {
    /// None: resume where the item was left.
    pub start_ms: Option<i64>,
    pub conversion: Conversion,
    pub audio_index: Option<i32>,
    pub subtitle_index: Option<i32>,
}

pub enum Prepared {
    Ready(Box<(Playback, PlayRequest)>),
    /// Playable only if the server re-encodes the video. Ask, then retry with `Conversion::Video`.
    AskForVideoConversion,
}

pub fn prepare(client: &Client, decoders: &Decoders, item_id: &str, opts: PlayOptions) -> Result<Prepared> {
    let item = client.item(item_id)?;
    let start_ms = opts.start_ms.unwrap_or(item.user_data.playback_position_ticks / TICKS_PER_MS).max(0);
    let original = opts.conversion == Conversion::AsNeeded;
    let mut body = json!({
        "DeviceProfile": device_profile(decoders),
        "StartTimeTicks": start_ms * TICKS_PER_MS,
        "MaxStreamingBitrate": 200_000_000,
        "AutoOpenLiveStream": true,
        "EnableDirectPlay": original,
        "EnableDirectStream": opts.conversion != Conversion::Video,
        "EnableTranscoding": true,
        "AllowVideoStreamCopy": opts.conversion != Conversion::Video,
        "AllowAudioStreamCopy": original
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

fn describe(client: &Client, item: Item, info: PlaybackInfo, start_ms: i64, opts: PlayOptions) -> Result<Prepared> {
    let base = client.base()?;
    let refused = || Error::Http { status: 415, path: info.error_code.clone().unwrap_or_else(|| "PlaybackInfo".into()) };
    let source = info.media_sources.first().ok_or_else(refused)?;
    let play_session_id = info.play_session_id.clone().unwrap_or_default();

    let direct = source.supports_direct_play && opts.conversion == Conversion::AsNeeded;
    let url = if direct {
        build(base, &format!("/Videos/{}/stream", encode(&item.id)), &[("static", "true".into()), ("mediaSourceId", source.id.clone()), ("playSessionId", play_session_id.clone())])
    } else {
        let path = source.transcoding_url.as_ref().ok_or_else(refused)?;
        if opts.conversion != Conversion::Video && re_encodes_video(path) {
            return Ok(Prepared::AskForVideoConversion);
        }
        // Server-relative, already carries its own token for the HLS segments.
        format!("{base}{path}")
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
    Ok(Prepared::Ready(Box::new((Playback { media_source_id: source.id.clone(), play_session_id, transcoding: !direct, item }, request))))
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profile_only_claims_what_the_phone_decodes() {
        let d = Decoders::from_mime_types(["video/avc", "audio/mp4a-latm", "audio/raw", "video/avc"]);
        assert_eq!((d.video.clone(), d.audio.clone()), (vec!["h264"], vec!["pcm_s16le", "pcm_s24le", "aac"]));
        let p = device_profile(&d);
        assert_eq!(p["DirectPlayProfiles"][0]["AudioCodec"], "pcm_s16le,pcm_s24le,aac");
        assert!(!device_profile(&Decoders::default()).to_string().contains("truehd"));
    }

    #[test]
    fn tells_audio_conversion_from_video_conversion() {
        assert!(!re_encodes_video("/videos/x/master.m3u8?a=1&TranscodeReasons=AudioCodecNotSupported"));
        assert!(!re_encodes_video("/videos/x/master.m3u8?TranscodeReasons=ContainerNotSupported,AudioCodecNotSupported&b=2"));
        assert!(re_encodes_video("/videos/x/master.m3u8?TranscodeReasons=AudioCodecNotSupported%2CVideoCodecNotSupported"));
        assert!(!re_encodes_video("/videos/x/master.m3u8"));
    }
}
