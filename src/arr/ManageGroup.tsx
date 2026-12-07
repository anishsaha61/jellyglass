// OWNER: arr integration. "Manage in Radarr / Sonarr" group on the Jellyfin detail page of a Movie or Series.
// Matches the item by provider ids (Tmdb / Tvdb / Imdb). Renders nothing when there is no match, the service is not
// configured or the device is offline.
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { BaseItemDto } from '@/api/types';
import { GlassButton, GlassInput, GlassSheet, GlassToast } from '@/components/glass';
import { cx } from '@/lib/cx';
import { deleteMedia, explainArrError, formatBytes, isArrError, seasonPatch, updateMovie, updateSeries } from './client';
import { useOnlineStatus } from '@/offline/useOnlineStatus';
import { invalidateArr, useArrMatch, useSearchCommand } from './hooks';
import { InteractiveSearchSheet, ListSearchIcon } from './InteractiveSearchSheet';
import { getArrConfig } from './store';
import { SERVICE_LABEL, type ArrMedia, type ArrMovie, type ArrSeries, type ArrService, type SearchSubject } from './types';
import '@/pages/Settings.css';
import './arr.css';

export function ManageGroup({ item }: { item: BaseItemDto }) {
  const { service, cfg, query, queryKey } = useArrMatch(item);
  const [toast, setToast] = useState<string | null>(null);
  if (!service || !cfg) return null;
  if (query.isError) {
    // A real connection problem is worth one quiet line; "not found" is just "no match".
    if (isArrError(query.error) && query.error.kind === 'notfound') return null;
    const x = explainArrError(query.error, service);
    return (
      <section className="detail__section arr-manage">
        <h2 className="settings__h2">Manage in {SERVICE_LABEL[service]}</h2>
        <div className="settings__group">
          <div className="settings__row arr-error">
            <span className="arr-item__text">
              <strong className="arr-error__title">{x.title}</strong>
              <span className="jg-muted arr-error__detail">{x.fixes[0] ?? x.detail}</span>
            </span>
            <button type="button" className="link-button" onClick={() => void query.refetch()}>
              Retry
            </button>
          </div>
        </div>
      </section>
    );
  }
  if (!query.data) return null;
  return (
    <>
      <ManageBody service={service} media={query.data} matchKey={queryKey} onMessage={setToast} />
      <GlassToast open={!!toast} onClose={() => setToast(null)}>
        {toast}
      </GlassToast>
    </>
  );
}

function ManageBody({
  service,
  media,
  matchKey,
  onMessage,
}: {
  service: ArrService;
  media: ArrMedia;
  matchKey: readonly unknown[];
  onMessage: (m: string) => void;
}) {
  const qc = useQueryClient();
  const name = SERVICE_LABEL[service];
  const [confirmDelete, setConfirmDelete] = useState(false);
  const cmd = useSearchCommand((m) => onMessage(m));
  const online = useOnlineStatus();
  const [isearch, setIsearch] = useState<SearchSubject | null>(null);

  const update = useMutation({
    mutationFn: async (patch: Record<string, unknown>) => {
      const cfg = getArrConfig(service);
      return media.kind === 'movie' ? updateMovie(cfg, media, patch) : updateSeries(cfg, media, patch);
    },
    onSuccess: (next) => {
      qc.setQueryData(matchKey, next);
      invalidateArr(qc, service, 'missing');
    },
    onError: (e) => onMessage(`Couldn't update ${name}: ${explainArrError(e, service).title}`),
  });

  const searchKey = `${service}:${media.id}`;
  const searchState = cmd.state(searchKey);
  const startSearch = () =>
    media.id &&
    cmd.run(searchKey, service, media.kind === 'movie' ? { name: 'MoviesSearch', movieIds: [media.id] } : { name: 'SeriesSearch', seriesId: media.id }, media.title);

  const openInteractive = (initialSeason?: number) => {
    if (!media.id) return;
    setIsearch(
      media.kind === 'movie'
        ? { kind: 'target', target: { kind: 'movie', service: 'radarr', movieId: media.id, title: media.title, label: media.year ? String(media.year) : undefined } }
        : { kind: 'series', service: 'sonarr', seriesId: media.id, title: media.title, seasons: media.seasons, initialSeason },
    );
  };

  const monitored = media.monitored === true;
  return (
    <section className="detail__section arr-manage" aria-label={`Manage in ${name}`}>
      <h2 className="settings__h2">Manage in {name}</h2>
      <div className="settings__group">
        <label className="settings__row arr-form__row">
          <span className="settings__label">
            Monitored
            <small className="jg-muted settings__hint">
              {monitored ? `${name} grabs new and missing releases automatically.` : `${name} ignores this ${media.kind === 'movie' ? 'movie' : 'series'}.`}
            </small>
          </span>
          <input
            type="checkbox"
            role="switch"
            className="settings__switch"
            checked={monitored}
            disabled={update.isPending}
            onChange={(e) => update.mutate({ monitored: e.target.checked })}
          />
        </label>
        {media.kind === 'movie' ? (
          <MovieFacts movie={media} />
        ) : (
          <SeriesFacts
            series={media}
            disabled={update.isPending}
            onSeason={(n, m) => update.mutate(seasonPatch(media, n, m))}
            onInteractive={online ? (n) => openInteractive(n) : undefined}
          />
        )}
        <div className="settings__row arr-actions">
          <button type="button" className="arr-action" disabled={!!searchState || !media.id} onClick={startSearch}>
            {searchState === 'pending'
              ? 'Starting search…'
              : searchState
                ? 'Search started'
                : media.kind === 'movie'
                  ? media.hasFile
                    ? 'Search for a better release'
                    : 'Search for movie'
                  : 'Search for missing episodes'}
          </button>
          {online ? (
            <button type="button" className="arr-action" disabled={!media.id} onClick={() => openInteractive()} aria-label={`Interactive search in ${name}`}>
              <ListSearchIcon />
              Interactive search
            </button>
          ) : null}
        </div>
        <button type="button" className="settings__row settings__row--button settings__row--danger" onClick={() => setConfirmDelete(true)}>
          Delete from {name}
        </button>
      </div>
      {isearch && online ? <InteractiveSearchSheet subject={isearch} onClose={() => setIsearch(null)} onMessage={onMessage} /> : null}
      <DeleteSheet open={confirmDelete} service={service} media={media} matchKey={matchKey} onClose={() => setConfirmDelete(false)} onMessage={onMessage} />
    </section>
  );
}

function MovieFacts({ movie }: { movie: ArrMovie }) {
  const file = movie.movieFile;
  return (
    <div className="settings__row">
      <span className="settings__label">File</span>
      <span className="settings__value">
        {movie.hasFile ? [file?.quality, formatBytes(file?.size ?? movie.sizeOnDisk)].filter(Boolean).join(' · ') || 'On disk' : 'Missing'}
      </span>
    </div>
  );
}

function SeriesFacts({ series, disabled, onSeason, onInteractive }: { series: ArrSeries; disabled: boolean; onSeason: (n: number, monitored: boolean) => void; onInteractive?: (season: number) => void }) {
  const st = series.statistics;
  const missing = Math.max(0, (st?.episodeCount ?? 0) - (st?.episodeFileCount ?? 0));
  return (
    <>
      <div className="settings__row">
        <span className="settings__label">Missing episodes</span>
        <span className={cx('settings__value', missing > 0 && 'arr-warn-text')}>{missing}</span>
      </div>
      <div className="settings__row">
        <span className="settings__label">On disk</span>
        <span className="settings__value">
          {[st?.episodeFileCount !== undefined ? `${st.episodeFileCount}/${st.totalEpisodeCount ?? st.episodeCount ?? '?'} episodes` : '', formatBytes(st?.sizeOnDisk)].filter(Boolean).join(' · ') || '-'}
        </span>
      </div>
      {series.seasons.map((s) => {
        const have = s.statistics?.episodeFileCount;
        const total = s.statistics?.totalEpisodeCount ?? s.statistics?.episodeCount;
        return (
          <label key={s.seasonNumber} className="settings__row arr-form__row">
            <span className="settings__label">
              {s.seasonNumber === 0 ? 'Specials' : `Season ${s.seasonNumber}`}
              {have !== undefined && total !== undefined ? <small className="jg-muted settings__hint">{`${have}/${total} episodes`}</small> : null}
            </span>
            {onInteractive ? (
              <button
                type="button"
                className="arr-season-search"
                aria-label={`Interactive search for ${s.seasonNumber === 0 ? 'specials' : `season ${s.seasonNumber}`}`}
                onClick={(e) => {
                  e.preventDefault();
                  onInteractive(s.seasonNumber);
                }}
              >
                <ListSearchIcon />
              </button>
            ) : null}
            <input
              type="checkbox"
              role="switch"
              aria-label={`Monitor ${s.seasonNumber === 0 ? 'specials' : `season ${s.seasonNumber}`}`}
              className="settings__switch"
              checked={s.monitored}
              disabled={disabled}
              onChange={(e) => onSeason(s.seasonNumber, e.target.checked)}
            />
          </label>
        );
      })}
    </>
  );
}

function DeleteSheet({
  open,
  service,
  media,
  matchKey,
  onClose,
  onMessage,
}: {
  open: boolean;
  service: ArrService;
  media: ArrMedia;
  matchKey: readonly unknown[];
  onClose: () => void;
  onMessage: (m: string) => void;
}) {
  const qc = useQueryClient();
  const name = SERVICE_LABEL[service];
  const [deleteFiles, setDeleteFiles] = useState(false);
  const [typed, setTyped] = useState('');
  const size = media.kind === 'movie' ? (media.movieFile?.size ?? media.sizeOnDisk) : media.statistics?.sizeOnDisk;
  const confirmWord = 'delete';
  const ok = typed.trim().toLowerCase() === confirmWord;
  const del = useMutation({
    mutationFn: () => deleteMedia(service, getArrConfig(service), media.id!, deleteFiles),
    onSuccess: () => {
      qc.setQueryData(matchKey, null);
      invalidateArr(qc, service);
      onMessage(`Deleted ${media.title} from ${name}${deleteFiles ? ' and removed its files' : ''}`);
      close();
    },
    onError: (e) => onMessage(`Couldn't delete: ${explainArrError(e, service).title}`),
  });
  function close() {
    setTyped('');
    setDeleteFiles(false);
    onClose();
  }
  return (
    <GlassSheet open={open} onClose={del.isPending ? undefined : close} title={`Delete from ${name}?`} aria-label={`Confirm delete from ${name}`}>
      <p className="jg-muted arr-confirm__text">
        {name} will stop tracking <strong>{media.title}</strong>. This cannot be undone from Jellyglass.
      </p>
      <div className="settings__group arr-form__group">
        <label className="settings__row arr-form__row">
          <span className="settings__label">
            Also delete files from disk
            <small className="jg-muted settings__hint">{size ? `${formatBytes(size)} will be permanently deleted.` : 'Files on disk will be permanently deleted.'}</small>
          </span>
          <input type="checkbox" role="switch" className="settings__switch" checked={deleteFiles} onChange={(e) => setDeleteFiles(e.target.checked)} />
        </label>
      </div>
      <GlassInput
        className="arr-confirm__input"
        label={`Type "${confirmWord}" to confirm`}
        value={typed}
        onChange={(e) => setTyped(e.target.value)}
        autoCapitalize="off"
        autoComplete="off"
        spellCheck={false}
      />
      <div className="arr-sheet__actions">
        <GlassButton onClick={close} disabled={del.isPending}>
          Cancel
        </GlassButton>
        <GlassButton className="glass-button--danger" disabled={!ok || del.isPending || !media.id} onClick={() => del.mutate()}>
          {del.isPending ? 'Deleting…' : deleteFiles ? 'Delete with files' : 'Delete'}
        </GlassButton>
      </div>
    </GlassSheet>
  );
}

