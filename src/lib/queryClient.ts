// OWNER: foundation (core). Shared react-query client + query key conventions.
import { QueryClient } from '@tanstack/react-query';
import { ApiError } from '@/api/jellyfin';

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 60_000,
      gcTime: 10 * 60_000,
      refetchOnWindowFocus: false,
      retry: (failureCount, error) => {
        if (error instanceof ApiError && error.status >= 400 && error.status < 500) return false;
        return failureCount < 2;
      },
    },
  },
});

/**
 * Query key factory. Always build keys through this so invalidation works across agents.
 * Every key starts with 'jf' so logout can clear everything.
 */
export const qk = {
  all: ['jf'] as const,
  views: () => ['jf', 'views'] as const,
  resume: (mediaType = 'Video') => ['jf', 'resume', mediaType] as const,
  nextUp: () => ['jf', 'nextUp'] as const,
  latest: (parentId?: string) => ['jf', 'latest', parentId ?? 'all'] as const,
  items: (params: object) => ['jf', 'items', params] as const,
  item: (id: string) => ['jf', 'item', id] as const,
  seasons: (seriesId: string) => ['jf', 'seasons', seriesId] as const,
  episodes: (seriesId: string, seasonId?: string) => ['jf', 'episodes', seriesId, seasonId ?? 'all'] as const,
  similar: (id: string) => ['jf', 'similar', id] as const,
  search: (term: string) => ['jf', 'search', term] as const,
  boxsets: () => ['jf', 'boxsets'] as const,
  collectionItems: (boxsetId: string) => ['jf', 'collection', boxsetId] as const,
  collectionMembership: (boxsetIds: string) => ['jf', 'collection-membership', boxsetIds] as const,
};
