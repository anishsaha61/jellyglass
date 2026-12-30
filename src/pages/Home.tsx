// OWNER: pages agent. Home: hero carousel, continue watching, library chips, per-library "Latest" rows.
import { useMemo, useRef, useState } from 'react';
import { useQueries, useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import type { BaseItemDto } from '@/api/types';
import { useApi, useAuth } from '@/store/auth';
import { qk } from '@/lib/queryClient';
import { formatRemaining } from '@/lib/time';
import {
  Hero,
  MediaCard,
  Row,
  Skeleton,
  StateMessage,
  episodeLabel,
  type CardShape,
} from '@/components/media';
import { GearIcon } from '@/components/media/icons';
import { cx } from '@/lib/cx';
import { isMixedContent, isNetworkError } from '@/api/jellyfin';
import { ServerAddressSheet } from '@/components/ServerAddressSheet';
import { useOnlineStatus } from '@/offline/useOnlineStatus';
import { useAmbientFromItem } from '@/hooks/useAmbientFromItem';
import { useBoxSets } from '@/hooks/useCollections';
import { RequestsChip } from '@/arr/RequestsChip';
import { useSwipeHandoff } from '@/lib/gestures/handoff';
import './Home.css';

const LATEST_TYPES = new Set(['movies', 'tvshows', 'music', 'homevideos', 'musicvideos']);

function latestShape(collectionType?: string): CardShape {
  return collectionType === 'music' ? 'square' : collectionType === 'homevideos' || collectionType === 'musicvideos' ? 'thumb' : 'poster';
}

function heroKey(item: BaseItemDto): string {
  return item.SeriesId ?? item.Id;
}

export default function Home() {
  const api = useApi();
  const userName = useAuth((s) => s.userName);

  const views = useQuery({ queryKey: qk.views(), queryFn: ({ signal }) => api.getViews(signal) });
  const resume = useQuery({ queryKey: qk.resume(), queryFn: ({ signal }) => api.getResumeItems({ limit: 16 }, signal) });
  const nextUp = useQuery({ queryKey: qk.nextUp(), queryFn: ({ signal }) => api.getNextUp({ limit: 16 }, signal) });

  // "Collections" chip: only when the user has BoxSets and no dedicated BoxSets library already shows up as a chip.
  const boxsets = useBoxSets();
  const showCollectionsChip =
    (boxsets.data?.Items.length ?? 0) > 0 && !(views.data?.Items ?? []).some((v) => v.CollectionType === 'boxsets');

  const latestViews = useMemo(
    () => (views.data?.Items ?? []).filter((v) => !v.CollectionType || LATEST_TYPES.has(v.CollectionType)),
    [views.data],
  );
  const latest = useQueries({
    queries: latestViews.map((v) => ({
      queryKey: qk.latest(v.Id),
      queryFn: ({ signal }: { signal: AbortSignal }) => api.getLatest({ parentId: v.Id, limit: 20 }, signal),
    })),
  });

  const continueItems = useMemo(() => {
    const resumed = resume.data?.Items ?? [];
    const resumedSeries = new Set(resumed.map((i) => i.SeriesId).filter(Boolean));
    const seen = new Set(resumed.map((i) => i.Id));
    const next = (nextUp.data?.Items ?? []).filter((i) => {
      if (seen.has(i.Id)) return false;
      if (i.SeriesId && resumedSeries.has(i.SeriesId)) return false;
      seen.add(i.Id);
      return true;
    });
    return [
      ...resumed.map((item) => ({ item, kind: 'resume' as const })),
      ...next.map((item) => ({ item, kind: 'next' as const })),
    ];
  }, [resume.data, nextUp.data]);

  const heroItems = useMemo(() => {
    const out: BaseItemDto[] = [];
    const keys = new Set<string>();
    const hasBackdrop = (i: BaseItemDto) => !!api.imageUrl(i, 'Backdrop', { maxWidth: 16 });
    const push = (i: BaseItemDto) => {
      if (out.length >= 6 || keys.has(heroKey(i)) || !hasBackdrop(i)) return;
      keys.add(heroKey(i));
      out.push(i);
    };
    (resume.data?.Items ?? []).slice(0, 3).forEach(push);
    latest.forEach((q, idx) => {
      const ct = latestViews[idx]?.CollectionType;
      if (ct === 'music') return;
      (q.data ?? [])
        .filter((i) => i.Type === 'Movie' || i.Type === 'Series' || i.Type === 'Episode')
        .slice(0, 2)
        .forEach(push);
    });
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resume.data, latest.map((q) => q.dataUpdatedAt).join(','), latestViews, api]);

  const [heroActive, setHeroActive] = useState<BaseItemDto | null>(null);
  // Ambient wallpaper follows the hero; null (accent fallback) once we know there is no hero.
  useAmbientFromItem(heroItems.length ? (heroActive ?? heroItems[0]) : resume.isLoading || latest.some((q) => q.isLoading) ? undefined : null);

  const online = useOnlineStatus();
  const [editServer, setEditServer] = useState(false);
  const chipsRef = useRef<HTMLElement | null>(null);
  useSwipeHandoff(chipsRef, views.data?.Items.length ?? -1);
  const initialLoading = views.isLoading;
  const heroLoading = resume.isLoading || latest.some((q) => q.isLoading);

  // Offline, react-query pauses fetches (no error, endless skeletons): show the offline state instead.
  if (views.isError || (!online && !views.data)) {
    const unreachable = online && isNetworkError(views.error);
    const url = api.serverUrl ?? 'your server';
    return (
      <div className="jg-page home">
        <StateMessage
          tone="error"
          title={online ? "Couldn't load your libraries" : "You're offline"}
          message={
            unreachable
              ? `No answer from ${url}.${isMixedContent(url) ? ' If the server now uses https, update its address.' : ''}`
              : online
                ? views.error instanceof Error
                  ? views.error.message
                  : undefined
                : 'Your server cannot be reached right now.'
          }
          onRetry={online ? () => void views.refetch() : undefined}
        >
          {unreachable ? (
            <button type="button" className="link-button" onClick={() => setEditServer(true)}>
              Change server address
            </button>
          ) : null}
          {!online || unreachable ? (
            <Link to="/downloads" className="state-message__link">
              Open your downloads
            </Link>
          ) : null}
        </StateMessage>
        <ServerAddressSheet open={editServer} onClose={() => setEditServer(false)} />
      </div>
    );
  }

  return (
    <div className={cx('jg-page home', (heroItems.length > 0 || heroLoading) && 'home--hero')}>
      <header className="home__header">
        <div>
          <p className="home__eyebrow jg-muted">Welcome back</p>
          <h1 className="home__title">{userName ?? 'Home'}</h1>
        </div>
        <Link to="/settings" className="home__settings glass glass--control" aria-label="Settings">
          <GearIcon />
        </Link>
      </header>

      {heroItems.length ? (
        <Hero items={heroItems} onActiveChange={setHeroActive} />
      ) : heroLoading ? (
        <Skeleton className="home__hero-skeleton" />
      ) : null}

      {initialLoading ? (
        <div className="home__chips" aria-hidden="true">
          <Skeleton style={{ width: 90, height: 32, borderRadius: 999 }} />
          <Skeleton style={{ width: 90, height: 32, borderRadius: 999 }} />
        </div>
      ) : views.data?.Items.length ? (
        <nav ref={chipsRef} className="home__chips" aria-label="Libraries">
          {views.data.Items.map((v) => (
            <Link key={v.Id} to={`/library/${v.Id}`} className="chip glass glass--control">
              {v.Name}
            </Link>
          ))}
          {showCollectionsChip ? (
            <Link to="/collections" className="chip glass glass--control">
              Collections
            </Link>
          ) : null}
          <RequestsChip />
        </nav>
      ) : null}

      {continueItems.length || resume.isLoading || nextUp.isLoading ? (
        <Row
          title="Continue Watching"
          loading={resume.isLoading && nextUp.isLoading}
          skeletonShape="thumb"
          error={resume.isError && !continueItems.length ? 'Could not load your watch history.' : null}
          onRetry={() => void resume.refetch()}
        >
          {continueItems.map(({ item, kind }) => (
            <MediaCard
              key={item.Id}
              item={item}
              shape="thumb"
              subtitle={
                kind === 'resume'
                  ? [item.Type === 'Episode' ? episodeLabel(item) : '', formatRemaining(item.RunTimeTicks, item.UserData?.PlaybackPositionTicks)]
                      .filter(Boolean)
                      .join(' · ')
                  : ['Next up', item.Type === 'Episode' ? episodeLabel(item) : ''].filter(Boolean).join(' · ')
              }
            />
          ))}
        </Row>
      ) : null}

      {initialLoading ? <Row title="Latest" loading /> : null}
      {latestViews.map((v, i) => {
        const q = latest[i];
        const items = q?.data ?? [];
        if (q && !q.isLoading && !q.isError && !items.length) return null;
        const shape = latestShape(v.CollectionType);
        return (
          <Row
            key={v.Id}
            title={`Latest in ${v.Name ?? 'library'}`}
            to={`/library/${v.Id}`}
            loading={!q || q.isLoading}
            skeletonShape={shape}
            error={q?.isError ? `Could not load latest in ${v.Name ?? 'this library'}.` : null}
            onRetry={() => void q?.refetch()}
          >
            {items.map((item) => (
              <MediaCard key={item.Id} item={item} shape={shape} />
            ))}
          </Row>
        );
      })}

      {!initialLoading && views.data && !views.data.Items.length ? (
        <StateMessage title="No libraries yet" message="Your Jellyfin account doesn't have access to any libraries." />
      ) : null}
    </div>
  );
}
