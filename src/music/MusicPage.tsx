// OWNER: music/offline agent. Route: /music/* (single page; tab + library live in the query string).
import { JellyImg } from '@/components/media/JellyImg';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { api, isNetworkError } from '@/api/jellyfin';
import type { BaseItemDto, GetItemsParams } from '@/api/types';
import { useApi } from '@/store/auth';
import { qk } from '@/lib/queryClient';
import { formatTicksClock } from '@/lib/time';
import { cx } from '@/lib/cx';
import { GlassButton } from '@/components/glass';
import { canDownloadItem, removeDownload, useDownloadRecord, useDownloadStore } from '@/offline/downloads';
import { useArtwork } from '@/offline/useArtwork';
import { useOnlineStatus } from '@/offline/useOnlineStatus';
import { MoreGlyph, NoteGlyph, PlayGlyph, ShuffleGlyph } from './icons';
import { useMusicPlayer } from './useMusicPlayer';
import { useAmbientFromItem } from '@/hooks/useAmbientFromItem';
import { useSwipeHandoff } from '@/lib/gestures/handoff';
import { useSegmentScrub } from '@/lib/gestures/useSegmentScrub';
import './music.css';

type Tab = 'albums' | 'artists' | 'playlists' | 'songs';
const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'albums', label: 'Albums' },
  { id: 'artists', label: 'Artists' },
  { id: 'playlists', label: 'Playlists' },
  { id: 'songs', label: 'Songs' },
];
const PAGE = 60;

const TRACK_PARAMS: GetItemsParams = {
  includeItemTypes: ['Audio'],
  recursive: true,
  sortBy: ['ParentIndexNumber', 'IndexNumber', 'SortName'],
  fields: ['PrimaryImageAspectRatio', 'MediaSources', 'ParentId'],
};

/** Fetch an album/playlist/artist's tracks in playback order. */
async function fetchTracks(item: BaseItemDto): Promise<BaseItemDto[]> {
  const base = { ...TRACK_PARAMS, limit: 1000 };
  if (item.Type === 'MusicAlbum') return (await api.getItems({ ...base, albumIds: [item.Id] })).Items;
  if (item.Type === 'MusicArtist') {
    return (await api.getItems({ ...base, artistIds: [item.Id], sortBy: ['Album', 'ParentIndexNumber', 'IndexNumber'] })).Items;
  }
  // Playlists keep their own order: query children without re-sorting.
  return (await api.getItems({ ...base, parentId: item.Id, sortBy: undefined, includeItemTypes: ['Audio'] })).Items;
}

async function playCollection(item: BaseItemDto): Promise<void> {
  const tracks = await fetchTracks(item);
  if (tracks.length) useMusicPlayer.getState().play(tracks, 0);
}

function Art({ item, size, round }: { item: BaseItemDto; size: number; round?: boolean }) {
  const art = useArtwork(item, size);
  return (
    <span className={cx('music-art', round && 'music-art--round')}>
      {art.src ? <JellyImg src={art.src} alt="" loading="lazy" onFail={art.onError} draggable={false} /> : <NoteGlyph width={28} height={28} />}
    </span>
  );
}

function Card({ item, round }: { item: BaseItemDto; round?: boolean }) {
  const [busy, setBusy] = useState(false);
  const sub =
    item.Type === 'MusicAlbum'
      ? item.AlbumArtist || item.Artists?.join(', ') || (item.ProductionYear ? String(item.ProductionYear) : '')
      : item.Type === 'Playlist'
        ? item.ChildCount
          ? `${item.ChildCount} songs`
          : 'Playlist'
        : 'Artist';
  const canPlay = item.Type !== 'MusicArtist';
  return (
    <div className="music-card">
      <Link to={`/item/${item.Id}`} className="music-card__link">
        <Art item={item} size={400} round={round} />
        <span className="music-card__title">{item.Name ?? 'Untitled'}</span>
        <span className="music-card__sub">{sub}</span>
      </Link>
      {canPlay ? (
        <button
          type="button"
          className="music-card__play"
          disabled={busy}
          aria-label={`Play ${item.Name ?? 'collection'}`}
          onClick={() => {
            setBusy(true);
            void playCollection(item).finally(() => setBusy(false));
          }}
        >
          <PlayGlyph width={18} height={18} />
        </button>
      ) : null}
    </div>
  );
}

function Row({ title, items }: { title: string; items: BaseItemDto[] | undefined }) {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  // Swipe pager edge hand-off (lib/gestures/handoff.ts).
  useSwipeHandoff(scrollerRef, items?.length ?? 0);
  if (!items?.length) return null;
  return (
    <section className="music-row" aria-label={title}>
      <h2 className="music-row__title">{title}</h2>
      <div ref={scrollerRef} className="music-row__scroller">
        {items.map((it) => (
          <Card key={it.Id} item={it} />
        ))}
      </div>
    </section>
  );
}

function SongRow({ track, onPlay }: { track: BaseItemDto; onPlay: () => void }) {
  const [menu, setMenu] = useState(false);
  const current = useMusicPlayer((s) => s.current?.Id === track.Id);
  const dl = useDownloadRecord(track.Id);
  const start = useDownloadStore((s) => s.start);
  const { enqueue, playNext } = useMusicPlayer.getState();
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(false);
    window.addEventListener('pointerdown', close);
    return () => window.removeEventListener('pointerdown', close);
  }, [menu]);
  return (
    <li className={cx('song', current && 'is-current')}>
      <button type="button" className="song__main" onClick={onPlay}>
        <Art item={track} size={96} />
        <span className="song__text">
          <span className="song__title">{track.Name ?? 'Unknown track'}</span>
          <span className="song__sub">
            {[track.Artists?.join(', ') || track.AlbumArtist, track.Album].filter(Boolean).join(' · ')}
            {dl?.status === 'done' ? ' · Downloaded' : ''}
          </span>
        </span>
        <span className="song__time">{formatTicksClock(track.RunTimeTicks)}</span>
      </button>
      <div className="song__menu-wrap" onPointerDown={(e) => e.stopPropagation()}>
        <button type="button" className="music-iconbtn" aria-label={`More options for ${track.Name ?? 'track'}`} aria-expanded={menu} onClick={() => setMenu((m) => !m)}>
          <MoreGlyph width={20} height={20} />
        </button>
        {menu ? (
          <div className="song__menu" role="menu">
            <button type="button" role="menuitem" onClick={() => { playNext(track); setMenu(false); }}>
              Play next
            </button>
            <button type="button" role="menuitem" onClick={() => { enqueue(track); setMenu(false); }}>
              Add to queue
            </button>
            {canDownloadItem(track) ? (
              dl?.status === 'done' ? (
                <button type="button" role="menuitem" onClick={() => { void removeDownload(track.Id); setMenu(false); }}>
                  Remove download
                </button>
              ) : (
                <button type="button" role="menuitem" disabled={dl?.status === 'downloading' || dl?.status === 'queued'} onClick={() => { start(track); setMenu(false); }}>
                  Download
                </button>
              )
            ) : null}
          </div>
        ) : null}
      </div>
    </li>
  );
}

function LoadMore({ onVisible, loading, hasMore }: { onVisible: () => void; loading: boolean; hasMore: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || !hasMore || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && onVisible(), { rootMargin: '400px' });
    io.observe(el);
    return () => io.disconnect();
  }, [hasMore, onVisible]);
  if (!hasMore) return null;
  return (
    <div ref={ref} className="music-more">
      <GlassButton size="sm" onClick={onVisible} disabled={loading}>
        {loading ? 'Loading...' : 'Load more'}
      </GlassButton>
    </div>
  );
}

function usePagedItems(params: GetItemsParams, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: [...qk.items(params), 'paged'],
    enabled,
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) => api.getItems({ ...params, startIndex: pageParam, limit: PAGE }, signal),
    getNextPageParam: (last, all) => {
      const loaded = all.reduce((n, p) => n + p.Items.length, 0);
      return loaded < last.TotalRecordCount && last.Items.length > 0 ? loaded : undefined;
    },
  });
}

export default function MusicPage() {
  const apiClient = useApi();
  const online = useOnlineStatus();
  const [params, setParams] = useSearchParams();
  const tab = (TABS.find((t) => t.id === params.get('tab'))?.id ?? 'albums') as Tab;
  const authed = apiClient.isAuthenticated;

  const views = useQuery({ queryKey: qk.views(), queryFn: ({ signal }) => api.getViews(signal), enabled: authed });
  const libs = useMemo(() => (views.data?.Items ?? []).filter((v) => v.CollectionType === 'music'), [views.data]);
  const libId = libs.find((l) => l.Id === params.get('lib'))?.Id ?? libs[0]?.Id;
  const ready = !!libId;

  // Music sections are switched by tapping or by dragging along the section control (thumb follows the finger). A
  // swipe on the content itself changes the main tab (pager), so the sections never trap the user inside Music.
  const tabsRef = useRef<HTMLDivElement | null>(null);
  useSegmentScrub(tabsRef, {
    count: TABS.length,
    index: Math.max(0, TABS.findIndex((t) => t.id === tab)),
    onSelect: (i) => setParam('tab', TABS[i]!.id),
  });

  const setParam = (key: string, value: string) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set(key, value);
        return next;
      },
      { replace: true },
    );

  const recent = useQuery({
    queryKey: [...qk.latest(libId), 'MusicAlbum'],
    queryFn: ({ signal }) => api.getLatest({ parentId: libId, includeItemTypes: ['MusicAlbum'], limit: 20 }, signal),
    enabled: ready && tab === 'albums',
  });
  const favParams: GetItemsParams = { parentId: libId, includeItemTypes: ['MusicAlbum'], isFavorite: true, sortBy: ['SortName'], limit: 20 };
  const favorites = useQuery({
    queryKey: qk.items(favParams),
    queryFn: ({ signal }) => api.getItems(favParams, signal),
    enabled: ready && tab === 'albums',
  });

  const base: GetItemsParams = {
    parentId: libId,
    recursive: true,
    sortBy: ['SortName'],
    sortOrder: 'Ascending',
    fields: ['PrimaryImageAspectRatio', 'ChildCount', 'MediaSources'],
  };
  const albums = usePagedItems({ ...base, includeItemTypes: ['MusicAlbum'] }, ready && tab === 'albums');
  const artists = usePagedItems({ ...base, includeItemTypes: ['MusicArtist'] }, ready && tab === 'artists');
  const playlists = usePagedItems(
    { includeItemTypes: ['Playlist'], mediaTypes: ['Audio'], recursive: true, sortBy: ['SortName'], fields: ['ChildCount', 'PrimaryImageAspectRatio'] },
    authed && tab === 'playlists',
  );
  const songs = usePagedItems({ ...base, includeItemTypes: ['Audio'] }, ready && tab === 'songs');

  const active = tab === 'albums' ? albums : tab === 'artists' ? artists : tab === 'playlists' ? playlists : songs;
  const items = useMemo(() => active.data?.pages.flatMap((p) => p.Items) ?? [], [active.data]);
  const songItems = useMemo(() => songs.data?.pages.flatMap((p) => p.Items) ?? [], [songs.data]);

  const ambientItem = (tab === 'albums' ? recent.data?.[0] : undefined) ?? items[0];
  useAmbientFromItem(ambientItem ?? (active.isLoading || recent.isLoading || views.isLoading ? undefined : null));

  const loadingLibs = views.isLoading;
  const noMusic = !loadingLibs && !views.isError && libs.length === 0 && tab !== 'playlists';
  const networkProblem = (views.isError && isNetworkError(views.error)) || !online;

  return (
    <div className="jg-page music-page">
      <header className="music-page__head">
        <h1>Music</h1>
        <GlassButton
          size="sm"
          icon={<ShuffleGlyph width={16} height={16} />}
          disabled={!ready || !online}
          onClick={() => {
            if (!libId) return;
            void api
              .getItems({ parentId: libId, includeItemTypes: ['Audio'], recursive: true, sortBy: ['Random'], limit: 100, fields: ['MediaSources'] })
              .then((r) => useMusicPlayer.getState().play(r.Items, 0));
          }}
        >
          Shuffle all
        </GlassButton>
      </header>

      {networkProblem ? (
        <div className="music-banner" role="status">
          {online ? 'Could not reach the server.' : 'You are offline.'} <Link to="/downloads">Play your downloaded music</Link>
        </div>
      ) : null}

      {libs.length > 1 ? (
        <div className="music-libs" role="group" aria-label="Music library">
          {libs.map((l) => (
            <button key={l.Id} type="button" className={cx('music-chip', l.Id === libId && 'is-active')} onClick={() => setParam('lib', l.Id)}>
              {l.Name}
            </button>
          ))}
        </div>
      ) : null}

      <div
        ref={tabsRef}
        className="music-tabs"
        role="tablist"
        aria-label="Music sections"
        style={{ ['--seg-count' as string]: String(TABS.length), ['--seg-index' as string]: String(Math.max(0, TABS.findIndex((t) => t.id === tab))) }}
      >
        <span className="music-tabs__thumb" aria-hidden="true" />
        {TABS.map((t) => (
          <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} className={cx('music-tab', tab === t.id && 'is-active')} onClick={() => setParam('tab', t.id)}>
            {t.label}
          </button>
        ))}
      </div>

      {loadingLibs ? <p className="jg-muted">Loading...</p> : null}
      {noMusic ? <p className="jg-muted">No music library found on this server.</p> : null}

      {tab === 'albums' && ready ? (
        <>
          <Row title="Recently added" items={recent.data} />
          <Row title="Favorite albums" items={favorites.data?.Items} />
        </>
      ) : null}

      {tab === 'songs' ? (
        <ul className="song-list">
          {songItems.map((t, i) => (
            <SongRow key={t.Id} track={t} onPlay={() => useMusicPlayer.getState().play(songItems, i)} />
          ))}
        </ul>
      ) : (
        <>
        {tab === 'albums' && ready && items.length ? <h2 className="music-row__title music-grid__title">All albums</h2> : null}
        <div className="music-grid">
          {items.map((it) => (
            <Card key={it.Id} item={it} round={tab === 'artists'} />
          ))}
        </div>
        </>
      )}

      {active.isError ? <p className="jg-error">Could not load this list.</p> : null}
      {active.isFetching && !items.length && !active.isError && (ready || tab === 'playlists') ? <p className="jg-muted">Loading...</p> : null}
      {!active.isFetching && !active.isError && !items.length && (ready || tab === 'playlists') ? <p className="jg-muted">Nothing here yet.</p> : null}
      <LoadMore hasMore={!!active.hasNextPage} loading={active.isFetchingNextPage} onVisible={() => !active.isFetchingNextPage && void active.fetchNextPage()} />
    </div>
  );
}
