// OWNER: glass design system agent. Glass mode + wallpaper preferences, capability detection,
// and a tiny external store (read by the useGlass() hook).
import {
  DEFAULT_WALLPAPER,
  STORAGE_MODE_KEY,
  STORAGE_WALLPAPER_KEY,
  type GlassMode,
  type GlassPreference,
  type Wallpaper,
} from './config';

export interface GlassState {
  /** What the user chose ('auto' = no stored choice). */
  preference: GlassPreference;
  /** What is actually applied on <html data-glass>. */
  mode: GlassMode;
  /** What auto-detection would pick on this device right now. */
  autoMode: GlassMode;
  wallpaper: Wallpaper;
  /** True when the browser renders SVG filters inside backdrop-filter (Chromium). */
  supportsRefraction: boolean;
  reducedMotion: boolean;
  reducedTransparency: boolean;
}

const isBrowser = typeof window !== 'undefined' && typeof document !== 'undefined';

const MODES: readonly GlassMode[] = ['liquid', 'frosted', 'solid'];
const WALLPAPERS: readonly Wallpaper[] = ['ambient', 'aurora', 'accent', 'plain'];

function readStorage(key: string): string | null {
  try {
    return isBrowser ? window.localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}
function writeStorage(key: string, value: string | null): void {
  try {
    if (!isBrowser) return;
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    /* private mode / quota: preference just won't persist */
  }
}

function media(query: string): boolean {
  return isBrowser && typeof window.matchMedia === 'function' && window.matchMedia(query).matches;
}

interface NavigatorExtras {
  userAgentData?: { brands?: Array<{ brand: string }> };
  deviceMemory?: number;
  connection?: { saveData?: boolean };
  maxTouchPoints?: number;
}

/** Every iOS/iPadOS browser is WebKit underneath, whatever its UA brand says. */
export function isAppleWebKitTouch(): boolean {
  if (!isBrowser) return false;
  const ua = navigator.userAgent;
  if (/iP(hone|ad|od)/.test(ua)) return true;
  // iPadOS 13+ reports as Macintosh; tell it apart by touch support.
  const nav = navigator as Navigator & NavigatorExtras;
  return /Macintosh/.test(ua) && (nav.maxTouchPoints ?? 0) > 1;
}

/** SVG `url()` filters inside `backdrop-filter` only render in Chromium. */
export function detectRefractionSupport(): boolean {
  if (!isBrowser) return false;
  if (isAppleWebKitTouch()) return false;
  // Feature check first: an engine that cannot even parse `backdrop-filter: url(#x) blur()` must never get liquid mode
  // (an invalid declaration would drop the blur entirely). UA sniffing below then excludes parsers that don't render it.
  try {
    if (typeof CSS !== 'undefined' && typeof CSS.supports === 'function') {
      const ok = CSS.supports('backdrop-filter', 'url(#x) blur(1px)') || CSS.supports('-webkit-backdrop-filter', 'url(#x) blur(1px)');
      if (!ok) return false;
    }
  } catch {
    /* fall through to UA detection */
  }
  const nav = navigator as Navigator & NavigatorExtras;
  const brands = nav.userAgentData?.brands;
  if (brands && brands.some((b) => b.brand === 'Chromium')) return true;
  const ua = navigator.userAgent;
  return /Chrome\/\d+/.test(ua) && !/Firefox|FxiOS/.test(ua);
}

function detectAutoMode(supportsRefraction: boolean): GlassMode {
  if (media('(prefers-reduced-transparency: reduce)')) return 'solid';
  const nav = isBrowser ? (navigator as Navigator & NavigatorExtras) : undefined;
  if (nav?.connection?.saveData) return 'frosted';
  if (typeof nav?.deviceMemory === 'number' && nav.deviceMemory < 4) return 'frosted';
  return supportsRefraction ? 'liquid' : 'frosted';
}

function readPreference(): GlassPreference {
  const v = readStorage(STORAGE_MODE_KEY);
  return v && (MODES as readonly string[]).includes(v) ? (v as GlassMode) : 'auto';
}
function readWallpaper(): Wallpaper {
  const v = readStorage(STORAGE_WALLPAPER_KEY);
  return v && (WALLPAPERS as readonly string[]).includes(v) ? (v as Wallpaper) : DEFAULT_WALLPAPER;
}

function compute(preference: GlassPreference, wallpaper: Wallpaper): GlassState {
  const supportsRefraction = detectRefractionSupport();
  const autoMode = detectAutoMode(supportsRefraction);
  let mode: GlassMode = preference === 'auto' ? autoMode : preference;
  // A forced 'liquid' on WebKit/Gecko would make `backdrop-filter: url(...)` invalid (= no blur at all).
  if (mode === 'liquid' && !supportsRefraction) mode = 'frosted';
  return {
    preference,
    mode,
    autoMode,
    wallpaper,
    supportsRefraction,
    reducedMotion: media('(prefers-reduced-motion: reduce)'),
    reducedTransparency: media('(prefers-reduced-transparency: reduce)'),
  };
}

let state: GlassState = compute(readPreference(), readWallpaper());
const listeners = new Set<() => void>();

export function getGlassState(): GlassState {
  return state;
}

export function subscribeGlass(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function setState(next: GlassState): void {
  const prev = state;
  state = next;
  applyToDocument();
  if (
    prev.mode !== next.mode ||
    prev.preference !== next.preference ||
    prev.wallpaper !== next.wallpaper ||
    prev.reducedMotion !== next.reducedMotion ||
    prev.autoMode !== next.autoMode
  ) {
    listeners.forEach((l) => l());
  }
}

/** Write data-glass / data-wallpaper on <html>. */
export function applyToDocument(): void {
  if (!isBrowser) return;
  const root = document.documentElement;
  if (root.dataset.glass !== state.mode) root.dataset.glass = state.mode;
  if (root.dataset.wallpaper !== state.wallpaper) root.dataset.wallpaper = state.wallpaper;
}

/** Re-run detection (e.g. after a media query change). */
export function refreshGlassState(): void {
  setState(compute(state.preference, state.wallpaper));
}

export function getGlassPreference(): GlassPreference {
  return state.preference;
}

export function setGlassPreference(pref: GlassPreference): void {
  writeStorage(STORAGE_MODE_KEY, pref === 'auto' ? null : pref);
  setState(compute(pref, state.wallpaper));
}

export function getWallpaper(): Wallpaper {
  return state.wallpaper;
}

export function setWallpaper(wallpaper: Wallpaper): void {
  writeStorage(STORAGE_WALLPAPER_KEY, wallpaper);
  setState(compute(state.preference, wallpaper));
}

let mediaWatched = false;
/** Re-detect when the user flips reduced transparency / motion at OS level. */
export function watchMediaPreferences(): void {
  if (mediaWatched || !isBrowser || typeof window.matchMedia !== 'function') return;
  mediaWatched = true;
  for (const q of ['(prefers-reduced-transparency: reduce)', '(prefers-reduced-motion: reduce)']) {
    const mql = window.matchMedia(q);
    mql.addEventListener?.('change', refreshGlassState);
  }
}
