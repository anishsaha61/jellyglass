// OWNER: foundation (core). Gesture preferences, persisted in localStorage `jellyglass.gesturePrefs`.
// Same JSON-in-localStorage convention as jellyglass.playbackPrefs / downloadPrefs, but as a tiny shared store
// (useSyncExternalStore) so the Settings switch takes effect immediately in the Shell's pager (two
// useLocalStorageState instances in one document would not see each other's writes).
import { useSyncExternalStore } from 'react';
import { readJson, writeJson } from '@/hooks/useLocalStorageState';

export const GESTURE_PREFS_KEY = 'jellyglass.gesturePrefs';

export interface GesturePrefs {
  /** Swipe left/right to move between the main tabs (and between sections inside Library / Requests). Default on. */
  swipeTabs: boolean;
}

export const DEFAULT_GESTURE_PREFS: GesturePrefs = { swipeTabs: true };

function isPrefs(v: unknown): v is GesturePrefs {
  return !!v && typeof v === 'object' && typeof (v as Record<string, unknown>).swipeTabs === 'boolean';
}

let current: GesturePrefs | null = null;
const subs = new Set<() => void>();

export function getGesturePrefs(): GesturePrefs {
  if (!current) current = readJson(GESTURE_PREFS_KEY, DEFAULT_GESTURE_PREFS, isPrefs);
  return current;
}

export function setGesturePrefs(next: GesturePrefs | ((prev: GesturePrefs) => GesturePrefs)): void {
  current = typeof next === 'function' ? next(getGesturePrefs()) : next;
  writeJson(GESTURE_PREFS_KEY, current);
  subs.forEach((fn) => fn());
}

function subscribe(fn: () => void): () => void {
  subs.add(fn);
  const onStorage = (e: StorageEvent) => {
    if (e.key !== GESTURE_PREFS_KEY) return;
    current = null; // another window changed it
    fn();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    subs.delete(fn);
    window.removeEventListener('storage', onStorage);
  };
}

export function useGesturePrefs(): [GesturePrefs, typeof setGesturePrefs] {
  const prefs = useSyncExternalStore(subscribe, getGesturePrefs, getGesturePrefs);
  return [prefs, setGesturePrefs];
}
