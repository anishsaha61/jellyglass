// OWNER: arr integration. /requests: Radarr + Sonarr activity with three tabs (Queue | Missing | Calendar).
// Queue polls every 5 s while the page is visible (react-query pauses refetchInterval in background tabs).
import { useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { GlassButton, GlassSegmented, GlassSheet, GlassToast } from '@/components/glass';
import { Skeleton, StateMessage } from '@/components/media';
import { cx } from '@/lib/cx';
import { useSwipeSwitch } from '@/lib/gestures/useSwipeSwitch';
import { explainArrError, formatBytes, formatTimeLeft, removeFromQueue } from './client';
import { invalidateArr, useArrAvailable, useCalendar, useMissing, useQueues, useSearchCommand } from './hooks';
import { getArrConfig } from './store';
import { ArrPoster } from './ArrPoster';
import { InteractiveSearchSheet, ListSearchIcon } from './InteractiveSearchSheet';
import { ErrorRow } from './RequestSection';
import { episodeCode } from './sonarrNames';
import { SERVICE_LABEL, type CalendarEntry, type MissingEntry, type QueueItem, type SearchSubject } from './types';
import '@/pages/Settings.css';
import './arr.css';

type Tab = 'queue' | 'missing' | 'calendar';
const TABS: Array<{ value: Tab; label: string }> = [
  { value: 'queue', label: 'Queue' },
  { value: 'missing', label: 'Missing' },
  { value: 'calendar', label: 'Calendar' },
];

export default function RequestsPage() {
  const avail = useArrAvailable();
  const [sp, setSp] = useSearchParams();
  const raw = sp.get('tab');
  const tab: Tab = raw === 'missing' || raw === 'calendar' ? raw : 'queue';
  const [toast, setToast] = useState<string | null>(null);
  const setTab = (v: Tab) =>
    setSp(
      (prev) => {
        const n = new URLSearchParams(prev);
        if (v === 'queue') n.delete('tab');
        else n.set('tab', v);
        return n;
      },
      { replace: true },
    );
  // Swipe the list left/right to move between Queue | Missing | Calendar (same as the segmented control).
  const bodyRef = useRef<HTMLDivElement | null>(null);
  useSwipeSwitch(bodyRef, {
    surface: 'section:requests',
    index: TABS.findIndex((t) => t.value === tab),
    count: TABS.length,
    onSwitch: (i) => setTab(TABS[i]!.value),
    disabled: !avail.online || (!avail.radarr && !avail.sonarr),
  });

  if (!avail.online) {
    return (
      <div className="jg-page arr-page">
        <h1 className="settings__title">Requests</h1>
        <StateMessage title="You're offline" message="Radarr and Sonarr can't be reached while this device is offline." />
      </div>
    );
  }
  if (!avail.radarr && !avail.sonarr) {
    return (
      <div className="jg-page arr-page">
        <h1 className="settings__title">Requests</h1>
        <StateMessage title="Connect Radarr or Sonarr" message="Add your Radarr and Sonarr addresses and API keys to request movies and shows and follow downloads.">
          <Link to="/settings#integrations" className="state-message__link">
            Open Settings &gt; Integrations
          </Link>
        </StateMessage>
      </div>
    );
  }

  return (
    <div className="jg-page arr-page">
      <h1 className="settings__title">Requests</h1>
      <GlassSegmented
        className="arr-page__tabs"
        aria-label="Requests view"
        options={TABS}
        value={tab}
        onChange={setTab}
      />
      <div ref={bodyRef} className="arr-page__body">
        {tab === 'queue' ? <QueueTab onMessage={setToast} /> : tab === 'missing' ? <MissingTab onMessage={setToast} /> : <CalendarTab />}
      </div>
      <GlassToast open={!!toast} onClose={() => setToast(null)}>
        {toast}
      </GlassToast>
    </div>
  );
}

// ---------------------------------------------------------------------------- Queue

const STATE_LABEL: Record<QueueItem['state'], string> = {
  downloading: 'Downloading',
  queued: 'Queued',
  paused: 'Paused',
  warning: 'Warning',
  failed: 'Failed',
  completed: 'Completed',
  importing: 'Importing',
  unknown: 'Unknown',
};
const STATE_TONE: Record<QueueItem['state'], 'ok' | 'info' | 'warn' | 'bad' | 'muted'> = {
  downloading: 'info',
  queued: 'muted',
  paused: 'muted',
  warning: 'warn',
  failed: 'bad',
  completed: 'ok',
  importing: 'ok',
  unknown: 'muted',
};
const STATE_ORDER: QueueItem['state'][] = ['failed', 'warning', 'downloading', 'importing', 'completed', 'queued', 'paused', 'unknown'];

function SkeletonRows({ n = 3 }: { n?: number }) {
  return (
    <>
      {Array.from({ length: n }, (_, i) => (
        <div key={i} className="settings__row arr-item" aria-hidden="true">
          <Skeleton className="arr-poster" />
          <span className="arr-item__text">
            <Skeleton className="skeleton--line" style={{ width: '65%' }} />
            <Skeleton className="skeleton--line" style={{ width: '40%' }} />
          </span>
        </div>
      ))}
    </>
  );
}

function QueueTab({ onMessage }: { onMessage: (m: string) => void }) {
  const queues = useQueues(5000);
  const qc = useQueryClient();
  const [confirm, setConfirm] = useState<QueueItem | null>(null);
  const [removeFromClient, setRemoveFromClient] = useState(true);
  const [blocklist, setBlocklist] = useState(false);

  const remove = useMutation({
    mutationFn: (item: QueueItem) => removeFromQueue(item.service, getArrConfig(item.service), item.id, { removeFromClient, blocklist }),
    onSuccess: (_r, item) => {
      invalidateArr(qc, item.service, 'queue');
      onMessage(`Removed ${item.mediaTitle} from the queue`);
      setConfirm(null);
    },
    onError: (e, item) => {
      const x = explainArrError(e, item.service);
      onMessage(`Couldn't remove: ${x.title}`);
    },
  });

  const configured = queues.filter((q) => q.cfg);
  const items = useMemo(
    () =>
      configured
        .flatMap((q) => q.query.data?.items ?? [])
        .sort((a, b) => STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state) || (b.progress ?? 0) - (a.progress ?? 0)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [configured.map((q) => q.query.dataUpdatedAt).join(',')],
  );
  const loading = configured.some((q) => q.query.isLoading);
  const errors = configured.filter((q) => q.query.isError);

  return (
    <section className="settings__section" aria-label="Download queue">
      {errors.map((q) => (
        <div key={q.service} className="settings__group arr-gap">
          <ErrorRow service={q.service} error={q.query.error} onRetry={() => void q.query.refetch()} />
        </div>
      ))}
      <div className="settings__group">
        {loading && !items.length ? (
          <SkeletonRows />
        ) : !items.length ? (
          <div className="settings__row arr-empty">
            <span className="jg-muted">Nothing downloading right now.</span>
          </div>
        ) : (
          items.map((it) => <QueueRow key={`${it.service}-${it.id}`} item={it} onRemove={() => setConfirm(it)} />)
        )}
      </div>
      <p className="settings__footer">Refreshes every 5 seconds while this screen is open.</p>

      <GlassSheet open={!!confirm} onClose={remove.isPending ? undefined : () => setConfirm(null)} title="Remove from queue?" aria-label="Confirm remove from queue">
        <p className="jg-muted arr-confirm__text">
          <strong>{confirm?.mediaTitle}</strong>
          {confirm?.episodeLabel ? ` · ${confirm.episodeLabel}` : ''}
          <br />
          {confirm?.title}
        </p>
        <div className="settings__group arr-form__group">
          <label className="settings__row arr-form__row">
            <span className="settings__label">Remove from download client</span>
            <input type="checkbox" role="switch" className="settings__switch" checked={removeFromClient} onChange={(e) => setRemoveFromClient(e.target.checked)} />
          </label>
          <label className="settings__row arr-form__row">
            <span className="settings__label">
              Add release to blocklist
              <small className="jg-muted settings__hint">Stops {confirm ? SERVICE_LABEL[confirm.service] : ''} grabbing this exact release again.</small>
            </span>
            <input type="checkbox" role="switch" className="settings__switch" checked={blocklist} onChange={(e) => setBlocklist(e.target.checked)} />
          </label>
        </div>
        <div className="arr-sheet__actions">
          <GlassButton onClick={() => setConfirm(null)} disabled={remove.isPending}>
            Cancel
          </GlassButton>
          <GlassButton className="glass-button--danger" disabled={remove.isPending} onClick={() => confirm && remove.mutate(confirm)}>
            {remove.isPending ? 'Removing…' : 'Remove'}
          </GlassButton>
        </div>
      </GlassSheet>
    </section>
  );
}

function QueueRow({ item, onRemove }: { item: QueueItem; onRemove: () => void }) {
  const pct = item.progress !== undefined ? Math.round(item.progress * 100) : undefined;
  const facts = [
    item.sizeLeft !== undefined && item.size ? `${formatBytes(item.sizeLeft)} left of ${formatBytes(item.size)}` : formatBytes(item.size),
    item.state === 'downloading' ? formatTimeLeft(item.timeLeft) : '',
    item.protocol,
    item.downloadClient,
  ].filter(Boolean);
  const notes = [...new Set([...item.messages, ...(item.errorMessage ? [item.errorMessage] : [])])];
  return (
    <div className="settings__row arr-item arr-queue">
      <ArrPoster service={item.service} images={item.images} title={item.mediaTitle} />
      <span className="arr-item__text">
        <span className="arr-item__title">{item.mediaTitle}</span>
        {item.episodeLabel ? <span className="jg-muted arr-item__sub">{item.episodeLabel}</span> : null}
        <span className="arr-queue__status">
          <span className={cx('arr-pill', `arr-pill--${STATE_TONE[item.state]}`)}>{STATE_LABEL[item.state]}</span>
          {pct !== undefined ? <span className="arr-queue__pct">{pct}%</span> : null}
          {item.quality ? <span className="jg-muted">{item.quality}</span> : null}
        </span>
        {pct !== undefined ? (
          <span className="arr-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label={`${item.mediaTitle} progress`}>
            <span className={cx('arr-progress__fill', `arr-progress__fill--${STATE_TONE[item.state]}`)} style={{ width: `${pct}%` }} />
          </span>
        ) : null}
        {facts.length ? <span className="jg-muted arr-item__sub">{facts.join(' · ')}</span> : null}
        {notes.length ? (
          <ul className={cx('arr-notes', item.state === 'failed' && 'arr-notes--bad')}>
            {notes.slice(0, 4).map((n, i) => (
              <li key={i}>{n}</li>
            ))}
          </ul>
        ) : null}
      </span>
      <button type="button" className="arr-icon-button" aria-label={`Remove ${item.mediaTitle} from queue`} onClick={onRemove}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6" />
        </svg>
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------- Missing

function MissingTab({ onMessage }: { onMessage: (m: string) => void }) {
  const missing = useMissing();
  const cmd = useSearchCommand((m) => onMessage(m));
  const [isearch, setIsearch] = useState<SearchSubject | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const toggle = (key: string) =>
    setOpen((o) => {
      const n = new Set(o);
      if (!n.delete(key)) n.add(key);
      return n;
    });
  const openInteractive = (service: 'radarr' | 'sonarr', it: MissingEntry) =>
    setIsearch(
      service === 'radarr'
        ? { kind: 'target', target: { kind: 'movie', service, movieId: it.id, title: it.title, label: it.subtitle.split(' · ')[0] } }
        : {
            kind: 'series',
            service,
            seriesId: it.seriesId ?? it.id,
            title: it.title,
            seasons: [...new Set((it.episodes ?? []).map((e) => e.seasonNumber ?? 0))].sort((a, b) => a - b).map((n) => ({ seasonNumber: n, monitored: true })),
            initialSeason: it.episodes?.[0]?.seasonNumber,
          },
    );
  return (
    <>
      {isearch ? <InteractiveSearchSheet subject={isearch} onClose={() => setIsearch(null)} onMessage={onMessage} /> : null}
      {missing
        .filter((m) => m.cfg)
        .map(({ service, query }) => {
          const items = query.data?.items ?? [];
          const allKey = `${service}:all`;
          return (
            <section key={service} className="settings__section">
              <div className="arr-section-head">
                <h2 className="settings__h2">
                  {service === 'radarr' ? 'Movies' : 'Series'} · {SERVICE_LABEL[service]}
                  {query.data ? ` (${query.data.total}${query.data.truncated ? '+' : ''})` : ''}
                </h2>
                {items.length ? (
                  <GlassButton
                    size="sm"
                    disabled={!!cmd.state(allKey)}
                    onClick={() =>
                      cmd.run(allKey, service, { name: service === 'radarr' ? 'MissingMoviesSearch' : 'MissingEpisodeSearch' }, `all missing ${service === 'radarr' ? 'movies' : 'episodes'}`)
                    }
                  >
                    {cmd.state(allKey) === 'pending' ? 'Starting…' : cmd.state(allKey) ? 'Searching' : 'Search all'}
                  </GlassButton>
                ) : null}
              </div>
              <div className="settings__group">
                {query.isLoading ? (
                  <SkeletonRows n={2} />
                ) : query.isError ? (
                  <ErrorRow service={service} error={query.error} onRetry={() => void query.refetch()} />
                ) : !items.length ? (
                  <div className="settings__row arr-empty jg-muted">Nothing missing. Everything monitored is on disk.</div>
                ) : (
                  items.map((it) => {
                    const key = `${service}:${it.id}`;
                    const st = cmd.state(key);
                    const isSeries = service === 'sonarr';
                    const expanded = isSeries && open.has(key);
                    const dateText = (d?: string) => (d ? new Date(d).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '');
                    const textBody = (
                      <>
                        <span className="arr-item__title">{it.title}</span>
                        <span className="jg-muted arr-item__sub">
                          {isSeries
                            ? it.subtitle.split(' · ').map((part, i) => (
                                <span key={i}>
                                  {i ? ' · ' : ''}
                                  <span className="arr-nowrap">{part}</span>
                                </span>
                              ))
                            : [it.subtitle, dateText(it.date)].filter(Boolean).join(' · ')}
                        </span>
                      </>
                    );
                    return (
                      <div key={key} className={isSeries ? 'arr-missing' : undefined}>
                      <div className="settings__row arr-item">
                        <ArrPoster service={service} images={it.images} title={it.title} />
                        {isSeries ? (
                          <button type="button" className="arr-item__text arr-item__toggle" aria-expanded={expanded} aria-label={`${expanded ? 'Hide' : 'Show'} missing episodes of ${it.title}`} onClick={() => toggle(key)}>
                            {textBody}
                          </button>
                        ) : (
                          <span className="arr-item__text">{textBody}</span>
                        )}
                        <GlassButton
                          size="sm"
                          disabled={!!st}
                          aria-label={isSeries ? `Search all missing episodes of ${it.title}` : `Search for ${it.title} ${it.subtitle}`}
                          onClick={() =>
                            cmd.run(
                              key,
                              service,
                              isSeries ? { name: 'EpisodeSearch', episodeIds: (it.episodes ?? []).map((e) => e.id) } : { name: 'MoviesSearch', movieIds: [it.id] },
                              isSeries ? `${it.episodes?.length ?? 0} missing episodes of ${it.title}` : it.title,
                            )
                          }
                        >
                          {st === 'pending' ? 'Starting…' : st ? 'Searching' : 'Search'}
                        </GlassButton>
                        <button
                          type="button"
                          className="arr-icon-button arr-icon-button--44"
                          aria-label={`Interactive search for ${it.title}${isSeries ? '' : ` ${it.subtitle}`}`}
                          title="Interactive search"
                          onClick={() => openInteractive(service, it)}
                        >
                          <ListSearchIcon />
                        </button>
                      </div>
                      {expanded ? (
                        <ul className="arr-missing__eps">
                          {(it.episodes ?? []).map((e) => (
                            <li key={e.id}>
                              <button
                                type="button"
                                className="arr-missing__ep"
                                aria-label={`Interactive search for ${it.title} ${episodeCode(e.seasonNumber, e.episodeNumber)}`}
                                onClick={() =>
                                  setIsearch({
                                    kind: 'target',
                                    target: { kind: 'episode', service: 'sonarr', episodeId: e.id, title: it.title, label: [episodeCode(e.seasonNumber, e.episodeNumber), e.title].filter(Boolean).join(' · ') },
                                  })
                                }
                              >
                                <span className="arr-missing__code">{episodeCode(e.seasonNumber, e.episodeNumber)}</span>
                                <span className="arr-missing__title">{e.title ?? 'Episode'}</span>
                                <span className="jg-muted arr-missing__date">{dateText(e.date)}</span>
                              </button>
                            </li>
                          ))}
                        </ul>
                      ) : null}
                      </div>
                    );
                  })
                )}
              </div>
            </section>
          );
        })}
    </>
  );
}

// ---------------------------------------------------------------------------- Calendar

function dayLabel(d: Date): string {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const diff = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - today.getTime()) / 86_400_000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Tomorrow';
  if (diff === -1) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'short' });
}

function groupByDay(entries: CalendarEntry[]): Array<{ label: string; key: string; items: CalendarEntry[] }> {
  const map = new Map<string, { label: string; key: string; items: CalendarEntry[] }>();
  for (const e of entries) {
    const d = new Date(e.date);
    const key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
    if (!map.has(key)) map.set(key, { label: dayLabel(d), key, items: [] });
    map.get(key)!.items.push(e);
  }
  return [...map.values()];
}

function CalendarTab() {
  const cal = useCalendar();
  const active = cal.filter((c) => c.cfg);
  const loading = active.some((c) => c.query.isLoading);
  const all = useMemo(
    () => active.flatMap((c) => c.query.data ?? []).sort((a, b) => Date.parse(a.date) - Date.parse(b.date)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [active.map((c) => c.query.dataUpdatedAt).join(',')],
  );
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const upcoming = groupByDay(all.filter((e) => Date.parse(e.date) >= todayStart.getTime()));
  const past = groupByDay(all.filter((e) => Date.parse(e.date) < todayStart.getTime()).reverse());

  const renderGroups = (groups: ReturnType<typeof groupByDay>) =>
    groups.map((g) => (
      <section key={g.key} className="settings__section arr-day">
        <h3 className="settings__h2">{g.label}</h3>
        <div className="settings__group">
          {g.items.map((e) => (
            <div key={e.key} className="settings__row arr-item">
              <ArrPoster service={e.service} images={e.images} title={e.title} />
              <span className="arr-item__text">
                <span className="arr-item__title">{e.title}</span>
                <span className="jg-muted arr-item__sub">
                  {[e.subtitle, e.service === 'sonarr' ? new Date(e.date).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : ''].filter(Boolean).join(' · ')}
                </span>
              </span>
              <span className={cx('arr-pill', e.hasFile ? 'arr-pill--ok' : Date.parse(e.date) < Date.now() ? 'arr-pill--warn' : 'arr-pill--muted')}>
                {e.hasFile ? 'Downloaded' : Date.parse(e.date) < Date.now() ? 'Missing' : 'Upcoming'}
              </span>
            </div>
          ))}
        </div>
      </section>
    ));

  return (
    <>
      {active
        .filter((c) => c.query.isError)
        .map((c) => (
          <div key={c.service} className="settings__group arr-gap">
            <ErrorRow service={c.service} error={c.query.error} onRetry={() => void c.query.refetch()} />
          </div>
        ))}
      {loading && !all.length ? (
        <div className="settings__section">
          <div className="settings__group">
            <SkeletonRows />
          </div>
        </div>
      ) : null}
      <h2 className="arr-cal__heading">Upcoming</h2>
      {upcoming.length ? renderGroups(upcoming) : !loading ? <p className="jg-muted arr-cal__empty">Nothing scheduled in the next 30 days.</p> : null}
      <h2 className="arr-cal__heading">Past week</h2>
      {past.length ? renderGroups(past) : !loading ? <p className="jg-muted arr-cal__empty">Nothing aired or released in the last 7 days.</p> : null}
    </>
  );
}
