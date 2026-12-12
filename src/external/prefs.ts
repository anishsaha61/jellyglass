// External player preferences, persisted in localStorage `jellyglass.externalPlayer`.
import { readJson, useLocalStorageState } from '@/hooks/useLocalStorageState';
import { PLAYERS, type PlayerId } from './intent';

export const EXTERNAL_PREFS_KEY = 'jellyglass.externalPlayer';

export interface ExternalPrefs {
  /** Which app the `intent:` targets; 'ask' = no package, Android shows its chooser. */
  player: PlayerId;
  /** Package name for player === 'other'. */
  customPackage: string;
  /** Pass the current resume position (ms) to the player. */
  passPosition: boolean;
  /** Show a one-tap "Open in external player" hint when the in-app player cannot handle the file well. */
  offerWhenUnsupported: boolean;
  /** The "link contains your login token" note was acknowledged (shown once under the detail page buttons). */
  tokenNoteSeen: boolean;
}

export const DEFAULT_EXTERNAL_PREFS: ExternalPrefs = {
  player: 'ask',
  customPackage: '',
  passPosition: true,
  offerWhenUnsupported: true,
  tokenNoteSeen: false,
};

function isPrefs(v: unknown): v is ExternalPrefs {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return typeof o.player === 'string' && PLAYERS.some((p) => p.id === o.player);
}

/** Missing fields (older saved shape) fall back to defaults. */
const merge = (v: ExternalPrefs): ExternalPrefs => ({ ...DEFAULT_EXTERNAL_PREFS, ...v });

export function useExternalPrefs(): [ExternalPrefs, (next: ExternalPrefs | ((p: ExternalPrefs) => ExternalPrefs)) => void] {
  const [raw, set] = useLocalStorageState<ExternalPrefs>(EXTERNAL_PREFS_KEY, DEFAULT_EXTERNAL_PREFS, isPrefs);
  return [merge(raw), (n) => set((p) => (typeof n === 'function' ? n(merge(p)) : n))];
}

/** Synchronous read for click handlers (always fresh, no stale hook state). */
export function getExternalPrefs(): ExternalPrefs {
  return merge(readJson<ExternalPrefs>(EXTERNAL_PREFS_KEY, DEFAULT_EXTERNAL_PREFS, isPrefs));
}

export function setExternalPrefs(patch: Partial<ExternalPrefs>): void {
  try {
    localStorage.setItem(EXTERNAL_PREFS_KEY, JSON.stringify({ ...getExternalPrefs(), ...patch }));
  } catch {
    /* storage blocked */
  }
}
