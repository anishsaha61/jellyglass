// OWNER: glass design system agent. React bindings for the glass engine.
import { useCallback, useEffect, useSyncExternalStore, type RefObject } from 'react';
import { formatLensSpec, type GlassPreference, type LensPreset, type LensSpec, type Wallpaper } from './config';
import { getGlassState, setGlassPreference, setWallpaper, subscribeGlass, type GlassState } from './prefs';

export interface UseGlassResult extends GlassState {
  setPreference: (pref: GlassPreference) => void;
  setWallpaper: (wallpaper: Wallpaper) => void;
}

/** Read (and change) the glass mode / wallpaper. Re-renders when they change. */
export function useGlass(): UseGlassResult {
  const state = useSyncExternalStore(subscribeGlass, getGlassState, getGlassState);
  const setPreference = useCallback((p: GlassPreference) => setGlassPreference(p), []);
  const setWp = useCallback((w: Wallpaper) => setWallpaper(w), []);
  return { ...state, setPreference, setWallpaper: setWp };
}

/**
 * Opt an element into refraction (liquid mode only; ignored elsewhere).
 * Equivalent to putting `data-lens="<preset | bezel/scale/blur>"` on it in JSX, which is simpler
 * when you render the element yourself. Pass `false` to opt out.
 */
export function useLens(
  ref: RefObject<HTMLElement | null>,
  spec: LensPreset | Partial<LensSpec> | false = 'pill',
): void {
  const value = spec === false ? null : formatLensSpec(spec);
  useEffect(() => {
    const el = ref.current;
    if (!el || value === null) return;
    el.setAttribute('data-lens', value);
    return () => el.removeAttribute('data-lens');
  }, [ref, value]);
}
