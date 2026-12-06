// OWNER: pages agent. Jellyfin collections (BoxSets): list, members, and "which collection is this movie in".
//
// Jellyfin has NO reverse lookup (jellyfin-web only goes BoxSet -> children via `/Items?ParentId=<boxsetId>`; a movie's own
// ParentId is its library folder, and movies do not carry the TMDb collection id). So membership is resolved like this:
//   1. one request for the user's BoxSets   GET /Items?IncludeItemTypes=BoxSet&Recursive=true            (cached 10 min)
//   2. one request per BoxSet for members   GET /Items?ParentId=<boxsetId>                              (cached 10 min,
//      the SAME query the collection page and the "More in ..." row render from, so nothing is fetched twice)
//   3. a movieId -> boxsetIds map built from those results (cached)
// Total = 1 + N requests (N = number of BoxSets, capped at MAX_BOXSETS, 4 in flight at a time) the first time any movie detail
// page opens in a 10 minute window; afterwards 0. Nothing runs at startup, offline, or for non-movie items.
import { useMemo } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { BaseItemDto } from '@/api/types';
import type { JellyfinClient } from '@/api/jellyfin';
import { useApi } from '@/store/auth';
import { qk } from '@/lib/queryClient';
import { useOnlineStatus } from '@/offline/useOnlineStatus';

export const MAX_BOXSETS = 100;
const STALE = 10 * 60_000;
const CONCURRENCY = 4;

/** Release order: PremiereDate, else ProductionYear, else last; ties by SortName/Name. */
export function sortByRelease<T extends BaseItemDto>(items: readonly T[]): T[] {
  const when = (i: BaseItemDto): number => {
    const d = i.PremiereDate ? Date.parse(i.PremiereDate) : NaN;
    if (Number.isFinite(d)) return d;
    return i.ProductionYear ? Date.UTC(i.ProductionYear, 0, 1) : Number.POSITIVE_INFINITY;
  };
  const name = (i: BaseItemDto) => (i.SortName ?? i.Name ?? '').toLowerCase();
  return [...items].sort((a, b) => {
    const x = when(a);
    const y = when(b);
    if (x !== y) return x < y ? -1 : 1;
    return name(a).localeCompare(name(b));
  });
}

function fetchBoxSets(api: JellyfinClient, signal?: AbortSignal) {
  return api.getItems(
    { includeItemTypes: ['BoxSet'], recursive: true, sortBy: ['SortName'], sortOrder: 'Ascending', limit: MAX_BOXSETS },
    signal,
  );
}

function collectionItemsOptions(api: JellyfinClient, boxsetId: string) {
  return {
    queryKey: qk.collectionItems(boxsetId),
    staleTime: STALE,
    queryFn: ({ signal }: { signal?: AbortSignal }) =>
      api.getItems({ parentId: boxsetId, sortBy: ['PremiereDate', 'ProductionYear', 'SortName'], sortOrder: 'Ascending', limit: 500 }, signal),
  };
}

/** The user's BoxSets (name order). */
export function useBoxSets(enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: qk.boxsets(),
    enabled,
    staleTime: STALE,
    queryFn: ({ signal }) => fetchBoxSets(api, signal),
  });
}

/** Members of one BoxSet in release order. */
export function useCollectionItems(boxsetId: string | undefined) {
  const api = useApi();
  const q = useQuery({
    ...collectionItemsOptions(api, boxsetId ?? ''),
    enabled: !!boxsetId,
  });
  const items = useMemo(() => sortByRelease(q.data?.Items ?? []), [q.data]);
  return { ...q, items };
}

async function scanMembership(api: JellyfinClient, qc: QueryClient, boxsets: BaseItemDto[]): Promise<Record<string, string[]>> {
  const map: Record<string, string[]> = {};
  const queue = [...boxsets];
  const worker = async () => {
    for (let b = queue.shift(); b; b = queue.shift()) {
      try {
        const res = await qc.fetchQuery(collectionItemsOptions(api, b.Id));
        for (const child of res.Items) (map[child.Id] ??= []).push(b.Id);
      } catch {
        /* one broken collection must not hide the others */
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));
  return map;
}

/** BoxSets (usually 0 or 1) that contain `movieId`. Lazy: only runs when `enabled`, online. */
export function useMovieCollections(movieId: string, enabled: boolean): BaseItemDto[] {
  const api = useApi();
  const qc = useQueryClient();
  const online = useOnlineStatus();
  const active = enabled && online;
  const boxsets = useBoxSets(active);
  const list = boxsets.data?.Items;
  const ids = useMemo(() => (list ?? []).map((b) => b.Id).join(','), [list]);
  const membership = useQuery({
    queryKey: qk.collectionMembership(ids),
    enabled: active && !!list?.length,
    staleTime: STALE,
    queryFn: () => scanMembership(api, qc, list ?? []),
  });
  return useMemo(() => {
    const mine = membership.data?.[movieId];
    if (!mine?.length || !list) return [];
    return list.filter((b) => mine.includes(b.Id));
  }, [membership.data, list, movieId]);
}
