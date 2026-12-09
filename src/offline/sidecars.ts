// OWNER: music/offline agent.
// SIDECAR tracks of a downloaded video: extra audio tracks and text subtitles kept as separate small files next to the
// unchanged video file, so they can be used offline.
//
// Why: a downloaded film is played by a plain <video src> from local storage. Chrome plays exactly ONE embedded audio
// track (the first supported one, see compat.playingAudioIndex) and has no API to choose another:
// `HTMLMediaElement.audioTracks` exists only behind the experimental AudioVideoTracks flag (Blink
// runtime_enabled_features.json5, status "experimental"; Android Chrome included). Embedded subtitle streams of an MKV/MP4
// are not exposed as text tracks either. Online the server solves both (new stream with another AudioStreamIndex,
// subtitles as WebVTT). Offline we keep what the server would have sent:
//
// - Audio: `/Videos/{id}/stream.mp4?Static=false&AudioStreamIndex=N&...` - an audio-only-ish progressive transcode.
//   Jellyfin IGNORES AudioStreamIndex on audio requests (`/Audio/{id}/stream`: EncodingHelper sets the audio stream with
//   GetMediaStream(streams, null, Audio)), so a VIDEO request is required; its picture track is made tiny (160x90,
//   1 frame/s, 24 kbit/s cap) and the <audio> element ignores it. The audio is the original codec when this browser
//   can play it from MP4 and it is small enough, else AAC stereo 128 kbit/s (5.1 / 7.1 are downmixed by Jellyfin).
//   `Context=Streaming` makes Jellyfin write fragmented MP4 (`-movflags frag_keyframe+empty_moov+delay_moov`), which
//   streams safely while it is being produced. While it downloads, ./mp4AudioOnly.ts drops the picture track (Chrome's
//   <audio> decodes it too and failed on it after seeks); a stream it does not understand is stored unchanged. A transcode has no Content-Length and no Range: ONE connection,
//   progress from the estimated size, a failed attempt restarts from the beginning (max 3 attempts).
// - Subtitles: `/Videos/{id}/{mediaSourceId}/Subtitles/{index}/0/Stream.vtt` (text subtitles only; image subtitles
//   such as PGS can only be burned in by the server).
//
// Storage: `tracks` store (./db.ts), parts of <= 8 MiB, listed in `record.sidecars`; counted in the download's size;
// removed with the download (or one by one in Downloads > Details). Downloads run one at a time, after the video file
// is complete, only while online; interrupted ones (offline, app closed) go back to the queue.
// Playback: ../player/sidecarSync.ts plays a sidecar in a hidden <audio> kept in sync with the muted <video>.
import { api } from '@/api/jellyfin';
import type { BaseItemDto, MediaSourceInfo, MediaStream } from '@/api/types';
import { audioCodecString, playingAudioIndex } from './compat';
import { dbDeleteTrack, dbDeleteTracks, dbGetTrackParts, dbPutTrackPart, dbTrackKeys } from './db';
import {
  onRemoveAbortSidecars,
  setSidecars,
  useDownloadStore,
  type DownloadRecord,
  type DownloadVariant,
  type SidecarInfo,
  type SidecarKind,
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

/* ------------------------------------------------------------------ what to request */

export interface AudioSidecarPlan {
  path: string;
  params: Record<string, string | number | boolean>;
  copy: boolean;
  codec: string;
  channels?: number;
  estimatedBytes: number;
  what: string;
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

/** Jellyfin request for one audio track of a video item as a small separate file. Pure (pass `canPlay` in tests). */
export function audioSidecarPlan(itemId: string, source: MediaSourceInfo, stream: MediaStream, canPlay: AudioCanPlay = defaultCanPlay()): AudioSidecarPlan {
  const seconds = (source.RunTimeTicks ?? 0) / 1e7;
  const codec = lc(stream.Codec);
  const cs = audioCodecString(stream);
  const mp4able = ['aac', 'mp3', 'opus', 'flac'].includes(codec);
  const playable = !!cs && mp4able && canPlay(`audio/mp4; codecs="${cs}"`) !== '';
  const srcBps = stream.BitRate ?? 0;
  const copy = playable && srcBps > 0 && srcBps <= COPY_MAX_BPS;
  const audioBps = copy ? srcBps : SIDECAR_AAC_BPS;
  const params: Record<string, string | number | boolean> = {
    Static: false,
    Container: 'mp4',
    // Streaming context: Jellyfin writes fragmented MP4 (safe to read while it is being produced).
    Context: 'Streaming',
    MediaSourceId: source.Id,
    AudioStreamIndex: stream.Index,
    // A video request is the only one that honours AudioStreamIndex: keep its picture track as small as possible.
    VideoCodec: 'h264',
    AllowVideoStreamCopy: false,
    MaxWidth: 160,
    MaxHeight: 90,
    MaxFramerate: 1,
    VideoBitRate: PICTURE_BPS,
    AudioCodec: copy ? codec : 'aac',
    AllowAudioStreamCopy: copy,
    EnableAutoStreamCopy: copy,
    BreakOnNonKeyFrames: false,
  };
  if (!copy) {
    params.AudioBitRate = SIDECAR_AAC_BPS;
    params.TranscodingMaxAudioChannels = 2;
    params.MaxAudioChannels = 2;
  }
  const estimatedBytes = seconds > 0 ? Math.round(((audioBps + PICTURE_BPS / 3) * seconds) / 8 * 1.02) : 0;
  const what = copy
    ? `Original ${codec.toUpperCase()} ${channelsText(stream.Channels)} copied by the server (no conversion).`
    : `Converted by the server to AAC stereo ${SIDECAR_AAC_BPS / 1000} kbit/s${(stream.Channels ?? 2) > 2 ? ` (downmixed from ${channelsText(stream.Channels)})` : ''}.`;
  return { path: `/Videos/${itemId}/stream.mp4`, params, copy, codec: copy ? codec : 'aac', channels: copy ? stream.Channels : Math.min(2, stream.Channels ?? 2), estimatedBytes, what };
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

/** Every audio / subtitle stream of an item with its offline state for this download (or for a planned download). */
export function trackOptions(
  item: BaseItemDto,
  opts: { variant?: DownloadVariant; embeddedAudioIndex?: number; sidecars?: SidecarInfo[]; canPlay?: AudioCanPlay } = {},
): { audio: TrackOption[]; subtitles: TrackOption[]; embeddedAudio: number | undefined } {
  const source = item.MediaSources?.[0];
  const streams = source?.MediaStreams ?? [];
  const embeddedAudio = opts.embeddedAudioIndex ?? playingAudioIndex(source, opts.variant);
  const byKey = new Map((opts.sidecars ?? []).map((s) => [s.key, s]));
  const seconds = (source?.RunTimeTicks ?? item.RunTimeTicks ?? 0) / 1e7;
  const audio = streams
    .filter((s) => s.Type === 'Audio')
    .map<TrackOption>((s) => {
      const sc = byKey.get(sidecarKey('audio', s.Index));
      const state: TrackState = s.Index === embeddedAudio ? 'embedded' : sc ? sc.status : 'missing';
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
        estimatedBytes: source ? audioSidecarPlan(item.Id, source, s, opts.canPlay).estimatedBytes : 0,
        sidecar: sc,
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

/** New sidecar entries (status queued) for the chosen streams of an item. */
export function buildSidecars(item: BaseItemDto, wants: Array<{ kind: SidecarKind; index: number }>, canPlay?: AudioCanPlay): SidecarInfo[] {
  const source = item.MediaSources?.[0];
  const streams = source?.MediaStreams ?? [];
  const now = new Date().toISOString();
  const out: SidecarInfo[] = [];
  for (const w of wants) {
    const s = streams.find((x) => x.Index === w.index && x.Type === (w.kind === 'audio' ? 'Audio' : 'Subtitle'));
    if (!s || !source) continue;
    if (w.kind === 'audio') {
      const plan = audioSidecarPlan(item.Id, source, s, canPlay);
      out.push({
        key: sidecarKey('audio', s.Index),
        kind: 'audio',
        streamIndex: s.Index,
        status: 'queued',
        size: 0,
        estimatedBytes: plan.estimatedBytes,
        mime: 'audio/mp4',
        codec: plan.codec,
        channels: plan.channels,
        what: plan.what,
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

/* ------------------------------------------------------------------ preferences (picker pre-selection, player choice) */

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

/* ------------------------------------------------------------------ queue + runner */

interface Running {
  itemId: string;
  key: string;
  ctrl: AbortController;
  /** Why it was aborted: back to the queue ('pause') or gone ('remove'). */
  why: 'pause' | 'remove' | null;
}
let running: Running | null = null;
let started = false;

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

/** Retry a failed sidecar. */
export async function retrySidecar(itemId: string, key: string): Promise<void> {
  await setSidecars(itemId, (prev) => prev.map((s) => (s.key === key ? { ...s, status: 'queued', error: undefined, attempts: 0, size: 0, progress: 0 } : s)));
  pump();
}

/** Delete one sidecar (user action in Downloads > Details) - stops it if it is downloading. */
export async function removeSidecar(itemId: string, key: string): Promise<void> {
  if (running && running.itemId === itemId && running.key === key) {
    running.why = 'remove';
    running.ctrl.abort();
  }
  await setSidecars(itemId, (prev) => prev.filter((s) => s.key !== key));
  await dbDeleteTrack(itemId, key).catch(() => undefined);
  void useDownloadStore.getState().refreshStorage();
}

function nextQueued(): { rec: DownloadRecord; sc: SidecarInfo } | null {
  const recs = Object.values(useDownloadStore.getState().records)
    .filter((r) => r.status === 'done' && r.sidecars?.some((s) => s.status === 'queued'))
    .sort((a, b) => a.downloadedAt.localeCompare(b.downloadedAt));
  for (const rec of recs) {
    const sc = rec.sidecars!.filter((s) => s.status === 'queued').sort((a, b) => a.addedAt.localeCompare(b.addedAt))[0];
    if (sc) return { rec, sc };
  }
  return null;
}

/** Start the next queued sidecar (one at a time, online only). */
export function pump(): void {
  if (running) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  if (!api.isAuthenticated) return;
  const next = nextQueued();
  if (!next) return;
  const r: Running = { itemId: next.rec.itemId, key: next.sc.key, ctrl: new AbortController(), why: null };
  running = r;
  void runOne(next.rec, next.sc, r).finally(() => {
    if (running === r) running = null;
    setTimeout(pump, 0);
  });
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

/** Stream a response body into parts of the `tracks` store (through `rewrite` when given). Returns [stored bytes, parts]. */
async function storeBody(
  itemId: string,
  key: string,
  res: Response,
  signal: AbortSignal,
  onBytes: (n: number) => void,
  rewrite?: Mp4AudioOnly,
): Promise<[number, number]> {
  const reader = res.body?.getReader();
  if (!reader) {
    let blob = await res.blob();
    onBytes(blob.size);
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
      onBytes(value.byteLength);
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

async function runOne(rec: DownloadRecord, sc: SidecarInfo, r: Running): Promise<void> {
  const { itemId, key } = r;
  const source = rec.item.MediaSources?.find((s) => s.Id === sc.mediaSourceId) ?? rec.item.MediaSources?.[0];
  const stream = source?.MediaStreams?.find((s) => s.Index === sc.streamIndex);
  if (!source || !stream) {
    await patchOne(itemId, key, { status: 'error', error: 'This track is not in the item any more.' });
    return;
  }
  const runtime = (source.RunTimeTicks ?? rec.item.RunTimeTicks ?? 0) / 1e7;
  let attempts = sc.attempts ?? 0;
  /** After the audio-only rewrite failed once: keep the server's file as it is. */
  let raw = false;
  while (attempts < MAX_ATTEMPTS) {
    attempts++;
    await dbDeleteTrack(itemId, key).catch(() => undefined); // a transcode is not byte-identical between runs: start clean
    if (!(await patchOne(itemId, key, { status: 'downloading', size: 0, progress: 0, error: undefined, attempts }))) return;
    const playSessionId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
    let url: string;
    let estimated = sc.estimatedBytes ?? 0;
    if (sc.kind === 'audio') {
      const plan = audioSidecarPlan(itemId, source, stream);
      estimated = plan.estimatedBytes || estimated;
      url = api.url(plan.path, { ...plan.params, DeviceId: api.deviceId, PlaySessionId: playSessionId, ...api.tokenQuery() });
    } else {
      url = api.subtitleUrl(itemId, source.Id, stream.Index, 'vtt');
    }
    let received = 0;
    let lastByte = Date.now();
    let lastUi = 0;
    const watchdog = setInterval(() => {
      if (Date.now() - lastByte > STALL_MS) r.ctrl.abort(new Error('No data from the server for 2 minutes'));
    }, 5000);
    try {
      lifecycleLog(`sidecar ${itemId.slice(0, 8)} ${key}: attempt ${attempts}`);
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
      const rewrite = sc.kind === 'audio' && !raw ? new Mp4AudioOnly() : undefined;
      const [bytes, parts] = await storeBody(itemId, key, res, r.ctrl.signal, (n) => {
        received += n;
        lastByte = Date.now();
        const now = Date.now();
        if (now - lastUi > UI_MS) {
          lastUi = now;
          void patchOne(itemId, key, { size: received, progress: estimated > 0 ? Math.min(0.99, received / estimated) : 0 }, false);
        }
      }, rewrite);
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
      });
      if (!alive) await dbDeleteTrack(itemId, key).catch(() => undefined);
      lifecycleLog(`sidecar ${itemId.slice(0, 8)} ${key}: done ${bytes} B${durationSec ? `, ${durationSec.toFixed(1)} s` : ''}`);
      void useDownloadStore.getState().refreshStorage();
      return;
    } catch (err) {
      const aborted = r.ctrl.signal.aborted;
      const why = r.why;
      if (why === 'remove') {
        await dbDeleteTrack(itemId, key).catch(() => undefined);
        return;
      }
      if (why === 'pause' || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
        // Offline / app going away: not a failure. Back to the queue; it restarts when the network returns.
        await dbDeleteTrack(itemId, key).catch(() => undefined);
        await patchOne(itemId, key, { status: 'queued', size: 0, progress: 0, attempts: attempts - 1 });
        return;
      }
      if (err instanceof RewriteError && !raw) {
        // Not a failure of the download: store the server's file unchanged (with its picture track) instead.
        lifecycleLog(`sidecar ${itemId.slice(0, 8)} ${key}: audio-only rewrite failed (${err.message}), storing the stream unchanged`);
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
      if (attempts >= MAX_ATTEMPTS) {
        await dbDeleteTrack(itemId, key).catch(() => undefined);
        await patchOne(itemId, key, { status: 'error', error: reason, size: 0, progress: 0, attempts });
        return;
      }
      await new Promise((res) => setTimeout(res, 1500 * attempts));
    } finally {
      clearInterval(watchdog);
    }
  }
}

/** Remove stored parts nobody refers to and re-queue sidecars interrupted by an app kill. */
async function sweep(): Promise<void> {
  const recs = useDownloadStore.getState().records;
  for (const rec of Object.values(recs)) {
    if (rec.sidecars?.some((s) => s.status === 'downloading')) {
      await setSidecars(rec.itemId, (prev) => prev.map((s) => (s.status === 'downloading' ? { ...s, status: 'queued', size: 0, progress: 0 } : s)));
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
      if (!sc || (sc.status !== 'done' && !(running && running.itemId === itemId && running.key === key))) await dbDeleteTrack(itemId, key).catch(() => undefined);
    }
  } catch {
    /* tracks store unavailable */
  }
}

/** Start the runner once: after the downloads are read, on network return, when a download completes. */
export function init(): void {
  if (started || typeof window === 'undefined') return;
  started = true;
  onRemoveAbortSidecars((itemId) => {
    if (running && running.itemId === itemId) {
      running.why = 'remove';
      running.ctrl.abort();
    }
  });
  void useDownloadStore
    .getState()
    .hydrate()
    .then(() => sweep())
    .then(() => pump());
  window.addEventListener('online', () => pump());
  window.addEventListener('offline', () => {
    if (running) {
      running.why = 'pause';
      running.ctrl.abort();
    }
  });
  // A download finishing (or a record changing) may make queued sidecars runnable.
  useDownloadStore.subscribe((s, prev) => {
    if (s.records !== prev.records && !running) setTimeout(pump, 0);
  });
}

if (typeof window !== 'undefined') init();
