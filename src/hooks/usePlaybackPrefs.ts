// OWNER: pages agent. Playback preferences, persisted in localStorage `jellyglass.playbackPrefs`.
// The player agent reads the same key: { maxBitrateMbps: number | null, preferDirectPlay: boolean }.
import { useLocalStorageState } from './useLocalStorageState';

export const PLAYBACK_PREFS_KEY = 'jellyglass.playbackPrefs';

export interface PlaybackPrefs {
  /** null = automatic (server/device default). */
  maxBitrateMbps: number | null;
  preferDirectPlay: boolean;
}

export const DEFAULT_PLAYBACK_PREFS: PlaybackPrefs = { maxBitrateMbps: null, preferDirectPlay: true };

function isPrefs(v: unknown): v is PlaybackPrefs {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return (o.maxBitrateMbps === null || typeof o.maxBitrateMbps === 'number') && typeof o.preferDirectPlay === 'boolean';
}

export function usePlaybackPrefs() {
  return useLocalStorageState<PlaybackPrefs>(PLAYBACK_PREFS_KEY, DEFAULT_PLAYBACK_PREFS, isPrefs);
}
