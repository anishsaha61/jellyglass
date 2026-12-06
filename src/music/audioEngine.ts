// OWNER: music/offline agent. ONE module-level HTMLAudioElement so audio survives route changes and Shell re-renders.
//
// Gapless-ish strategy: a single element does all playback (iOS/Android only allow background auto-advance on the
// element the user originally activated, so swapping between two playing elements breaks lock-screen continuity).
// A second, never-played, hidden element is used purely to warm the HTTP cache for the next track
// (`preload = 'auto'`), so `main.src = nextUrl` starts almost instantly.

let main: HTMLAudioElement | null = null;
let warmer: HTMLAudioElement | null = null;
let warmedUrl: string | null = null;

export function getAudio(): HTMLAudioElement {
  if (!main) {
    main = new Audio();
    main.preload = 'auto';
    main.setAttribute('playsinline', '');
    // Remote (non-blob) sources need no CORS for playback; we never touch the samples.
  }
  return main;
}

export function loadSource(url: string): void {
  const a = getAudio();
  a.src = url;
  a.load();
}

export function clearSource(): void {
  const a = getAudio();
  a.pause();
  a.removeAttribute('src');
  a.load();
}

export async function playAudio(): Promise<void> {
  await getAudio().play();
}

export function pauseAudio(): void {
  getAudio().pause();
}

export function seekAudio(seconds: number): void {
  const a = getAudio();
  const max = Number.isFinite(a.duration) ? a.duration : Infinity;
  a.currentTime = Math.max(0, Math.min(seconds, max));
}

export function setAudioVolume(v: number): void {
  getAudio().volume = Math.max(0, Math.min(1, v));
}

/** Warm the cache for the upcoming track. Pass null to cancel. Blob/object URLs are local and need no warming. */
export function preloadUrl(url: string | null): void {
  if (url === warmedUrl) return;
  warmedUrl = url;
  if (!url || url.startsWith('blob:')) {
    if (warmer) {
      warmer.removeAttribute('src');
      warmer.load();
    }
    return;
  }
  if (!warmer) {
    warmer = new Audio();
    warmer.preload = 'auto';
    warmer.muted = true;
  }
  warmer.src = url;
  warmer.load();
}

export interface EngineHandlers {
  onTime: (position: number, duration: number) => void;
  onPlaying: () => void;
  onPause: () => void;
  onWaiting: () => void;
  onEnded: () => void;
  onError: (message: string) => void;
}

export function attachEngine(h: EngineHandlers): () => void {
  const a = getAudio();
  const time = () => h.onTime(a.currentTime, a.duration);
  const err = () => h.onError(a.error?.message || `MediaError ${a.error?.code ?? '?'}`);
  a.addEventListener('timeupdate', time);
  a.addEventListener('durationchange', time);
  a.addEventListener('loadedmetadata', time);
  a.addEventListener('playing', h.onPlaying);
  a.addEventListener('pause', h.onPause);
  a.addEventListener('waiting', h.onWaiting);
  a.addEventListener('ended', h.onEnded);
  a.addEventListener('error', err);
  return () => {
    a.removeEventListener('timeupdate', time);
    a.removeEventListener('durationchange', time);
    a.removeEventListener('loadedmetadata', time);
    a.removeEventListener('playing', h.onPlaying);
    a.removeEventListener('pause', h.onPause);
    a.removeEventListener('waiting', h.onWaiting);
    a.removeEventListener('ended', h.onEnded);
    a.removeEventListener('error', err);
  };
}
