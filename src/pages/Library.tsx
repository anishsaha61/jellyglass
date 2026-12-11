// OWNER: pages agent. Library grid: infinite scroll, sort, filters (unplayed/favorites/genre), view-type control.
import { useCallback, useMemo, useRef } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useParams, useSearchParams } from 'react-router-dom';
import type { BaseItemDto, GetItemsParams, ItemSortBy, ItemType, QueryResult, SortOrder } from '@/api/types';
import { useApi } from '@/store/auth';
import { qk } from '@/lib/queryClient';
import { Chip, PosterGrid, Segmented, SkeletonGrid, StateMessage, type CardShape } from '@/components/media';
import { GlassHeaderSurface } from '@/components/glass/GlassHeaderSurface';
import { useAmbientFromItem } from '@/hooks/useAmbientFromItem';
import { useSwipeSwitch } from '@/lib/gestures/useSwipeSwitch';
import './Library.css';

const PAGE_SIZE = 60;

interface ViewKind {
  value: string;
  label: string;
  types?: ItemType[];
  shape: CardShape;
  /** Non-recursive listing (folders). */
  flat?: boolean;
}

function viewKindsFor(collectionType?: string): ViewKind[] {
  switch (collectionType) {
    case 'movies':
      return [
        { value: 'movies', label: 'Movies', types: ['Movie'], shape: 'poster' },
        { value: 'collections', label: 'Collections', types: ['BoxSet'], shape: 'poster' },
      ];
    case 'tvshows':
      return [{ value: 'shows', label: 'Shows', types: ['Series'], shape: 'poster' }];
    case 'music':
      return [
        { value: 'albums', label: 'Albums', types: ['MusicAlbum'], shape: 'square' },
        { value: 'artists', label: 'Artists', types: ['MusicArtist'], shape: 'square' },
      ];
    case 'boxsets':
      return [{ value: 'collections', label: 'Collections', types: ['BoxSet'], shape: 'poster' }];
    case 'musicvideos':
      return [{ value: 'videos', label: 'Videos', types: ['MusicVideo'], shape: 'thumb' }];
    case 'homevideos':
      return [{ value: 'all', label: 'All', shape: 'thumb', flat: true }];
    default:
      return [{ value: 'all', label: 'All', shape: 'poster', flat: true }];
  }
}

const SORTS: Record<string, { label: string; by: ItemSortBy[]; defaultOrder: SortOrder }> = {
  name: { label: 'Name', by: ['SortName'], defaultOrder: 'Ascending' },
  added: { label: 'Date added', by: ['DateCreated', 'SortName'], defaultOrder: 'Descending' },
  year: { label: 'Release year', by: ['PremiereDate', 'ProductionYear', 'SortName'], defaultOrder: 'Descending' },
  rating: { label: 'Rating', by: ['CommunityRating', 'SortName'], defaultOrder: 'Descending' },
};

export default function Library() {
  const { id = '' } = useParams();
  const api = useApi();
  const [sp, setSp] = useSearchParams();

  const library = useQuery({ queryKey: qk.item(id), queryFn: ({ signal }) => api.getItem(id, signal) });
  const kinds = useMemo(() => viewKindsFor(library.data?.CollectionType), [library.data?.CollectionType]);
  const kind = kinds.find((k) => k.value === sp.get('view')) ?? kinds[0];

  const sortKey = SORTS[sp.get('sort') ?? ''] ? (sp.get('sort') as string) : 'name';
  const sort = SORTS[sortKey]!;
  const order: SortOrder = sp.get('order') === 'desc' ? 'Descending' : sp.get('order') === 'asc' ? 'Ascending' : sort.defaultOrder;
  const unplayed = sp.get('unplayed') === '1';
  const favorites = sp.get('fav') === '1';
  const genre = sp.get('genre') ?? '';
  const isMusic = library.data?.CollectionType === 'music';

  const update = useCallback(
    (patch: Record<string, string | null>) => {
      setSp(
        (prev) => {
          const next = new URLSearchParams(prev);
          for (const [k, v] of Object.entries(patch)) {
            if (v === null || v === '') next.delete(k);
            else next.set(k, v);
          }
          return next;
        },
        { replace: true },
      );
    },
    [setSp],
  );

  const params: GetItemsParams = useMemo(
    () => ({
      parentId: id,
      includeItemTypes: kind?.types,
      recursive: kind?.flat ? false : true,
      sortBy: sort.by,
      sortOrder: order,
      filters: unplayed ? ['IsUnplayed'] : undefined,
      isFavorite: favorites ? true : undefined,
      genres: genre ? [genre] : undefined,
    }),
    [id, kind, sort, order, unplayed, favorites, genre],
  );

  const enabled = !!library.data && !!kind;
  const items = useInfiniteQuery({
    queryKey: qk.items({ ...params, infinite: true }),
    enabled,
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) => api.getItems({ ...params, startIndex: pageParam, limit: PAGE_SIZE }, signal),
    getNextPageParam: (last, all) => {
      const loaded = all.reduce((n, p) => n + p.Items.length, 0);
      return last.Items.length > 0 && loaded < last.TotalRecordCount ? loaded : undefined;
    },
  });

  const genres = useQuery({
    queryKey: ['jf', 'genres', id, kind?.value ?? ''],
    enabled: enabled && !isMusic,
    staleTime: 5 * 60_000,
    queryFn: ({ signal }) =>
      api.request<QueryResult<BaseItemDto>>('/Genres', {
        query: { userId: api.userId, parentId: id, includeItemTypes: kind?.types, sortBy: 'SortName' },
        signal,
      }),
  });

  // Swipe the grid left/right to switch view (Movies | Collections ...), same as tapping the segmented control.
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const kindIndex = Math.max(0, kinds.findIndex((k) => k.value === kind?.value));
  useSwipeSwitch(bodyRef, {
    surface: 'section:library',
    index: kindIndex,
    count: kinds.length,
    onSwitch: (i) => {
      const k = kinds[i];
      if (k) update({ view: k.value, genre: null });
    },
  });

  const flat = useMemo(() => items.data?.pages.flatMap((p) => p.Items) ?? [], [items.data]);
  useAmbientFromItem(items.isLoading ? undefined : (flat[0] ?? null));
  const total = items.data?.pages[0]?.TotalRecordCount;
  const { fetchNextPage, hasNextPage, isFetchingNextPage } = items;
  const loadMore = useCallback(() => void fetchNextPage(), [fetchNextPage]);

  if (library.isError) {
    return (
      <div className="jg-page">
        <StateMessage
          tone="error"
          title="Couldn't open this library"
          message={library.error instanceof Error ? library.error.message : undefined}
          onRetry={() => void library.refetch()}
        />
      </div>
    );
  }

  const filtered = unplayed || favorites || !!genre;
  const genreNames = (genres.data?.Items ?? []).map((g) => g.Name).filter((n): n is string => !!n);

  return (
    <div className="jg-page library">
      <div className="library__bar">
        <GlassHeaderSurface />
        <div className="library__heading">
          <h1 className="library__title">{library.data?.Name ?? ' '}</h1>
          {total != null ? <span className="jg-muted library__count">{total.toLocaleString()} {total === 1 ? 'item' : 'items'}</span> : null}
        </div>
        {kinds.length > 1 ? (
          <Segmented
            label="View"
            options={kinds.map((k) => ({ value: k.value, label: k.label }))}
            value={kind?.value ?? ''}
            onChange={(v) => update({ view: v, genre: null })}
          />
        ) : null}
        <div className="library__controls">
          <label className="library__select">
            <span className="jg-visually-hidden">Sort by</span>
            <select
              className="glass glass--control"
              value={sortKey}
              onChange={(e) => update({ sort: e.target.value === 'name' ? null : e.target.value, order: null })}
            >
              {Object.entries(SORTS).map(([k, s]) => (
                <option key={k} value={k}>
                  {s.label}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="chip glass glass--control"
            aria-label={order === 'Ascending' ? 'Ascending order, switch to descending' : 'Descending order, switch to ascending'}
            onClick={() => update({ order: order === 'Ascending' ? 'desc' : 'asc' })}
          >
            {order === 'Ascending' ? '↑ Asc' : '↓ Desc'}
          </button>
          {!isMusic ? (
            <Chip active={unplayed} onClick={() => update({ unplayed: unplayed ? null : '1' })}>
              Unplayed
            </Chip>
          ) : null}
          <Chip active={favorites} onClick={() => update({ fav: favorites ? null : '1' })}>
            Favorites
          </Chip>
          {genreNames.length ? (
            <label className="library__select">
              <span className="jg-visually-hidden">Genre</span>
              <select className="glass glass--control" value={genre} onChange={(e) => update({ genre: e.target.value })}>
                <option value="">All genres</option>
                {genreNames.map((g) => (
                  <option key={g} value={g}>
                    {g}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {filtered ? (
            <button type="button" className="link-button" onClick={() => update({ unplayed: null, fav: null, genre: null })}>
              Clear filters
            </button>
          ) : null}
        </div>
      </div>

      <div ref={bodyRef} className="library__body">
        {items.isError ? (
          <StateMessage
            tone="error"
            title="Couldn't load items"
            message={items.error instanceof Error ? items.error.message : undefined}
            onRetry={() => void items.refetch()}
          />
        ) : !enabled || items.isLoading ? (
          <SkeletonGrid shape={kind?.shape ?? 'poster'} />
        ) : (
          <PosterGrid
            items={flat}
            shape={kind?.shape ?? 'poster'}
            hasMore={!!hasNextPage}
            loadingMore={isFetchingNextPage}
            onLoadMore={loadMore}
            empty={
              <StateMessage
                title={filtered ? 'No matches' : 'This library is empty'}
                message={filtered ? 'Try removing a filter.' : undefined}
              >
                {filtered ? (
                  <button type="button" className="link-button" onClick={() => update({ unplayed: null, fav: null, genre: null })}>
                    Clear filters
                  </button>
                ) : null}
              </StateMessage>
            }
          />
        )}
      </div>
    </div>
  );
}
