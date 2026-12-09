// OWNER: music/offline agent.
// Offline playability check. A download is the ORIGINAL file and is played by a plain <video> element from local
// storage: no server, no transcode, no HLS. So a file whose container / video codec / audio codec this browser cannot
// decode downloads fine and then shows a black picture (video codec), plays without sound (audio codec) or fails.
// Online, the server would have transcoded it. This module mirrors that decision with browser probes
// (`canPlayType`, optionally `MediaCapabilities.decodingInfo`) on the item's MediaStreams, and builds the request for a
// "compatible copy": a progressive Jellyfin transcode (`/Videos/{id}/stream.mp4?static=false`) that converts only the
// stream(s) the browser cannot play.
//
// Chrome facts this relies on (not probed, documented): MPEG-TS, AVI, WMV/ASF, FLV, MPEG-PS/VOB are not playable in
// <video>; AC3/E-AC3/DTS/TrueHD audio is not decodable in desktop Chrome and normally not on Android; HEVC and 10-bit
// H.264 depend on the device's hardware decoders, which is exactly what canPlayType/MediaCapabilities report.
import type { MediaSourceInfo, MediaStream } from '@/api/types';

/** Stream fields Jellyfin sends that `MediaStream` (api/types) does not declare. */
type Stream = MediaStream & { BitDepth?: number; Level?: number; AverageFrameRate?: number; RealFrameRate?: number; CodecTag?: string };

export type CompatVerdict =
  /** Container, video and audio are playable here. */
  | 'ok'
  /** Picture plays, the default audio track does not (silent playback). */
  | 'no-audio'
  /** The video codec cannot be decoded (black picture, sound only, or an error). */
  | 'no-video'
  /** The container itself cannot be opened by <video> (e.g. MPEG-TS, AVI). */
  | 'container'
  /** Not enough metadata to tell (no MediaStreams). */
  | 'unknown';

export interface CompatPlan {
  /** Jellyfin query parameters for `/Videos/{id}/stream.mp4` (static=false) without auth/session ids. */
  params: Record<string, string | number | boolean>;
  copyVideo: boolean;
  copyAudio: boolean;
  /** Rough size of the result (bytes), for progress (a transcode has no Content-Length). 0 = unknown. */
  estimatedBytes: number;
  /** One line for the user: what the server will do. */
  what: string;
  /** True when the server must re-encode the video (CPU heavy, slow on small servers). */
  heavy: boolean;
}

export interface CompatReport {
  verdict: CompatVerdict;
  /** e.g. "MKV · H.264 High 8-bit 1080p · AC3 5.1". */
  summary: string;
  /** Why it will not play (empty when ok). */
  reasons: string[];
  /** Non-blocking remarks (subtitles, other audio tracks...). */
  notes: string[];
  container: string;
  /** Codec strings that were probed and what the browser answered (for Details / Diagnostics). */
  probes: string[];
  /** How to get a playable copy (null when ok / unknown). */
  plan: CompatPlan | null;
}

/** Answers of `video.canPlayType` (or a fake in tests). */
export type CanPlay = (mime: string) => string;

function defaultCanPlay(): CanPlay {
  const v = typeof document !== 'undefined' ? document.createElement('video') : null;
  return (mime) => {
    try {
      return v ? v.canPlayType(mime) : '';
    } catch {
      return '';
    }
  };
}

const lc = (s: string | undefined | null) => (s ?? '').trim().toLowerCase();
const hex2 = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).toUpperCase().padStart(2, '0');

/** First recognised container of Jellyfin's comma list ("mov,mp4,m4a,3gp,3g2,mj2" -> "mp4"). */
export function normalizeContainer(raw: string | undefined, path?: string): string {
  const parts = lc(raw).split(',').map((p) => p.trim()).filter(Boolean);
  // In preference order: Jellyfin reports MP4 files as "mov,mp4,m4a,3gp,3g2,mj2", Matroska as "mkv", WebM as "webm".
  const known = ['mp4', 'm4v', 'mkv', 'webm', 'mov', 'ts', 'm2ts', 'mts', 'avi', 'wmv', 'asf', 'flv', 'mpg', 'mpeg', 'vob', 'ogv', 'ogg', '3gp'];
  const hit = known.find((k) => parts.includes(k)) ?? (parts.includes('matroska') ? 'mkv' : undefined);
  if (hit) return hit === 'm4v' ? 'mp4' : hit;
  const ext = /\.([a-z0-9]{2,5})$/i.exec(path ?? '')?.[1]?.toLowerCase();
  return ext ?? parts[0] ?? '';
}

const UNPLAYABLE_CONTAINERS: Record<string, string> = {
  ts: 'MPEG-TS',
  m2ts: 'MPEG-TS (Blu-ray)',
  mts: 'MPEG-TS (AVCHD)',
  avi: 'AVI',
  wmv: 'WMV',
  asf: 'ASF/WMV',
  flv: 'FLV',
  mpg: 'MPEG-PS',
  mpeg: 'MPEG-PS',
  vob: 'DVD VOB',
};

/** RFC 6381 style codec string for a video stream, or null for codecs browsers never play (mpeg4/xvid, vc1, ...). */
export function videoCodecString(s: Stream): string | null {
  const codec = lc(s.Codec);
  const profile = lc(s.Profile);
  const depth = s.BitDepth ?? (/10/.test(profile) ? 10 : 8);
  if (codec === 'h264' || codec === 'avc' || codec === 'avc1') {
    const p =
      /high.*4:4:4|high 444/.test(profile) ? 0xf4 : /high.*4:2:2/.test(profile) ? 0x7a : /high 10|high10/.test(profile) || depth > 8 ? 0x6e : /high/.test(profile) ? 0x64 : /main/.test(profile) ? 0x4d : /extended/.test(profile) ? 0x58 : /baseline/.test(profile) ? 0x42 : 0x64;
    const constraint = /constrained baseline/.test(profile) ? 0xe0 : 0;
    const level = s.Level && s.Level > 0 ? s.Level : 40;
    return `avc1.${hex2(p)}${hex2(constraint)}${hex2(level)}`;
  }
  if (codec === 'hevc' || codec === 'h265' || codec === 'hvc1' || codec === 'hev1') {
    const pid = /rext|4:4:4|4:2:2/.test(profile) ? 4 : /main 10|main10/.test(profile) || depth > 8 ? 2 : 1;
    const level = s.Level && s.Level > 0 ? s.Level : 120;
    return `hvc1.${pid}.${pid === 1 ? 6 : pid === 2 ? 4 : 10}.L${level}.B0`;
  }
  if (codec === 'av1') return `av01.0.08M.${depth > 8 ? '10' : '08'}`;
  if (codec === 'vp9') return depth > 8 ? 'vp09.02.40.10' : 'vp09.00.40.08';
  if (codec === 'vp8') return 'vp8';
  return null;
}

/** Codec string for an audio stream; null for codecs no browser decodes (DTS, TrueHD, ...). */
export function audioCodecString(s: Stream): string | null {
  const codec = lc(s.Codec);
  const profile = lc(s.Profile);
  if (codec === 'aac') return /he-aac|he_aac|sbr/.test(profile) ? 'mp4a.40.5' : 'mp4a.40.2';
  if (codec === 'mp3') return 'mp4a.6B';
  if (codec === 'ac3') return 'ac-3';
  if (codec === 'eac3') return 'ec-3';
  if (codec === 'opus') return 'opus';
  if (codec === 'flac') return 'flac';
  if (codec === 'vorbis') return 'vorbis';
  if (codec === 'alac') return 'alac';
  return null;
}

const NAME: Record<string, string> = {
  h264: 'H.264', hevc: 'HEVC (H.265)', av1: 'AV1', vp9: 'VP9', vp8: 'VP8', mpeg4: 'MPEG-4 Part 2 (XviD/DivX)', msmpeg4v3: 'DivX 3', mpeg2video: 'MPEG-2',
  vc1: 'VC-1', wmv3: 'WMV9', aac: 'AAC', mp3: 'MP3', ac3: 'AC3 (Dolby Digital)', eac3: 'E-AC3 (Dolby Digital Plus)', dts: 'DTS', dca: 'DTS',
  truehd: 'Dolby TrueHD', opus: 'Opus', flac: 'FLAC', vorbis: 'Vorbis', alac: 'ALAC', mp2: 'MP2', pcm_s16le: 'PCM', pcm_s24le: 'PCM',
};
const codecName = (c: string | undefined) => NAME[lc(c)] ?? (c ? c.toUpperCase() : '?');
const channelsText = (n?: number) => (!n ? '' : n === 1 ? 'mono' : n === 2 ? 'stereo' : n === 6 ? '5.1' : n === 8 ? '7.1' : `${n} ch`);

function containerMimes(container: string): string[] {
  if (container === 'mp4' || container === 'mov' || container === '3gp') return ['video/mp4'];
  if (container === 'webm') return ['video/webm'];
  if (container === 'mkv') return ['video/matroska', 'video/x-matroska'];
  if (container === 'ogv' || container === 'ogg') return ['video/ogg'];
  return [];
}

/** Default audio stream the browser will play (it plays the first/default track; switching needs AudioTrack support). */
function defaultAudio(source: MediaSourceInfo, audios: Stream[]): Stream | undefined {
  return audios.find((a) => a.Index === source.DefaultAudioStreamIndex) ?? audios.find((a) => a.IsDefault) ?? audios[0];
}

function describe(container: string, video: Stream | undefined, audio: Stream | undefined): string {
  const parts = [container ? (container === 'mkv' ? 'MKV' : container.toUpperCase()) : 'unknown container'];
  if (video) {
    const depth = video.BitDepth ?? (/10/.test(lc(video.Profile)) ? 10 : 8);
    const h = video.Height ?? 0;
    const res = h >= 2000 ? '2160p' : h >= 1000 ? '1080p' : h >= 700 ? '720p' : h ? `${h}p` : '';
    const prof = video.Profile && !/^main$|^high$/i.test(video.Profile) ? video.Profile : '';
    parts.push([codecName(video.Codec), prof, /10/.test(prof) && depth === 10 ? '' : `${depth}-bit`, res, video.VideoRangeType && video.VideoRangeType !== 'SDR' ? video.VideoRangeType : ''].filter(Boolean).join(' '));
  }
  if (audio) parts.push([codecName(audio.Codec), channelsText(audio.Channels)].filter(Boolean).join(' '));
  return parts.join(' · ');
}

/**
 * Will this media source play from local storage in this browser? Pure apart from `canPlay` (pass a fake in tests).
 */
export function analyzeCompat(source: MediaSourceInfo | undefined, canPlay: CanPlay = defaultCanPlay()): CompatReport {
  const streams = (source?.MediaStreams ?? []) as Stream[];
  const container = normalizeContainer(source?.Container, source?.Path);
  const video = streams.find((s) => s.Type === 'Video');
  const audios = streams.filter((s) => s.Type === 'Audio');
  const audio = source ? defaultAudio(source, audios) : undefined;
  const probes: string[] = [];
  const reasons: string[] = [];
  const notes: string[] = [];
  const summary = describe(container, video, audio);
  if (!source || (!video && !audio)) {
    return { verdict: 'unknown', summary, reasons, notes: ['The server sent no stream information for this file.'], container, probes, plan: null };
  }

  const ask = (mime: string): boolean => {
    const a = canPlay(mime);
    probes.push(`${mime} -> ${a || '""'}`);
    return a === 'probably' || a === 'maybe';
  };

  // Container
  let containerOk = !(container in UNPLAYABLE_CONTAINERS);
  const mimes = containerMimes(container);
  let containerKnown = false;
  if (!containerOk) reasons.push(`The ${UNPLAYABLE_CONTAINERS[container]} container cannot be played by the browser.`);
  else if (mimes.length) {
    containerKnown = mimes.some((m) => ask(m));
    if (!containerKnown) {
      // Chrome played Matroska long before canPlayType admitted it (older versions): only other containers are a hard no.
      if (container !== 'mkv') {
        containerOk = false;
        reasons.push(`This browser does not play ${container.toUpperCase()} files.`);
      } else notes.push('This browser does not report MKV support; older Chrome versions play MKV anyway.');
    }
  }
  // Two questions per stream, both answered by the browser itself:
  //  1. can this device DECODE the codec at all? (asked as MP4, where every codec Chrome supports is listed)
  //  2. does the browser accept it INSIDE THIS CONTAINER? (asked with the container's own MIME type, when it knows it)
  // Decodable but not accepted in the container -> a server REMUX to MP4 (stream copy, cheap) fixes it.
  const decodes = (codec: string, audioOnly: boolean): boolean =>
    ask(`${audioOnly ? 'audio/mp4' : 'video/mp4'}; codecs="${codec}"`) || (['vp8', 'vorbis', 'opus'].includes(codec) && ask(`${audioOnly ? 'audio' : 'video'}/webm; codecs="${codec}"`));
  const carried = (codec: string, decodable: boolean): boolean => {
    if (!containerKnown || container === 'mp4' || container === 'mov' || container === '3gp') return decodable;
    return mimes.filter((m) => container === 'webm' || m !== 'video/webm').some((m) => ask(`${m}; codecs="${codec}"`));
  };

  let videoOk = true;
  let videoCarried = true;
  if (video) {
    const cs = videoCodecString(video);
    videoOk = cs ? decodes(cs, false) : false;
    videoCarried = cs ? carried(cs, videoOk) : false;
    if (!videoOk) {
      const depth = video.BitDepth ?? (/10/.test(lc(video.Profile)) ? 10 : 8);
      reasons.push(
        `Video: ${codecName(video.Codec)}${video.Profile ? ` ${video.Profile}` : ''}${depth > 8 && !/10/.test(video.Profile ?? '') ? ` ${depth}-bit` : ''} cannot be decoded on this device${cs ? '' : ' (no browser supports it)'}: black picture or an error.`,
      );
    } else if (!videoCarried) {
      reasons.push(`Video: ${codecName(video.Codec)} can be decoded here, but this browser does not accept it inside ${container.toUpperCase()}: repackaging as MP4 (no re-encoding) fixes it.`);
    }
    if (video.VideoRangeType && !/^SDR$/i.test(video.VideoRangeType) && videoOk) notes.push(`${video.VideoRangeType} video: colours may look washed out on a non-HDR screen.`);
  }
  let audioOk = true;
  let audioCarried = true;
  if (audio) {
    const cs = audioCodecString(audio);
    audioOk = cs ? decodes(cs, true) : false;
    audioCarried = cs ? carried(cs, audioOk) : false;
    if (!audioOk) reasons.push(`Audio: ${codecName(audio.Codec)} ${channelsText(audio.Channels)} cannot be decoded by this browser: the video would play without sound.`.replace('  ', ' '));
    else if (!audioCarried) reasons.push(`Audio: ${codecName(audio.Codec)} can be decoded here, but not inside ${container.toUpperCase()} in this browser: repackaging as MP4 fixes it.`);
    if (!audioOk) {
      const other = audios.find((a) => a !== audio && audioCodecString(a) && decodes(audioCodecString(a)!, true));
      if (other) notes.push(`Another audio track (${other.DisplayTitle ?? codecName(other.Codec)}) would play: it can be kept offline as a separate audio track (the browser itself only plays one track of the file).`);
    }
  }
  const subs = streams.filter((s) => s.Type === 'Subtitle');
  if (subs.length) notes.push('Subtitles inside the file are not shown by the browser: text subtitles can be kept offline as separate files (Audio & subtitles offline); image subtitles need the server.');

  const verdict: CompatVerdict = !containerOk
    ? 'container'
    : !videoOk && video
      ? 'no-video'
      : !audioOk && audio
        ? 'no-audio'
        : (video && !videoCarried) || (audio && !audioCarried)
          ? 'container'
          : 'ok';
  return { verdict, summary, reasons, notes, container, probes, plan: verdict === 'ok' ? null : buildPlan(source, video, audio, videoOk, audioOk) };
}

/** Plan for a compatible copy of `source` given which streams play here (also used by ./onlineMirror.ts). */
export function planFor(source: MediaSourceInfo, videoOk: boolean, audioOk: boolean): CompatPlan {
  const streams = (source.MediaStreams ?? []) as Stream[];
  const audios = streams.filter((s) => s.Type === 'Audio');
  return buildPlan(source, streams.find((s) => s.Type === 'Video'), defaultAudio(source, audios), videoOk, audioOk);
}

function buildPlan(source: MediaSourceInfo, video: Stream | undefined, audio: Stream | undefined, videoOk: boolean, audioOk: boolean): CompatPlan {
  const seconds = (source.RunTimeTicks ?? 0) / 1e7;
  const copyVideo = !!video && videoOk;
  const audioMp4 = !!audio && ['aac', 'mp3', 'ac3', 'eac3', 'opus', 'flac', 'alac'].includes(lc(audio.Codec));
  const copyAudio = !!audio && audioOk && audioMp4;
  const srcVideoBps = video?.BitRate ?? Math.max(0, (source.Bitrate ?? 0) - (audio?.BitRate ?? 0));
  // Re-encoded video: keep about the original rate, within 2-8 Mbit/s, at most 1080p (small servers, phone screens).
  const videoBps = copyVideo ? srcVideoBps : Math.round(Math.min(8e6, Math.max(2e6, srcVideoBps || 6e6)));
  const audioBps = copyAudio ? audio?.BitRate ?? 192e3 : audio ? 192e3 : 0;
  const params: Record<string, string | number | boolean> = {
    Static: false,
    Container: 'mp4',
    VideoCodec: copyVideo ? lc(video!.Codec) : 'h264',
    AudioCodec: copyAudio ? lc(audio!.Codec) : 'aac',
    AllowVideoStreamCopy: copyVideo,
    AllowAudioStreamCopy: copyAudio,
    EnableAutoStreamCopy: true,
    BreakOnNonKeyFrames: false,
    Context: 'Static',
  };
  if (audio && audio.Index !== undefined) params.AudioStreamIndex = audio.Index;
  if (!copyAudio && audio) {
    params.TranscodingMaxAudioChannels = 2;
    params.AudioBitRate = 192000;
    params.MaxAudioChannels = 2;
  }
  if (!copyVideo) {
    params.VideoBitRate = videoBps;
    params.MaxVideoBitDepth = 8;
    params.MaxWidth = 1920;
    params.MaxHeight = 1080;
  }
  const estimatedBytes = seconds > 0 && (videoBps || audioBps) ? Math.round(((videoBps + audioBps) * seconds) / 8 * 1.02) : 0;
  const what = !copyVideo
    ? `The server re-encodes the video to H.264${copyAudio ? '' : ' and the audio to AAC stereo'}. This is heavy work: on a small server it can take longer than the film itself, and the server must stay on until it finishes.`
    : !copyAudio && audio
      ? 'The server converts only the audio to AAC stereo; the video is copied unchanged. Usually quick.'
      : 'The server repackages the file as MP4 without re-encoding. Quick.';
  return { params, copyVideo, copyAudio, estimatedBytes, what, heavy: !copyVideo };
}

/** Async refinement with MediaCapabilities (hardware decoders, e.g. HEVC on phones): can turn a "maybe" video into "no". */
export async function analyzeCompatAsync(source: MediaSourceInfo | undefined, canPlay?: CanPlay): Promise<CompatReport> {
  const report = analyzeCompat(source, canPlay);
  const video = (source?.MediaStreams ?? []).find((s) => s.Type === 'Video') as Stream | undefined;
  const mc = typeof navigator !== 'undefined' ? navigator.mediaCapabilities : undefined;
  if (!video || !mc?.decodingInfo || report.verdict === 'container' || report.verdict === 'no-video') return report;
  const cs = videoCodecString(video);
  if (!cs) return report;
  try {
    const info = await mc.decodingInfo({
      type: 'file',
      video: {
        contentType: `video/mp4; codecs="${cs}"`,
        width: video.Width ?? 1920,
        height: video.Height ?? 1080,
        bitrate: video.BitRate ?? source?.Bitrate ?? 8e6,
        framerate: video.AverageFrameRate ?? video.RealFrameRate ?? 24,
      },
    });
    report.probes.push(`MediaCapabilities ${cs} ${video.Width ?? '?'}x${video.Height ?? '?'}: supported=${info.supported} smooth=${info.smooth} powerEfficient=${info.powerEfficient}`);
    if (!info.supported) {
      const again = analyzeCompat(source, (m) => (m.includes(cs) ? '' : (canPlay ?? defaultCanPlay())(m)));
      again.probes = report.probes;
      return again;
    }
    if (!info.smooth) report.notes.push('The browser reports this video may not decode smoothly on this device.');
  } catch {
    /* MediaCapabilities refused the query: keep the canPlayType answer */
  }
  return report;
}

/** What this device's browser says about the formats that matter for films (Diagnostics > Offline playback test). */
export async function deviceDecoderLines(): Promise<string[]> {
  const v = typeof document !== 'undefined' ? document.createElement('video') : null;
  const ask = (m: string) => (v ? v.canPlayType(m) || '""' : 'n/a');
  const types: Array<[string, string]> = [
    ['MKV container', 'video/matroska'],
    ['H.264 High (MP4)', 'video/mp4; codecs="avc1.640028"'],
    ['H.264 High 10-bit (MP4)', 'video/mp4; codecs="avc1.6E0028"'],
    ['HEVC Main (MP4)', 'video/mp4; codecs="hvc1.1.6.L120.B0"'],
    ['HEVC Main 10 (MP4)', 'video/mp4; codecs="hvc1.2.4.L120.B0"'],
    ['HEVC Main (MKV)', 'video/matroska; codecs="hvc1.1.6.L120.B0"'],
    ['HEVC Main 10 (MKV)', 'video/matroska; codecs="hvc1.2.4.L120.B0"'],
    ['AV1 (MP4)', 'video/mp4; codecs="av01.0.08M.08"'],
    ['VP9 (WebM)', 'video/webm; codecs="vp9"'],
    ['AAC', 'audio/mp4; codecs="mp4a.40.2"'],
    ['AAC in MKV', 'video/matroska; codecs="mp4a.40.2"'],
    ['AC3', 'audio/mp4; codecs="ac-3"'],
    ['E-AC3', 'audio/mp4; codecs="ec-3"'],
    ['DTS', 'audio/mp4; codecs="dtsc"'],
    ['Opus', 'audio/webm; codecs="opus"'],
    ['FLAC', 'audio/mp4; codecs="flac"'],
  ];
  const lines = types.map(([label, mime]) => `${label}: ${ask(mime)}`);
  const mc = typeof navigator !== 'undefined' ? navigator.mediaCapabilities : undefined;
  if (mc?.decodingInfo) {
    for (const [label, ct, w, h] of [
      ['HEVC Main 1080p', 'video/mp4; codecs="hvc1.1.6.L120.B0"', 1920, 1080],
      ['HEVC Main 10 1080p', 'video/mp4; codecs="hvc1.2.4.L120.B0"', 1920, 1080],
      ['H.264 High 1080p', 'video/mp4; codecs="avc1.640028"', 1920, 1080],
    ] as Array<[string, string, number, number]>) {
      try {
        const r = await mc.decodingInfo({ type: 'file', video: { contentType: ct, width: w, height: h, bitrate: 8e6, framerate: 24 } });
        lines.push(`MediaCapabilities ${label}: supported=${r.supported} smooth=${r.smooth} powerEfficient=${r.powerEfficient}`);
      } catch (e) {
        lines.push(`MediaCapabilities ${label}: error ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
  return lines;
}

/** Audio codecs Chromium's demuxer turns into a valid decoder config (others, e.g. DTS / TrueHD, are skipped as tracks). */
const CHROMIUM_KNOWN_AUDIO = new Set(['aac', 'mp3', 'ac3', 'eac3', 'opus', 'flac', 'vorbis', 'alac', 'mp2']);

/**
 * The ONE embedded audio stream a plain <video src> plays from a stored file. Chrome exposes no way to pick another
 * (`HTMLMediaElement.audioTracks` is behind the experimental AudioVideoTracks flag), and its demuxer
 * (media/filters/ffmpeg_demuxer.cc) enables the FIRST supported audio stream in container order - for MP4 the first one
 * whose track is "enabled" (Jellyfin reports that as IsDefault) - NOT the stream flagged default in an MKV and NOT
 * Jellyfin's DefaultAudioStreamIndex (which also follows the user's language preference). Measured in Chrome 158: an MKV
 * whose 2nd audio stream carries the default flag still plays the 1st.
 * A compatible copy (server transcode) contains only the stream it was made with (`AudioStreamIndex` of its plan).
 */
export function playingAudioIndex(source: MediaSourceInfo | undefined, variant: 'original' | 'compatible' | undefined): number | undefined {
  const audios = ((source?.MediaStreams ?? []) as Stream[]).filter((s) => s.Type === 'Audio' && !s.IsExternal).sort((a, b) => a.Index - b.Index);
  if (!source || !audios.length) return undefined;
  if (variant === 'compatible') return defaultAudio(source, audios)?.Index;
  const known = audios.filter((s) => !s.Codec || CHROMIUM_KNOWN_AUDIO.has(lc(s.Codec)) || lc(s.Codec).startsWith('pcm'));
  const pool = known.length ? known : audios;
  const mp4 = ['mp4', 'mov', 'm4v', '3gp'].includes(normalizeContainer(source.Container, source.Path));
  const enabled = mp4 ? pool.filter((s) => s.IsDefault) : [];
  return (enabled[0] ?? pool[0])?.Index;
}
