// OWNER: music/offline agent.
// SIDECAR tracks of a downloaded video: extra audio tracks and text subtitles kept as separate small files next to the
// unchanged video file, so they can be used offline.
//
// Why: a downloaded film is played by a plain <video src> from local storage. Chrome plays exactly ONE embedded audio
// track (the first supported one, see compat.playingAudioIndex) and has no API to choose another:
// `HTMLMediaElement.audioTracks` exists only behind the experimental AudioVideoTracks flag (Blink
// runtime_enabled_features.json5, status "experimental"; Android Chrome included). Embedded subtitle streams of an MKV/MP4
// are not exposed as text tracks either. Online the server solves both (new stream with another AudioStreamIndex,
// subtitles as WebVTT). Offline we keep separate files:
//
// - Audio: where a track comes from is decided per track when it starts (./audioExtract.ts `chooseAudioRoute`):
//   * LOCAL (default when possible): the downloaded original file already contains every audio track, so the track is
//     copied out of it in a Web Worker (./audioExtract.worker.ts, Mediabunny), or converted to stereo on the phone when
//     its codec does not play here (AC3 / E-AC3 / PCM). No server, no network; it runs right after the video download
//     completes (also offline).
//   * SERVER: `/Videos/{id}/stream.mp4?Static=false&AudioStreamIndex=N&...`. Jellyfin IGNORES AudioStreamIndex on audio
//     requests (`/Audio/{id}/stream`: EncodingHelper.AttachMediaSourceInfo picks the first audio stream), so a VIDEO
//     request is required, and a video request always maps a video stream (GetMapArgs): either a tiny re-encoded
//     picture (160x90, 1 frame/s - the server still DECODES THE WHOLE VIDEO: fps=1 is a filter after the decoder, so this
//     takes runtime / server speed) or, when the measured network speed makes it faster, the original video COPIED
//     (`server-remux`: no decoding, but the whole file crosses the network). `Context=Streaming` makes Jellyfin write
//     fragmented MP4, which streams safely while it is being produced; ./mp4AudioOnly.ts drops the picture track while
//     it downloads (Chrome's <audio> decodes it too and failed on it after seeks) and reports the media time received,
//     from which the server's speed (multiple of real time) and the ETA are computed. A transcode has no Content-Length
//     and no Range: ONE connection; a failed attempt restarts from the beginning (max 3 attempts). Resuming from
//     StartTimeTicks is NOT done: Jellyfin restarts ffmpeg at a keyframe before that time with fresh AAC priming and
//     timestamps starting at 0, so the appended audio would need re-timing per fragment and would glitch at the seam.
//     Jellyfin also maps exactly ONE audio stream per request (GetMapArgs), so several tracks cannot share one pass.
//   Jobs run in two lanes: ONE local extraction and ONE server request at a time (never several server transcodes:
//   a small server would thrash). Throttling (Jellyfin "Throttle Transcodes") does not slow these requests: for
//   progressive streams it compares bytes transcoded with bytes the client has READ (TranscodingThrottler.IsThrottleAllowed)
//   and this client reads continuously; DownloadPositionTicks (the HLS rule) is only set by HLS segment requests.
// - Subtitles: `/Videos/{id}/{mediaSourceId}/Subtitles/{index}/0/Stream.vtt` (text subtitles only; image subtitles
//   such as PGS can only be burned in by the server).
//
// Storage: `tracks` store (./db.ts), parts of <= 8 MiB, listed in `record.sidecars`; counted in the download's size;
// removed with the download (or one by one in Downloads > Details). Interrupted jobs (offline, app closed, reload) go
// back to the queue and restart from the beginning.
// Playback: ../player/sidecarSync.ts plays a sidecar in a hidden <audio> kept in sync with the muted <video>.
import { api } from '@/api/jellyfin';
import type { BaseItemDto, MediaSourceInfo, MediaStream } from '@/api/types';
import {
  audioCaps,
  audioTrackNumber,
  chooseAudioRoute,
  isLocalRoute,
  LocalExtractError,
  noteServerPerf,
  playTest,
  readServerPerf,
  runLocalExtraction,
  type AudioCaps,
  type AudioRoute,
  type RouteDecision,
} from './audioExtract';
import { audioCodecString, playingAudioIndex } from './compat';
import { dbDeleteTrack, dbDeleteTracks, dbGetTrackParts, dbPutTrackPart, dbTrackKeys } from './db';
import {
  getDownloadBlob,
  onRemoveAbortSidecars,
  setSidecarActivity,
  setSidecars,
  useDownloadStore,
  type DownloadRecord,
  type DownloadVariant,
  type SidecarInfo,
  type SidecarKind,
  type SidecarRunStats,
} from './downloads';
import { lifecycleLog } from './lifecycleLog';
import { Mp4AudioOnly } from './mp4AudioOnly';

/** The audio-only rewrite did not understand the stream: store it unchanged instead (next attempt). */
class RewriteError extends Error {}

const MiB = 1024 * 1024;
const PART_BYTES = 8 * MiB;
const MAX_ATTEMPTS = 3;
/** No byte for this long = restart the attempt (a transcode may pause briefly; the server decodes the whole video). */
const STALL_MS = 120_000;
const UI_MS = 300;

/** Transcoded sidecar audio: AAC stereo at this rate. */
export const SIDECAR_AAC_BPS = 128_000;
/** Tiny picture track Jellyfin forces on a video request (bits/s cap), counted in the estimate. */
const PICTURE_BPS = 24_000;
/** Above this the original audio is converted rather than copied (e.g. TrueHD, PCM, 5.1 at 640 kbit/s). */
const COPY_MAX_BPS = 384_000;

export const sidecarKey = (kind: SidecarKind, index: number) => `${kind === 'audio' ? 'a' : 's'}${index}`;

const lc = (s: string | undefined) => (s ?? '').trim().toLowerCase();
const channelsText = (n?: number) => (!n ? '' : n === 1 ? 'mono' : n === 2 ? 'stereo' : n === 6 ? '5.1' : n === 8 ? '7.1' : `${n} ch`);

export function streamName(s: MediaStream): string {
  if (s.DisplayTitle) return s.DisplayTitle;
  const parts = [s.Title, s.Language?.toUpperCase(), s.Codec?.toUpperCase()].filter(Boolean);
  return parts.length ? parts.join(' · ') : `Track ${s.Index}`;
}

/* ------------------------------------------------------------------ what to request from the server */

export interface AudioSidecarPlan {
  path: string;
  params: Record<string, string | number | boolean>;
  copy: boolean;
  codec: string;
  channels?: number;
  estimatedBytes: number;
  what: string;
  /** Remux: the video is copied, not decoded (the response carries the whole video). */
  remux: boolean;
}

/** Answers of `canPlayType` for an audio MIME type (fake in tests). */
export type AudioCanPlay = (mime: string) => string;
function defaultCanPlay(): AudioCanPlay {
  const a = typeof document !== 'undefined' ? document.createElement('audio') : null;
  return (m) => {
    try {
      return a ? a.canPlayType(m) : '';
    } catch {
      return '';
    }
  };
}

/**
 * Jellyfin request for one audio track of a video item as a separate file. Pure (pass `canPlay` in tests).
 * `remux`: copy the video stream instead of re-encoding a tiny picture (no video decoding on the server; the response
 * is as big as the video).
 */
export function audioSidecarPlan(itemId: string, source: MediaSourceInfo, stream: MediaStream, canPlay: AudioCanPlay = defaultCanPlay(), remux = false): AudioSidecarPlan {
  const seconds = (source.RunTimeTicks ?? 0) / 1e7;
  const codec = lc(stream.Codec);
  const cs = audioCodecString(stream);
  const mp4able = ['aac', 'mp3', 'opus', 'flac'].includes(codec);
  const playable = !!cs && mp4able && canPlay(`audio/mp4; codecs="${cs}"`) !== '';
  const srcBps = stream.BitRate ?? 0;
  const copy = playable && srcBps > 0 && srcBps <= COPY_MAX_BPS;
  const audioBps = copy ? srcBps : SIDECAR_AAC_BPS;
  const video = (source.MediaStreams ?? []).find((s) => s.Type === 'Video');
  const params: Record<string, string | number | boolean> = {
    Static: false,
    Container: 'mp4',
    // Streaming context: Jellyfin writes fragmented MP4 (safe to read while it is being produced).
    Context: 'Streaming',
    MediaSourceId: source.Id,
    AudioStreamIndex: stream.Index,
    AudioCodec: copy ? codec : 'aac',
    AllowAudioStreamCopy: copy,
    BreakOnNonKeyFrames: false,
  };
  if (remux && video?.Codec) {
    // A video request always carries a video stream: copy it (CanStreamCopyVideo: the source codec must be listed).
    params.VideoCodec = lc(video.Codec);
    params.AllowVideoStreamCopy = true;
    params.EnableAutoStreamCopy = true;
  } else {
    // A video request is the only one that honours AudioStreamIndex: keep its picture track as small as possible.
    params.VideoCodec = 'h264';
    params.AllowVideoStreamCopy = false;
    params.MaxWidth = 160;
    params.MaxHeight = 90;
    params.MaxFramerate = 1;
    params.VideoBitRate = PICTURE_BPS;
    params.EnableAutoStreamCopy = copy;
  }
  if (!copy) {
    params.AudioBitRate = SIDECAR_AAC_BPS;
    params.TranscodingMaxAudioChannels = 2;
    params.MaxAudioChannels = 2;
  }
  const estimatedBytes = seconds > 0 ? Math.round(((audioBps + (remux ? 0 : PICTURE_BPS / 3)) * seconds) / 8 * 1.02) : 0;
  const what = copy
    ? `Original ${codec.toUpperCase()} ${channelsText(stream.Channels)} copied by the server (no audio conversion).`
    : `Converted by the server to AAC stereo ${SIDECAR_AAC_BPS / 1000} kbit/s${(stream.Channels ?? 2) > 2 ? ` (downmixed from ${channelsText(stream.Channels)})` : ''}.`;
  return {
    path: `/Videos/${itemId}/stream.mp4`,
    params,
    copy,
    codec: copy ? codec : 'aac',
    channels: copy ? stream.Channels : Math.min(2, stream.Channels ?? 2),
    estimatedBytes,
    what,
    remux: remux && !!video?.Codec,
  };
}

/** Request parameters for the report: everything but credentials / session ids. */
export function describeParams(params: Record<string, string | number | boolean>): string {
  return Object.entries(params)
    .filter(([k]) => !/^(ApiKey|api_key|DeviceId|PlaySessionId)$/i.test(k))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

/** Text subtitles can be kept as WebVTT; image subtitles (PGS, VobSub, DVB) cannot. */
export function isTextSubtitle(s: MediaStream): boolean {
  const codec = lc(s.Codec);
  if (['pgssub', 'pgs', 'hdmv_pgs_subtitle', 'dvdsub', 'dvd_subtitle', 'dvbsub', 'dvb_subtitle', 'vobsub', 'xsub', 'sub'].includes(codec)) return false;
  if (s.IsTextSubtitleStream === false) return false;
  return true;
}

/* ------------------------------------------------------------------ track listing (picker, player, Details) */

export type TrackState =
  /** Audio: inside the video file and the one the browser plays. */
  | 'embedded'
  | 'done'
  | 'queued'
  | 'downloading'
  | 'error'
  /** Not kept offline (can be added while online). */
  | 'missing'
  /** Cannot be kept offline (image subtitles). */
  | 'unsupported';

export interface TrackOption {
  kind: SidecarKind;
  index: number;
  label: string;
  language?: string;
  codec?: string;
  channels?: number;
  isDefault?: boolean;
  state: TrackState;
  /** One line for the UI ("In the video file", "Available offline", "Not downloaded"...). */
  note: string;
  estimatedBytes: number;
  sidecar?: SidecarInfo;
  /** Audio: where it would come from / comes from (when capabilities are known). */
  plan?: RouteDecision;
}

/** The media source of a stored download (the original item's; a compatible copy keeps the same stream list). */
export function sourceOf(rec: Pick<DownloadRecord, 'item'>): MediaSourceInfo | undefined {
  return rec.item.MediaSources?.[0];
}

/** Audio stream played from the stored file (record value, else computed for downloads of older builds). */
export function embeddedAudioIndexOf(rec: Pick<DownloadRecord, 'item' | 'variant' | 'embeddedAudioIndex'>): number | undefined {
  return rec.embeddedAudioIndex ?? playingAudioIndex(sourceOf(rec), rec.variant);
}

const stateNote: Record<TrackState, string> = {
  embedded: 'In the video file',
  done: 'Available offline',
  queued: 'Waiting to download',
  downloading: 'Downloading',
  error: 'Download failed',
  missing: 'Not downloaded',
  unsupported: 'Image subtitles: need the server',
};

export type PlanRecord = Pick<DownloadRecord, 'variant' | 'kind' | 'status' | 'size' | 'totalBytes'>;

/** Route a not-yet-started audio track would take (the video counts as complete: tracks run after it). */
export function planAudio(rec: PlanRecord | null, source: MediaSourceInfo, stream: MediaStream, caps: AudioCaps, avoid?: AudioRoute[]): RouteDecision {
  return chooseAudioRoute({ rec, source, stream, caps, perf: readServerPerf(), avoid, assumeComplete: true });
}

/** Every audio / subtitle stream of an item with its offline state for this download (or for a planned download). */
export function trackOptions(
  item: BaseItemDto,
  opts: { variant?: DownloadVariant; embeddedAudioIndex?: number; sidecars?: SidecarInfo[]; canPlay?: AudioCanPlay; caps?: AudioCaps | null; rec?: PlanRecord | null } = {},
): { audio: TrackOption[]; subtitles: TrackOption[]; embeddedAudio: number | undefined } {
  const source = item.MediaSources?.[0];
  const streams = source?.MediaStreams ?? [];
  const embeddedAudio = opts.embeddedAudioIndex ?? playingAudioIndex(source, opts.variant);
  const byKey = new Map((opts.sidecars ?? []).map((s) => [s.key, s]));
  const seconds = (source?.RunTimeTicks ?? item.RunTimeTicks ?? 0) / 1e7;
  // A planned download (picker at download time) has no record yet: it will be the variant being chosen, complete.
  const planRec: PlanRecord | null = opts.rec ?? { variant: opts.variant ?? 'original', kind: 'video', status: 'done', size: source?.Size ?? 0, totalBytes: source?.Size };
  const audio = streams
    .filter((s) => s.Type === 'Audio')
    .map<TrackOption>((s) => {
      const sc = byKey.get(sidecarKey('audio', s.Index));
      const state: TrackState = s.Index === embeddedAudio ? 'embedded' : sc ? sc.status : 'missing';
      const plan = source && opts.caps && state !== 'embedded' ? planAudio(planRec, source, s, opts.caps, sc?.failedRoutes) : undefined;
      return {
        kind: 'audio',
        index: s.Index,
        label: streamName(s),
        language: s.Language,
        codec: s.Codec,
        channels: s.Channels,
        isDefault: s.IsDefault,
        state,
        note: stateNote[state],
        estimatedBytes: plan?.estimatedBytes || (source ? audioSidecarPlan(item.Id, source, s, opts.canPlay).estimatedBytes : 0),
        sidecar: sc,
        plan,
      };
    });
  const subtitles = streams
    .filter((s) => s.Type === 'Subtitle')
    .map<TrackOption>((s) => {
      const sc = byKey.get(sidecarKey('subtitle', s.Index));
      const state: TrackState = !isTextSubtitle(s) ? 'unsupported' : sc ? sc.status : 'missing';
      return {
        kind: 'subtitle',
        index: s.Index,
        label: streamName(s),
        language: s.Language,
        codec: s.Codec,
        isDefault: s.IsDefault,
        state,
        note: stateNote[state],
        // WebVTT of a film: ~ 60-120 KB.
        estimatedBytes: Math.max(20_000, Math.round(seconds * 12)),
        sidecar: sc,
      };
    });
  return { audio, subtitles, embeddedAudio };
}

/** New sidecar entries (status queued) for the chosen streams of an item. `caps` / `rec`: fill in the planned route. */
export function buildSidecars(
  item: BaseItemDto,
  wants: Array<{ kind: SidecarKind; index: number }>,
  canPlay?: AudioCanPlay,
  plan?: { caps: AudioCaps; rec: PlanRecord | null },
): SidecarInfo[] {
  const source = item.MediaSources?.[0];
  const streams = source?.MediaStreams ?? [];
  const now = new Date().toISOString();
  const out: SidecarInfo[] = [];
  for (const w of wants) {
    const s = streams.find((x) => x.Index === w.index && x.Type === (w.kind === 'audio' ? 'Audio' : 'Subtitle'));
    if (!s || !source) continue;
    if (w.kind === 'audio') {
      const sp = audioSidecarPlan(item.Id, source, s, canPlay);
      const rd = plan ? planAudio(plan.rec, source, s, plan.caps) : null;
      out.push({
        key: sidecarKey('audio', s.Index),
        kind: 'audio',
        streamIndex: s.Index,
        status: 'queued',
        size: 0,
        estimatedBytes: rd?.estimatedBytes || sp.estimatedBytes,
        mime: rd?.mime ?? 'audio/mp4',
        codec: rd?.codec ?? sp.codec,
        channels: rd ? rd.channels : sp.channels,
        what: rd?.reason ?? sp.what,
        route: rd?.route,
        routeReason: rd?.reason,
        label: streamName(s),
        language: s.Language,
        offsetSec: 0,
        mediaSourceId: source.Id,
        addedAt: now,
      });
    } else if (isTextSubtitle(s)) {
      out.push({
        key: sidecarKey('subtitle', s.Index),
        kind: 'subtitle',
        streamIndex: s.Index,
        status: 'queued',
        size: 0,
        mime: 'text/vtt',
        codec: 'webvtt',
        what: 'Converted to WebVTT by the server.',
        label: streamName(s),
        language: s.Language,
        mediaSourceId: source.Id,
        addedAt: now,
      });
    }
  }
  return out;
}

const PREFS_KEY = 'jellyglass.offlineTrackPrefs';
const CHOICE_KEY = 'jellyglass.offlineTrackChoice';

export interface TrackPrefs {
  /** Languages (ISO 639-2 as Jellyfin reports them) the user kept offline before, most recent first. */
  audioLangs: string[];
  subLangs: string[];
}

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}
function writeJson(key: string, v: unknown): void {
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(v));
  } catch {
    /* full / unavailable */
  }
}

export function readTrackPrefs(): TrackPrefs {
  const p = readJson<Partial<TrackPrefs>>(PREFS_KEY, {});
  return { audioLangs: Array.isArray(p.audioLangs) ? p.audioLangs.filter((x) => typeof x === 'string') : [], subLangs: Array.isArray(p.subLangs) ? p.subLangs.filter((x) => typeof x === 'string') : [] };
}

/** Remember the languages the user chose to keep offline (pre-selects them next time). */
export function rememberTrackPrefs(audioLangs: string[], subLangs: string[]): void {
  const prev = readTrackPrefs();
  const merge = (now: string[], old: string[]) => [...new Set([...now.map(lc).filter(Boolean), ...old])].slice(0, 4);
  writeJson(PREFS_KEY, { audioLangs: merge(audioLangs, prev.audioLangs), subLangs: merge(subLangs, prev.subLangs) });
}

/** Default ticks of the download-time picker: tracks in a preferred language (other than the embedded one). */
export function preselect(options: TrackOption[], prefLangs: string[]): Set<number> {
  const prefs = new Set(prefLangs.map(lc).filter(Boolean));
  const out = new Set<number>();
  for (const o of options) if (o.state === 'missing' && o.language && prefs.has(lc(o.language))) out.add(o.index);
  return out;
}

/** The track the user last picked for an item while playing the download (null = none remembered). */
export function rememberedChoice(itemId: string): { audio?: number; sub?: number } {
  const all = readJson<Record<string, { audio?: number; sub?: number; at?: number }>>(CHOICE_KEY, {});
  const c = all[itemId];
  return c ? { audio: typeof c.audio === 'number' ? c.audio : undefined, sub: typeof c.sub === 'number' ? c.sub : undefined } : {};
}

export function rememberChoice(itemId: string, patch: { audio?: number; sub?: number }): void {
  const all = readJson<Record<string, { audio?: number; sub?: number; at?: number }>>(CHOICE_KEY, {});
  all[itemId] = { ...all[itemId], ...patch, at: Date.now() };
  // Keep the newest 200 items.
  const keep = Object.entries(all)
    .sort((a, b) => (b[1].at ?? 0) - (a[1].at ?? 0))
    .slice(0, 200);
  writeJson(CHOICE_KEY, Object.fromEntries(keep));
}

/* ------------------------------------------------------------------ opening a stored sidecar */

export type OpenSidecarResult = { ok: true; blob: Blob; sidecar: SidecarInfo } | { ok: false; reason: string };

/** The stored sidecar as ONE Blob of its disk-backed parts (no copy), checked against the recorded size. */
export async function openSidecar(itemId: string, key: string): Promise<OpenSidecarResult> {
  const rec = useDownloadStore.getState().records[itemId];
  const sc = rec?.sidecars?.find((s) => s.key === key);
  if (!rec || !sc) return { ok: false, reason: 'This track is not downloaded on this device.' };
  if (sc.status !== 'done') return { ok: false, reason: sc.status === 'error' ? `The download of this track failed${sc.error ? `: ${sc.error}` : ''}.` : 'This track is still downloading.' };
  try {
    const parts = await dbGetTrackParts(itemId, key);
    const bytes = parts.reduce((n, b) => n + b.size, 0);
    if (!parts.length || bytes !== sc.size || (sc.parts !== undefined && parts.length !== sc.parts)) {
      const mb = (n: number) => `${(n / MiB).toFixed(1)} MB`;
      return { ok: false, reason: `The stored track is incomplete (${mb(bytes)} of ${mb(sc.size)}). The browser may have cleared it: delete it in Downloads > Details and add it again.` };
    }
    return { ok: true, blob: new Blob(parts, { type: sc.mime }), sidecar: sc };
  } catch (err) {
    return { ok: false, reason: `Could not open the stored track: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/* ------------------------------------------------------------------ queue + runner (two lanes) */

type Lane = 'local' | 'server';

interface Running {
  itemId: string;
  key: string;
  lane: Lane;
  ctrl: AbortController;
  /** Why it was aborted: back to the queue ('pause' / 'hold') or gone ('remove'). */
  why: 'pause' | 'hold' | 'remove' | null;
  progress: number;
}
const running: Record<Lane, Running | null> = { local: null, server: null };
let started = false;
let caps: AudioCaps | null = null;

const runningOf = (itemId: string, key: string) => (['local', 'server'] as const).map((l) => running[l]).find((r) => r && r.itemId === itemId && r.key === key) ?? null;

function reportActivity(): void {
  const rs = [running.local, running.server].filter((r): r is Running => !!r);
  setSidecarActivity(rs.length, rs.reduce((n, r) => n + r.progress, 0));
}

/** Ask for sidecars of a download (new or completed). Existing entries for the same tracks are re-queued if they failed. */
export async function addSidecars(itemId: string, items: SidecarInfo[]): Promise<void> {
  init();
  await setSidecars(itemId, (prev) => {
    const out = [...prev];
    for (const s of items) {
      const i = out.findIndex((x) => x.key === s.key);
      if (i < 0) out.push(s);
      else if (out[i]!.status === 'error') out[i] = { ...s, attempts: 0 };
    }
    return out;
  });
  pump();
}

/** Retry a failed sidecar (every route is allowed again). */
export async function retrySidecar(itemId: string, key: string): Promise<void> {
  await setSidecars(itemId, (prev) =>
    prev.map((s) => (s.key === key ? { ...s, status: 'queued', error: undefined, attempts: 0, size: 0, progress: 0, failedRoutes: undefined, fallbackNote: undefined, held: false } : s)),
  );
  pump();
}

/** Pause (hold) or resume a queued / running sidecar. A paused one restarts from the beginning when resumed. */
export async function holdSidecar(itemId: string, key: string, hold: boolean): Promise<void> {
  const r = runningOf(itemId, key);
  if (hold && r) {
    r.why = 'hold';
    r.ctrl.abort();
  }
  await setSidecars(itemId, (prev) => prev.map((s) => (s.key === key ? { ...s, held: hold, ...(hold && s.status === 'downloading' ? { status: 'queued' as const, size: 0, progress: 0, live: undefined } : {}) } : s)));
  pump();
}

/** Delete one sidecar (user action in Downloads > Details) - stops it if it is running. */
export async function removeSidecar(itemId: string, key: string): Promise<void> {
  const r = runningOf(itemId, key);
  if (r) {
    r.why = 'remove';
    r.ctrl.abort();
  }
  await setSidecars(itemId, (prev) => prev.filter((s) => s.key !== key));
  await dbDeleteTrack(itemId, key).catch(() => undefined);
  void useDownloadStore.getState().refreshStorage();
}

/** Route of a queued sidecar right now (null = cannot tell yet). */
function decide(rec: DownloadRecord, sc: SidecarInfo): RouteDecision | null {
  if (sc.kind !== 'audio' || !caps) return null;
  const source = rec.item.MediaSources?.find((s) => s.Id === sc.mediaSourceId) ?? rec.item.MediaSources?.[0];
  const stream = source?.MediaStreams?.find((s) => s.Index === sc.streamIndex && s.Type === 'Audio');
  if (!source || !stream) return null;
  return chooseAudioRoute({ rec, source, stream, caps, perf: readServerPerf(), avoid: sc.failedRoutes });
}

const laneOf = (d: RouteDecision | null): Lane => (d && isLocalRoute(d.route) ? 'local' : 'server');

function nextQueued(lane: Lane): { rec: DownloadRecord; sc: SidecarInfo; decision: RouteDecision | null } | null {
  const recs = Object.values(useDownloadStore.getState().records)
    .filter((r) => r.status === 'done' && r.sidecars?.some((s) => s.status === 'queued' && !s.held))
    .sort((a, b) => a.downloadedAt.localeCompare(b.downloadedAt));
  for (const rec of recs) {
    const queued = rec.sidecars!.filter((s) => s.status === 'queued' && !s.held).sort((a, b) => a.addedAt.localeCompare(b.addedAt));
    for (const sc of queued) {
      if (runningOf(rec.itemId, sc.key)) continue;
      const decision = decide(rec, sc);
      if (laneOf(sc.kind === 'audio' ? decision : null) === lane) return { rec, sc, decision };
    }
  }
  return null;
}

/** Start the next queued sidecar of each lane: one local extraction (works offline) and one server request (online). */
export function pump(): void {
  if (!caps) {
    void audioCaps().then((c) => {
      caps = c;
      pump();
    });
    return;
  }
  for (const lane of ['local', 'server'] as const) {
    if (running[lane]) continue;
    if (lane === 'server' && ((typeof navigator !== 'undefined' && navigator.onLine === false) || !api.isAuthenticated)) continue;
    const next = nextQueued(lane);
    if (!next) continue;
    const r: Running = { itemId: next.rec.itemId, key: next.sc.key, lane, ctrl: new AbortController(), why: null, progress: 0 };
    running[lane] = r;
    reportActivity();
    const job = lane === 'local' && next.decision ? runLocal(next.rec, next.sc, next.decision, r) : runServer(next.rec, next.sc, next.decision, r);
    void job
      .catch((err) => lifecycleLog(`sidecar ${r.itemId.slice(0, 8)} ${r.key}: runner error ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => {
        if (running[lane] === r) running[lane] = null;
        reportActivity();
        setTimeout(pump, 0);
      });
  }
}

const patchOne = (itemId: string, key: string, patch: Partial<SidecarInfo>, persist = true) =>
  setSidecars(itemId, (prev) => prev.map((s) => (s.key === key ? { ...s, ...patch } : s)), persist);

function abortError(): DOMException {
  return new DOMException('Aborted', 'AbortError');
}

/** Duration of a stored audio file as the browser reads it (completeness check). */
function probeDuration(blob: Blob): Promise<number> {
  return new Promise((resolve) => {
    const a = document.createElement('audio');
    a.preload = 'metadata';
    a.muted = true;
    const url = URL.createObjectURL(blob);
    const done = (d: number) => {
      clearTimeout(t);
      a.removeAttribute('src');
      try {
        a.load();
      } catch {
        /* ignore */
      }
      URL.revokeObjectURL(url);
      resolve(d);
    };
    const t = setTimeout(() => done(Number.NaN), 15000);
    a.onloadedmetadata = () => done(a.duration);
    a.onerror = () => done(Number.NaN);
    a.src = url;
  });
}

const fmtMin = (sec: number) => (sec >= 3600 ? `${Math.floor(sec / 3600)} h ${Math.round((sec % 3600) / 60)} min` : sec >= 60 ? `${Math.round(sec / 60)} min` : `${Math.max(1, Math.round(sec))} s`);

/** Mark a route as failed for a track and put it back in the queue (the next pick takes the next route). */
async function fallBack(itemId: string, sc: SidecarInfo, route: AudioRoute, why: string): Promise<void> {
  const failed = [...new Set([...(sc.failedRoutes ?? []), route])];
  lifecycleLog(`sidecar ${itemId.slice(0, 8)} ${sc.key}: ${route} failed (${why}); trying another route`);
  await dbDeleteTrack(itemId, sc.key).catch(() => undefined);
  await patchOne(itemId, sc.key, { status: 'queued', size: 0, progress: 0, failedRoutes: failed, fallbackNote: `${route === 'local-copy' ? 'Copy from the download' : route === 'local-convert' ? 'Conversion on this device' : route === 'server-remux' ? 'Server copy' : 'Server conversion'} failed: ${why}`, live: undefined, route: undefined });
}

/* ---------------------------------------------------- local route */

async function runLocal(rec: DownloadRecord, sc: SidecarInfo, decision: RouteDecision, r: Running): Promise<void> {
  const { itemId, key } = r;
  const route = decision.route;
  const source = rec.item.MediaSources?.find((s) => s.Id === sc.mediaSourceId) ?? rec.item.MediaSources?.[0];
  const stream = source?.MediaStreams?.find((s) => s.Index === sc.streamIndex && s.Type === 'Audio');
  if (!source || !stream) {
    await patchOne(itemId, key, { status: 'error', error: 'This track is not in the item any more.' });
    return;
  }
  const opened = await getDownloadBlob(itemId);
  if (!opened.ok) {
    await fallBack(itemId, sc, route, opened.reason);
    return;
  }
  const blob = opened.blob;
  await dbDeleteTrack(itemId, key).catch(() => undefined);
  const startedAt = Date.now();
  const live: SidecarRunStats = {
    route,
    startedAt,
    elapsedMs: 0,
    bytesIn: 0,
    bytesOut: 0,
    mediaSec: 0,
    durationSec: (source.RunTimeTicks ?? 0) / 1e7,
    rtx: 0,
    bps: 0,
    etaSec: decision.etaSec,
    request: `stored file ${(blob.size / 1e6).toFixed(0)} MB in ${opened.parts ?? 1} part(s) (${rec.storage === 'idb' ? 'IndexedDB segments' : 'Cache API'}), audio track ${audioTrackNumber(source, stream)} of the file, ${route === 'local-copy' ? 'packets copied' : 'decoded + re-encoded to stereo'}`,
  };
  if (!(await patchOne(itemId, key, { status: 'downloading', size: 0, progress: 0, error: undefined, route, routeReason: decision.reason, what: decision.reason, live }))) return;
  lifecycleLog(`sidecar ${itemId.slice(0, 8)} ${key}: ${route} from ${(blob.size / 1e6).toFixed(0)} MB`);
  const sizes: number[] = [];
  let lastUi = 0;
  try {
    const res = await runLocalExtraction({
      blob,
      trackNumber: audioTrackNumber(source, stream),
      expectCodec: stream.Codec,
      expectChannels: stream.Channels,
      mode: route === 'local-convert' ? 'convert' : 'copy',
      signal: r.ctrl.signal,
      putPart: async (i, b) => {
        await dbPutTrackPart(itemId, key, i, b);
        sizes[i] = b.size;
      },
      patch: async (position, data) => {
        // Rare (container headers rewritten at the end): read the stored part, patch it, store it again.
        let off = 0;
        for (let i = 0; i < sizes.length; i++) {
          const sz = sizes[i] ?? 0;
          if (position >= off && position + data.byteLength <= off + sz) {
            const parts = await dbGetTrackParts(itemId, key);
            const buf = new Uint8Array(await parts[i]!.arrayBuffer());
            buf.set(data, position - off);
            await dbPutTrackPart(itemId, key, i, new Blob([buf]));
            return;
          }
          off += sz;
        }
        throw new Error(`patch outside the stored parts at ${position}`);
      },
      onProgress: (p) => {
        const now = Date.now();
        if (now - lastUi < UI_MS) return;
        lastUi = now;
        const el = Math.max(1, p.elapsedMs) / 1000;
        const rtx = p.processedSec / el;
        r.progress = p.durationSec > 0 ? Math.min(0.99, p.processedSec / p.durationSec) : 0;
        void patchOne(
          itemId,
          key,
          {
            size: p.bytesOut,
            progress: r.progress,
            live: { ...live, elapsedMs: p.elapsedMs, bytesIn: p.bytesIn, bytesOut: p.bytesOut, mediaSec: p.processedSec, durationSec: p.durationSec, rtx, bps: p.bytesIn / el, etaSec: rtx > 0 ? (p.durationSec - p.processedSec) / rtx : 0 },
          },
          false,
        );
        reportActivity();
      },
    });
    // Completeness + playability: the browser must open it, at the expected length, and actually decode it.
    const parts = await dbGetTrackParts(itemId, key);
    const stored = new Blob(parts, { type: res.mime });
    if (stored.size !== res.bytes) throw new LocalExtractError(`stored ${stored.size} of ${res.bytes} bytes`, 'failed');
    const d = await probeDuration(stored);
    const want = res.durationSec - res.trimStart;
    if (!Number.isFinite(d) || d <= 0) throw new LocalExtractError('the browser cannot open the extracted audio', 'unsupported');
    if (want > 0 && d < want - Math.max(3, want * 0.02)) throw new LocalExtractError(`incomplete audio: ${Math.round(d)} s of ${Math.round(want)} s`, 'failed');
    const pt = await playTest(stored, Math.min(60, d / 2));
    if (!pt.ok) throw new LocalExtractError(`the extracted ${res.codec.toUpperCase()}${res.channels > 2 ? ` ${res.channels} ch` : ''} does not play here (${pt.detail})`, 'unsupported');
    const elapsedMs = Date.now() - startedAt;
    const run: SidecarRunStats = {
      ...live,
      elapsedMs,
      bytesIn: res.fileBytes,
      bytesOut: res.bytes,
      mediaSec: d,
      durationSec: res.durationSec,
      rtx: d / (elapsedMs / 1000),
      bps: res.fileBytes / (elapsedMs / 1000),
      etaSec: 0,
      peakHeld: res.peakHeld,
      finishedAt: Date.now(),
      ok: true,
      note: `track starts at ${res.firstTs.toFixed(3)} s${res.videoFirstTs !== null ? `, video at ${res.videoFirstTs.toFixed(3)} s` : ''}; offset ${res.offsetSec.toFixed(3)} s`,
    };
    const alive = await patchOne(itemId, key, {
      status: 'done',
      size: res.bytes,
      parts: res.parts,
      progress: 1,
      durationSec: d,
      error: undefined,
      attempts: 0,
      mime: res.mime,
      codec: res.codec,
      channels: res.channels,
      offsetSec: res.offsetSec,
      audioOnly: true,
      route,
      what: route === 'local-copy' ? `Copied from the downloaded file (original ${res.codec.toUpperCase()} ${channelsText(res.channels)}, no conversion).` : `Converted on this device to ${res.codec.toUpperCase()} stereo from the downloaded file.`,
      live: undefined,
      run,
    });
    if (!alive) await dbDeleteTrack(itemId, key).catch(() => undefined);
    lifecycleLog(`sidecar ${itemId.slice(0, 8)} ${key}: ${route} done ${res.bytes} B in ${(elapsedMs / 1000).toFixed(1)} s (${((res.fileBytes / 1e6) / (elapsedMs / 1000)).toFixed(0)} MB/s file read), offset ${res.offsetSec.toFixed(3)} s`);
    void useDownloadStore.getState().refreshStorage();
  } catch (err) {
    const why = r.why;
    if (why === 'remove') {
      await dbDeleteTrack(itemId, key).catch(() => undefined);
      return;
    }
    if (why === 'pause' || why === 'hold' || (err instanceof LocalExtractError && err.code === 'aborted')) {
      await dbDeleteTrack(itemId, key).catch(() => undefined);
      await patchOne(itemId, key, { status: 'queued', size: 0, progress: 0, live: undefined });
      return;
    }
    await fallBack(itemId, sc, route, err instanceof Error ? err.message : String(err));
  }
}

/* ---------------------------------------------------- server route */

/** Stream a response body into parts of the `tracks` store (through `rewrite` when given). Returns [stored bytes, parts]. */
async function storeBody(
  itemId: string,
  key: string,
  res: Response,
  signal: AbortSignal,
  onBytes: (n: number, stored: number) => void,
  rewrite?: Mp4AudioOnly,
): Promise<[number, number]> {
  const reader = res.body?.getReader();
  if (!reader) {
    let blob = await res.blob();
    onBytes(blob.size, 0);
    if (rewrite) {
      let outs: Uint8Array[];
      try {
        outs = [...rewrite.push(new Uint8Array(await blob.arrayBuffer())), ...rewrite.end()];
      } catch (e) {
        throw new RewriteError(e instanceof Error ? e.message : String(e));
      }
      blob = new Blob(outs as BlobPart[]);
    }
    await dbPutTrackPart(itemId, key, 0, blob);
    return [blob.size, 1];
  }
  let chunks: Uint8Array[] = [];
  let held = 0;
  let total = 0;
  let part = 0;
  const flush = async () => {
    if (!held) return;
    const blob = new Blob(chunks as BlobPart[]);
    chunks = [];
    held = 0;
    await dbPutTrackPart(itemId, key, part++, blob);
  };
  try {
    for (;;) {
      if (signal.aborted) throw abortError();
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      let outs: Uint8Array[];
      try {
        outs = rewrite ? rewrite.push(value) : [value];
      } catch (e) {
        throw new RewriteError(e instanceof Error ? e.message : String(e));
      }
      for (const o of outs) {
        chunks.push(o);
        held += o.byteLength;
        total += o.byteLength;
      }
      onBytes(value.byteLength, total);
      if (held >= PART_BYTES) await flush();
    }
    if (rewrite) {
      let outs: Uint8Array[];
      try {
        outs = rewrite.end();
      } catch (e) {
        throw new RewriteError(e instanceof Error ? e.message : String(e));
      }
      for (const o of outs) {
        chunks.push(o);
        held += o.byteLength;
        total += o.byteLength;
      }
    }
    await flush();
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
  return [total, part];
}

async function runServer(rec: DownloadRecord, sc: SidecarInfo, decision: RouteDecision | null, r: Running): Promise<void> {
  const { itemId, key } = r;
  const source = rec.item.MediaSources?.find((s) => s.Id === sc.mediaSourceId) ?? rec.item.MediaSources?.[0];
  const stream = source?.MediaStreams?.find((s) => s.Index === sc.streamIndex);
  if (!source || !stream) {
    await patchOne(itemId, key, { status: 'error', error: 'This track is not in the item any more.' });
    return;
  }
  const route: AudioRoute | 'subtitle' = sc.kind === 'audio' ? (decision?.route === 'server-remux' ? 'server-remux' : 'server-transcode') : 'subtitle';
  const runtime = (source.RunTimeTicks ?? rec.item.RunTimeTicks ?? 0) / 1e7;
  let attempts = sc.attempts ?? 0;
  /** After the audio-only rewrite failed once: keep the server's file as it is. */
  let raw = false;
  while (attempts < MAX_ATTEMPTS) {
    attempts++;
    await dbDeleteTrack(itemId, key).catch(() => undefined); // a transcode is not byte-identical between runs: start clean
    const playSessionId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
    let url: string;
    let estimated = sc.estimatedBytes ?? 0;
    let request = '';
    let plan: AudioSidecarPlan | null = null;
    if (sc.kind === 'audio') {
      plan = audioSidecarPlan(itemId, source, stream, undefined, route === 'server-remux');
      estimated = plan.estimatedBytes || estimated;
      request = `${plan.path}?${describeParams(plan.params)}`;
      url = api.url(plan.path, { ...plan.params, DeviceId: api.deviceId, PlaySessionId: playSessionId, ...api.tokenQuery() });
    } else {
      url = api.subtitleUrl(itemId, source.Id, stream.Index, 'vtt');
      request = `/Videos/${itemId}/${source.Id}/Subtitles/${stream.Index}/0/Stream.vtt`;
    }
    const startedAt = Date.now();
    const live: SidecarRunStats = { route, startedAt, elapsedMs: 0, bytesIn: 0, bytesOut: 0, mediaSec: 0, durationSec: runtime, rtx: 0, bps: 0, etaSec: decision?.etaSec ?? 0, request };
    if (
      !(await patchOne(itemId, key, {
        status: 'downloading',
        size: 0,
        progress: 0,
        error: undefined,
        attempts,
        ...(sc.kind === 'audio' ? { route: route as AudioRoute, routeReason: decision?.reason, what: decision?.reason ?? plan?.what, estimatedBytes: estimated || undefined } : {}),
        live,
      }))
    )
      return;
    let received = 0;
    let lastByte = Date.now();
    let lastUi = 0;
    const watchdog = setInterval(() => {
      if (Date.now() - lastByte > STALL_MS) r.ctrl.abort(new Error('No data from the server for 2 minutes'));
    }, 5000);
    const rewrite = sc.kind === 'audio' && !raw ? new Mp4AudioOnly() : undefined;
    const liveNow = (stored: number): SidecarRunStats => {
      const el = Math.max(1, Date.now() - startedAt) / 1000;
      const mediaSec = rewrite?.info.mediaSec ?? 0;
      const rtx = mediaSec / el;
      return { ...live, elapsedMs: Date.now() - startedAt, bytesIn: received, bytesOut: stored, mediaSec, rtx, bps: received / el, etaSec: rtx > 0 && runtime > 0 ? Math.max(0, runtime - mediaSec) / rtx : 0 };
    };
    try {
      lifecycleLog(`sidecar ${itemId.slice(0, 8)} ${key}: ${route} attempt ${attempts}`);
      const res = await fetch(url, { cache: 'no-store', signal: r.ctrl.signal });
      if (!res.ok) {
        void res.body?.cancel().catch(() => undefined);
        throw new Error(
          res.status === 401 || res.status === 403
            ? `The server refused (${res.status}). In Jellyfin, the user needs "Allow audio playback that requires transcoding".`
            : `Server returned ${res.status}`,
        );
      }
      const ct = res.headers.get('content-type') ?? '';
      if (sc.kind === 'audio' && /json|html|text\//i.test(ct)) throw new Error('The server did not return audio');
      const [bytes, parts] = await storeBody(
        itemId,
        key,
        res,
        r.ctrl.signal,
        (n, stored) => {
          received += n;
          lastByte = Date.now();
          const now = Date.now();
          if (now - lastUi > UI_MS) {
            lastUi = now;
            const l = liveNow(stored);
            // Progress from the media time received (exact) when known, else from the expected size.
            const expectIn = route === 'server-remux' ? (source.Size ?? 0) : estimated;
            r.progress = runtime > 0 && l.mediaSec > 0 ? Math.min(0.99, l.mediaSec / runtime) : expectIn > 0 ? Math.min(0.99, received / expectIn) : 0;
            void patchOne(itemId, key, { size: stored, progress: r.progress, live: l }, false);
            reportActivity();
          }
        },
        rewrite,
      );
      if (rewrite) lifecycleLog(`sidecar ${itemId.slice(0, 8)} ${key}: ${rewrite.info.mode}, ${rewrite.info.fragments} fragments, ${received} B in -> ${bytes} B stored`);
      if (!bytes) throw new Error('The server sent an empty file');
      // Completeness: the audio must be as long as the film (a cut-off transcode is shorter).
      let durationSec: number | undefined;
      if (sc.kind === 'audio') {
        const parts2 = await dbGetTrackParts(itemId, key);
        const d = await probeDuration(new Blob(parts2, { type: sc.mime }));
        if (!Number.isFinite(d) || d <= 0) throw new Error('The stored audio cannot be opened by this browser');
        if (runtime > 0 && d < runtime - Math.max(3, runtime * 0.02)) throw new Error(`Incomplete audio: ${Math.round(d)} s of ${Math.round(runtime)} s`);
        durationSec = d;
      } else {
        const head = await (await dbGetTrackParts(itemId, key))[0]?.slice(0, 16).text();
        if (!head || !head.replace(/^﻿/, '').startsWith('WEBVTT')) throw new Error('The server did not return WebVTT subtitles');
      }
      const fin = liveNow(bytes);
      const run: SidecarRunStats = { ...fin, mediaSec: durationSec ?? fin.mediaSec, rtx: durationSec ? durationSec / (fin.elapsedMs / 1000) : fin.rtx, etaSec: 0, finishedAt: Date.now(), ok: true };
      // Remember the server's measured speed (route choice + honest ETAs) - only from runs long enough to mean something.
      if (sc.kind === 'audio' && fin.elapsedMs > 30_000) {
        if (route === 'server-remux') noteServerPerf({ remuxBps: run.bps });
        else noteServerPerf({ transcodeRtx: run.rtx });
      }
      const alive = await patchOne(itemId, key, {
        status: 'done',
        size: bytes,
        parts,
        progress: 1,
        durationSec,
        error: undefined,
        attempts: 0,
        estimatedBytes: estimated || undefined,
        audioOnly: rewrite ? rewrite.info.mode === 'audio-only' : undefined,
        ...(sc.kind === 'audio' && plan ? { codec: plan.codec, channels: plan.channels, mime: 'audio/mp4', what: plan.what } : {}),
        live: undefined,
        run,
      });
      if (!alive) await dbDeleteTrack(itemId, key).catch(() => undefined);
      lifecycleLog(`sidecar ${itemId.slice(0, 8)} ${key}: done ${bytes} B${durationSec ? `, ${durationSec.toFixed(1)} s` : ''} in ${fmtMin(fin.elapsedMs / 1000)}${run.rtx ? ` (${run.rtx.toFixed(1)}x real time)` : ''}`);
      void useDownloadStore.getState().refreshStorage();
      return;
    } catch (err) {
      const aborted = r.ctrl.signal.aborted;
      const why = r.why;
      // Free the server at once (a progressive job would otherwise run on for ~10 s after the connection closes).
      if (sc.kind === 'audio' && api.isAuthenticated) void api.stopEncoding(playSessionId).catch(() => undefined);
      if (why === 'remove') {
        await dbDeleteTrack(itemId, key).catch(() => undefined);
        return;
      }
      if (why === 'pause' || why === 'hold' || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
        // Offline / app going away / paused by the user: not a failure. Back to the queue; restarts from the beginning.
        await dbDeleteTrack(itemId, key).catch(() => undefined);
        await patchOne(itemId, key, { status: 'queued', size: 0, progress: 0, attempts: attempts - 1, live: undefined });
        return;
      }
      if (err instanceof RewriteError && !raw) {
        // Not a failure of the download: store the server's file unchanged (with its picture track) instead.
        lifecycleLog(`sidecar ${itemId.slice(0, 8)} ${key}: audio-only rewrite failed (${err.message}), storing the stream unchanged`);
        if (route === 'server-remux') {
          // Unchanged would mean storing the whole video: use the transcode route instead.
          clearInterval(watchdog);
          await fallBack(itemId, sc, 'server-remux', `the response could not be reduced to audio (${err.message})`);
          return;
        }
        raw = true;
        attempts--;
        try {
          r.ctrl.abort();
        } catch {
          /* ignore */
        }
        r.ctrl = new AbortController();
        continue;
      }
      const reason = aborted ? (r.ctrl.signal.reason instanceof Error ? r.ctrl.signal.reason.message : 'Stopped') : err instanceof Error ? err.message : String(err);
      lifecycleLog(`sidecar ${itemId.slice(0, 8)} ${key}: attempt ${attempts} failed: ${reason}`);
      if (aborted) r.ctrl = new AbortController(); // watchdog restart: fresh controller for the next attempt
      if (route === 'server-remux' && /^Server returned (4|5)\d\d/.test(reason)) {
        clearInterval(watchdog);
        await fallBack(itemId, sc, 'server-remux', reason);
        return;
      }
      if (attempts >= MAX_ATTEMPTS) {
        await dbDeleteTrack(itemId, key).catch(() => undefined);
        await patchOne(itemId, key, { status: 'error', error: reason, size: 0, progress: 0, attempts, live: undefined, run: { ...liveNow(0), finishedAt: Date.now(), ok: false, note: reason } });
        return;
      }
      await new Promise((res) => setTimeout(res, 1500 * attempts));
    } finally {
      clearInterval(watchdog);
    }
  }
}

/** Remove stored parts nobody refers to and re-queue sidecars interrupted by an app kill / reload. */
async function sweep(): Promise<void> {
  const recs = useDownloadStore.getState().records;
  for (const rec of Object.values(recs)) {
    if (rec.sidecars?.some((s) => s.status === 'downloading')) {
      await setSidecars(rec.itemId, (prev) => prev.map((s) => (s.status === 'downloading' ? { ...s, status: 'queued', size: 0, progress: 0, live: undefined } : s)));
    }
  }
  try {
    const seen = new Set<string>();
    for (const [itemId, key] of await dbTrackKeys()) {
      const id = `${itemId}\u0000${key}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const rec = useDownloadStore.getState().records[itemId];
      if (!rec) {
        await dbDeleteTracks(itemId).catch(() => undefined);
        continue;
      }
      const sc = rec.sidecars?.find((s) => s.key === key);
      if (!sc || (sc.status !== 'done' && !runningOf(itemId, key))) await dbDeleteTrack(itemId, key).catch(() => undefined);
    }
  } catch {
    /* tracks store unavailable */
  }
}

/** Live state of the sidecar runner (Diagnostics report). */
export function sidecarRunnerState(): { local: string | null; server: string | null; caps: AudioCaps | null } {
  const f = (r: Running | null) => (r ? `${r.itemId.slice(0, 8)} ${r.key} ${Math.round(r.progress * 100)}%` : null);
  return { local: f(running.local), server: f(running.server), caps };
}

/** Start the runner once: after the downloads are read, on network return, when a download completes. */
export function init(): void {
  if (started || typeof window === 'undefined') return;
  started = true;
  onRemoveAbortSidecars((itemId) => {
    for (const lane of ['local', 'server'] as const) {
      const r = running[lane];
      if (r && r.itemId === itemId) {
        r.why = 'remove';
        r.ctrl.abort();
      }
    }
  });
  void useDownloadStore
    .getState()
    .hydrate()
    .then(() => sweep())
    .then(() => pump());
  window.addEventListener('online', () => pump());
  window.addEventListener('offline', () => {
    // Only the server lane needs the network; a local extraction keeps going.
    const r = running.server;
    if (r) {
      r.why = 'pause';
      r.ctrl.abort();
    }
  });
  // A download finishing (or a record changing) may make queued sidecars runnable.
  useDownloadStore.subscribe((s, prev) => {
    if (s.records !== prev.records && (!running.local || !running.server)) setTimeout(pump, 0);
  });
}

if (typeof window !== 'undefined') init();
