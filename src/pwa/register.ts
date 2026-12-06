// OWNER: PWA/deploy agent. Service worker registration + shared update state.
import { registerSW } from 'virtual:pwa-register';

type Listener = () => void;
export interface PwaUpdateState {
  needRefresh: boolean;
  offlineReady: boolean;
}

let state: PwaUpdateState = { needRefresh: false, offlineReady: false };
const listeners = new Set<Listener>();
let updateSW: ((reloadPage?: boolean) => Promise<void>) | undefined;

function set(patch: Partial<PwaUpdateState>) {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

export function subscribePwa(l: Listener): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}
export const getPwaState = (): PwaUpdateState => state;
export const dismissNeedRefresh = () => set({ needRefresh: false });
export const dismissOfflineReady = () => set({ offlineReady: false });
/** Activate the waiting service worker and reload. */
export const applyUpdate = () => updateSW?.(true);

/** Legacy runtime caches that may hold poisoned opaque/failed images; workbox cleanupOutdatedCaches ignores runtime caches. */
const LEGACY_CACHES = ['jellyfin-images-v1'];
function deleteLegacyCaches(): void {
  if (typeof caches === 'undefined') return;
  for (const name of LEGACY_CACHES) void caches.delete(name).catch(() => undefined);
}

let started = false;
/** Call once from main.tsx. No-op in dev (service worker disabled) and when unsupported. */
export function registerServiceWorker(): void {
  deleteLegacyCaches();
  if (started || typeof window === 'undefined' || !('serviceWorker' in navigator)) return;
  started = true;
  updateSW = registerSW({
    immediate: true,
    onNeedRefresh: () => set({ needRefresh: true }),
    onOfflineReady: () => {
      set({ offlineReady: true });
      // Informational only: don't leave it covering the page header.
      window.setTimeout(dismissOfflineReady, 6000);
    },
    onRegisteredSW(_url, reg) {
      // Re-check for a new version hourly while the app stays open.
      if (reg) window.setInterval(() => void reg.update().catch(() => undefined), 60 * 60 * 1000);
    },
    onRegisterError: (e) => console.warn('[pwa] service worker registration failed', e),
  });
}
