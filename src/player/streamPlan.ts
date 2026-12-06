// OWNER: video player agent.
// Pure playback-decision helpers (no DOM, no network) so they can be tested in isolation.
import type { MediaSourceInfo, MediaStream, PlaybackInfoResponse, UserItemDataDto } from '@/api/types';

export type PlayMethod = 'DirectPlay' | 'DirectStream' | 'Transcode';

// ----- preferences (written by the Settings page) ---------------------------

export const PLAYBACK_PREFS_KEY = 'jellyglass.playbackPrefs';

export interface PlaybackPrefs {
  /** null = automatic / unlimited (profile default). */
  maxBitrateMbps: number | null;
  preferDirectPlay: boolean;
}

export const DEFAULT_PLAYBACK_PREFS: PlaybackPrefs = { maxBitrateMbps: null, preferDirectPlay: true };

export function parsePlaybackPrefs(raw: string | null | undefined): PlaybackPrefs {
  if (!raw) return { ...DEFAULT_PLAYBACK_PREFS };
  try {
    const v = JSON.parse(raw) as Partial<PlaybackPrefs> | null;
    if (!v || typeof v !== 'object') return { ...DEFAULT_PLAYBACK_PREFS };
    const mbps = typeof v.maxBitrateMbps === 'number' && Number.isFinite(v.maxBitrateMbps) && v.maxBitrateMbps > 0 ? v.maxBitrateMbps : null;
    return { maxBitrateMbps: mbps, preferDirectPlay: typeof v.preferDirectPlay === 'boolean' ? v.preferDirectPlay : true };
  } catch {
    return { ...DEFAULT_PLAYBACK_PREFS };
  }
}

export function readPlaybackPrefs(): PlaybackPrefs {
  try {
    return parsePlaybackPrefs(globalThis.localStorage?.getItem(PLAYBACK_PREFS_KEY));
  } catch {
    return { ...DEFAULT_PLAYBACK_PREFS };
  }
}

/** Quality menu options (Mbps). `null` = Auto (use prefs / server default). */
export const QUALITY_OPTIONS_MBPS: Array<number | null> = [null, 120, 80, 60, 40, 20, 15, 10, 8, 6, 4, 3, 2, 1.5, 1, 0.72, 0.42];

export function formatMbps(mbps: number | null): string {
  if (mbps === null) return 'Auto';
  return mbps >= 1 ? `${mbps} Mbps` : `${Math.round(mbps * 1000)} kbps`;
}

// ----- media source + stream plan --------------------------------------------

/** Pick the MediaSource to play: the requested one, else the first playable one. */
export function chooseMediaSource(info: PlaybackInfoResponse, preferredId?: string): MediaSourceInfo | undefined {
  const sources = info.MediaSources ?? [];
  const preferred = preferredId ? sources.find((s) => s.Id === preferredId) : undefined;
  if (preferred) return preferred;
  return (
    sources.find((s) => s.SupportsDirectPlay) ??
    sources.find((s) => s.SupportsDirectStream || s.SupportsTranscoding) ??
    sources[0]
  );
}

export interface StreamPlan {
  /** 'static' = /Videos/{id}/stream?static=true, 'transcode' = server TranscodingUrl. */
  kind: 'static' | 'transcode';
  method: PlayMethod;
  isHls: boolean;
}

/**
 * Decide how to play a source returned by PlaybackInfo.
 * - SupportsDirectPlay  -> static file URL (DirectPlay).
 * - TranscodingUrl      -> server URL (HLS remux or full transcode). Preferred over a static
 *                          "DirectStream" because a static URL of an unsupported container would fail.
 * - SupportsDirectStream without TranscodingUrl -> static URL (DirectStream).
 * Returns null when nothing is playable.
 */
export function planStream(source: MediaSourceInfo): StreamPlan | null {
  if (source.SupportsDirectPlay) return { kind: 'static', method: 'DirectPlay', isHls: false };
  if (source.TranscodingUrl) {
    return {
      kind: 'transcode',
      method: 'Transcode',
      isHls: source.TranscodingSubProtocol === 'hls' || /\.m3u8/i.test(source.TranscodingUrl),
    };
  }
  if (source.SupportsDirectStream) return { kind: 'static', method: 'DirectStream', isHls: false };
  return null;
}

/** Native HLS on Apple WebKit (needed for AirPlay / iOS fullscreen), hls.js elsewhere when it works. */
export function shouldUseNativeHls(env: { nativeHls: boolean; hlsJsSupported: boolean; appleWebKit: boolean }): boolean {
  if (!env.nativeHls) return false;
  if (env.appleWebKit) return true;
  return !env.hlsJsSupported;
}

/** Escalating fallback steps after a playback failure. */
export type FallbackLevel = 0 | 1 | 2;
/**
 * 0: normal request.
 * 1: no direct play/stream (server remux/transcode to HLS).
 * 2: like 1 but no stream copy at all (full transcode, h264+aac).
 */
export function nextFallback(level: FallbackLevel, lastMethod: PlayMethod | null): FallbackLevel | null {
  if (level === 0) return lastMethod === 'Transcode' ? 2 : 1;
  if (level === 1) return 2;
  return null;
}

export function fallbackOptions(level: FallbackLevel): {
  enableDirectPlay?: boolean;
  enableDirectStream?: boolean;
  allowVideoStreamCopy?: boolean;
  allowAudioStreamCopy?: boolean;
} {
  if (level === 0) return {};
  if (level === 1) return { enableDirectPlay: false, enableDirectStream: false };
  return { enableDirectPlay: false, enableDirectStream: false, allowVideoStreamCopy: false, allowAudioStreamCopy: false };
}

// ----- resume -----------------------------------------------------------------

/** Start position: explicit ?t wins, else saved resume point (ignored when within the last 5%). */
export function computeStartTicks(tParam: string | null | undefined, userData: UserItemDataDto | undefined, runtimeTicks: number | undefined): number {
  if (tParam !== null && tParam !== undefined && tParam !== '') {
    const t = Number(tParam);
    if (Number.isFinite(t) && t >= 0) return Math.floor(t);
  }
  const pos = userData?.PlaybackPositionTicks ?? 0;
  if (pos <= 0) return 0;
  if (runtimeTicks && pos >= runtimeTicks * 0.95) return 0;
  return pos;
}

export function parseIndexParam(v: string | null | undefined): number | undefined {
  if (v === null || v === undefined || v === '') return undefined;
  const n = Number(v);
  return Number.isInteger(n) ? n : undefined;
}

// ----- subtitles ----------------------------------------------------------------

const IMAGE_SUB_CODECS = new Set(['pgssub', 'pgs', 'hdmv_pgs_subtitle', 'dvdsub', 'dvd_subtitle', 'dvbsub', 'dvb_subtitle', 'vobsub', 'sub', 'xsub']);
const STYLED_SUB_CODECS = new Set(['ass', 'ssa']);

export type SubtitleDelivery = 'external' | 'burn';

/** How we will show a subtitle stream: as a client-side VTT <track>, or burned in by the server. */
export function subtitleDelivery(stream: MediaStream): SubtitleDelivery {
  const codec = (stream.Codec ?? '').toLowerCase();
  if (IMAGE_SUB_CODECS.has(codec) || STYLED_SUB_CODECS.has(codec)) return 'burn';
  if (stream.DeliveryMethod === 'Encode') return 'burn';
  if (stream.IsTextSubtitleStream === false) return 'burn';
  if (stream.SupportsExternalStream === false && !stream.IsExternal) return 'burn';
  return 'external';
}

export function subtitleStreams(source: MediaSourceInfo | undefined): MediaStream[] {
  return (source?.MediaStreams ?? []).filter((s) => s.Type === 'Subtitle');
}

export function audioStreams(source: MediaSourceInfo | undefined): MediaStream[] {
  return (source?.MediaStreams ?? []).filter((s) => s.Type === 'Audio');
}

export function streamLabel(s: MediaStream): string {
  if (s.DisplayTitle) return s.DisplayTitle;
  const parts = [s.Title, s.Language?.toUpperCase(), s.Codec?.toUpperCase()].filter(Boolean);
  return parts.length ? parts.join(' · ') : `Track ${s.Index}`;
}

/** Initial subtitle index: explicit param (-1 = off), else server default (if any), else off. */
export function initialSubtitleIndex(param: number | undefined, source: MediaSourceInfo | undefined): number {
  const subs = subtitleStreams(source);
  if (param !== undefined) return param < 0 || subs.some((s) => s.Index === param) ? param : -1;
  const def = source?.DefaultSubtitleStreamIndex;
  if (def !== undefined && def >= 0 && subs.some((s) => s.Index === def)) return def;
  return -1;
}

export function initialAudioIndex(param: number | undefined, source: MediaSourceInfo | undefined): number | undefined {
  const audios = audioStreams(source);
  if (param !== undefined && audios.some((s) => s.Index === param)) return param;
  return source?.DefaultAudioStreamIndex ?? audios.find((s) => s.IsDefault)?.Index ?? audios[0]?.Index;
}

// ----- offline / downloaded playback ------------------------------------------------

/** Minimal shape of an offline download record that the player needs (kept structural: no offline import here). */
export interface LocalCopyInfo {
  status: string;
  kind?: string;
  mimeType?: string;
  container?: string;
}

const LOCAL_MIME_BY_CONTAINER: Record<string, string> = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  avi: 'video/x-msvideo',
  ts: 'video/mp2t',
};

/** A completed, video-kind download that can be handed to <video>. */
export function isPlayableLocalCopy(rec: LocalCopyInfo | null | undefined): boolean {
  return Boolean(rec) && rec!.status === 'done' && rec!.kind !== 'audio';
}

/** MIME type to probe with `video.canPlayType`: the stored one, else derived from the container; null if unknown. */
export function localMimeType(rec: LocalCopyInfo): string | null {
  const m = rec.mimeType?.split(';')[0]?.trim().toLowerCase();
  if (m && m.startsWith('video/')) return m;
  const c = rec.container?.split(',')[0]?.trim().toLowerCase();
  return (c && LOCAL_MIME_BY_CONTAINER[c]) || null;
}

/** `canPlayType` answers '', 'maybe' or 'probably'. */
export function canPlayTypeOk(answer: string | null | undefined): boolean {
  return answer === 'maybe' || answer === 'probably';
}

export interface LocalChoiceInput {
  /** `isPlayableLocalCopy` of the item's download record. */
  hasCopy: boolean;
  online: boolean;
  /** Result of `canPlayTypeOk(video.canPlayType(mime))`, or null when the MIME type is unknown. */
  canPlay: boolean | null;
  /** The user (or a failed local attempt) asked for the server stream. */
  forceStream?: boolean;
}

/**
 * Local file vs. server stream.
 * - no copy / forced stream -> stream
 * - offline                 -> local (there is no alternative, even if canPlayType is doubtful)
 * - online                  -> local only when the browser says it can play the stored type
 */
export function chooseLocalPlayback(i: LocalChoiceInput): 'local' | 'stream' {
  if (!i.hasCopy || i.forceStream) return 'stream';
  if (!i.online) return 'local';
  return i.canPlay === true ? 'local' : 'stream';
}

/** After PlaybackInfo failed: use the local copy only for connectivity failures (not e.g. 403 / server-side errors). */
export function shouldFallBackToLocal(hasCopy: boolean, networkFailure: boolean, forceStream: boolean | undefined): boolean {
  return hasCopy && networkFailure && !forceStream;
}

/** Subtitle/trickplay data needs the server: keep only non-subtitle streams on a locally played source. */
export function stripSubtitleStreams(source: MediaSourceInfo): MediaSourceInfo {
  return { ...source, DefaultSubtitleStreamIndex: -1, MediaStreams: (source.MediaStreams ?? []).filter((s) => s.Type !== 'Subtitle') };
}
