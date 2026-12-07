// Download keep-alive: while downloads are active, loop a (practically) silent audio clip and publish a MediaSession
// ("Jellyglass: downloading N item(s)"). Chrome treats a page with playing media + a media notification as
// user-visible work, which on Android keeps it out of the background-tab freeze that otherwise kills in-flight fetches
// when the screen turns off. This is a best-effort workaround, NOT a guarantee (Doze, OEM task killers and battery
// optimisation can still stop the browser).
//
// Rules
// - Must be started from a user gesture (the tap that starts a download). If play() is blocked we re-arm on the next tap.
// - If the music engine or the video player is playing, we do nothing: they already keep the page alive and own the
//   MediaSession. When they stop and downloads remain, we take over (checked every second).
// - Stops as soon as no download is running (finished / paused / cancelled) or the setting is switched off.
import { getKeepAliveEnabled } from '@/hooks/useDownloadPrefs';
import { lifecycleLog } from './lifecycleLog';

export interface KeepAliveHooks {
  pauseAll: () => void;
  resumeAll: () => void;
}

export interface KeepAliveInfo {
  /** Downloads currently transferring. */
  active: number;
  /** 0..1 overall progress of the active downloads. */
  progress: number;
  /** Bytes per second across active downloads. */
  speed: number;
}

export interface KeepAliveStatus {
  enabled: boolean;
  wanted: boolean;
  running: boolean;
  ownsMediaSession: boolean;
  blockedByGesture: boolean;
  skippedForPlayback: boolean;
  lastError: string | null;
}

let hooks: KeepAliveHooks | null = null;
let audio: HTMLAudioElement | null = null;
let audioUrl: string | null = null;
let info: KeepAliveInfo = { active: 0, progress: 0, speed: 0 };
let owns = false;
let blockedByGesture = false;
let skippedForPlayback = false;
let lastError: string | null = null;
let gestureArmed = false;
let poll: number | null = null;
let lastMetaAt = 0;

export function configureKeepAlive(h: KeepAliveHooks): void {
  hooks = h;
  subscribeMusic();
}

/** ~1 s of 8 kHz 16-bit mono at about -58 dBFS (inaudible, but above Chrome's silence-detection threshold). */
function makeSilentWavUrl(): string {
  const rate = 8000;
  const n = rate;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const w = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i));
  };
  w(0, 'RIFF');
  v.setUint32(4, 36 + n * 2, true);
  w(8, 'WAVE');
  w(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  w(36, 'data');
  v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(Math.sin((2 * Math.PI * 100 * i) / rate) * 30), true);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}

function otherMediaPlaying(): boolean {
  for (const el of document.querySelectorAll<HTMLMediaElement>('audio,video')) {
    if (el !== audio && !el.paused && !el.ended && el.readyState > 2 && !el.muted) return true;
  }
  // Anything else that announced itself as playing through the MediaSession (music engine, video player).
  if (!owns && 'mediaSession' in navigator && navigator.mediaSession.playbackState === 'playing') return true;
  return musicPlaying;
}

let musicPlaying = false;
let musicSubscribed = false;
function subscribeMusic(): void {
  if (musicSubscribed) return;
  musicSubscribed = true;
  // Lazy import: the music engine itself imports the downloads module.
  void import('@/music/useMusicPlayer')
    .then((m) => {
      const store = m.useMusicPlayer;
      musicPlaying = store.getState().playing;
      store.subscribe((s) => {
        musicPlaying = s.playing;
      });
    })
    .catch(() => undefined);
}

function claimSession(): void {
  if (!('mediaSession' in navigator)) return;
  // A mounted <video> (player page) owns its own handlers and cannot get them back: stay out of its way.
  if (document.querySelector('video')) return;
  const ms = navigator.mediaSession;
  const set = (a: MediaSessionAction, fn: MediaSessionActionHandler | null) => {
    try {
      ms.setActionHandler(a, fn);
    } catch {
      /* unsupported action */
    }
  };
  set('play', () => hooks?.resumeAll());
  set('pause', () => hooks?.pauseAll());
  for (const a of ['previoustrack', 'nexttrack', 'seekto', 'seekbackward', 'seekforward', 'stop'] as MediaSessionAction[]) set(a, null);
  owns = true;
  ms.playbackState = 'playing';
}

function releaseSession(): void {
  if (!owns || !('mediaSession' in navigator)) {
    owns = false;
    return;
  }
  owns = false;
  const ms = navigator.mediaSession;
  for (const a of ['play', 'pause'] as MediaSessionAction[]) {
    try {
      ms.setActionHandler(a, null);
    } catch {
      /* ignore */
    }
  }
  ms.metadata = null;
  ms.playbackState = 'none';
  // Hand the session back to the music engine (restores its handlers, metadata and state).
  void import('@/music/useMusicPlayer').then((m) => m.rebindMusicMediaSession()).catch(() => undefined);
}

function publishMetadata(): void {
  if (!owns || !('mediaSession' in navigator)) return;
  const now = Date.now();
  if (now - lastMetaAt < 1000) return;
  lastMetaAt = now;
  const pct = Math.round(info.progress * 100);
  const mbps = info.speed > 0 ? ` · ${(info.speed / 1e6).toFixed(1)} MB/s` : '';
  navigator.mediaSession.metadata = new MediaMetadata({
    title: `Jellyglass: downloading ${info.active} item${info.active === 1 ? '' : 's'}`,
    artist: `${pct}%${mbps}`,
    album: 'Offline downloads',
    artwork: [
      { src: '/pwa-192x192.png', sizes: '192x192', type: 'image/png' },
      { src: '/pwa-512x512.png', sizes: '512x512', type: 'image/png' },
    ],
  });
}

async function startAudio(): Promise<void> {
  if (!audio) {
    audioUrl = makeSilentWavUrl();
    audio = new Audio(audioUrl);
    audio.loop = true;
    audio.volume = 0.05;
    audio.setAttribute('playsinline', '');
    audio.dataset.jellyglassKeepalive = '1';
  }
  if (!audio.paused) return;
  try {
    await audio.play();
    blockedByGesture = false;
    lastError = null;
    lifecycleLog('keep-alive: silent audio playing');
  } catch (e) {
    blockedByGesture = true;
    lastError = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    lifecycleLog(`keep-alive: play() blocked (${lastError}); waiting for a tap`);
    armGesture();
  }
}

function stopAudio(): void {
  if (audio && !audio.paused) {
    audio.pause();
    lifecycleLog('keep-alive: stopped');
  }
}

function armGesture(): void {
  if (gestureArmed) return;
  gestureArmed = true;
  const retry = () => {
    document.removeEventListener('pointerdown', retry, true);
    document.removeEventListener('keydown', retry, true);
    gestureArmed = false;
    reconcile();
  };
  document.addEventListener('pointerdown', retry, true);
  document.addEventListener('keydown', retry, true);
}

function reconcile(): void {
  const enabled = getKeepAliveEnabled();
  const wanted = enabled && info.active > 0 && typeof Audio !== 'undefined';
  if (!wanted) {
    stopAudio();
    releaseSession();
    skippedForPlayback = false;
    stopPoll();
    return;
  }
  subscribeMusic();
  if (otherMediaPlaying()) {
    // Music / video already keeps the page alive and owns the MediaSession.
    if (!skippedForPlayback) lifecycleLog('keep-alive: skipped, other media is playing');
    skippedForPlayback = true;
    stopAudio();
    owns = false; // never touch their session
  } else {
    if (skippedForPlayback) lifecycleLog('keep-alive: taking over (playback ended)');
    skippedForPlayback = false;
    if (!owns) claimSession();
    void startAudio();
    publishMetadata();
  }
  startPoll();
}

function startPoll(): void {
  if (poll != null) return;
  poll = window.setInterval(reconcile, 1000);
}
function stopPoll(): void {
  if (poll != null) window.clearInterval(poll);
  poll = null;
}

/** Called by the download engine whenever the active set / progress changes (cheap; throttled inside). */
export function updateKeepAlive(next: KeepAliveInfo): void {
  const changedActive = next.active !== info.active;
  info = next;
  if (changedActive || poll == null) reconcile();
  else publishMetadata();
}

export function getKeepAliveStatus(): KeepAliveStatus {
  return {
    enabled: getKeepAliveEnabled(),
    wanted: info.active > 0,
    running: !!audio && !audio.paused,
    ownsMediaSession: owns,
    blockedByGesture,
    skippedForPlayback,
    lastError,
  };
}

/** Diagnostics helper: start the keep-alive for a few seconds from a tap to prove audio can play here. */
export async function probeKeepAliveAudio(): Promise<{ ok: boolean; error?: string }> {
  const a = new Audio(makeSilentWavUrl());
  a.volume = 0.05;
  try {
    await a.play();
    await new Promise((r) => setTimeout(r, 400));
    const ok = !a.paused && a.currentTime > 0;
    a.pause();
    return { ok };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) };
  }
}

void audioUrl;
