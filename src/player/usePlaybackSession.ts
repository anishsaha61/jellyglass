// OWNER: video player agent.
// Playback session: PlaybackInfo negotiation, stream attachment (static / native HLS / hls.js),
// fatal error retry + transcode fallback, and Jellyfin progress reporting.
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type HlsType from 'hls.js';
import type { ErrorData } from 'hls.js';
import { api, isNetworkError } from '@/api/jellyfin';
import type { BaseItemDto, MediaSourceInfo, PlaybackProgressInfo } from '@/api/types';
import { qk } from '@/lib/queryClient';
import { getDownloadBlob, getDownloadRecord, useDownloadStore, type SidecarInfo } from '@/offline/downloads';
import { embeddedAudioIndexOf, isTextSubtitle, openSidecar, rememberChoice, sidecarKey } from '@/offline/sidecars';
import { SidecarSync } from './sidecarSync';
import { onlineDirectPlay, rememberOnlineMethod } from '@/offline/onlineMirror';
import { compatOf, describeMediaError, recordPlayback, silentProblems, swMediaUrl, swPlaybackAvailable, whyLines } from '@/offline/playback';
import { secondsToTicks, ticksToSeconds } from '@/lib/time';
import { buildDeviceProfile, canPlayHls, detectCapabilities } from './deviceProfile';
import {
  audioStreams,
  canPlayTypeOk,
  chooseLocalPlayback,
  chooseMediaSource,
  fallbackOptions,
  isPlayableLocalCopy,
  localMimeType,
  nextFallback,
  planStream,
  readPlaybackPrefs,
  shouldFallBackToLocal,
  shouldUseNativeHls,
  subtitleDelivery,
  subtitleStreams,
  type FallbackLevel,
  type PlayMethod,
  type StreamPlan,
} from './streamPlan';

export type SessionPhase = 'loading' | 'ready' | 'error';

export interface ExternalSubtitleTrack {
  index: number;
  src: string;
  label: string;
  lang: string;
}

export interface PlaybackSessionState {
  phase: SessionPhase;
  error: string | null;
  source: MediaSourceInfo | null;
  method: PlayMethod | null;
  playSessionId: string | null;
  usingHlsJs: boolean;
  /** Selected audio stream index (Jellyfin stream index). */
  audioIndex: number | undefined;
  /** Selected subtitle stream index, -1 = off. */
  subtitleIndex: number;
  /** Subtitle index currently burned in by the server (or null). */
  burnedSubtitleIndex: number | null;
  /** External VTT track to render as <track>, if any. */
  subtitleTrack: ExternalSubtitleTrack | null;
  /** Quality cap in Mbps, null = Auto. */
  maxBitrateMbps: number | null;
  /** True while playing the downloaded file (no server session, no HLS, no reporting). */
  offline: boolean;
  /** Extra lines for the error panel (local playback: browser error, file format, stored-data check). */
  errorDetails: string[];
  /** Local playback runs but something is silently wrong (no picture / no sound). */
  localWarning: string | null;
  /** Local playback: the audio stream inside the stored file that <video> plays (the only embedded one it can play). */
  embeddedAudioIndex: number | undefined;
  /** Local playback: the browser can switch embedded audio tracks itself (`audioTracks`, Safari / flag). */
  canSwitchEmbedded: boolean;
  /** A downloaded sidecar audio track is what is heard (the <video> is muted, the hidden <audio> plays in sync). */
  sidecarAudio: boolean;
  /** Short message for a toast (failed track switch, track not downloaded...). `id` changes for every message. */
  notice: { id: number; text: string; kind: 'info' | 'error' } | null;
}

interface LoadRequest {
  startTicks: number;
  audioIndex: number | undefined;
  subtitleIndex: number;
  maxBitrateMbps: number | null;
  fallback: FallbackLevel;
  mediaSourceId?: string;
  /** Skip the downloaded copy and ask the server (set after a local failure or an explicit quality choice). */
  forceStream?: boolean;
}

interface ReportState {
  itemId: string;
  mediaSourceId: string;
  playSessionId: string | undefined;
  method: PlayMethod;
  isTranscode: boolean;
  audioIndex: number | undefined;
  subtitleIndex: number;
  started: boolean;
  stopped: boolean;
}

export interface UsePlaybackSessionOptions {
  itemId: string;
  videoRef: RefObject<HTMLVideoElement>;
  /** Wait until item metadata is known so the initial selections are right. */
  enabled: boolean;
  initialStartTicks: number;
  initialAudioIndex: number | undefined;
  initialSubtitleIndex: number;
  mediaSourceId?: string;
  /** Media source from item metadata, used before PlaybackInfo has answered (track decisions). */
  fallbackSource?: MediaSourceInfo;
  /** Hidden <audio> for downloaded sidecar audio tracks (offline track switching). */
  audioRef?: RefObject<HTMLAudioElement>;
}

const PROGRESS_INTERVAL_MS = 10_000;
const MAX_NETWORK_RETRIES = 3;
const MAX_MEDIA_RECOVERIES = 2;

function isAppleWebKit(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod/.test(ua)) return true;
  // iPadOS desktop UA
  if (/Macintosh/.test(ua) && typeof navigator.maxTouchPoints === 'number' && navigator.maxTouchPoints > 1) return true;
  return /Safari\//.test(ua) && !/Chrome\/|Chromium\/|Edg\/|Android/.test(ua);
}

export function supportsAudioTrackSwitching(): boolean {
  return typeof HTMLMediaElement !== 'undefined' && 'audioTracks' in HTMLMediaElement.prototype;
}

function errorMessage(err: unknown): string {
  if (isNetworkError(err)) return 'Could not reach the server. Check your connection.';
  if (err instanceof Error && err.message) return err.message;
  return 'Playback failed.';
}

export function usePlaybackSession(opts: UsePlaybackSessionOptions) {
  const { itemId, videoRef, enabled } = opts;
  const queryClient = useQueryClient();

  const [state, setState] = useState<PlaybackSessionState>(() => ({
    phase: 'loading',
    error: null,
    source: null,
    method: null,
    playSessionId: null,
    usingHlsJs: false,
    audioIndex: opts.initialAudioIndex,
    subtitleIndex: opts.initialSubtitleIndex,
    burnedSubtitleIndex: null,
    subtitleTrack: null,
    maxBitrateMbps: readPlaybackPrefs().maxBitrateMbps,
    offline: false,
    errorDetails: [],
    localWarning: null,
    embeddedAudioIndex: undefined,
    canSwitchEmbedded: supportsAudioTrackSwitching(),
    sidecarAudio: false,
    notice: null,
  }));

  const stateRef = useRef(state);
  stateRef.current = state;

  const hlsRef = useRef<HlsType | null>(null);
  const genRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const reportRef = useRef<ReportState | null>(null);
  const requestRef = useRef<LoadRequest | null>(null);
  const planRef = useRef<StreamPlan | null>(null);
  /** Player-owned object URL of the downloaded file (revoked in detachMedia / on unmount). */
  const localUrlRef = useRef<string | null>(null);
  const localRef = useRef(false);
  /** Why the local copy could not be opened (shown when there is no server to fall back to). */
  const localProblemRef = useRef<string | null>(null);
  const cleanupMediaRef = useRef<(() => void) | null>(null);
  const lastPosTicksRef = useRef(opts.initialStartTicks);
  const unmountedRef = useRef(false);
  const optsRef = useRef(opts);
  optsRef.current = opts;
  /** Sidecar audio: the sync loop, the Blob URL on the <audio>, and the Blob URL of a local subtitle track. */
  const syncRef = useRef<SidecarSync | null>(null);
  const sidecarUrlRef = useRef<string | null>(null);
  const subUrlRef = useRef<string | null>(null);
  const sidecarSeqRef = useRef(0);

  const notify = useCallback((text: string, kind: 'info' | 'error' = 'error') => {
    setState((s) => ({ ...s, notice: { id: Date.now() + Math.random(), text, kind } }));
  }, []);

  /** Stop the sidecar audio. `restore`: hand the user's volume / mute back to the <video> (its own track is heard again). */
  const stopSidecar = useCallback(
    (restore: boolean) => {
      sidecarSeqRef.current++;
      const sync = syncRef.current;
      const a = optsRef.current.audioRef?.current ?? null;
      const v = videoRef.current;
      if (sync) {
        sync.stop();
        syncRef.current = null;
        if (restore && v && a) {
          v.volume = a.volume;
          v.muted = a.muted;
        }
      }
      if (a && sidecarUrlRef.current) {
        a.pause();
        a.removeAttribute('src');
        try {
          a.load();
        } catch {
          /* ignore */
        }
      }
      if (sidecarUrlRef.current) {
        URL.revokeObjectURL(sidecarUrlRef.current);
        sidecarUrlRef.current = null;
      }
    },
    [videoRef],
  );

  /**
   * Make a downloaded sidecar the audible audio track: open its stored Blob in the hidden <audio>, mute the <video>
   * (moving the user's volume / mute over) and keep both in sync. Resolves false (with a toast) when it cannot.
   */
  const startSidecar = useCallback(
    async (sc: SidecarInfo): Promise<boolean> => {
      const v = videoRef.current;
      const a = optsRef.current.audioRef?.current ?? null;
      if (!v || !a) return false;
      const seq = ++sidecarSeqRef.current;
      const opened = await openSidecar(itemId, sc.key);
      if (seq !== sidecarSeqRef.current) return false;
      if (!opened.ok) {
        notify(`${sc.label}: ${opened.reason} Keeping the current audio.`);
        return false;
      }
      const url = URL.createObjectURL(opened.blob);
      const wasActive = !!syncRef.current;
      // Previous sidecar (switching between two downloaded tracks): stop it but keep the volume state on the <audio>.
      if (syncRef.current) {
        syncRef.current.stop();
        syncRef.current = null;
      }
      if (sidecarUrlRef.current) URL.revokeObjectURL(sidecarUrlRef.current);
      sidecarUrlRef.current = url;
      a.src = url;
      a.load();
      const ok = await new Promise<string | null>((resolve) => {
        const done = (r: string | null) => {
          clearTimeout(t);
          a.removeEventListener('loadedmetadata', onMeta);
          a.removeEventListener('error', onErr);
          resolve(r);
        };
        const onMeta = () => done(null);
        const onErr = () => done(a.error?.message || `MediaError ${a.error?.code ?? '?'}`);
        const t = setTimeout(() => done('it did not open within 10 s'), 10000);
        a.addEventListener('loadedmetadata', onMeta);
        a.addEventListener('error', onErr);
      });
      if (seq !== sidecarSeqRef.current) return false;
      if (ok !== null) {
        stopSidecar(wasActive);
        if (wasActive) {
          // The previous downloaded track was already let go: the file's own audio plays now. Say so.
          setState((prev) => ({ ...prev, audioIndex: prev.embeddedAudioIndex ?? prev.audioIndex, sidecarAudio: false }));
          notify(`${sc.label} could not be played (${ok}). Back to the audio in the video file.`);
        } else notify(`${sc.label} could not be played (${ok}). Keeping the current audio.`);
        return false;
      }
      if (!wasActive) {
        a.volume = v.volume;
        a.muted = v.muted;
        v.muted = true;
      }
      const sync = new SidecarSync(v, a, {
        offset: sc.offsetSec ?? 0,
        onProblem: (msg, kind) => {
          if (kind === 'autoplay') {
            notify(msg, 'info');
            return;
          }
          // The stored track broke while playing: back to the file's own audio, and say so.
          if (syncRef.current !== sync) return;
          stopSidecar(true);
          setState((prev) => ({ ...prev, audioIndex: prev.embeddedAudioIndex ?? prev.audioIndex, sidecarAudio: false }));
          notify(`${sc.label}: ${msg} Back to the audio in the video file.`);
        },
      });
      syncRef.current = sync;
      sync.start();
      return true;
    },
    [itemId, videoRef, notify, stopSidecar],
  );

  // ----- reporting helpers ---------------------------------------------------

  const progressInfo = useCallback((eventName?: string): PlaybackProgressInfo | null => {
    const r = reportRef.current;
    const v = videoRef.current;
    if (!r) return null;
    return {
      ItemId: r.itemId,
      MediaSourceId: r.mediaSourceId,
      PlaySessionId: r.playSessionId,
      PositionTicks: v && Number.isFinite(v.currentTime) && v.currentTime > 0 ? secondsToTicks(v.currentTime) : lastPosTicksRef.current,
      IsPaused: v ? v.paused : true,
      IsMuted: v ? v.muted : false,
      VolumeLevel: v ? Math.round(v.volume * 100) : 100,
      AudioStreamIndex: r.audioIndex,
      SubtitleStreamIndex: r.subtitleIndex,
      PlayMethod: r.method,
      CanSeek: true,
      PlaybackRate: v?.playbackRate ?? 1,
      EventName: eventName,
    };
  }, [videoRef]);

  const reportProgress = useCallback(
    (eventName?: string) => {
      const r = reportRef.current;
      if (!r || !r.started || r.stopped) return;
      const info = progressInfo(eventName);
      if (info) api.reportPlaybackProgress(info).catch(() => undefined);
    },
    [progressInfo],
  );

  /** Report stopped (once per session) and stop server transcoding. Safe on unload. */
  const reportStopped = useCallback(
    (failed = false) => {
      const r = reportRef.current;
      if (!r || r.stopped) return;
      r.stopped = true;
      const info = progressInfo();
      if (r.started && info) {
        api
          .reportPlaybackStopped(
            { ItemId: r.itemId, MediaSourceId: r.mediaSourceId, PlaySessionId: r.playSessionId, PositionTicks: info.PositionTicks, Failed: failed },
            true,
          )
          .catch(() => undefined);
      }
      if (r.isTranscode) api.stopEncoding(r.playSessionId).catch(() => undefined);
    },
    [progressInfo],
  );

  // ----- media teardown --------------------------------------------------------

  const detachMedia = useCallback(() => {
    cleanupMediaRef.current?.();
    cleanupMediaRef.current = null;
    stopSidecar(true);
    if (subUrlRef.current) {
      URL.revokeObjectURL(subUrlRef.current);
      subUrlRef.current = null;
    }
    if (hlsRef.current) {
      try {
        hlsRef.current.destroy();
      } catch {
        /* ignore */
      }
      hlsRef.current = null;
    }
    const v = videoRef.current;
    if (v) {
      v.removeAttribute('src');
      try {
        v.load();
      } catch {
        /* ignore */
      }
    }
    // Revoke only after the element let go of it. This is our own URL: the offline module's shared one stays valid.
    if (localUrlRef.current) {
      URL.revokeObjectURL(localUrlRef.current);
      localUrlRef.current = null;
    }
    localRef.current = false;
  }, [videoRef, stopSidecar]);

  // ----- load / reload ------------------------------------------------------------

  // `load` and `fail` reference each other; keep the latest `load` in a ref.
  const loadRef = useRef<(req: LoadRequest) => Promise<void>>(async () => undefined);

  const fail = useCallback(
    (reason: string) => {
      const req = requestRef.current;
      if (localRef.current) {
        // The downloaded file would not play: go to the server when reachable, else report the failure in full.
        if (req && navigator.onLine !== false) {
          void loadRef.current({ ...req, forceStream: true, fallback: 0, startTicks: lastPosTicksRef.current });
          return;
        }
        const rec = useDownloadStore.getState().records[itemId];
        setState((s) => ({
          ...s,
          phase: 'error',
          error: 'This download could not be played on this device.',
          errorDetails: whyLines(rec, reason),
        }));
        return;
      }
      const next = req ? nextFallback(req.fallback, planRef.current?.method ?? null) : null;
      if (req && next !== null) {
        const pos = lastPosTicksRef.current;
        void loadRef.current({ ...req, fallback: next, startTicks: pos });
        return;
      }
      reportStopped(true);
      setState((s) => ({ ...s, phase: 'error', error: reason }));
    },
    [reportStopped, itemId],
  );

  const load = useCallback(
    async (req: LoadRequest) => {
      const gen = ++genRef.current;
      abortRef.current?.abort();
      const ac = new AbortController();
      abortRef.current = ac;

      // Tear down the previous stream/session.
      reportStopped(false);
      detachMedia();
      requestRef.current = req;
      lastPosTicksRef.current = req.startTicks;
      localProblemRef.current = null;
      setState((s) => ({ ...s, phase: 'loading', error: null, errorDetails: [], localWarning: null, sidecarAudio: false, embeddedAudioIndex: undefined }));

      // ----- downloaded copy -------------------------------------------------------
      let record: Awaited<ReturnType<typeof getDownloadRecord>>;
      if (!req.forceStream) {
        try {
          record = await getDownloadRecord(itemId);
        } catch {
          record = undefined;
        }
        if (gen !== genRef.current || unmountedRef.current) return;
      }
      const hasCopy = isPlayableLocalCopy(record);
      const online = typeof navigator === 'undefined' || navigator.onLine !== false;

      const localTried = new Set<'blob' | 'sw'>();
      const playLocal = async (via: 'blob' | 'sw' = 'blob'): Promise<boolean> => {
        if (!record) return false;
        const video = videoRef.current;
        if (!video) return false;
        localTried.add(via);
        let url: string;
        let owned = false;
        if (via === 'sw') {
          if (!swPlaybackAvailable()) return false;
          url = swMediaUrl(itemId);
        } else {
          // The assembled Blob of the stored segments, NOT a copy. (The old `fetch(blobUrl).blob()` re-wrap copied the
          // whole file into Chrome's blob storage, which is capped on Android: big downloads then never started.)
          const opened = await getDownloadBlob(itemId);
          if (!opened.ok) {
            localProblemRef.current = opened.reason;
            recordPlayback(itemId, { ok: false, via: 'blob', message: opened.reason });
            return false;
          }
          url = URL.createObjectURL(opened.blob); // our own URL of the same Blob (revoked in detachMedia)
          owned = true;
        }
        if (gen !== genRef.current || unmountedRef.current) {
          if (owned) URL.revokeObjectURL(url);
          return true; // superseded: nothing more to do for this request
        }
        localUrlRef.current = owned ? url : null;
        localRef.current = true;
        planRef.current = null;
        reportRef.current = null; // no Jellyfin session reporting for local playback

        const startSeconds = ticksToSeconds(req.startTicks);
        video.src = url;
        let checkTimer = 0;
        let metaFired = false;
        const state = () =>
          `readyState ${video.readyState}, networkState ${video.networkState}, metadata ${metaFired ? 'loaded' : 'never loaded'}, via ${via === 'sw' ? 'service worker' : 'local Blob URL'}`;
        // A load that neither errors nor gets metadata would leave a silent black screen: give up visibly.
        const stallTimer = window.setTimeout(() => {
          if (gen !== genRef.current || !localRef.current || metaFired || video.error) return;
          const desc = `The downloaded file did not open within 20 s (no error from the browser; ${state()}).`;
          console.warn('[offline] local playback stalled', desc);
          recordPlayback(itemId, { ok: false, via, message: desc });
          if (via === 'blob' && !localTried.has('sw') && swPlaybackAvailable()) {
            cleanupMediaRef.current?.();
            cleanupMediaRef.current = null;
            if (localUrlRef.current) {
              URL.revokeObjectURL(localUrlRef.current);
              localUrlRef.current = null;
            }
            void playLocal('sw').then((ok) => {
              if (!ok && gen === genRef.current) fail(desc);
            });
            return;
          }
          fail(desc);
        }, 20000);
        const onMeta = () => {
          metaFired = true;
          if (startSeconds > 0 && Math.abs(video.currentTime - startSeconds) > 1) {
            try {
              video.currentTime = startSeconds;
            } catch {
              /* ignore */
            }
          }
        };
        // Silent failures (black picture with sound, picture without sound) raise no error: look once it has played a bit.
        const onPlaying = () => {
          window.clearTimeout(checkTimer);
          const from = video.currentTime;
          checkTimer = window.setTimeout(() => {
            if (gen !== genRef.current || !localRef.current || video.currentTime < from + 1) return;
            const problems = silentProblems(video, useDownloadStore.getState().records[itemId] ?? record);
            recordPlayback(itemId, { ok: problems.length === 0, via, message: problems.length ? 'Plays, but with problems' : 'Played', warnings: problems });
            if (problems.length) setState((s) => ({ ...s, localWarning: problems.join(' ') }));
          }, 3000);
        };
        const onError = () => {
          if (gen !== genRef.current) return;
          if (video.error?.code === 1) return; // MEDIA_ERR_ABORTED: our own teardown
          window.clearTimeout(stallTimer);
          const desc = `${describeMediaError(video.error)} (${state()})`;
          console.warn('[offline] local playback error', desc);
          recordPlayback(itemId, { ok: false, via, code: video.error?.code, message: desc });
          if (via === 'blob' && !localTried.has('sw') && swPlaybackAvailable()) {
            // Second, independent path: service-worker byte ranges (never builds a whole-file Blob).
            cleanupMediaRef.current?.();
            cleanupMediaRef.current = null;
            if (localUrlRef.current) {
              URL.revokeObjectURL(localUrlRef.current);
              localUrlRef.current = null;
            }
            void playLocal('sw').then((ok) => {
              if (!ok && gen === genRef.current) fail(desc);
            });
            return;
          }
          fail(desc);
        };
        video.addEventListener('loadedmetadata', onMeta, { once: true });
        video.addEventListener('playing', onPlaying);
        video.addEventListener('error', onError);
        cleanupMediaRef.current = () => {
          window.clearTimeout(checkTimer);
          window.clearTimeout(stallTimer);
          video.removeEventListener('loadedmetadata', onMeta);
          video.removeEventListener('playing', onPlaying);
          video.removeEventListener('error', onError);
        };
        video.load();

        if (req.audioIndex !== undefined && supportsAudioTrackSwitching()) {
          const baseSource = record.item.MediaSources?.find((s) => s.Id === req.mediaSourceId) ?? record.item.MediaSources?.[0];
          const order = audioStreams(baseSource).findIndex((s) => s.Index === req.audioIndex);
          video.addEventListener(
            'loadedmetadata',
            () => {
              const tracks = (video as HTMLVideoElement & { audioTracks?: { length: number; [i: number]: { enabled: boolean } } }).audioTracks;
              if (!tracks || order < 0 || order >= tracks.length) return;
              for (let i = 0; i < tracks.length; i++) {
                const t = tracks[i];
                if (t) t.enabled = i === order;
              }
            },
            { once: true },
          );
        }

        const p = video.play();
        if (p) p.catch(() => undefined);

        const item: BaseItemDto = record.item;
        const src0 = item.MediaSources?.find((s) => s.Id === req.mediaSourceId) ?? item.MediaSources?.[0] ?? optsRef.current.fallbackSource;
        // Audio: the file's own track, or a downloaded sidecar of the requested track (started once the video plays).
        const embedded = embeddedAudioIndexOf(record);
        const canSwitch = supportsAudioTrackSwitching() && record.variant !== 'compatible';
        const sidecars = record.sidecars ?? [];
        const wantAudio = req.audioIndex;
        const audioSidecar =
          wantAudio !== undefined && wantAudio !== embedded && !canSwitch
            ? sidecars.find((x) => x.kind === 'audio' && x.streamIndex === wantAudio && x.status === 'done')
            : undefined;
        let audioIndex = wantAudio;
        if (!canSwitch && wantAudio !== undefined && wantAudio !== embedded && !audioSidecar) {
          // The requested track is not stored: say so instead of pretending it plays.
          audioIndex = embedded;
          const name = (s?: number) => src0?.MediaStreams?.find((x) => x.Index === s);
          const want = name(wantAudio);
          const have = name(embedded);
          if (want && have) notify(`${want.DisplayTitle ?? want.Language ?? 'That audio track'} is not downloaded: playing ${have.DisplayTitle ?? have.Language ?? 'the audio in the video file'}.`, 'info');
        }
        if (audioSidecar) {
          const startIt = () => {
            if (gen !== genRef.current || !localRef.current) return;
            void startSidecar(audioSidecar).then((ok) => {
              if (gen !== genRef.current) return;
              if (ok) setState((s) => ({ ...s, audioIndex: audioSidecar.streamIndex, sidecarAudio: true }));
              else setState((s) => ({ ...s, audioIndex: embedded, sidecarAudio: false }));
            });
          };
          if (video.readyState >= 1) startIt();
          else video.addEventListener('loadedmetadata', startIt, { once: true });
        }
        // Subtitles: a downloaded WebVTT sidecar of the requested stream, else off.
        const subSidecar = req.subtitleIndex >= 0 ? sidecars.find((x) => x.kind === 'subtitle' && x.streamIndex === req.subtitleIndex && x.status === 'done') : undefined;
        let subtitleTrack: ExternalSubtitleTrack | null = null;
        if (subSidecar) {
          const opened = await openSidecar(itemId, subSidecar.key);
          if (opened.ok && gen === genRef.current) {
            const u = URL.createObjectURL(opened.blob);
            subUrlRef.current = u;
            subtitleTrack = { index: subSidecar.streamIndex, src: u, label: subSidecar.label, lang: subSidecar.language ?? 'und' };
          }
        }
        if (gen !== genRef.current) return true;
        setState((s) => ({
          ...s,
          phase: 'ready',
          error: null,
          errorDetails: [],
          source: src0 ?? null,
          method: null,
          playSessionId: null,
          usingHlsJs: false,
          audioIndex: audioSidecar ? embedded : audioIndex,
          subtitleIndex: subtitleTrack ? subtitleTrack.index : -1,
          burnedSubtitleIndex: null,
          subtitleTrack,
          offline: true,
          embeddedAudioIndex: embedded,
          canSwitchEmbedded: canSwitch,
          sidecarAudio: false,
        }));
        return true;
      };

      if (hasCopy && record) {
        const probe = videoRef.current;
        const mime = localMimeType(record);
        // Online, a file this device cannot fully decode (e.g. AC3 audio, HEVC without a decoder) is better streamed:
        // the server converts it. Offline it is tried anyway (with a visible warning if something is missing).
        const compat = compatOf(record);
        const compatBad =
          (!!compat && compat.verdict !== 'ok' && compat.verdict !== 'unknown') ||
          (record.variant !== 'compatible' && onlineDirectPlay(record.item.MediaSources?.[0])?.direct === false);
        const canPlay = mime && probe ? canPlayTypeOk(probe.canPlayType(mime)) && !compatBad : null;
        if (chooseLocalPlayback({ hasCopy, online, canPlay, forceStream: req.forceStream }) === 'local') {
          if (await playLocal()) return;
          if (!online) {
            // Offline and the file cannot be opened: PlaybackInfo cannot work either.
            setState((s) => ({
              ...s,
              phase: 'error',
              error: 'This download cannot be opened on this device. Reconnect to stream it.',
              errorDetails: localProblemRef.current ? [localProblemRef.current] : [],
            }));
            return;
          }
        }
      }

      const prefs = readPlaybackPrefs();
      const caps = detectCapabilities();
      const maxBitrate = req.maxBitrateMbps ? Math.round(req.maxBitrateMbps * 1_000_000) : null;
      const profile = buildDeviceProfile(caps, { maxStreamingBitrate: maxBitrate });

      // Decide what the server must do for the requested tracks.
      const knownSource = stateRef.current.source ?? optsRef.current.fallbackSource ?? null;
      const knownSubs = subtitleStreams(knownSource ?? undefined);
      const subStream = req.subtitleIndex >= 0 ? knownSubs.find((s) => s.Index === req.subtitleIndex) : undefined;
      const burnSub = subStream ? subtitleDelivery(subStream) === 'burn' : false;
      const defaultAudio = knownSource?.DefaultAudioStreamIndex ?? audioStreams(knownSource ?? undefined)[0]?.Index;
      const needsServerAudio =
        req.audioIndex !== undefined && defaultAudio !== undefined && req.audioIndex !== defaultAudio && !supportsAudioTrackSwitching();
      const forceServer = burnSub || needsServerAudio || !prefs.preferDirectPlay;

      try {
        const info = await api.getPlaybackInfo(
          itemId,
          profile,
          {
            mediaSourceId: req.mediaSourceId,
            startTimeTicks: req.startTicks,
            audioStreamIndex: req.audioIndex,
            subtitleStreamIndex: burnSub ? req.subtitleIndex : undefined,
            maxStreamingBitrate: profile.MaxStreamingBitrate,
            ...(forceServer ? { enableDirectPlay: false } : {}),
            ...(burnSub || needsServerAudio ? { enableDirectStream: false } : {}),
            ...fallbackOptions(req.fallback),
          },
          ac.signal,
        );
        if (gen !== genRef.current || unmountedRef.current) return;

        if (info.ErrorCode) {
          const msg =
            info.ErrorCode === 'NotAllowed'
              ? 'You are not allowed to play this item.'
              : info.ErrorCode === 'NoCompatibleStream'
                ? 'No compatible stream is available for this device.'
                : info.ErrorCode === 'RateLimitExceeded'
                  ? 'Streaming limit reached. Try a lower quality.'
                  : `Playback error: ${info.ErrorCode}`;
          setState((s) => ({ ...s, phase: 'error', error: msg }));
          return;
        }

        const source = chooseMediaSource(info, req.mediaSourceId);
        const plan = source ? planStream(source) : null;
        if (!source || !plan) {
          fail('No compatible stream is available for this device.');
          return;
        }
        if (plan.isHls && !canPlayHls(caps)) {
          setState((s) => ({ ...s, phase: 'error', error: 'This browser cannot play streaming video (no HLS support).' }));
          return;
        }
        planRef.current = plan;
        rememberOnlineMethod(itemId, plan.method, plan.kind === 'transcode' ? source.TranscodingUrl : null);
        const playSessionId = info.PlaySessionId ?? undefined;

        let url: string;
        if (plan.kind === 'transcode' && source.TranscodingUrl) url = api.withToken(api.absolutize(source.TranscodingUrl));
        else if (plan.method === 'DirectPlay') url = api.mediaSourceUrl(itemId, source, playSessionId).url;
        else url = api.directStreamUrl(itemId, { mediaSourceId: source.Id, playSessionId, container: source.Container });

        reportRef.current = {
          itemId,
          mediaSourceId: source.Id,
          playSessionId,
          method: plan.method,
          isTranscode: plan.kind === 'transcode',
          audioIndex: req.audioIndex,
          subtitleIndex: req.subtitleIndex,
          started: false,
          stopped: false,
        };

        // External subtitle track (client-rendered VTT).
        const sourceSub = req.subtitleIndex >= 0 ? subtitleStreams(source).find((s) => s.Index === req.subtitleIndex) : undefined;
        const subtitleTrack: ExternalSubtitleTrack | null =
          sourceSub && !burnSub
            ? {
                index: sourceSub.Index,
                src: api.subtitleUrl(itemId, source.Id, sourceSub.DeliveryUrl && /\.vtt/i.test(sourceSub.DeliveryUrl) ? sourceSub : sourceSub.Index, 'vtt'),
                label: sourceSub.DisplayTitle ?? sourceSub.Title ?? sourceSub.Language ?? 'Subtitles',
                lang: sourceSub.Language ?? 'und',
              }
            : null;

        const video = videoRef.current;
        if (!video) return;
        const startSeconds = ticksToSeconds(req.startTicks);
        const useNative = !plan.isHls || shouldUseNativeHls({
          nativeHls: caps.nativeHls,
          hlsJsSupported: caps.mse,
          appleWebKit: isAppleWebKit(),
        });

        let usingHlsJs = false;
        if (plan.isHls && !useNative) {
          const { default: Hls } = await import('hls.js/light');
          if (gen !== genRef.current || unmountedRef.current) return;
          if (!Hls.isSupported()) {
            setState((s) => ({ ...s, phase: 'error', error: 'This browser cannot play streaming video.' }));
            return;
          }
          usingHlsJs = true;
          const hls = new Hls({
            startPosition: startSeconds > 0 ? startSeconds : -1,
            maxBufferLength: 30,
            maxMaxBufferLength: 120,
            backBufferLength: 60,
            manifestLoadingTimeOut: 20_000,
            // Jellyfin may need time to start the transcoder before the first segment exists.
            fragLoadingTimeOut: 60_000,
            enableWorker: true,
            lowLatencyMode: false,
          });
          hlsRef.current = hls;
          let networkRetries = 0;
          let mediaRecoveries = 0;
          hls.on(Hls.Events.ERROR, (_evt, data: ErrorData) => {
            if (!data.fatal || gen !== genRef.current) return;
            if (data.type === Hls.ErrorTypes.NETWORK_ERROR && networkRetries < MAX_NETWORK_RETRIES) {
              networkRetries += 1;
              window.setTimeout(() => {
                if (gen === genRef.current && hlsRef.current === hls) hls.startLoad();
              }, 1000 * networkRetries);
              return;
            }
            if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRecoveries < MAX_MEDIA_RECOVERIES) {
              mediaRecoveries += 1;
              if (mediaRecoveries === 2) hls.swapAudioCodec();
              hls.recoverMediaError();
              return;
            }
            fail(`Stream error (${data.details}).`);
          });
          hls.on(Hls.Events.FRAG_LOADED, () => {
            networkRetries = 0;
          });
          hls.loadSource(url);
          hls.attachMedia(video);
        } else {
          video.src = url;
          // A progressive (non-HLS) transcode that already starts at StartTimeTicks must not be seeked.
          const serverOffset = plan.kind === 'transcode' && /[?&]StartTimeTicks=[1-9]/i.test(url);
          const onMeta = () => {
            if (!serverOffset && startSeconds > 0 && Math.abs(video.currentTime - startSeconds) > 1) {
              try {
                video.currentTime = startSeconds;
              } catch {
                /* ignore */
              }
            }
          };
          const onError = () => {
            if (gen !== genRef.current) return;
            const code = video.error?.code;
            // Aborted loads (MEDIA_ERR_ABORTED = 1) are caused by our own teardown.
            if (code === 1) return;
            fail(video.error?.message || 'This video could not be played.');
          };
          video.addEventListener('loadedmetadata', onMeta, { once: true });
          video.addEventListener('error', onError);
          cleanupMediaRef.current = () => {
            video.removeEventListener('loadedmetadata', onMeta);
            video.removeEventListener('error', onError);
          };
          video.load();
        }

        // Client-side audio switching (Safari exposes audioTracks) for direct play.
        if (plan.kind === 'static' && req.audioIndex !== undefined && supportsAudioTrackSwitching()) {
          const order = audioStreams(source).findIndex((s) => s.Index === req.audioIndex);
          const apply = () => {
            const tracks = (video as HTMLVideoElement & { audioTracks?: { length: number; [i: number]: { enabled: boolean } } }).audioTracks;
            if (!tracks || order < 0 || order >= tracks.length) return;
            for (let i = 0; i < tracks.length; i++) {
              const t = tracks[i];
              if (t) t.enabled = i === order;
            }
          };
          video.addEventListener('loadedmetadata', apply, { once: true });
        }

        const p = video.play();
        if (p) p.catch(() => undefined); // autoplay may be blocked; UI shows a play button

        setState((s) => ({
          ...s,
          phase: 'ready',
          error: null,
          source,
          method: plan.method,
          playSessionId: playSessionId ?? null,
          usingHlsJs,
          audioIndex: req.audioIndex,
          subtitleIndex: req.subtitleIndex,
          burnedSubtitleIndex: burnSub ? req.subtitleIndex : null,
          subtitleTrack,
          maxBitrateMbps: req.maxBitrateMbps,
          offline: false,
          errorDetails: [],
          localWarning: null,
          embeddedAudioIndex: undefined,
          sidecarAudio: false,
        }));
      } catch (err) {
        if (ac.signal.aborted || gen !== genRef.current || unmountedRef.current) return;
        // Server unreachable although the browser claims to be online: use the download if we have one.
        if (shouldFallBackToLocal(hasCopy, isNetworkError(err), req.forceStream)) {
          try {
            if (await playLocal()) return;
          } catch {
            /* fall through to the error below */
          }
        }
        setState((s) => ({ ...s, phase: 'error', error: errorMessage(err), errorDetails: localProblemRef.current ? [`Downloaded copy: ${localProblemRef.current}`] : [] }));
      }
    },
    [itemId, videoRef, detachMedia, reportStopped, fail, notify, startSidecar],
  );
  loadRef.current = load;

  // ----- initial load ----------------------------------------------------------

  const startedRef = useRef(false);
  useEffect(() => {
    if (!enabled || startedRef.current) return;
    startedRef.current = true;
    void load({
      startTicks: opts.initialStartTicks,
      audioIndex: opts.initialAudioIndex,
      subtitleIndex: opts.initialSubtitleIndex,
      maxBitrateMbps: stateRef.current.maxBitrateMbps,
      fallback: 0,
      mediaSourceId: opts.mediaSourceId,
    });
    return () => {
      // React StrictMode runs effects twice in dev; allow the second run to load again.
      startedRef.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled]);

  // ----- video element events -> reporting ----------------------------------------

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const onPlaying = () => {
      const r = reportRef.current;
      if (!r) return;
      if (r.stopped) {
        // Resumed after a pagehide/stop: start a fresh report for the same session.
        r.stopped = false;
        r.started = false;
      }
      if (!r.started) {
        r.started = true;
        const info = progressInfo();
        if (info) api.reportPlaybackStart(info).catch(() => undefined);
      }
    };
    const onPause = () => {
      if (!v.ended) reportProgress('pause');
    };
    const onPlay = () => reportProgress('unpause');
    const onSeeked = () => reportProgress('timeupdate');
    const onTime = () => {
      if (Number.isFinite(v.currentTime) && v.currentTime > 0) lastPosTicksRef.current = secondsToTicks(v.currentTime);
    };
    const onVolume = () => reportProgress('volumechange');
    const onRate = () => reportProgress('playbackratechange');
    v.addEventListener('playing', onPlaying);
    v.addEventListener('pause', onPause);
    v.addEventListener('play', onPlay);
    v.addEventListener('seeked', onSeeked);
    v.addEventListener('timeupdate', onTime);
    v.addEventListener('volumechange', onVolume);
    v.addEventListener('ratechange', onRate);
    const timer = window.setInterval(() => {
      if (!v.paused) reportProgress('timeupdate');
    }, PROGRESS_INTERVAL_MS);
    return () => {
      v.removeEventListener('playing', onPlaying);
      v.removeEventListener('pause', onPause);
      v.removeEventListener('play', onPlay);
      v.removeEventListener('seeked', onSeeked);
      v.removeEventListener('timeupdate', onTime);
      v.removeEventListener('volumechange', onVolume);
      v.removeEventListener('ratechange', onRate);
      window.clearInterval(timer);
    };
  }, [videoRef, progressInfo, reportProgress]);

  // pagehide (tab close / navigation away / iOS app switch) -> stopped with keepalive.
  useEffect(() => {
    const onPageHide = () => reportStopped(false);
    window.addEventListener('pagehide', onPageHide);
    return () => window.removeEventListener('pagehide', onPageHide);
  }, [reportStopped]);

  // Unmount: report stopped, stop transcode, destroy hls, refresh cached item data.
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      genRef.current += 1;
      abortRef.current?.abort();
      reportStopped(false);
      detachMedia();
      void queryClient.invalidateQueries({ queryKey: qk.item(itemId) });
      void queryClient.invalidateQueries({ queryKey: qk.resume() });
      void queryClient.invalidateQueries({ queryKey: qk.nextUp() });
    };
  }, [itemId, queryClient, reportStopped, detachMedia]);

  // ----- public actions ---------------------------------------------------------------

  const currentPosTicks = useCallback(() => {
    const v = videoRef.current;
    if (v && Number.isFinite(v.currentTime) && v.currentTime > 0) return secondsToTicks(v.currentTime);
    return lastPosTicksRef.current;
  }, [videoRef]);

  const reloadWith = useCallback(
    (patch: Partial<LoadRequest>) => {
      const base = requestRef.current;
      const s = stateRef.current;
      void load({
        startTicks: currentPosTicks(),
        audioIndex: s.audioIndex,
        subtitleIndex: s.subtitleIndex,
        maxBitrateMbps: s.maxBitrateMbps,
        mediaSourceId: base?.mediaSourceId ?? s.source?.Id,
        forceStream: base?.forceStream,
        ...patch,
        fallback: 0,
      });
    },
    [load, currentPosTicks],
  );

  const setSubtitle = useCallback(
    (index: number) => {
      const s = stateRef.current;
      if (index === s.subtitleIndex) return;
      const stream = index >= 0 ? subtitleStreams(s.source ?? undefined).find((x) => x.Index === index) : undefined;
      if (localRef.current) {
        // Playing the download: a stored WebVTT sidecar works offline; online the server can still provide the rest.
        const setTrack = (track: ExternalSubtitleTrack | null, url: string | null) => {
          if (subUrlRef.current && subUrlRef.current !== url) URL.revokeObjectURL(subUrlRef.current);
          subUrlRef.current = url;
          setState((prev) => ({ ...prev, subtitleIndex: track ? track.index : -1, subtitleTrack: track }));
          rememberChoice(itemId, { sub: track ? track.index : -1 });
        };
        if (index < 0) {
          setTrack(null, null);
          return;
        }
        const rec = useDownloadStore.getState().records[itemId];
        const sc = rec?.sidecars?.find((x) => x.key === sidecarKey('subtitle', index) && x.status === 'done');
        const name = stream ? (stream.DisplayTitle ?? stream.Language ?? 'These subtitles') : 'These subtitles';
        if (sc) {
          void openSidecar(itemId, sc.key).then((opened) => {
            if (!opened.ok) {
              notify(`${name}: ${opened.reason}`);
              return;
            }
            const u = URL.createObjectURL(opened.blob);
            setTrack({ index, src: u, label: sc.label, lang: sc.language ?? 'und' }, u);
          });
          return;
        }
        const online = navigator.onLine !== false;
        if (online && stream && s.source && isTextSubtitle(stream) && subtitleDelivery(stream) === 'external') {
          setTrack(
            {
              index,
              src: api.subtitleUrl(itemId, s.source.Id, stream.DeliveryUrl && /\.vtt/i.test(stream.DeliveryUrl) ? stream : stream.Index, 'vtt'),
              label: name,
              lang: stream.Language ?? 'und',
            },
            null,
          );
          return;
        }
        if (online && stream) {
          // Image subtitles: only the server can draw them (burned into a stream).
          reloadWith({ subtitleIndex: index, forceStream: true });
          return;
        }
        notify(
          stream && !isTextSubtitle(stream)
            ? `${name} are image subtitles: they need the server (connect to your network).`
            : `${name} are not downloaded. Add them in Downloads > Details while online.`,
        );
        return;
      }
      const wantsBurn = stream ? subtitleDelivery(stream) === 'burn' : false;
      // Switching away from (or to) a burned-in subtitle requires a new stream from the server.
      if (wantsBurn || s.burnedSubtitleIndex !== null) {
        reloadWith({ subtitleIndex: index });
        return;
      }
      const source = s.source;
      const track: ExternalSubtitleTrack | null =
        stream && source
          ? {
              index: stream.Index,
              src: api.subtitleUrl(itemId, source.Id, stream.DeliveryUrl && /\.vtt/i.test(stream.DeliveryUrl) ? stream : stream.Index, 'vtt'),
              label: stream.DisplayTitle ?? stream.Title ?? stream.Language ?? 'Subtitles',
              lang: stream.Language ?? 'und',
            }
          : null;
      if (reportRef.current) reportRef.current.subtitleIndex = index;
      setState((prev) => ({ ...prev, subtitleIndex: index, subtitleTrack: track }));
      reportProgress('subtitletrackchange');
    },
    [itemId, reloadWith, reportProgress, notify],
  );

  const setAudio = useCallback(
    (index: number) => {
      const s = stateRef.current;
      if (index === s.audioIndex) return;
      const v = videoRef.current;
      // Playing the download and the browser cannot switch embedded tracks (Chrome): file's own track or a sidecar.
      if (localRef.current && !s.canSwitchEmbedded) {
        const rec = useDownloadStore.getState().records[itemId];
        const embedded = s.embeddedAudioIndex ?? (rec ? embeddedAudioIndexOf(rec) : undefined);
        const stream = audioStreams(s.source ?? undefined).find((x) => x.Index === index);
        const name = stream?.DisplayTitle ?? stream?.Language ?? 'This audio track';
        if (index === embedded) {
          stopSidecar(true);
          setState((prev) => ({ ...prev, audioIndex: index, sidecarAudio: false }));
          rememberChoice(itemId, { audio: index });
          return;
        }
        const sc = rec?.sidecars?.find((x) => x.kind === 'audio' && x.streamIndex === index);
        if (sc?.status === 'done') {
          void startSidecar(sc).then((ok) => {
            if (!ok) return; // toast shown, current track kept
            setState((prev) => ({ ...prev, audioIndex: index, sidecarAudio: true }));
            rememberChoice(itemId, { audio: index });
          });
          return;
        }
        if (navigator.onLine !== false) {
          // Not stored, but the server is there: stream with that track (what online playback does).
          rememberChoice(itemId, { audio: index });
          reloadWith({ audioIndex: index, forceStream: true });
          return;
        }
        notify(
          sc?.status === 'downloading' || sc?.status === 'queued'
            ? `${name} is still downloading. It can be used once it is complete.`
            : `${name} is not downloaded. Add it in Downloads > Details while online.`,
        );
        return;
      }
      // Direct play on Safari: switch in place.
      if ((planRef.current?.kind === 'static' || localRef.current) && v && supportsAudioTrackSwitching()) {
        const order = audioStreams(s.source ?? undefined).findIndex((x) => x.Index === index);
        const tracks = (v as HTMLVideoElement & { audioTracks?: { length: number; [i: number]: { enabled: boolean } } }).audioTracks;
        if (tracks && order >= 0 && order < tracks.length) {
          for (let i = 0; i < tracks.length; i++) {
            const t = tracks[i];
            if (t) t.enabled = i === order;
          }
          if (reportRef.current) reportRef.current.audioIndex = index;
          setState((prev) => ({ ...prev, audioIndex: index }));
          reportProgress('audiotrackchange');
          return;
        }
      }
      reloadWith({ audioIndex: index });
    },
    [videoRef, reloadWith, reportProgress, itemId, notify, startSidecar, stopSidecar],
  );

  const setQuality = useCallback(
    (mbps: number | null) => {
      if (mbps === stateRef.current.maxBitrateMbps) return;
      // An explicit quality choice means "stream it" (the local file is always the original quality).
      if (localRef.current && navigator.onLine === false) return;
      reloadWith({ maxBitrateMbps: mbps, forceStream: true });
    },
    [reloadWith],
  );

  const retry = useCallback(() => {
    reloadWith({});
  }, [reloadWith]);

  const dismissLocalWarning = useCallback(() => setState((s) => ({ ...s, localWarning: null })), []);
  const dismissNotice = useCallback(() => setState((s) => ({ ...s, notice: null })), []);
  /** Drift statistics of the running sidecar sync (Diagnostics / tests); null when no sidecar plays. */
  const sidecarStats = useCallback(() => syncRef.current?.getStats() ?? null, []);

  return { ...state, setSubtitle, setAudio, setQuality, retry, reportStopped, currentPosTicks, dismissLocalWarning, dismissNotice, sidecarStats };
}
