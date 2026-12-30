//! What the player shows about a file besides its picture: technical details, chapters, segments
//! to skip and thumbnails for scrubbing. Words are made here, so that they are tested on the host.
//! Nothing in here may carry an address with a token.

use crate::{
    models::*,
    playback::Conversion,
    server_url::{build, encode},
};
use serde::{Deserialize, Serialize};

/// Lines for "stats for nerds" that do not change during playback.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Details {
    /// How the file gets to the phone.
    pub method: String,
    /// Why it is not played as it is. Empty if it is.
    pub why: String,
    pub file: String,
    pub video: String,
    /// Frames per second according to the server.
    pub fps: Option<f32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Method<'a> {
    Local,
    Direct,
    /// With the server's transcoding URL, which names its reasons.
    Converted(&'a str, Conversion),
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Chapter {
    pub start_ms: i64,
    pub name: String,
}

/// Something to skip. Also what is kept with a download.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Segment {
    /// "intro", "outro", "recap", "preview" or "commercial".
    pub kind: String,
    pub start_ms: i64,
    pub end_ms: i64,
}

/// Sheets of `columns` x `rows` thumbnails, one every `interval_ms`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Trickplay {
    /// Sheet n is `{url_start}{n}{url_end}`. Needs the `Authorization` header.
    pub url_start: String,
    pub url_end: String,
    pub width: u32,
    pub height: u32,
    pub columns: u32,
    pub rows: u32,
    pub count: u32,
    pub interval_ms: u32,
}

/// "ContainerNotSupported" and so on, from the address the server wants us to play.
pub(crate) fn reasons(transcoding_url: &str) -> Vec<&str> {
    let list = transcoding_url.split(['?', '&']).find_map(|p| p.strip_prefix("TranscodeReasons=")).unwrap_or("");
    list.split("%2C").flat_map(|r| r.split(',')).filter(|r| !r.is_empty()).collect()
}

/// Whether the server's conversion offer includes re-encoding the picture.
pub(crate) fn re_encodes_video(transcoding_url: &str) -> bool {
    reasons(transcoding_url).iter().any(|r| {
        !(r.starts_with("Audio") || matches!(*r, "ContainerNotSupported" | "SecondaryAudioNotSupported" | "DirectPlayError" | "StreamCountExceedsLimit" | "UnknownAudioStreamInfo"))
    })
}

/// "VideoCodecNotSupported" -> "video codec not supported". Anything but letters is dropped.
fn plain(reason: &str) -> String {
    let mut out = String::new();
    for c in reason.chars().filter(char::is_ascii_alphabetic) {
        if c.is_ascii_uppercase() && !out.is_empty() {
            out.push(' ');
        }
        out.push(c.to_ascii_lowercase());
    }
    out
}

fn dots(parts: impl IntoIterator<Item = Option<String>>) -> String {
    parts.into_iter().flatten().filter(|p| !p.is_empty()).collect::<Vec<_>>().join(" \u{00b7} ")
}

/// Without a zero at the end: "5.1", "24", "23.976".
fn number(v: f64, digits: usize) -> String {
    let s = format!("{v:.digits$}");
    if s.contains('.') { s.trim_end_matches('0').trim_end_matches('.').to_owned() } else { s }
}

fn bitrate(bits: i64) -> Option<String> {
    match bits {
        ..=0 => None,
        1..=999_999 => Some(format!("{} kb/s", (bits + 500) / 1000)),
        _ => Some(format!("{:.1} Mb/s", bits as f64 / 1e6)),
    }
}

fn size(bytes: i64) -> Option<String> {
    match bytes {
        ..=0 => None,
        1..=999_999_999 => Some(format!("{} MB", (bytes + 500_000) / 1_000_000)),
        _ => Some(format!("{:.1} GB", bytes as f64 / 1e9)),
    }
}

fn codec(name: &str) -> String {
    match name.to_ascii_lowercase().as_str() {
        "h264" => "H.264".into(),
        "eac3" => "E-AC-3".into(),
        "ac3" => "AC-3".into(),
        "truehd" => "TrueHD".into(),
        "vorbis" => "Vorbis".into(),
        "opus" => "Opus".into(),
        "subrip" => "SRT".into(),
        "pgssub" => "PGS".into(),
        "mov_text" => "MP4 text".into(),
        other => other.to_ascii_uppercase(),
    }
}

fn level(s: &MediaStream) -> Option<String> {
    let level = s.level.filter(|l| *l > 0.0)?;
    match s.codec.as_deref()? {
        "h264" => Some(number(level / 10.0, 1)),
        "hevc" => Some(number(level / 30.0, 1)),
        _ => None, // numbered in other ways
    }
}

fn fps(s: &MediaStream) -> Option<f32> {
    s.average_frame_rate.or(s.real_frame_rate).filter(|f| *f > 0.0 && f.is_finite())
}

fn video(s: &MediaStream) -> String {
    let profile = s.profile.clone().filter(|p| !p.is_empty());
    let name = [s.codec.as_deref().map(codec), profile, level(s).map(|l| format!("L{l}"))];
    let range = s.video_range_type.as_deref().or(s.video_range.as_deref()).filter(|r| !r.eq_ignore_ascii_case("unknown"));
    dots([
        Some(name.into_iter().flatten().collect::<Vec<_>>().join(" ")),
        s.width.zip(s.height).map(|(w, h)| format!("{w}\u{00d7}{h}")),
        fps(s).map(|f| format!("{} fps", number(f.into(), 3))),
        s.bit_depth.map(|b| format!("{b}-bit")),
        range.map(str::to_owned),
        bitrate(s.bit_rate.unwrap_or(0)),
    ])
}

/// The second line of an entry in the track menus.
pub fn track_details(s: &MediaStream) -> String {
    let layout = match (s.channels, s.channel_layout.as_deref()) {
        (Some(1), _) => Some("mono".to_owned()),
        (Some(2), _) => Some("stereo".to_owned()),
        (_, Some(l)) if !l.is_empty() => Some(l.to_owned()),
        (Some(6), _) => Some("5.1".to_owned()),
        (Some(8), _) => Some("7.1".to_owned()),
        (Some(n), _) if n > 0 => Some(format!("{n} channels")),
        _ => None,
    };
    let profile = s.profile.clone().filter(|p| !p.is_empty() && s.kind == "Audio" && !p.eq_ignore_ascii_case(s.codec.as_deref().unwrap_or("")));
    dots([
        s.codec.as_deref().map(codec),
        profile,
        layout,
        s.sample_rate.filter(|r| *r > 0).map(|r| format!("{} kHz", number(f64::from(r) / 1000.0, 1))),
        bitrate(s.bit_rate.unwrap_or(0)),
        s.language.as_deref().filter(|l| !l.is_empty() && *l != "und").map(str::to_uppercase),
        s.is_forced.then(|| "forced".to_owned()),
        s.is_external.then(|| "separate file".to_owned()),
    ])
}

pub fn details(source: &MediaSource, method: Method) -> Details {
    let picture = source.streams("Video").next();
    let (method, why) = match method {
        Method::Local => ("Downloaded file".to_owned(), String::new()),
        Method::Direct => ("Direct play".to_owned(), String::new()),
        Method::Converted(url, conversion) => {
            let named = reasons(url);
            let what = if conversion == Conversion::Video || re_encodes_video(url) {
                "Transcoding: picture and sound"
            } else if conversion == Conversion::Audio || named.is_empty() || named.iter().any(|r| *r != "ContainerNotSupported") {
                "Transcoding: sound only, picture copied"
            } else {
                "Repackaging: picture and sound copied"
            };
            let mut why: Vec<String> = named.into_iter().map(plain).filter(|r| !r.is_empty()).collect();
            if conversion == Conversion::Audio {
                why.insert(0, "this device failed on the original".into());
            }
            (what.to_owned(), why.join(", "))
        }
    };
    Details {
        method,
        why,
        file: dots([source.container.as_deref().map(str::to_uppercase), size(source.size.unwrap_or(0)), bitrate(source.bitrate.unwrap_or(0))]),
        video: picture.map(video).unwrap_or_default(),
        fps: picture.and_then(fps),
    }
}

/// None unless there is something to choose from.
pub fn chapters(item: &Item) -> Vec<Chapter> {
    let mut all: Vec<_> = item
        .chapters
        .iter()
        .enumerate()
        .map(|(i, c)| Chapter {
            start_ms: (c.start_position_ticks / TICKS_PER_MS).max(0),
            name: c.name.clone().filter(|n| !n.trim().is_empty()).unwrap_or_else(|| format!("Chapter {}", i + 1)),
        })
        .collect();
    all.sort_by_key(|c| c.start_ms);
    all.dedup_by_key(|c| c.start_ms);
    if all.len() < 2 { Vec::new() } else { all }
}

pub(crate) fn segments(dtos: Vec<MediaSegment>) -> Vec<Segment> {
    let mut all: Vec<_> = dtos
        .into_iter()
        .filter(|s| matches!(s.kind.as_str(), "Intro" | "Outro" | "Recap" | "Preview" | "Commercial"))
        .map(|s| Segment { kind: s.kind.to_ascii_lowercase(), start_ms: (s.start_ticks / TICKS_PER_MS).max(0), end_ms: s.end_ticks / TICKS_PER_MS })
        .filter(|s| s.end_ms - s.start_ms >= 1000)
        .collect();
    all.sort_by_key(|s| s.start_ms);
    all
}

/// The smallest thumbnails that still look good in the preview, else the largest there are.
pub(crate) fn trickplay(base: &str, item: &Item, source_id: &str) -> Option<Trickplay> {
    let sizes = item.trickplay.iter().find(|(id, _)| id.eq_ignore_ascii_case(source_id))?.1;
    let usable = || sizes.values().filter(|t| t.width > 0 && t.height > 0 && t.tile_width > 0 && t.tile_height > 0 && t.thumbnail_count > 0 && t.interval > 0);
    let t = usable().filter(|t| t.width >= 240).min_by_key(|t| t.width).or_else(|| usable().max_by_key(|t| t.width))?;
    Some(Trickplay {
        url_start: format!("{base}/Videos/{}/Trickplay/{}/", encode(&item.id), t.width),
        url_end: build("", ".jpg", &[("mediaSourceId", source_id.to_owned())]),
        width: t.width,
        height: t.height,
        columns: t.tile_width,
        rows: t.tile_height,
        count: t.thumbnail_count,
        interval_ms: t.interval,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stream(json: &str) -> MediaStream {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn describes_streams() {
        let v = stream(r#"{"Type":"Video","Codec":"hevc","Profile":"Main 10","Level":153,"Width":3840,"Height":1600,"AverageFrameRate":23.976025,"BitDepth":10,"VideoRange":"HDR","VideoRangeType":"DOVIWithHDR10","BitRate":52345678}"#);
        assert_eq!(video(&v), "HEVC Main 10 L5.1 · 3840×1600 · 23.976 fps · 10-bit · DOVIWithHDR10 · 52.3 Mb/s");
        assert_eq!(video(&stream(r#"{"Codec":"h264","Level":40,"Width":640,"Height":360,"RealFrameRate":25}"#)), "H.264 L4 · 640×360 · 25 fps");
        assert_eq!(video(&stream(r#"{"Codec":null,"Level":null}"#)), "");
        let a = stream(r#"{"Type":"Audio","Codec":"eac3","Profile":"Dolby Digital Plus + Dolby Atmos","Channels":6,"ChannelLayout":"5.1","SampleRate":48000,"BitRate":768000,"Language":"hin"}"#);
        assert_eq!(track_details(&a), "E-AC-3 · Dolby Digital Plus + Dolby Atmos · 5.1 · 48 kHz · 768 kb/s · HIN");
        assert_eq!(track_details(&stream(r#"{"Type":"Audio","Codec":"flac","Channels":2,"SampleRate":44100,"Language":"und"}"#)), "FLAC · stereo · 44.1 kHz");
        assert_eq!(track_details(&stream(r#"{"Type":"Subtitle","Codec":"subrip","Language":"ben","IsForced":true,"IsExternal":true}"#)), "SRT · BEN · forced · separate file");
    }

    #[test]
    fn says_how_and_why() {
        let s: MediaSource = serde_json::from_str(r#"{"Id":"s","Container":"mkv","Size":23400000000,"Bitrate":48000000,"MediaStreams":[{"Type":"Video","Codec":"av1","Level":13}]}"#).unwrap();
        let d = |m| details(&s, m);
        assert_eq!((d(Method::Direct).method.as_str(), d(Method::Direct).why.as_str(), d(Method::Local).file.as_str()), ("Direct play", "", "MKV · 23.4 GB · 48.0 Mb/s"));
        assert_eq!(d(Method::Direct).video, "AV1");
        let url = "/videos/x/master.m3u8?ApiKey=s3cret&TranscodeReasons=ContainerNotSupported%2CAudioCodecNotSupported&b=1";
        let audio = d(Method::Converted(url, Conversion::AsNeeded));
        assert_eq!((audio.method.as_str(), audio.why.as_str()), ("Transcoding: sound only, picture copied", "container not supported, audio codec not supported"));
        let failed = d(Method::Converted("/m?ApiKey=s3cret", Conversion::Audio));
        assert_eq!(failed.why, "this device failed on the original");
        assert_eq!(d(Method::Converted("/m?TranscodeReasons=ContainerNotSupported", Conversion::AsNeeded)).method, "Repackaging: picture and sound copied");
        assert_eq!(d(Method::Converted("/m?TranscodeReasons=VideoCodecNotSupported", Conversion::Video)).method, "Transcoding: picture and sound");
        for d in [audio, failed] {
            assert!(!format!("{d:?}").contains("s3cret"));
        }
    }

    #[test]
    fn tells_audio_conversion_from_video_conversion() {
        assert!(!re_encodes_video("/videos/x/master.m3u8?a=1&TranscodeReasons=AudioCodecNotSupported"));
        assert!(!re_encodes_video("/videos/x/master.m3u8?TranscodeReasons=ContainerNotSupported,AudioCodecNotSupported&b=2"));
        assert!(re_encodes_video("/videos/x/master.m3u8?TranscodeReasons=AudioCodecNotSupported%2CVideoCodecNotSupported"));
        assert!(!re_encodes_video("/videos/x/master.m3u8"));
    }

    #[test]
    fn chapters_are_ordered_and_named() {
        let i: Item = serde_json::from_str(r#"{"Id":"m","Chapters":[{"StartPositionTicks":600000000,"Name":" "},{"StartPositionTicks":0,"Name":"Opening"}]}"#).unwrap();
        assert_eq!(chapters(&i), [Chapter { start_ms: 0, name: "Opening".into() }, Chapter { start_ms: 60_000, name: "Chapter 1".into() }]);
        let one: Item = serde_json::from_str(r#"{"Id":"m","Chapters":[{"StartPositionTicks":0}]}"#).unwrap();
        assert!(chapters(&one).is_empty() && chapters(&serde_json::from_str(r#"{"Id":"m","Chapters":null}"#).unwrap()).is_empty());
    }

    #[test]
    fn only_known_segments_with_a_length() {
        let p: Page<MediaSegment> = serde_json::from_str(
            r#"{"Items":[{"Type":"Outro","StartTicks":900000000,"EndTicks":1000000000},{"Type":"Intro","StartTicks":50000000,"EndTicks":350000000},{"Type":"Unknown","StartTicks":0,"EndTicks":90000000},{"Type":"Recap","StartTicks":5,"EndTicks":5},{}]}"#,
        )
        .unwrap();
        let s = segments(p.items);
        assert_eq!(s.iter().map(|s| (s.kind.as_str(), s.start_ms, s.end_ms)).collect::<Vec<_>>(), [("intro", 5000, 35_000), ("outro", 90_000, 100_000)]);
    }

    #[test]
    fn picks_thumbnails_of_this_version() {
        let i: Item = serde_json::from_str(
            r#"{"Id":"m 1","Trickplay":{"ABC":{"160":{"Width":160,"Height":90,"TileWidth":10,"TileHeight":10,"ThumbnailCount":18,"Interval":10000},
              "320":{"Width":320,"Height":180,"TileWidth":10,"TileHeight":10,"ThumbnailCount":18,"Interval":10000},"640":{"Width":640,"Height":360,"TileWidth":10,"TileHeight":10,"ThumbnailCount":18,"Interval":10000}}}}"#,
        )
        .unwrap();
        let t = trickplay("http://h", &i, "abc").unwrap();
        assert_eq!(format!("{}0{}", t.url_start, t.url_end), "http://h/Videos/m%201/Trickplay/320/0.jpg?mediaSourceId=abc");
        assert_eq!((t.columns, t.rows, t.count, t.interval_ms), (10, 10, 18, 10_000));
        assert!(trickplay("http://h", &i, "other").is_none());
        let broken: Item = serde_json::from_str(r#"{"Id":"m","Trickplay":{"a":{"320":{"Width":320}}}}"#).unwrap();
        assert!(trickplay("http://h", &broken, "a").is_none());
    }
}
