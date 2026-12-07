// OWNER: arr integration. Radarr / Sonarr connection settings (persisted to localStorage key `jellyglass.arr`).
// Kept on logout on purpose: they belong to this device, not to the Jellyfin session. Settings > Integrations > Remove
// deletes them. The API key never leaves this store except in the X-Api-Key header (and the ?apikey= of local
// MediaCover image URLs, which are redacted wherever they are shown).
import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import type { ArrService, SonarrMonitor } from './types';

export const ARR_STORAGE_KEY = 'jellyglass.arr';

export interface ArrServiceConfig {
  /** Normalised base URL (scheme + host + port + optional URL base, no trailing slash). */
  url: string;
  apiKey: string;
  enabled: boolean;
}

/** Last choices in the request sheet, per service. */
export interface ArrAddPrefs {
  qualityProfileId?: number;
  rootFolderPath?: string;
  minimumAvailability?: string;
  monitored?: boolean;
  monitor?: SonarrMonitor;
  seriesType?: string;
  seasonFolder?: boolean;
  searchOnAdd?: boolean;
}

interface ArrState {
  radarr: ArrServiceConfig;
  sonarr: ArrServiceConfig;
  prefs: Record<ArrService, ArrAddPrefs>;
  setConfig: (service: ArrService, patch: Partial<ArrServiceConfig>) => void;
  remove: (service: ArrService) => void;
  setPrefs: (service: ArrService, patch: ArrAddPrefs) => void;
}

const empty = (): ArrServiceConfig => ({ url: '', apiKey: '', enabled: false });

export const useArrStore = create<ArrState>()(
  persist(
    (set) => ({
      radarr: empty(),
      sonarr: empty(),
      prefs: { radarr: {}, sonarr: {} },
      setConfig: (service, patch) => set((s) => ({ [service]: { ...s[service], ...patch } }) as Partial<ArrState>),
      remove: (service) =>
        set((s) => ({ [service]: empty(), prefs: { ...s.prefs, [service]: {} } }) as Partial<ArrState>),
      setPrefs: (service, patch) => set((s) => ({ prefs: { ...s.prefs, [service]: { ...s.prefs[service], ...patch } } })),
    }),
    {
      name: ARR_STORAGE_KEY,
      version: 1,
      storage: createJSONStorage(() => localStorage),
      partialize: (s) => ({ radarr: s.radarr, sonarr: s.sonarr, prefs: s.prefs }),
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as Partial<ArrState>;
        const cfg = (c: unknown): ArrServiceConfig => {
          const o = (c && typeof c === 'object' ? c : {}) as Partial<ArrServiceConfig>;
          return {
            url: typeof o.url === 'string' ? o.url : '',
            apiKey: typeof o.apiKey === 'string' ? o.apiKey : '',
            enabled: o.enabled === true,
          };
        };
        return {
          ...current,
          radarr: cfg(p.radarr),
          sonarr: cfg(p.sonarr),
          prefs: { radarr: { ...(p.prefs?.radarr ?? {}) }, sonarr: { ...(p.prefs?.sonarr ?? {}) } },
        };
      },
    },
  ),
);

export function isUsable(cfg: ArrServiceConfig | undefined): cfg is ArrServiceConfig {
  return !!cfg && cfg.enabled && !!cfg.url && !!cfg.apiKey;
}

/** The config for a service when it is enabled and complete, otherwise null. */
export function useArrConfig(service: ArrService): ArrServiceConfig | null {
  const cfg = useArrStore((s) => s[service]);
  return isUsable(cfg) ? cfg : null;
}

export function getArrConfig(service: ArrService): ArrServiceConfig | null {
  const cfg = useArrStore.getState()[service];
  return isUsable(cfg) ? cfg : null;
}

/** True when at least one service is usable. */
export function useArrAnyConfigured(): boolean {
  return useArrStore((s) => isUsable(s.radarr) || isUsable(s.sonarr));
}
