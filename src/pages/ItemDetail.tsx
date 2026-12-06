// OWNER: pages agent. Item detail for Movie, Series, Season, Episode, BoxSet, MusicAlbum, MusicArtist, Audio, Playlist.
import { JellyImg } from '@/components/media/JellyImg';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, Navigate, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import type { BaseItemDto } from '@/api/types';
import { useApi } from '@/store/auth';
import { qk } from '@/lib/queryClient';
import { GlassButton } from '@/components/glass';
import { formatRuntime } from '@/lib/time';
import { useMusicPlayer } from '@/music/useMusicPlayer';
import { useParallax } from '@/hooks/useParallax';
import { useAmbientFromItem } from '@/hooks/useAmbientFromItem';
import { cx } from '@/lib/cx';
import { useCollectionItems, useMovieCollections } from '@/hooks/useCollections';
import {
  CastRow,
  EpisodeList,
  ItemActions,
  MediaCard,
  PosterGrid,
  Row,
  Skeleton,
  StateMessage,
  TrackList,
  episodeLabel,
  isVideoPlayable,
  watchHref,
} from '@/components/media';
import { BackIcon } from '@/components/media/icons';
import './ItemDetail.css';

const SIMILAR_TYPES = new Set(['Movie', 'Series', 'MusicAlbum', 'MusicArtist', 'BoxSet']);

function describeMedia(item: BaseItemDto): string {
  const source = item.MediaSources?.[0];
  const streams = source?.MediaStreams ?? item.MediaStreams ?? [];
  const video = streams.find((s) => s.Type === 'Video');
  const audio = streams.find((s) => s.Type === 'Audio' && s.IsDefault) ?? streams.find((s) => s.Type === 'Audio');
  const res = video?.Height ? (video.Height >= 2000 ? '4K' : video.Height >= 1000 ? '1080p' : video.Height >= 700 ? '720p' : `${video.Height}p`) : '';
  const ch = audio?.Channels ? (audio.Channels > 2 ? `${audio.Channels - 1}.1` : audio.Channels === 2 ? 'Stereo' : 'Mono') : '';
  return [res, video?.Codec?.toUpperCase(), audio?.Codec?.toUpperCase(), ch, source?.Container?.toUpperCase()].filter(Boolean).join(' · ');
}

function yearRange(item: BaseItemDto): string {
  if (!item.ProductionYear) return '';
  if (item.Type !== 'Series') return String(item.ProductionYear);
  const end = item.EndDate ? new Date(item.EndDate).getFullYear() : null;
  if (end && end !== item.ProductionYear) return `${item.ProductionYear} – ${end}`;
  if (!end && item.Status === 'Continuing') return `${item.ProductionYear} – Present`;
  return String(item.ProductionYear);
}

export default function ItemDetail() {
  const { id = '' } = useParams();
  const api = useApi();
  const item = useQuery({ queryKey: qk.item(id), queryFn: ({ signal }) => api.getItem(id, signal) });
  useAmbientFromItem(item.data ?? (item.isError ? null : undefined));

  if (item.isError) {
    return (
      <div className="jg-page">
        <StateMessage
          tone="error"
          title="Couldn't load this item"
          message={item.error instanceof Error ? item.error.message : undefined}
          onRetry={() => void item.refetch()}
        />
      </div>
    );
  }
  if (!item.data) {
    return (
      <div className="jg-page detail detail--loading" role="status" aria-label="Loading">
        <Skeleton className="detail__skeleton-hero" />
        <Skeleton className="skeleton--line" style={{ width: '60%', height: 28 }} />
        <Skeleton className="skeleton--line" style={{ width: '40%' }} />
        <Skeleton className="skeleton--line" style={{ width: '90%', height: 60 }} />
      </div>
    );
  }
  const t = item.data.Type;
  if (t === 'Folder' || t === 'CollectionFolder' || t === 'UserView') return <Navigate to={`/library/${id}`} replace />;
  // Collections have their own canonical route (same page component).
  if (t === 'BoxSet' && !window.location.pathname.startsWith('/collection/')) return <Navigate to={`/collection/${id}`} replace />;
  return <Detail key={item.data.Id} item={item.data} />;
}

function Detail({ item }: { item: BaseItemDto }) {
  const api = useApi();
  const navigate = useNavigate();
  const [sp, setSp] = useSearchParams();
  const heroRef = useRef<HTMLDivElement | null>(null);
  useParallax(heroRef);
  const [expanded, setExpanded] = useState(false);

  const id = item.Id;
  const type = item.Type;
  const isSeries = type === 'Series';
  const isSeason = type === 'Season';
  const isEpisode = type === 'Episode';
  const isAlbum = type === 'MusicAlbum';
  const isArtist = type === 'MusicArtist';
  const isPlaylist = type === 'Playlist';
  const isAudio = type === 'Audio';
  const isBoxSet = type === 'BoxSet';
  const seriesId = isSeries ? id : item.SeriesId;

  // ---- queries ----
  const seasons = useQuery({
    queryKey: qk.seasons(id),
    enabled: isSeries,
    queryFn: ({ signal }) => api.getSeasons(id, signal),
  });
  const nextUp = useQuery({
    queryKey: [...qk.nextUp(), id],
    enabled: isSeries,
    queryFn: ({ signal }) => api.getNextUp({ seriesId: id, limit: 1 }, signal),
  });
  const seasonList = useMemo(() => seasons.data?.Items ?? [], [seasons.data]);
  const nextEp = nextUp.data?.Items[0];
  const defaultSeasonId = useMemo(() => {
    if (!isSeries || !seasons.isSuccess || nextUp.isLoading) return undefined;
    if (nextEp?.SeasonId && seasonList.some((s) => s.Id === nextEp.SeasonId)) return nextEp.SeasonId;
    return (seasonList.find((s) => (s.IndexNumber ?? 0) >= 1) ?? seasonList[0])?.Id;
  }, [isSeries, seasons.isSuccess, nextUp.isLoading, nextEp, seasonList]);
  const requestedSeason = sp.get('season');
  const selectedSeasonId = requestedSeason && seasonList.some((s) => s.Id === requestedSeason) ? requestedSeason : defaultSeasonId;

  const episodeSeasonId = isSeries ? selectedSeasonId : isSeason ? id : isEpisode ? item.SeasonId : undefined;
  const episodes = useQuery({
    queryKey: qk.episodes(seriesId ?? id, episodeSeasonId),
    enabled: !!seriesId && !!episodeSeasonId,
    queryFn: ({ signal }) => api.getEpisodes(seriesId!, { seasonId: episodeSeasonId }, signal),
  });
  const episodeItems = episodes.data?.Items ?? [];

  const children = useQuery({
    queryKey: qk.items({ detailChildren: id, type }),
    enabled: isAlbum || isPlaylist,
    queryFn: ({ signal }) =>
      api.getItems(
        isAlbum
          ? { parentId: id, includeItemTypes: ['Audio'], sortBy: ['ParentIndexNumber', 'IndexNumber', 'SortName'], sortOrder: 'Ascending', limit: 500 }
          : { parentId: id, limit: 1000 },
        signal,
      ),
  });
  const artistAlbums = useQuery({
    queryKey: qk.items({ detailAlbumsOf: id }),
    enabled: isArtist,
    queryFn: ({ signal }) =>
      api.getItems(
        { albumArtistIds: [id], includeItemTypes: ['MusicAlbum'], recursive: true, sortBy: ['ProductionYear', 'SortName'], sortOrder: 'Descending', limit: 200 },
        signal,
      ),
  });
  const similar = useQuery({
    queryKey: qk.similar(id),
    enabled: SIMILAR_TYPES.has(type),
    queryFn: ({ signal }) => api.getSimilar(id, 14, signal),
  });

  // BoxSet members share the cache with the "More in <collection>" row (see hooks/useCollections.ts).
  const collection = useCollectionItems(isBoxSet ? id : undefined);
  const childItems = isBoxSet ? collection.items : (children.data?.Items ?? []);
  // Movies: which collection(s) is this film in? Lazy + cached; renders nothing when there is none.
  const movieCollections = useMovieCollections(id, type === 'Movie');
  const tracks = isAlbum || isPlaylist ? childItems.filter((c) => c.Type === 'Audio' || c.MediaType === 'Audio') : [];
  const playlistHasVideo = isPlaylist && childItems.some((c) => c.MediaType === 'Video');
  const currentTrackId = useMusicPlayer((s) => s.current?.Id ?? null);

  // ---- play target ----
  const playTarget: BaseItemDto | undefined = isSeries
    ? (nextEp ?? episodeItems[0])
    : isSeason
      ? (episodeItems.find((e) => (e.UserData?.PlaybackPositionTicks ?? 0) > 0) ?? episodeItems.find((e) => !e.UserData?.Played) ?? episodeItems[0])
      : isBoxSet
        ? collectionPlayTarget(childItems)
        : isVideoPlayable(item)
          ? item
          : undefined;
  const resumeTicks = playTarget?.UserData?.PlaybackPositionTicks ?? 0;

  let onPlay: (() => void) | undefined;
  let playLabel = 'Play';
  if (playTarget && (isVideoPlayable(playTarget))) {
    playLabel = resumeTicks > 0 ? 'Resume' : 'Play';
    if (isBoxSet) playLabel = resumeTicks > 0 ? `Resume ${playTarget.Name ?? ''}`.trim() : childItems.every((c) => !c.UserData?.Played) ? 'Play first' : 'Play first unwatched';
    if ((isSeries || isSeason) && playTarget.Type === 'Episode') {
      const lbl = episodeLabel(playTarget);
      if (lbl) playLabel = `${resumeTicks > 0 ? 'Resume' : 'Play'} ${lbl}`;
    }
    onPlay = () => navigate(watchHref(playTarget));
  } else if ((isAlbum || isPlaylist) && tracks.length && !playlistHasVideo) {
    onPlay = () => useMusicPlayer.getState().play(tracks, 0);
  } else if (isAudio) {
    onPlay = () => useMusicPlayer.getState().play([item], 0);
  } else if (isArtist) {
    onPlay = () => {
      void api
        .getItems({ albumArtistIds: [id], includeItemTypes: ['Audio'], recursive: true, sortBy: ['Album', 'ParentIndexNumber', 'IndexNumber'], limit: 300 })
        .then((r) => r.Items.length && useMusicPlayer.getState().play(r.Items, 0))
        .catch(() => undefined);
    };
  }

  // ---- presentation ----
  const hasBackdrop = !!api.imageUrl(item, 'Backdrop', { maxWidth: 16 });
  const backdrop =
    api.imageUrl(item, 'Backdrop', { maxWidth: 1600 }) ?? (isArtist ? undefined : api.imageUrl(item, 'Thumb', { maxWidth: 1280 }));
  const logo = api.imageUrl(item, 'Logo', { maxWidth: 600 });
  const squareArt = isAlbum || isArtist || isAudio || isPlaylist;
  const poster = isEpisode ? undefined : api.imageUrl(item, 'Primary', { maxWidth: 480 });
  const ratingLine: string[] = [];
  const rangeText = yearRange(item);
  if (isEpisode) {
    const lbl = episodeLabel(item);
    if (lbl) ratingLine.push(lbl);
    if (item.PremiereDate) ratingLine.push(new Date(item.PremiereDate).toLocaleDateString());
  } else if (rangeText) ratingLine.push(rangeText);
  if (isAlbum && item.AlbumArtist) ratingLine.unshift(item.AlbumArtist);
  if (isAudio && (item.Artists?.length || item.AlbumArtist)) ratingLine.unshift(item.Artists?.join(', ') || item.AlbumArtist || '');
  const runtime = formatRuntime(
    isAlbum || isPlaylist ? tracks.reduce((sum, t) => sum + (t.RunTimeTicks ?? 0), 0) || item.RunTimeTicks : item.RunTimeTicks,
  );
  if (runtime && !isSeries && !isArtist && !isBoxSet) ratingLine.push(runtime);
  if ((isAlbum || isPlaylist) && tracks.length) ratingLine.push(`${tracks.length} tracks`);
  if (isSeries && item.ChildCount) ratingLine.push(`${item.ChildCount} ${item.ChildCount === 1 ? 'season' : 'seasons'}`);
  if (isBoxSet && childItems.length) ratingLine.push(`${childItems.length} items`);

  const people = item.People ?? [];
  const directors = people.filter((p) => p.Type === 'Director').map((p) => p.Name);
  const writers = people.filter((p) => p.Type === 'Writer').map((p) => p.Name);
  const mediaInfo = isVideoPlayable(item) ? describeMedia(item) : '';
  const overview = item.Overview ?? '';
  const longOverview = overview.length > 280;

  const downloadTargets: BaseItemDto[] = isAlbum
    ? tracks
    : item.Type === 'Movie' || isEpisode || isAudio
      ? [item]
      : [];

  const goBack = () => {
    const idx = (window.history.state as { idx?: number } | null)?.idx ?? 0;
    if (idx > 0) navigate(-1);
    else navigate('/');
  };

  const title = isSeason ? (item.SeriesName ?? item.Name) : item.Name;

  return (
    <article className={cx('detail', squareArt && 'detail--music')}>
      <div className="detail__backdrop" ref={heroRef} aria-hidden="true">
        {backdrop && (hasBackdrop || !squareArt) ? <JellyImg className="detail__backdrop-img" src={backdrop} alt="" decoding="async" /> : null}
        <div className="detail__backdrop-scrim" />
      </div>

      <div className="detail__nav">
        <GlassButton size="sm" lens icon={<BackIcon width={18} height={18} />} onClick={goBack} aria-label="Back">
          Back
        </GlassButton>
      </div>

      <header className="detail__head">
        {poster ? (
          <div className={cx('detail__poster', squareArt && 'detail__poster--square')}>
            <JellyImg src={poster} alt="" decoding="async" />
          </div>
        ) : null}
        <div className="detail__info">
          {isEpisode && item.SeriesId ? (
            <Link to={`/item/${item.SeriesId}`} className="detail__crumb">
              {item.SeriesName}
              {item.SeasonName ? ` · ${item.SeasonName}` : ''}
            </Link>
          ) : null}
          {isSeason && seriesId ? (
            <Link to={`/item/${seriesId}`} className="detail__crumb">
              {item.Name}
            </Link>
          ) : null}
          {isAudio && item.AlbumId ? (
            <Link to={`/item/${item.AlbumId}`} className="detail__crumb">
              {item.Album}
            </Link>
          ) : null}
          {logo && !isEpisode ? (
            <JellyImg className="detail__logo" src={logo} alt={title ?? ''} decoding="async" />
          ) : (
            <h1 className="detail__title">{isEpisode ? item.Name : title}</h1>
          )}
          {logo && !isEpisode ? <h1 className="jg-visually-hidden">{title}</h1> : null}
          <p className="detail__meta">
            {ratingLine.filter(Boolean).join(' · ')}
            {item.OfficialRating ? <span className="detail__badge">{item.OfficialRating}</span> : null}
            {item.CommunityRating ? (
              <span className="detail__rating" aria-label={`Community rating ${item.CommunityRating.toFixed(1)} out of 10`}>
                ★ {item.CommunityRating.toFixed(1)}
              </span>
            ) : null}
          </p>
          {item.Taglines?.[0] ? <p className="detail__tagline">{item.Taglines[0]}</p> : null}
          <ItemActions item={item} onPlay={onPlay} playLabel={playLabel} downloadTargets={downloadTargets} />
        </div>
      </header>

      <div className="detail__body">
        {overview ? (
          <div className="detail__overview">
            <p className={cx(!expanded && longOverview && 'is-clamped')}>{overview}</p>
            {longOverview ? (
              <button type="button" className="link-button" onClick={() => setExpanded((v) => !v)} aria-expanded={expanded}>
                {expanded ? 'Show less' : 'Show more'}
              </button>
            ) : null}
          </div>
        ) : null}

        {item.Genres?.length ? (
          <ul className="detail__genres" aria-label="Genres">
            {item.Genres.map((g) => (
              <li key={g} className="chip glass glass--control">
                {g}
              </li>
            ))}
          </ul>
        ) : null}

        <dl className="detail__facts">
          {directors.length ? (
            <>
              <dt>Director</dt>
              <dd>{directors.join(', ')}</dd>
            </>
          ) : null}
          {writers.length ? (
            <>
              <dt>Writers</dt>
              <dd>{writers.slice(0, 4).join(', ')}</dd>
            </>
          ) : null}
          {item.Studios?.length ? (
            <>
              <dt>Studio</dt>
              <dd>{item.Studios.map((s) => s.Name).filter(Boolean).slice(0, 3).join(', ')}</dd>
            </>
          ) : null}
          {mediaInfo ? (
            <>
              <dt>Media</dt>
              <dd>{mediaInfo}</dd>
            </>
          ) : null}
        </dl>
      </div>

      {/* Series: season tabs + episodes */}
      {isSeries ? (
        <section className="detail__section">
          {seasons.isError ? (
            <StateMessage tone="error" title="Couldn't load seasons" onRetry={() => void seasons.refetch()} />
          ) : (
            <>
              <div className="detail__tabs" role="tablist" aria-label="Seasons">
                {seasons.isLoading
                  ? [0, 1, 2].map((i) => <Skeleton key={i} style={{ width: 84, height: 32, borderRadius: 999 }} />)
                  : seasonList.map((s) => (
                      <button
                        key={s.Id}
                        type="button"
                        role="tab"
                        aria-selected={s.Id === selectedSeasonId}
                        className={cx('chip', 'glass', 'glass--control', s.Id === selectedSeasonId && 'is-active')}
                        onClick={() =>
                          setSp(
                            (prev) => {
                              const n = new URLSearchParams(prev);
                              n.set('season', s.Id);
                              return n;
                            },
                            { replace: true },
                          )
                        }
                      >
                        {s.Name ?? `Season ${s.IndexNumber ?? ''}`}
                      </button>
                    ))}
              </div>
              <EpisodesBlock query={episodes} items={episodeItems} />
            </>
          )}
        </section>
      ) : null}

      {isSeason ? (
        <section className="detail__section">
          <h2 className="detail__h2">Episodes</h2>
          <EpisodesBlock query={episodes} items={episodeItems} />
        </section>
      ) : null}

      {isEpisode && episodeItems.length > 1 ? (
        <section className="detail__section">
          <h2 className="detail__h2">More from {item.SeasonName ?? 'this season'}</h2>
          <EpisodeList episodes={episodeItems.filter((e) => e.Id !== id)} />
        </section>
      ) : null}

      {/* Music */}
      {isAlbum || isPlaylist ? (
        <section className="detail__section">
          {children.isLoading ? (
            <Skeleton style={{ height: 240 }} />
          ) : children.isError ? (
            <StateMessage tone="error" title="Couldn't load tracks" onRetry={() => void children.refetch()} />
          ) : playlistHasVideo ? (
            <PosterGrid items={childItems} />
          ) : (
            <TrackList
              tracks={tracks}
              activeId={currentTrackId}
              showArtist={isPlaylist || (isAlbum && !!item.AlbumArtist && tracks.some((t) => t.Artists?.[0] && t.Artists[0] !== item.AlbumArtist))}
              onPlay={(i) => useMusicPlayer.getState().play(tracks, i)}
            />
          )}
        </section>
      ) : null}

      {isArtist ? (
        <section className="detail__section">
          <h2 className="detail__h2">Albums</h2>
          {artistAlbums.isLoading ? (
            <Skeleton style={{ height: 180 }} />
          ) : artistAlbums.isError ? (
            <StateMessage tone="error" title="Couldn't load albums" onRetry={() => void artistAlbums.refetch()} />
          ) : (
            <PosterGrid items={artistAlbums.data?.Items ?? []} shape="square" />
          )}
        </section>
      ) : null}

      {/* Collections */}
      {isBoxSet ? (
        <section className="detail__section">
          <h2 className="detail__h2">In this collection</h2>
          {collection.isLoading ? (
            <Skeleton style={{ height: 240 }} />
          ) : collection.isError ? (
            <StateMessage tone="error" title="Couldn't load collection" onRetry={() => void collection.refetch()} />
          ) : (
            <PosterGrid items={childItems} />
          )}
        </section>
      ) : null}

      {movieCollections.slice(0, 2).map((c) => (
        <CollectionRow key={c.Id} boxset={c} currentId={id} />
      ))}

      {people.length ? <CastRow people={people} /> : null}

      {SIMILAR_TYPES.has(type) && (similar.isLoading || (similar.data?.Items.length ?? 0) > 0) ? (
        <Row
          title="More like this"
          loading={similar.isLoading}
          skeletonShape={isAlbum || isArtist ? 'square' : 'poster'}
          error={similar.isError ? 'Could not load suggestions.' : null}
          onRetry={() => void similar.refetch()}
        >
          {(similar.data?.Items ?? []).map((s) => (
            <MediaCard key={s.Id} item={s} />
          ))}
        </Row>
      ) : null}

    </article>
  );
}

/** Resume the member in progress, else the first unwatched, else the first one. */
function collectionPlayTarget(items: BaseItemDto[]): BaseItemDto | undefined {
  const playable = items.filter(isVideoPlayable);
  return (
    playable.find((i) => (i.UserData?.PlaybackPositionTicks ?? 0) > 0) ??
    playable.find((i) => !i.UserData?.Played) ??
    playable[0]
  );
}

/** "More in <Collection>": release-ordered posters, current film marked, header links to the collection page. */
function CollectionRow({ boxset, currentId }: { boxset: BaseItemDto; currentId: string }) {
  const { items, isLoading } = useCollectionItems(boxset.Id);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  // Long collections: bring the current film into view (horizontal only, never scrolls the page).
  useEffect(() => {
    const track = wrapRef.current?.querySelector<HTMLElement>('.row__track');
    const cur = track?.querySelector<HTMLElement>('.media-card--current');
    if (track && cur) track.scrollLeft = Math.max(0, cur.offsetLeft - (track.clientWidth - cur.offsetWidth) / 2);
  }, [items.length]);
  if (!isLoading && items.length < 2) return null;
  return (
    <div ref={wrapRef} className="detail__collection">
      <Row title={`More in ${boxset.Name ?? 'this collection'}`} to={`/collection/${boxset.Id}`} loading={isLoading}>
        {items.map((m) => {
          const current = m.Id === currentId;
          return (
            <MediaCard
              key={m.Id}
              item={m}
              className={current ? 'media-card--current' : undefined}
              subtitle={current ? ['Current', m.ProductionYear].filter(Boolean).join(' · ') : undefined}
              showProgress={!current}
            />
          );
        })}
      </Row>
    </div>
  );
}

function EpisodesBlock({
  query,
  items,
}: {
  query: { isLoading: boolean; isError: boolean; isFetching: boolean; refetch: () => unknown; fetchStatus: string };
  items: BaseItemDto[];
}) {
  if (query.isError) return <StateMessage tone="error" title="Couldn't load episodes" onRetry={() => void query.refetch()} />;
  if (query.isLoading && query.fetchStatus !== 'idle')
    return (
      <div className="episode-list" role="status" aria-label="Loading episodes">
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} style={{ height: 84 }} />
        ))}
      </div>
    );
  return <EpisodeList episodes={items} />;
}
