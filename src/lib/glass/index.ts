// OWNER: glass design system agent. Public API of the liquid glass engine.
//
//   initLiquidGlass()              once at startup: applies data-glass / data-wallpaper, starts lenses,
//                                  lighting and wallpaper motion, and follows preference changes.
//   setGlassPreference(mode|auto)  persisted in localStorage 'jellyglass.glassMode' (absent = auto)
//   getGlassPreference()
//   setWallpaper(ambient|aurora|accent|plain)  persisted in 'jellyglass.wallpaper' (absent = ambient)
//   setAmbient(url|null)           ambient wallpaper source (see ./ambient)
//   useGlass(), useLens(ref, spec)     React bindings
import { applyToDocument, getGlassState, subscribeGlass, watchMediaPreferences } from './prefs';
import { lensStats, refreshLenses, startLenses, stopLenses } from './lenses';
import { setExternalLensCounter } from './navLens';
import { startPointerLight, startTilt, stopPointerLight, stopTilt } from './lighting';
import { rescanWallpaperMotion, startWallpaperMotion, stopWallpaperMotion } from './motion';

export {
  getGlassPreference,
  setGlassPreference,
  getWallpaper,
  setWallpaper,
  getGlassState,
  subscribeGlass,
  detectRefractionSupport,
  type GlassState,
} from './prefs';
export { requestTiltPermission } from './lighting';
export { lensStats } from './lenses';
export { filterCount } from './filters';
export {
  LENS_PRESETS,
  parseLensSpec,
  formatLensSpec,
  type GlassMode,
  type GlassPreference,
  type Wallpaper,
  type LensSpec,
  type LensPreset,
} from './config';
export { useGlass, useLens, type UseGlassResult } from './react';
export { setAmbient, getAmbient, useAmbient } from './ambient';
export {
  useNavLens,
  navLensParams,
  navLensBudget,
  subscribeNavLensBudget,
  MAX_ACTIVE_LENSES,
  type NavLensBudget,
  NAV_LENSES,
  supportsRefraction as navSupportsRefraction,
  defaultMode as navDefaultMode,
  type NavLensParams,
} from './navLens';

let initialised = false;
let lastMode: string | null = null;
let lastWallpaper: string | null = null;

function sync(): void {
  const s = getGlassState();
  applyToDocument();
  if (s.mode !== lastMode) {
    lastMode = s.mode;
    if (s.mode === 'liquid') {
      startLenses();
      refreshLenses();
      startTilt();
    } else {
      stopLenses();
      stopTilt();
    }
    if (s.mode === 'solid') {
      stopPointerLight();
      stopWallpaperMotion();
    } else {
      startPointerLight();
      startWallpaperMotion();
    }
  }
  if (s.wallpaper !== lastWallpaper) {
    lastWallpaper = s.wallpaper;
    rescanWallpaperMotion();
  }
}

/** Initialise the glass system once. Safe to call more than once. */
export function initLiquidGlass(): void {
  if (initialised || typeof document === 'undefined') return;
  initialised = true;
  setExternalLensCounter(() => lensStats().active); // one lens budget across both engines
  applyToDocument(); // set attributes synchronously so first paint uses the right mode
  watchMediaPreferences();
  subscribeGlass(sync);
  const start = () => sync();
  // Observers need <body>; module scripts run after parsing, but be defensive.
  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
}
