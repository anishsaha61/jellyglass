// Download preferences, persisted in localStorage `jellyglass.downloadPrefs`. Read by the download engine
// (src/offline/downloads.ts) through getDownloadConnections() each time a download starts.
import { readJson } from './useLocalStorageState';
import { useLocalStorageState } from './useLocalStorageState';

export const DOWNLOAD_PREFS_KEY = 'jellyglass.downloadPrefs';
export const MIN_CONNECTIONS = 1;
export const MAX_CONNECTIONS = 8;

export interface DownloadPrefs {
  /** Parallel ranged connections per download (1-8). */
  connections: number;
  /** Play a silent looping audio + media notification while downloading so Chrome keeps the page alive with the screen off. */
  keepAlive: boolean;
}

export const DEFAULT_DOWNLOAD_PREFS: DownloadPrefs = { connections: 4, keepAlive: true };

function isPrefs(v: unknown): v is DownloadPrefs {
  if (!v || typeof v !== 'object') return false;
  const c = (v as Record<string, unknown>).connections;
  const k = (v as Record<string, unknown>).keepAlive;
  return typeof c === 'number' && Number.isFinite(c) && (k === undefined || typeof k === 'boolean');
}

export function useDownloadPrefs() {
  return useLocalStorageState<DownloadPrefs>(DOWNLOAD_PREFS_KEY, DEFAULT_DOWNLOAD_PREFS, isPrefs);
}

export function getDownloadConnections(): number {
  const c = readJson<DownloadPrefs>(DOWNLOAD_PREFS_KEY, DEFAULT_DOWNLOAD_PREFS, isPrefs).connections;
  return Math.max(MIN_CONNECTIONS, Math.min(MAX_CONNECTIONS, Math.round(c)));
}

export function getKeepAliveEnabled(): boolean {
  return readJson<DownloadPrefs>(DOWNLOAD_PREFS_KEY, DEFAULT_DOWNLOAD_PREFS, isPrefs).keepAlive !== false;
}
