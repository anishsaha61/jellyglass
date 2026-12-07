// OWNER: arr integration. react-query hooks over src/arr/client.ts. Keys all start with 'arr' and include the service
// URL, so changing the connection refetches and `invalidateArr()` refreshes everything.
import { useMemo, useRef, useState } from 'react';
import { useMutation, useQueries, useQuery, type QueryClient } from '@tanstack/react-query';
import type { BaseItemDto } from '@/api/types';
import { useApi } from '@/store/auth';
import { useOnlineStatus } from '@/offline/useOnlineStatus';
import {
  ArrError,
  findMovie,
  findSeries,
  getCalendar,
  getMissing,
  getQualityProfiles,
  getQueue,
  getRootFolders,
  lookupMovies,
  lookupSeries,
  sendCommand,
} from './client';
import { useArrConfig, useArrStore, isUsable, type ArrServiceConfig } from './store';
import type { ArrMedia, ArrService, CalendarEntry, MissingEntry, QueueItem } from './types';

export const SERVICES: ArrService[] = ['radarr', 'sonarr'];

export const arrKeys = {
  all: ['arr'] as const,
  service: (s: ArrService) => ['arr', s] as const,
  lookup: (s: ArrService, url: string, term: string) => ['arr', s, url, 'lookup', term] as const,
  profiles: (s: ArrService, url: string) => ['arr', s, url, 'profiles'] as const,
  folders: (s: ArrService, url: string) => ['arr', s, url, 'folders'] as const,
  queue: (s: ArrService, url: string) => ['arr', s, url, 'queue'] as const,
  missing: (s: ArrService, url: string) => ['arr', s, url, 'missing'] as const,
  calendar: (s: ArrService, url: string, day: string) => ['arr', s, url, 'calendar', day] as const,
  match: (s: ArrService, url: string, ids: string) => ['arr', s, url, 'match', ids] as const,
};

/** Arr errors other than network blips are not worth retrying (CORS, 401, 404, validation). */
export function arrRetry(failureCount: number, error: unknown): boolean {
  if (error instanceof ArrError && error.kind !== 'timeout') return false;
  return failureCount < 1;
}

export function invalidateArr(qc: QueryClient, service?: ArrService, what?: 'queue' | 'lookup' | 'missing' | 'match' | 'calendar'): void {
  void qc.invalidateQueries({
    predicate: (q) => {
      const k = q.queryKey;
      if (k[0] !== 'arr') return false;
      if (service && k[1] !== service) return false;
      if (what && k[3] !== what) return false;
      return true;
    },
  });
}

/** Whole feature is hidden offline (and when nothing is configured). */
export function useArrAvailable(): { online: boolean; radarr: ArrServiceConfig | null; sonarr: ArrServiceConfig | null; any: boolean } {
  const online = useOnlineStatus();
  const radarr = useArrConfig('radarr');
  const sonarr = useArrConfig('sonarr');
  return { online, radarr, sonarr, any: online && !!(radarr || sonarr) };
}

export function useLookup(service: ArrService, term: string) {
  const cfg = useArrConfig(service);
  const online = useOnlineStatus();
  return useQuery({
    queryKey: arrKeys.lookup(service, cfg?.url ?? '', term),
    enabled: !!cfg && online && term.length >= 2,
    staleTime: 5 * 60_000,
    retry: arrRetry,
    queryFn: ({ signal }) => (service === 'radarr' ? lookupMovies(cfg, term, signal) : lookupSeries(cfg, term, signal)) as Promise<ArrMedia[]>,
  });
}

export function useProfiles(service: ArrService, enabled = true) {
  const cfg = useArrConfig(service);
  return useQuery({
    queryKey: arrKeys.profiles(service, cfg?.url ?? ''),
    enabled: !!cfg && enabled,
    staleTime: 10 * 60_000,
    retry: arrRetry,
    queryFn: ({ signal }) => getQualityProfiles(service, cfg, signal),
  });
}

export function useRootFolders(service: ArrService, enabled = true) {
  const cfg = useArrConfig(service);
  return useQuery({
    queryKey: arrKeys.folders(service, cfg?.url ?? ''),
    enabled: !!cfg && enabled,
    staleTime: 10 * 60_000,
    retry: arrRetry,
    queryFn: ({ signal }) => getRootFolders(service, cfg, signal),
  });
}

/**
 * Queue of both services. `intervalMs` polls only while the document is visible (react-query pauses
 * refetchInterval in the background by default; refetchIntervalInBackground stays false).
 */
export function useQueues(intervalMs: number | false = 5000) {
  const { online, radarr, sonarr } = useArrAvailable();
  const cfgs: Array<[ArrService, ArrServiceConfig | null]> = [
    ['radarr', radarr],
    ['sonarr', sonarr],
  ];
  const results = useQueries({
    queries: cfgs.map(([service, cfg]) => ({
      queryKey: arrKeys.queue(service, cfg?.url ?? ''),
      enabled: !!cfg && online,
      retry: arrRetry,
      staleTime: 2000,
      refetchInterval: intervalMs,
      refetchIntervalInBackground: false,
      queryFn: ({ signal }: { signal: AbortSignal }) => getQueue(service, cfg, signal),
    })),
  });
  return cfgs.map(([service, cfg], i) => ({ service, cfg, query: results[i]! }));
}

/** Number of items in both queues (Home chip badge). Polls every 30 s while visible. */
export function useQueueCount(): number {
  const queues = useQueues(30_000);
  return queues.reduce((n, q) => n + (q.query.data?.total ?? 0), 0);
}

export function useMissing() {
  const { online, radarr, sonarr } = useArrAvailable();
  const cfgs: Array<[ArrService, ArrServiceConfig | null]> = [
    ['radarr', radarr],
    ['sonarr', sonarr],
  ];
  const results = useQueries({
    queries: cfgs.map(([service, cfg]) => ({
      queryKey: arrKeys.missing(service, cfg?.url ?? ''),
      enabled: !!cfg && online,
      retry: arrRetry,
      queryFn: ({ signal }: { signal: AbortSignal }) => getMissing(service, cfg, signal),
    })),
  });
  return cfgs.map(([service, cfg], i) => ({ service, cfg, query: results[i]! }));
}

function dayKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Calendar from 7 days ago to 30 days ahead. */
export function useCalendar() {
  const { online, radarr, sonarr } = useArrAvailable();
  const range = useMemo(() => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - 7);
    const end = new Date(start);
    end.setDate(end.getDate() + 38);
    return { start, end, key: dayKey(start) };
  }, []);
  const cfgs: Array<[ArrService, ArrServiceConfig | null]> = [
    ['radarr', radarr],
    ['sonarr', sonarr],
  ];
  const results = useQueries({
    queries: cfgs.map(([service, cfg]) => ({
      queryKey: arrKeys.calendar(service, cfg?.url ?? '', range.key),
      enabled: !!cfg && online,
      retry: arrRetry,
      queryFn: ({ signal }: { signal: AbortSignal }) => getCalendar(service, cfg, range.start, range.end, signal),
    })),
  });
  return cfgs.map(([service, cfg], i) => ({ service, cfg, query: results[i]! }));
}

/** Provider ids of a Jellyfin item; fetched with Fields=ProviderIds when the detail payload lacks them. */
export function useProviderIds(item: BaseItemDto, enabled: boolean): Record<string, string> | undefined {
  const api = useApi();
  const has = !!item.ProviderIds && Object.keys(item.ProviderIds).length > 0;
  const q = useQuery({
    queryKey: ['jf', 'providerIds', item.Id],
    enabled: enabled && !has,
    staleTime: 30 * 60_000,
    queryFn: async ({ signal }) => {
      const r = await api.getItems({ ids: [item.Id], fields: ['ProviderIds'], limit: 1 }, signal);
      return r.Items[0]?.ProviderIds ?? {};
    },
  });
  return has ? item.ProviderIds : q.data;
}

function pid(ids: Record<string, string> | undefined, name: string): string | undefined {
  if (!ids) return undefined;
  const hit = Object.entries(ids).find(([k]) => k.toLowerCase() === name.toLowerCase());
  return hit?.[1] || undefined;
}

/** The Radarr movie / Sonarr series that matches a Jellyfin Movie / Series, or null. */
export function useArrMatch(item: BaseItemDto) {
  const online = useOnlineStatus();
  const service: ArrService | null = item.Type === 'Movie' ? 'radarr' : item.Type === 'Series' ? 'sonarr' : null;
  const cfg = useArrStore((s) => (service && isUsable(s[service]) ? s[service] : null));
  const ids = useProviderIds(item, !!service && !!cfg && online);
  const tmdb = pid(ids, 'Tmdb');
  const tvdb = pid(ids, 'Tvdb');
  const imdb = pid(ids, 'Imdb');
  const idKey = [tmdb, tvdb, imdb].map((x) => x ?? '').join('|');
  const queryKey = arrKeys.match(service ?? 'radarr', cfg?.url ?? '', idKey);
  const query = useQuery({
    queryKey,
    enabled: !!service && !!cfg && online && !!ids && !!(tmdb || tvdb || imdb),
    staleTime: 60_000,
    retry: arrRetry,
    queryFn: ({ signal }) => (service === 'radarr' ? findMovie(cfg, { tmdb, imdb }, signal) : findSeries(cfg, { tvdb, imdb, tmdb }, signal)) as Promise<ArrMedia | null>,
  });
  return { service, cfg, query, queryKey };
}

/**
 * "Search now" commands with no double submits: an id stays locked while its request is in flight and is then marked
 * as sent for the life of the component.
 */
export function useSearchCommand(onDone: (msg: string, ok: boolean) => void) {
  const [busy, setBusy] = useState<Record<string, 'pending' | 'sent'>>({});
  // Synchronous lock: several taps in the same frame must not each see the not-yet-rendered state.
  const locked = useRef(new Set<string>());
  const m = useMutation({
    mutationFn: async (v: { key: string; service: ArrService; body: { name: string } & Record<string, unknown>; label: string }) => {
      const cfg = useArrStore.getState()[v.service];
      return sendCommand(v.service, isUsable(cfg) ? cfg : null, v.body);
    },
    onMutate: (v) => setBusy((b) => ({ ...b, [v.key]: 'pending' })),
    onSuccess: (_r, v) => {
      setBusy((b) => ({ ...b, [v.key]: 'sent' }));
      onDone(`Searching for ${v.label}`, true);
    },
    onError: (e, v) => {
      locked.current.delete(v.key);
      setBusy((b) => {
        const n = { ...b };
        delete n[v.key];
        return n;
      });
      onDone(e instanceof Error ? `Search failed: ${e.message}` : 'Search failed', false);
    },
  });
  const run = (key: string, service: ArrService, body: { name: string } & Record<string, unknown>, label: string) => {
    if (busy[key] || locked.current.has(key)) return;
    locked.current.add(key);
    m.mutate({ key, service, body, label });
  };
  return { run, state: (key: string) => busy[key] };
}

export type { QueueItem, MissingEntry, CalendarEntry };
