// OWNER: video player agent.
// Builds a real Jellyfin DeviceProfile from browser feature detection.
// Pure logic (`buildDeviceProfile`) is separated from DOM probing (`detectCapabilities`) so the
// decision logic can be unit-tested outside a browser.
import type { DeviceProfile } from '@/api/types';

export interface MediaCapabilities {
  /** Native HLS in <video> (Safari / iOS). */
  nativeHls: boolean;
  /** MediaSource Extensions available (hls.js can work). */
  mse: boolean;
  /** HLS with fMP4 segments playable (native or MSE). */
  hlsFmp4: boolean;
  video: { h264: boolean; h264High10: boolean; hevc: boolean; vp8: boolean; vp9: boolean; av1: boolean };
  audio: { aac: boolean; mp3: boolean; ac3: boolean; eac3: boolean; opus: boolean; flac: boolean; vorbis: boolean; alac: boolean };
  container: { mp4: boolean; webm: boolean; mkv: boolean; mov: boolean; ts: boolean };
  /** HDR-ish ranges the display pipeline can take (only Safari really). */
  hdr: boolean;
}

export interface BuildProfileOptions {
  /** bits per second; null/undefined = default (120 Mbps). */
  maxStreamingBitrate?: number | null;
  /** Max audio channels for transcodes. */
  maxAudioChannels?: number;
}

export const DEFAULT_MAX_STREAMING_BITRATE = 120_000_000;

type ProbeFn = (mime: string) => boolean;

function makeProbe(): ProbeFn {
  const video = typeof document !== 'undefined' ? document.createElement('video') : null;
  const MS: { isTypeSupported?: (t: string) => boolean } | undefined =
    typeof window !== 'undefined'
      ? ((window as unknown as { MediaSource?: { isTypeSupported(t: string): boolean } }).MediaSource ??
        (window as unknown as { ManagedMediaSource?: { isTypeSupported(t: string): boolean } }).ManagedMediaSource)
      : undefined;
  return (mime: string) => {
    let ok = false;
    try {
      if (video) ok = video.canPlayType(mime) !== '';
    } catch {
      /* ignore */
    }
    if (!ok && MS?.isTypeSupported) {
      try {
        ok = MS.isTypeSupported(mime);
      } catch {
        /* ignore */
      }
    }
    return ok;
  };
}

function hasMse(): boolean {
  if (typeof window === 'undefined') return false;
  const w = window as unknown as { MediaSource?: unknown; ManagedMediaSource?: unknown; WebKitMediaSource?: unknown };
  return Boolean(w.MediaSource || w.ManagedMediaSource || w.WebKitMediaSource);
}

function isChromium(): boolean {
  if (typeof navigator === 'undefined') return false;
  const uaData = (navigator as Navigator & { userAgentData?: { brands?: Array<{ brand: string }> } }).userAgentData;
  if (uaData?.brands?.some((b) => /Chromium|Google Chrome|Microsoft Edge/i.test(b.brand))) return true;
  return /Chrome\/|Chromium\/|Edg\//.test(navigator.userAgent) && !/iPhone|iPad|iPod/.test(navigator.userAgent);
}

/** Probe the current browser. Call once per playback session (cheap). */
export function detectCapabilities(): MediaCapabilities {
  const can = makeProbe();
  const video = typeof document !== 'undefined' ? document.createElement('video') : null;
  const nativeHls = Boolean(video && video.canPlayType('application/vnd.apple.mpegurl') !== '');
  const mse = hasMse();

  const h264 = can('video/mp4; codecs="avc1.640029"') || can('video/mp4; codecs="avc1.42E01E"');
  const hevc = can('video/mp4; codecs="hvc1.1.6.L120.90"') || can('video/mp4; codecs="hev1.1.6.L120.90"') || can('video/mp4; codecs="hvc1.2.4.L120.90"');
  const vp8 = can('video/webm; codecs="vp8"');
  const vp9 = can('video/webm; codecs="vp9"') || can('video/webm; codecs="vp09.00.10.08"') || can('video/mp4; codecs="vp09.00.10.08"');
  const av1 = can('video/mp4; codecs="av01.0.08M.08"') || can('video/webm; codecs="av01.0.08M.08"');
  const h264High10 = can('video/mp4; codecs="avc1.6e0033"');

  const aac = can('audio/mp4; codecs="mp4a.40.2"') || can('video/mp4; codecs="avc1.640029, mp4a.40.2"');
  const mp3 = can('audio/mpeg') || can('audio/mp4; codecs="mp4a.69"') || can('audio/mp4; codecs="mp4a.6B"');
  const ac3 = can('audio/mp4; codecs="ac-3"');
  const eac3 = can('audio/mp4; codecs="ec-3"');
  const opus = can('audio/webm; codecs="opus"') || can('audio/mp4; codecs="opus"') || can('audio/ogg; codecs="opus"');
  const flac = can('audio/flac') || can('audio/mp4; codecs="flac"') || can('audio/mp4; codecs="fLaC"');
  const vorbis = can('audio/webm; codecs="vorbis"') || can('audio/ogg; codecs="vorbis"');
  const alac = can('audio/mp4; codecs="alac"');

  const mp4 = can('video/mp4');
  const webm = can('video/webm');
  // Chromium plays Matroska although canPlayType often returns "". Errors fall back to transcode anyway.
  const mkv = can('video/x-matroska') || can('video/mkv') || (isChromium() && webm);
  const mov = can('video/quicktime');
  const ts = can('video/mp2t');

  const hlsFmp4 = nativeHls || (mse && can('video/mp4; codecs="avc1.640029, mp4a.40.2"'));
  const hdr =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(dynamic-range: high)').matches && hevc
      : false;

  return {
    nativeHls,
    mse,
    hlsFmp4,
    video: { h264, h264High10, hevc, vp8, vp9, av1 },
    audio: { aac, mp3, ac3, eac3, opus, flac, vorbis, alac },
    container: { mp4, webm, mkv, mov, ts },
    hdr,
  };
}

/** True if this browser can play HLS at all (native or via hls.js/MSE). */
export function canPlayHls(caps: MediaCapabilities): boolean {
  return caps.nativeHls || caps.mse;
}

function list(entries: Array<[string, boolean]>): string[] {
  return entries.filter(([, ok]) => ok).map(([c]) => c);
}

/** Build a Jellyfin DeviceProfile describing what this browser can direct play / receive. */
export function buildDeviceProfile(caps: MediaCapabilities, opts: BuildProfileOptions = {}): DeviceProfile {
  const maxBitrate = opts.maxStreamingBitrate && opts.maxStreamingBitrate > 0 ? opts.maxStreamingBitrate : DEFAULT_MAX_STREAMING_BITRATE;
  const maxAudioChannels = String(opts.maxAudioChannels ?? 2);

  const v = caps.video;
  const a = caps.audio;

  const mp4Video = list([['h264', v.h264], ['hevc', v.hevc], ['av1', v.av1], ['vp9', v.vp9]]);
  const mp4Audio = list([
    ['aac', a.aac],
    ['mp3', a.mp3],
    ['ac3', a.ac3],
    ['eac3', a.eac3],
    ['opus', a.opus],
    ['flac', a.flac],
    ['alac', a.alac],
  ]);
  const webmVideo = list([['vp8', v.vp8], ['vp9', v.vp9], ['av1', v.av1]]);
  const webmAudio = list([['opus', a.opus], ['vorbis', a.vorbis]]);
  const mkvVideo = list([['h264', v.h264], ['hevc', v.hevc], ['vp8', v.vp8], ['vp9', v.vp9], ['av1', v.av1]]);
  const mkvAudio = list([
    ['aac', a.aac],
    ['mp3', a.mp3],
    ['ac3', a.ac3],
    ['eac3', a.eac3],
    ['opus', a.opus],
    ['flac', a.flac],
    ['vorbis', a.vorbis],
  ]);

  const directPlay: NonNullable<DeviceProfile['DirectPlayProfiles']> = [];
  if (caps.container.mp4 && mp4Video.length) {
    directPlay.push({ Container: caps.container.mov ? 'mp4,m4v,mov' : 'mp4,m4v', Type: 'Video', VideoCodec: mp4Video.join(','), AudioCodec: mp4Audio.join(',') });
  }
  if (caps.container.webm && webmVideo.length) {
    directPlay.push({ Container: 'webm', Type: 'Video', VideoCodec: webmVideo.join(','), AudioCodec: webmAudio.join(',') });
  }
  if (caps.container.mkv && mkvVideo.length) {
    directPlay.push({ Container: 'mkv', Type: 'Video', VideoCodec: mkvVideo.join(','), AudioCodec: mkvAudio.join(',') });
  }
  if (caps.nativeHls && caps.container.ts && v.h264) {
    directPlay.push({ Container: 'ts,mpegts', Type: 'Video', VideoCodec: 'h264', AudioCodec: list([['aac', a.aac], ['mp3', a.mp3], ['ac3', a.ac3], ['eac3', a.eac3]]).join(',') });
  }
  // Audio items (not used by the video player but keeps the profile complete).
  directPlay.push(
    ...list([
      ['mp3', a.mp3],
      ['aac', a.aac],
      ['m4a', a.aac],
      ['flac', a.flac],
      ['opus', a.opus],
      ['webma', a.opus || a.vorbis],
      ['ogg', a.vorbis || a.opus],
    ]).map((c) => ({ Container: c, Type: 'Audio' as const })),
  );

  // HLS transcoding. fMP4 segments allow HEVC stream copy; TS is the universal fallback.
  const segment = caps.hlsFmp4 ? 'mp4' : 'ts';
  const hlsVideo = ['h264', ...(caps.hlsFmp4 && v.hevc ? ['hevc'] : [])].join(',');
  const hlsAudio = list([['aac', true], ['mp3', a.mp3 && segment === 'ts'], ['ac3', a.ac3], ['eac3', a.eac3]]).join(',');
  const transcoding: NonNullable<DeviceProfile['TranscodingProfiles']> = [];
  if (canPlayHls(caps)) {
    transcoding.push({
      Container: segment,
      Type: 'Video',
      VideoCodec: hlsVideo,
      AudioCodec: hlsAudio,
      Protocol: 'hls',
      Context: 'Streaming',
      MaxAudioChannels: maxAudioChannels,
      MinSegments: 1,
      BreakOnNonKeyFrames: true,
    });
  }
  // Progressive fallback for browsers without HLS/MSE (rare).
  transcoding.push({
    Container: caps.container.webm && !caps.container.mp4 ? 'webm' : 'mp4',
    Type: 'Video',
    VideoCodec: caps.container.webm && !caps.container.mp4 ? 'vp9' : 'h264',
    AudioCodec: caps.container.webm && !caps.container.mp4 ? 'opus' : 'aac',
    Protocol: 'http',
    Context: 'Static',
    MaxAudioChannels: maxAudioChannels,
  });
  transcoding.push({ Container: 'aac', Type: 'Audio', AudioCodec: 'aac', Protocol: 'http', Context: 'Streaming', MaxAudioChannels: maxAudioChannels });

  const h264Profiles = ['high', 'main', 'baseline', 'constrained baseline', ...(v.h264High10 ? ['high 10'] : [])].join('|');
  const sdrOnly = caps.hdr ? 'SDR|HDR10|HLG' : 'SDR';
  const codecProfiles = [
    {
      Type: 'Video',
      Codec: 'h264',
      Conditions: [
        { Condition: 'EqualsAny', Property: 'VideoProfile', Value: h264Profiles, IsRequired: false },
        { Condition: 'LessThanEqual', Property: 'VideoLevel', Value: '52', IsRequired: false },
        { Condition: 'LessThanEqual', Property: 'VideoBitDepth', Value: v.h264High10 ? '10' : '8', IsRequired: false },
        { Condition: 'EqualsAny', Property: 'VideoRangeType', Value: 'SDR', IsRequired: false },
      ],
    },
    ...(v.hevc
      ? [
          {
            Type: 'Video',
            Codec: 'hevc',
            Conditions: [
              { Condition: 'EqualsAny', Property: 'VideoProfile', Value: 'main|main 10', IsRequired: false },
              { Condition: 'LessThanEqual', Property: 'VideoLevel', Value: '183', IsRequired: false },
              { Condition: 'EqualsAny', Property: 'VideoRangeType', Value: sdrOnly, IsRequired: false },
            ],
          },
        ]
      : []),
    ...(v.av1 || v.vp9
      ? [
          { Type: 'Video', Codec: 'av1', Conditions: [{ Condition: 'EqualsAny', Property: 'VideoRangeType', Value: sdrOnly, IsRequired: false }] },
          { Type: 'Video', Codec: 'vp9', Conditions: [{ Condition: 'EqualsAny', Property: 'VideoRangeType', Value: sdrOnly, IsRequired: false }] },
        ]
      : []),
    {
      Type: 'VideoAudio',
      Codec: 'aac',
      Conditions: [{ Condition: 'LessThanEqual', Property: 'AudioChannels', Value: '6', IsRequired: false }],
    },
  ];

  return {
    Name: 'Jellyglass Web',
    MaxStreamingBitrate: maxBitrate,
    MaxStaticBitrate: 100_000_000,
    MusicStreamingTranscodingBitrate: 384_000,
    DirectPlayProfiles: directPlay,
    TranscodingProfiles: transcoding,
    ContainerProfiles: [],
    CodecProfiles: codecProfiles,
    // Only VTT is delivered as an external file (server converts text subs such as SRT to VTT).
    // Styled (ASS/SSA) and image-based subtitles are burned in by the server.
    SubtitleProfiles: [
      { Format: 'vtt', Method: 'External' },
      { Format: 'webvtt', Method: 'External' },
      { Format: 'ass', Method: 'Encode' },
      { Format: 'ssa', Method: 'Encode' },
      { Format: 'pgssub', Method: 'Encode' },
      { Format: 'pgs', Method: 'Encode' },
      { Format: 'dvdsub', Method: 'Encode' },
      { Format: 'dvbsub', Method: 'Encode' },
      { Format: 'sub', Method: 'Encode' },
    ],
    ResponseProfiles: [{ Type: 'Video', Container: 'm4v', MimeType: 'video/mp4' }],
  };
}
