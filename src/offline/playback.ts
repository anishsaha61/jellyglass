// OWNER: music/offline agent.
// Playing a download: how the stored bytes reach a <video>, and how failures are made visible.
//
// 1. Blob URL (default): `getDownloadBlob` assembles the segments into one Blob WITHOUT copying and the element gets
//    `URL.createObjectURL(blob)`. Chrome reads byte ranges straight from the IndexedDB files (seeking works).
// 2. Service worker route (fallback): `/__jellyglass_offline__/play/{id}` is answered by public/offline-media-sw.js with
//    real 206 byte-range responses sliced from the segment blobs. Used when the Blob URL fails (and by the Diagnostics
//    test) - an independent path that never builds a whole-file Blob. Needs a page controlled by the service worker.
//
// Failures are surfaced, not swallowed: the MediaError (code + browser message), what the file contains (./compat.ts),
// whether the stored data is complete (./integrity.ts), and silent failures (no picture / no sound) noticed while playing.
import type { MediaSourceInfo } from '@/api/types';
import { analyzeCompat, type CompatReport } from './compat';
import { updateDoneRecord, type DownloadRecord, type PlaybackAttempt } from './downloads';

export const OFFLINE_PLAY_PREFIX = '/__jellyglass_offline__/play/';

export function swMediaUrl(itemId: string): string {
  return `${OFFLINE_PLAY_PREFIX}${encodeURIComponent(itemId)}`;
}

/** The service worker route works only in a page the worker controls (not after a hard reload). */
export function swPlaybackAvailable(): boolean {
  return typeof navigator !== 'undefined' && !!navigator.serviceWorker?.controller;
}

const MEDIA_ERR: Record<number, string> = {
  1: 'MEDIA_ERR_ABORTED (loading was stopped)',
  2: 'MEDIA_ERR_NETWORK (the stored file could not be read)',
  3: 'MEDIA_ERR_DECODE (damaged data, or a codec this device cannot decode)',
  4: 'MEDIA_ERR_SRC_NOT_SUPPORTED (the browser cannot open this file format / codec)',
};

/** "MEDIA_ERR_DECODE (...): PIPELINE_ERROR_DECODE: ..." */
export function describeMediaError(err: MediaError | null | undefined): string {
  if (!err) return 'unknown error (no MediaError)';
  return `${MEDIA_ERR[err.code] ?? `MediaError ${err.code}`}${err.message ? `: ${err.message}` : ''}`;
}

/** Compatibility of a stored download: from the record (decided at download time) or analysed now. */
export function compatOf(rec: Pick<DownloadRecord, 'item' | 'variant' | 'compat' | 'container'> | undefined): CompatReport | null {
  if (!rec) return null;
  const source: MediaSourceInfo | undefined = rec.item.MediaSources?.[0] ?? (rec.container ? { Id: rec.item.Id, Container: rec.container } : undefined);
  if (rec.variant === 'compatible') {
    return { verdict: 'ok', summary: 'MP4 (compatible copy made by the server)', reasons: [], notes: [], container: 'mp4', probes: [], plan: null };
  }
  return analyzeCompat(source);
}

/** Problems a playing element shows without raising an error (Chrome's decoded byte counters; skipped elsewhere). */
export function silentProblems(v: HTMLVideoElement, rec: Pick<DownloadRecord, 'item' | 'variant'> | undefined): string[] {
  const out: string[] = [];
  const streams = rec?.variant === 'compatible' ? [] : (rec?.item.MediaSources?.[0]?.MediaStreams ?? []);
  const hasVideo = rec?.variant === 'compatible' || streams.some((s) => s.Type === 'Video') || !streams.length;
  const hasAudio = rec?.variant === 'compatible' || streams.some((s) => s.Type === 'Audio') || !streams.length;
  const vx = v as HTMLVideoElement & { webkitVideoDecodedByteCount?: number; webkitAudioDecodedByteCount?: number };
  const video = streams.find((s) => s.Type === 'Video');
  const audio = streams.find((s) => s.Type === 'Audio');
  if (hasVideo && (v.videoWidth === 0 || vx.webkitVideoDecodedByteCount === 0)) {
    out.push(`No picture: the video${video?.Codec ? ` (${video.Codec.toUpperCase()}${video.Profile ? ` ${video.Profile}` : ''})` : ''} is not being decoded on this device.`);
  }
  if (hasAudio && vx.webkitAudioDecodedByteCount === 0) {
    out.push(`No sound: the audio${audio?.Codec ? ` (${audio.Codec.toUpperCase()}${audio.Channels ? ` ${audio.Channels} ch` : ''})` : ''} is not being decoded on this device.`);
  }
  return out;
}

/** Remember the last playback attempt on the record (Downloads > Details, Diagnostics report). Best effort. */
export function recordPlayback(itemId: string, attempt: Omit<PlaybackAttempt, 'at'>): void {
  void updateDoneRecord(itemId, { lastPlayback: { ...attempt, at: new Date().toISOString() } }).catch(() => undefined);
}

/** Lines that explain why a download does not play (player error panel, Details). */
export function whyLines(rec: DownloadRecord | undefined, mediaError?: string): string[] {
  if (!rec) return [];
  const lines: string[] = [];
  if (mediaError) lines.push(`Browser error: ${mediaError}`);
  const c = compatOf(rec);
  if (c) {
    lines.push(`File: ${c.summary}`);
    for (const r of c.reasons) lines.push(r);
  }
  if (rec.verify && !rec.verify.ok) lines.push(`Stored data: ${rec.verify.problems.join(' ')}`);
  else if (rec.verify?.warnings.length) lines.push(`Stored data: ${rec.verify.warnings.join(' ')}`);
  return lines;
}
