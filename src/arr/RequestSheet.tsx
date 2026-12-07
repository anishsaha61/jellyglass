// OWNER: arr integration. "Request" sheet: add a lookup result to Radarr (movie) or Sonarr (series).
// Remembers the last quality profile / root folder / options per service (useArrStore.prefs).
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { GlassButton, GlassSheet } from '@/components/glass';
import { cx } from '@/lib/cx';
import { addMovie, addSeries, explainArrError, formatBytes, isArrError } from './client';
import { invalidateArr, useProfiles, useRootFolders, useSearchCommand } from './hooks';
import { useArrStore, getArrConfig } from './store';
import { ArrPoster } from './ArrPoster';
import { SERVICE_LABEL, type ArrMedia, type ArrService, type SonarrMonitor } from './types';
import '@/pages/Settings.css';
import './arr.css';

const MONITOR_OPTIONS: Array<{ value: SonarrMonitor; label: string }> = [
  { value: 'all', label: 'All episodes' },
  { value: 'future', label: 'Future episodes' },
  { value: 'missing', label: 'Missing episodes' },
  { value: 'existing', label: 'Existing episodes' },
  { value: 'firstSeason', label: 'First season' },
  { value: 'latestSeason', label: 'Latest season' },
  { value: 'none', label: 'None' },
];
const AVAILABILITY = [
  { value: 'announced', label: 'Announced' },
  { value: 'inCinemas', label: 'In cinemas' },
  { value: 'released', label: 'Released' },
];
const SERIES_TYPES = [
  { value: 'standard', label: 'Standard' },
  { value: 'daily', label: 'Daily' },
  { value: 'anime', label: 'Anime' },
];

export function mediaStatus(m: ArrMedia): { label: string; tone: 'ok' | 'info' | 'muted' } {
  if (!m.id) return { label: 'Not added', tone: 'muted' };
  if (m.kind === 'movie') {
    if (m.hasFile) return { label: 'In library', tone: 'ok' };
    return m.monitored ? { label: 'Added · monitored', tone: 'info' } : { label: 'Added · not monitored', tone: 'muted' };
  }
  const files = m.statistics?.episodeFileCount ?? 0;
  const wanted = m.statistics?.episodeCount ?? 0;
  if (files > 0 && files >= wanted) return { label: 'In library', tone: 'ok' };
  return m.monitored ? { label: files > 0 ? `Added · ${files}/${wanted} episodes` : 'Added · monitored', tone: 'info' } : { label: 'Added · not monitored', tone: 'muted' };
}

function Row({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <label className="settings__row arr-form__row">
      <span className="settings__label">
        {label}
        {hint ? <small className="jg-muted settings__hint">{hint}</small> : null}
      </span>
      {children}
    </label>
  );
}

function Switch({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return <input type="checkbox" role="switch" aria-label={label} className="settings__switch" checked={checked} onChange={(e) => onChange(e.target.checked)} />;
}

export function RequestSheet({
  media,
  service,
  onClose,
  onMessage,
}: {
  media: ArrMedia | null;
  service: ArrService;
  onClose: () => void;
  onMessage: (msg: string) => void;
}) {
  const open = !!media;
  const qc = useQueryClient();
  const prefs = useArrStore((s) => s.prefs[service]);
  const setPrefs = useArrStore((s) => s.setPrefs);
  const exists = !!media?.id;
  const profiles = useProfiles(service, open && !exists);
  const folders = useRootFolders(service, open && !exists);
  const name = SERVICE_LABEL[service];

  const [profileId, setProfileId] = useState<number | undefined>(prefs.qualityProfileId);
  const [folder, setFolder] = useState<string | undefined>(prefs.rootFolderPath);
  const [monitored, setMonitored] = useState(prefs.monitored ?? true);
  const [availability, setAvailability] = useState(prefs.minimumAvailability ?? 'released');
  const [monitor, setMonitor] = useState<SonarrMonitor>(prefs.monitor ?? 'all');
  const [seriesType, setSeriesType] = useState(prefs.seriesType ?? 'standard');
  const [seasonFolder, setSeasonFolder] = useState(prefs.seasonFolder ?? true);
  const [search, setSearch] = useState(prefs.searchOnAdd ?? true);
  const [error, setError] = useState<string | null>(null);

  // Reset per opened item; fall back to the first profile / folder when the remembered one no longer exists.
  useEffect(() => {
    setError(null);
    if (media?.kind === 'series' && media.seriesType && !prefs.seriesType) setSeriesType(media.seriesType);
  }, [media, prefs.seriesType]);
  const profileList = profiles.data ?? [];
  const folderList = folders.data ?? [];
  const effectiveProfile = profileList.some((p) => p.id === profileId) ? profileId : profileList[0]?.id;
  const effectiveFolder = folderList.some((f) => f.path === folder) ? folder : folderList[0]?.path;

  const add = useMutation({
    mutationFn: async () => {
      if (!media || effectiveProfile === undefined || !effectiveFolder) throw new Error('Choose a quality profile and a root folder.');
      const cfg = getArrConfig(service);
      if (media.kind === 'movie') {
        return addMovie(cfg, media, {
          qualityProfileId: effectiveProfile,
          rootFolderPath: effectiveFolder,
          monitored,
          minimumAvailability: availability,
          searchForMovie: search && monitored,
        });
      }
      return addSeries(cfg, media, {
        qualityProfileId: effectiveProfile,
        rootFolderPath: effectiveFolder,
        monitored,
        monitor,
        seriesType,
        seasonFolder,
        searchForMissingEpisodes: search && monitored && monitor !== 'none',
      });
    },
    onSuccess: () => {
      setPrefs(service, {
        qualityProfileId: effectiveProfile,
        rootFolderPath: effectiveFolder,
        monitored,
        minimumAvailability: availability,
        monitor,
        seriesType,
        seasonFolder,
        searchOnAdd: search,
      });
      invalidateArr(qc, service);
      onMessage(`Added ${media?.title ?? ''} to ${name}${search && monitored ? ' · searching' : ''}`);
      onClose();
    },
    onError: (e) => {
      if (isArrError(e) && e.kind === 'exists') {
        invalidateArr(qc, service, 'lookup');
        onMessage(`${media?.title ?? 'It'} is already in ${name}`);
        onClose();
        return;
      }
      const x = explainArrError(e, service);
      setError([x.title, x.detail].filter(Boolean).join(': '));
    },
  });

  const searchCmd = useSearchCommand((msg) => onMessage(msg));
  const loadingOptions = !exists && (profiles.isLoading || folders.isLoading);
  const optionsError = !exists ? (profiles.error ?? folders.error) : null;
  const optionsErrorText = useMemo(() => {
    if (!optionsError) return null;
    const x = explainArrError(optionsError, service);
    return `${x.title}. ${x.detail}`;
  }, [optionsError, service]);

  if (!media) return null;
  const status = mediaStatus(media);
  const meta = [media.year, media.kind === 'series' ? media.network : undefined, media.kind === 'series' && media.seasons.length ? `${media.seasons.filter((s) => s.seasonNumber > 0).length} seasons` : undefined]
    .filter(Boolean)
    .join(' · ');

  return (
    <GlassSheet open={open} onClose={add.isPending ? undefined : onClose} title={exists ? `In ${name}` : `Request from ${name}`} aria-label={`Request ${media.title}`} className="arr-sheet">
      <div className="arr-sheet__head">
        <ArrPoster service={service} images={media.images} title={media.title} className="arr-poster--lg" />
        <div className="arr-sheet__info">
          <strong className="arr-sheet__title">{media.title}</strong>
          {meta ? <span className="jg-muted">{meta}</span> : null}
          <span className={cx('arr-pill', `arr-pill--${status.tone}`)}>{status.label}</span>
        </div>
      </div>
      {media.overview ? <p className="arr-sheet__overview jg-muted">{media.overview}</p> : null}

      {exists ? (
        <div className="arr-sheet__actions">
          <GlassButton onClick={onClose}>Close</GlassButton>
          {media.id ? (
            <GlassButton
              variant="primary"
              disabled={!!searchCmd.state(`${service}:${media.id}`)}
              onClick={() =>
                searchCmd.run(
                  `${service}:${media.id}`,
                  service,
                  media.kind === 'movie' ? { name: 'MoviesSearch', movieIds: [media.id!] } : { name: 'SeriesSearch', seriesId: media.id! },
                  media.title,
                )
              }
            >
              {searchCmd.state(`${service}:${media.id}`) === 'pending' ? 'Starting…' : searchCmd.state(`${service}:${media.id}`) ? 'Search started' : 'Search now'}
            </GlassButton>
          ) : null}
        </div>
      ) : (
        <form
          className="arr-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!add.isPending) add.mutate();
          }}
        >
          {optionsErrorText ? <p className="arr-form__error" role="alert">{optionsErrorText}</p> : null}
          <div className="settings__group arr-form__group">
            <Row label="Quality profile">
              <select className="arr-select" value={effectiveProfile ?? ''} disabled={loadingOptions || !profileList.length} onChange={(e) => setProfileId(Number(e.target.value))}>
                {loadingOptions ? <option>Loading…</option> : null}
                {profileList.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </Row>
            <Row label="Root folder">
              <select className="arr-select" value={effectiveFolder ?? ''} disabled={loadingOptions || !folderList.length} onChange={(e) => setFolder(e.target.value)}>
                {loadingOptions ? <option>Loading…</option> : null}
                {folderList.map((f) => (
                  <option key={f.path} value={f.path}>
                    {f.path}
                    {f.freeSpace !== undefined ? ` (${formatBytes(f.freeSpace)} free)` : ''}
                  </option>
                ))}
              </select>
            </Row>
            {media.kind === 'movie' ? (
              <>
                <Row label="Monitored">
                  <Switch label="Monitored" checked={monitored} onChange={setMonitored} />
                </Row>
                <Row label="Minimum availability">
                  <select className="arr-select" value={availability} onChange={(e) => setAvailability(e.target.value)}>
                    {AVAILABILITY.map((a) => (
                      <option key={a.value} value={a.value}>
                        {a.label}
                      </option>
                    ))}
                  </select>
                </Row>
                <Row label="Search for movie on add">
                  <Switch label="Search for movie on add" checked={search && monitored} onChange={setSearch} />
                </Row>
              </>
            ) : (
              <>
                <Row label="Monitor">
                  <select className="arr-select" value={monitor} onChange={(e) => setMonitor(e.target.value as SonarrMonitor)}>
                    {MONITOR_OPTIONS.map((m) => (
                      <option key={m.value} value={m.value}>
                        {m.label}
                      </option>
                    ))}
                  </select>
                </Row>
                <Row label="Series type">
                  <select className="arr-select" value={seriesType} onChange={(e) => setSeriesType(e.target.value)}>
                    {SERIES_TYPES.map((t) => (
                      <option key={t.value} value={t.value}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                </Row>
                <Row label="Season folders">
                  <Switch label="Season folders" checked={seasonFolder} onChange={setSeasonFolder} />
                </Row>
                <Row label="Monitored">
                  <Switch label="Monitored" checked={monitored} onChange={setMonitored} />
                </Row>
                <Row label="Search for missing episodes on add">
                  <Switch label="Search for missing episodes on add" checked={search && monitored && monitor !== 'none'} onChange={setSearch} />
                </Row>
              </>
            )}
          </div>
          {error ? (
            <p className="arr-form__error" role="alert">
              {error}
            </p>
          ) : null}
          <div className="arr-sheet__actions">
            <GlassButton onClick={onClose} disabled={add.isPending}>
              Cancel
            </GlassButton>
            <GlassButton type="submit" variant="primary" disabled={add.isPending || loadingOptions || effectiveProfile === undefined || !effectiveFolder}>
              {add.isPending ? 'Adding…' : `Add to ${name}`}
            </GlassButton>
          </div>
        </form>
      )}
    </GlassSheet>
  );
}
