// OWNER: arr integration. Interactive search: list the releases the indexers return for a movie / episode / season and let
// the user pick one by hand. Nothing is ever grabbed automatically: every download starts from a tap on a release's
// Download button (rejected releases ask "Grab anyway?" first).
//
// One sheet, two views: (series only) a season / episode picker, then the results. A single sheet keeps one history entry
// (Back closes it) and lets the results view unmount, which aborts an in-flight indexer search.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { GlassButton, GlassChip, GlassInput, GlassSheet } from '@/components/glass';
import { Skeleton } from '@/components/media';
import { useOnlineStatus } from '@/offline/useOnlineStatus';
import { cx } from '@/lib/cx';
import { episodeCode, explainSearchError, formatBytes, releaseTargetKey, releaseTargetName } from './client';
import { releasesQueryKey, useEpisodes, useGrabRelease, useReleases } from './hooks';
import {
  filterReleases,
  formatAge,
  matchesOtherFilters,
  needsConfirm,
  protocolsIn,
  resolutionsIn,
  SORT_OPTIONS,
  sortReleases,
  warningReasons,
  type ProtocolFilter,
  type ResolutionFilter,
  type SortKey,
} from './releases';
import { SERVICE_LABEL, type ArrEpisode, type ArrRelease, type ArrSeason, type ReleaseTarget, type SearchSubject } from './types';
import { useCloseOnHistoryBack } from './useCloseOnHistoryBack';
import '@/pages/Settings.css';
import './arr.css';

const PAGE = 40;

// ---------------------------------------------------------------------------- icons

const Svg = ({ children, size = 18 }: { children: ReactNode; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {children}
  </svg>
);
export const ListSearchIcon = ({ size }: { size?: number }) => (
  <Svg size={size}>
    <circle cx="10.5" cy="10.5" r="6.5" />
    <path d="m20 20-4.9-4.9M8 10.5h5M10.5 8v5" />
  </Svg>
);
const CloseIcon = () => (
  <Svg>
    <path d="M6 6l12 12M18 6 6 18" />
  </Svg>
);
const BackGlyph = () => (
  <Svg>
    <path d="m15 5-7 7 7 7" />
  </Svg>
);
const ChevronIcon = () => (
  <Svg size={16}>
    <path d="m9 6 6 6-6 6" />
  </Svg>
);
const WarnIcon = () => (
  <Svg size={16}>
    <path d="M12 3 2 20h20L12 3Z M12 10v5M12 17.6v.1" />
  </Svg>
);
const CheckIcon = () => (
  <Svg size={16}>
    <path d="m5 13 4 4L19 7" />
  </Svg>
);
const RefreshIcon = () => (
  <Svg size={16}>
    <path d="M20 11a8 8 0 1 0-2.3 6M20 4v7h-7" />
  </Svg>
);
const Spinner = () => <span className="arr-spin" aria-hidden="true" />;

// ---------------------------------------------------------------------------- sheet

export function InteractiveSearchSheet({ subject, onClose, onMessage }: { subject: SearchSubject; onClose: () => void; onMessage: (m: string) => void }) {
  const [target, setTarget] = useState<ReleaseTarget | null>(subject.kind === 'target' ? subject.target : null);
  const [blocking, setBlocking] = useState(false); // the "grab anyway?" dialog is open: it owns Escape / Back
  const cameFromPicker = subject.kind === 'series';
  useCloseOnHistoryBack(true, onClose);

  const title = target ? releaseTargetName(target) : subject.kind === 'series' ? subject.title : '';
  const service = target?.service ?? 'sonarr';
  return (
    <GlassSheet
      open
      onClose={blocking ? undefined : onClose}
      className="arr-isearch"
      aria-label={`Interactive search: ${title}`}
      title={
        <span className="arr-isearch__titlewrap">
          {target && cameFromPicker ? (
            <button type="button" className="arr-isearch__iconbtn" aria-label="Back to seasons and episodes" onClick={() => setTarget(null)}>
              <BackGlyph />
            </button>
          ) : null}
          <span className="arr-isearch__titles">
            <span className="arr-isearch__kicker jg-muted">Interactive search · {SERVICE_LABEL[service]}</span>
            <span className="arr-isearch__name">{title}</span>
          </span>
        </span>
      }
      headerAction={
        <button type="button" className="arr-isearch__iconbtn" aria-label="Close interactive search" onClick={onClose}>
          <CloseIcon />
        </button>
      }
    >
      <div className="arr-isearch__body">
        {target ? (
          <ResultsView key={releaseTargetKey(target)} target={target} onBlocking={setBlocking} onMessage={onMessage} />
        ) : subject.kind === 'series' ? (
          <SeriesPicker subject={subject} onPick={setTarget} />
        ) : null}
      </div>
    </GlassSheet>
  );
}

// ---------------------------------------------------------------------------- series picker

function seasonLabel(n: number): string {
  return n === 0 ? 'Specials' : `Season ${n}`;
}

function SeriesPicker({ subject, onPick }: { subject: Extract<SearchSubject, { kind: 'series' }>; onPick: (t: ReleaseTarget) => void }) {
  const online = useOnlineStatus();
  const eps = useEpisodes(subject.seriesId, online);
  const [open, setOpen] = useState<number | null>(subject.initialSeason ?? null);
  const seasons: ArrSeason[] = useMemo(() => {
    if (subject.seasons.length) return [...subject.seasons].sort((a, b) => b.seasonNumber - a.seasonNumber);
    const nums = [...new Set((eps.data ?? []).map((e) => e.seasonNumber ?? 0))].sort((a, b) => b - a);
    return nums.map((n) => ({ seasonNumber: n, monitored: true }));
  }, [subject.seasons, eps.data]);
  const openRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    openRef.current?.scrollIntoView({ block: 'nearest' });
  }, [open, eps.data]);

  const pickSeason = (n: number) => onPick({ kind: 'season', service: 'sonarr', seriesId: subject.seriesId, seasonNumber: n, title: subject.title });
  const pickEpisode = (e: ArrEpisode) =>
    onPick({
      kind: 'episode',
      service: 'sonarr',
      episodeId: e.id,
      title: subject.title,
      label: [episodeCode(e.seasonNumber, e.episodeNumber), e.title].filter(Boolean).join(' · '),
    });

  return (
    <section aria-label="Choose what to search for">
      <p className="jg-muted arr-isearch__intro">Search a whole season for a season pack, or open a season to search one episode.</p>
      <div className="settings__group">
        {seasons.map((s) => {
          const isOpen = open === s.seasonNumber;
          const list = (eps.data ?? []).filter((e) => (e.seasonNumber ?? 0) === s.seasonNumber);
          const have = s.statistics?.episodeFileCount;
          const total = s.statistics?.totalEpisodeCount ?? s.statistics?.episodeCount;
          return (
            <div key={s.seasonNumber} ref={isOpen ? openRef : undefined} className="arr-pick">
              <div className="settings__row arr-pick__head">
                <button
                  type="button"
                  className="arr-pick__toggle"
                  aria-expanded={isOpen}
                  aria-label={`${seasonLabel(s.seasonNumber)} episodes`}
                  onClick={() => setOpen(isOpen ? null : s.seasonNumber)}
                >
                  <span className={cx('arr-pick__chev', isOpen && 'arr-pick__chev--open')}>
                    <ChevronIcon />
                  </span>
                  <span className="arr-item__text">
                    <span className="arr-item__title">{seasonLabel(s.seasonNumber)}</span>
                    {have !== undefined && total !== undefined ? <span className="jg-muted arr-item__sub">{`${have}/${total} episodes`}</span> : null}
                  </span>
                </button>
                <GlassButton size="sm" className="arr-pick__pack" aria-label={`Search for a ${seasonLabel(s.seasonNumber)} pack`} onClick={() => pickSeason(s.seasonNumber)}>
                  Season pack
                </GlassButton>
              </div>
              {isOpen ? (
                eps.isLoading ? (
                  <div className="settings__row arr-pick__ep" aria-hidden="true">
                    <Skeleton className="skeleton--line" style={{ width: '60%' }} />
                  </div>
                ) : eps.isError ? (
                  <div className="settings__row arr-error" role="alert">
                    <span className="arr-item__text">
                      <strong className="arr-error__title">{explainSearchError(eps.error, 'sonarr').title}</strong>
                      <button type="button" className="link-button" onClick={() => void eps.refetch()}>
                        Try again
                      </button>
                    </span>
                  </div>
                ) : !list.length ? (
                  <div className="settings__row arr-pick__ep jg-muted">No episodes listed for this season.</div>
                ) : (
                  list.map((e) => {
                    const aired = e.airDateUtc ? Date.parse(e.airDateUtc) <= Date.now() : true;
                    const st = e.hasFile ? { t: 'On disk', c: 'ok' } : aired ? { t: 'Missing', c: 'warn' } : { t: 'Upcoming', c: 'muted' };
                    return (
                      <button
                        key={e.id}
                        type="button"
                        className="settings__row settings__row--button arr-pick__ep"
                        aria-label={`Search ${episodeCode(e.seasonNumber, e.episodeNumber)} ${e.title ?? ''}`}
                        onClick={() => pickEpisode(e)}
                      >
                        <span className="arr-item__text">
                          <span className="arr-item__title">
                            <span className="arr-pick__code">{`E${String(e.episodeNumber ?? 0).padStart(2, '0')}`}</span> {e.title ?? 'Episode'}
                          </span>
                          {e.airDateUtc ? (
                            <span className="jg-muted arr-item__sub">{new Date(e.airDateUtc).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}</span>
                          ) : null}
                        </span>
                        <span className={cx('arr-pill', `arr-pill--${st.c}`)}>{st.t}</span>
                        <ListSearchIcon />
                      </button>
                    );
                  })
                )
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------- results

function useElapsed(active: boolean): number {
  const [s, setS] = useState(0);
  useEffect(() => {
    if (!active) return;
    const t0 = Date.now();
    setS(0);
    const id = window.setInterval(() => setS(Math.floor((Date.now() - t0) / 1000)), 1000);
    return () => window.clearInterval(id);
  }, [active]);
  return s;
}

function ResultsView({ target, onBlocking, onMessage }: { target: ReleaseTarget; onBlocking: (b: boolean) => void; onMessage: (m: string) => void }) {
  const qc = useQueryClient();
  const online = useOnlineStatus();
  const q = useReleases(target);
  const name = SERVICE_LABEL[target.service];
  const grab = useGrabRelease(target.service, onMessage);

  const [sort, setSort] = useState<SortKey>('best');
  const [protocol, setProtocol] = useState<ProtocolFilter>('all');
  const [resolution, setResolution] = useState<ResolutionFilter>(null);
  const [hideRejected, setHideRejected] = useState(true);
  const [text, setText] = useState('');
  const [limit, setLimit] = useState(PAGE);
  const [confirm, setConfirm] = useState<ArrRelease | null>(null);
  const elapsed = useElapsed(q.isFetching);

  useEffect(() => {
    onBlocking(!!confirm);
    return () => onBlocking(false);
  }, [confirm, onBlocking]);

  const all = q.data;
  const protocols = useMemo(() => (all ? protocolsIn(all) : []), [all]);
  const resolutions = useMemo(() => (all ? resolutionsIn(all) : { values: [], hasOther: false }), [all]);
  // A chip that disappeared after a refresh must not keep filtering silently.
  const resSel: ResolutionFilter = resolution === null || (resolution === 'other' ? resolutions.hasOther : resolutions.values.includes(resolution)) ? resolution : null;
  const protoSel: ProtocolFilter = protocol === 'all' || protocols.includes(protocol) ? protocol : 'all';

  const view = useMemo(() => {
    if (!all) return { shown: [] as ArrRelease[], hiddenRejected: 0, matching: 0 };
    const base = { protocol: protoSel, resolution: resSel, text };
    const matching = all.filter((r) => matchesOtherFilters(r, base));
    const shown = sortReleases(filterReleases(all, { ...base, hideRejected }), sort);
    return { shown, matching: matching.length, hiddenRejected: hideRejected ? matching.filter((r) => r.rejected).length : 0 };
  }, [all, protoSel, resSel, text, hideRejected, sort]);
  const rejectedTotal = all?.filter((r) => r.rejected).length ?? 0;

  const cancel = () => void qc.cancelQueries({ queryKey: releasesQueryKey(target), exact: true });
  const refresh = () => void q.refetch();
  const download = (r: ArrRelease) => (needsConfirm(r) ? setConfirm(r) : grab.grab(r));
  const clearFilters = () => {
    setProtocol('all');
    setResolution(null);
    setText('');
    setHideRejected(true);
  };

  if (!online && !all) {
    return (
      <div className="arr-isearch__state" role="status">
        <strong>You're offline</strong>
        <span className="jg-muted">{name} can't be searched while this device is offline.</span>
      </div>
    );
  }

  if (!all) {
    if (q.isFetching) {
      return (
        <div className="arr-isearch__state arr-isearch__state--wide" role="status" aria-live="polite">
          <div className="arr-isearch__searching">
            <Spinner />
            <strong>Searching indexers…</strong>
          </div>
          <span className="jg-muted">This can take up to a minute. {elapsed > 0 ? `${elapsed} s so far.` : ''}</span>
          <span className="arr-indeterminate" aria-hidden="true" />
          <div className="arr-rel-list arr-rel-list--skeleton" aria-hidden="true">
            {[0, 1, 2].map((i) => (
              <div key={i} className="arr-rel arr-rel--skeleton">
                <Skeleton className="skeleton--line" style={{ width: '90%' }} />
                <Skeleton className="skeleton--line" style={{ width: '70%' }} />
                <Skeleton className="skeleton--line" style={{ width: '40%' }} />
              </div>
            ))}
          </div>
          <GlassButton className="arr-isearch__cancel" onClick={cancel}>
            Cancel search
          </GlassButton>
        </div>
      );
    }
    if (q.isError) {
      const x = explainSearchError(q.error, target.service);
      return (
        <div className="arr-isearch__state" role="alert">
          <strong className="arr-error__title">{x.title}</strong>
          <span className="jg-muted arr-error__detail">{x.fixes[0] ?? x.detail}</span>
          <span className="arr-isearch__actions">
            <GlassButton onClick={refresh}>Try again</GlassButton>
            <Link to="/settings#integrations" className="link-button">
              {name} settings
            </Link>
          </span>
        </div>
      );
    }
    return (
      <div className="arr-isearch__state" role="status">
        <strong>Search cancelled</strong>
        <span className="jg-muted">Nothing was sent to {name}'s download client.</span>
        <GlassButton onClick={refresh}>Search again</GlassButton>
      </div>
    );
  }

  const visible = view.shown.slice(0, limit);
  const nothing = all.length === 0;
  return (
    <div className="arr-results">
      {nothing ? (
        <div className="arr-isearch__state" role="status">
          <strong>No releases found</strong>
          <span className="jg-muted">Your indexers returned nothing. Check that they are enabled and can search for this title (Settings &gt; Indexers in {name}).</span>
          <GlassButton onClick={refresh} disabled={q.isFetching}>
            {q.isFetching ? 'Searching…' : 'Search again'}
          </GlassButton>
        </div>
      ) : (
        <>
          <div className="arr-filters">
            <div className="arr-filters__row">
              <GlassInput className="arr-filters__text" aria-label="Filter releases by title" placeholder="Filter by title" type="search" value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" autoCapitalize="off" spellCheck={false} />
              <select className="arr-select arr-filters__sort" aria-label="Sort releases" value={sort} onChange={(e) => setSort(e.target.value as SortKey)}>
                {SORT_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="arr-chips" role="group" aria-label="Filters">
              <Chip selected={hideRejected} onClick={() => setHideRejected((v) => !v)} aria-label={`Hide rejected releases (${rejectedTotal})`}>
                {`Hide rejected · ${rejectedTotal}`}
              </Chip>
              <span className="arr-chips__sep" aria-hidden="true" />
              {protocols.length > 1 ? (
                <>
                  <Chip selected={protoSel === 'all'} onClick={() => setProtocol('all')}>
                    All
                  </Chip>
                  {protocols.map((p) => (
                    <Chip key={p} selected={protoSel === p} onClick={() => setProtocol(protoSel === p ? 'all' : p)}>
                      {p === 'torrent' ? 'Torrent' : 'Usenet'}
                    </Chip>
                  ))}
                  <span className="arr-chips__sep" aria-hidden="true" />
                </>
              ) : null}
              {resolutions.values.length + (resolutions.hasOther ? 1 : 0) > 1 ? (
                <>
                  {resolutions.values.map((v) => (
                    <Chip key={v} selected={resSel === v} onClick={() => setResolution(resSel === v ? null : v)}>
                      {`${v}p`}
                    </Chip>
                  ))}
                  {resolutions.hasOther ? (
                    <Chip selected={resSel === 'other'} onClick={() => setResolution(resSel === 'other' ? null : 'other')}>
                      Other
                    </Chip>
                  ) : null}
                  <span className="arr-chips__sep" aria-hidden="true" />
                </>
              ) : null}
            </div>
          </div>

          <div className="arr-results__bar">
            <span className="jg-muted arr-results__count" role="status" aria-live="polite">
              {q.isFetching ? 'Refreshing…' : `${view.shown.length} of ${all.length} releases`}
              {!q.isFetching && view.hiddenRejected > 0 ? ` · ${view.hiddenRejected} rejected hidden` : ''}
            </span>
            <button type="button" className="arr-results__refresh" onClick={refresh} disabled={q.isFetching} aria-label="Refresh results">
              {q.isFetching ? <Spinner /> : <RefreshIcon />}
              <span>Refresh</span>
            </button>
          </div>
          {q.isFetching ? <span className="arr-indeterminate" aria-hidden="true" /> : null}
          {q.isError ? (
            <p className="arr-form__error" role="alert">
              Couldn't refresh: {explainSearchError(q.error, target.service).title}. Showing the previous results.
            </p>
          ) : null}

          {visible.length ? (
            <ul className="arr-rel-list" aria-label="Releases">
              {visible.map((r) => (
                <ReleaseCard key={`${r.indexerId}:${r.guid}`} release={r} serviceName={name} grabState={grab.state(r)} onDownload={() => download(r)} />
              ))}
            </ul>
          ) : (
            <div className="arr-isearch__state" role="status">
              {view.matching > 0 && hideRejected ? (
                <>
                  <strong>{`All ${view.matching} matching ${view.matching === 1 ? 'release was' : 'releases were'} rejected`}</strong>
                  <span className="jg-muted">{name} rejected them (quality profile, size, age, blocklist, ...). Open one to see why.</span>
                  <GlassButton onClick={() => setHideRejected(false)}>Show rejected</GlassButton>
                </>
              ) : (
                <>
                  <strong>No releases match these filters</strong>
                  <GlassButton onClick={clearFilters}>Clear filters</GlassButton>
                </>
              )}
            </div>
          )}
          {view.shown.length > visible.length ? (
            <GlassButton className="arr-results__more" onClick={() => setLimit((l) => l + PAGE)}>
              {`Show ${Math.min(PAGE, view.shown.length - visible.length)} more`}
            </GlassButton>
          ) : null}
          <p className="settings__footer arr-results__foot">Releases are only sent to your download client when you tap Download.</p>
        </>
      )}

      {confirm ? (
        <ConfirmGrab
          release={confirm}
          reasons={warningReasons(confirm, name)}
          onCancel={() => setConfirm(null)}
          onConfirm={() => {
            grab.grab(confirm);
            setConfirm(null);
          }}
        />
      ) : null}
    </div>
  );
}

/** Release names are one long dotted token: offer line breaks after the separators instead of mid-word. */
function breakable(title: string): ReactNode {
  return title.split(/([._\-\s]+)/).map((part, i) => (i % 2 ? (
    <span key={i}>
      {part}
      <wbr />
    </span>
  ) : (
    part
  )));
}

function Chip({ selected, onClick, children, ...rest }: { selected: boolean; onClick: () => void; children: ReactNode; 'aria-label'?: string }) {
  return (
    <GlassChip className="arr-chip44" selected={selected} onClick={onClick} {...rest}>
      {children}
    </GlassChip>
  );
}

function ConfirmGrab({ release, reasons, onCancel, onConfirm }: { release: ArrRelease; reasons: string[]; onCancel: () => void; onConfirm: () => void }) {
  useCloseOnHistoryBack(true, onCancel);
  return (
    <GlassSheet open onClose={onCancel} title="Grab a rejected release?" aria-label="Confirm grabbing a rejected release" className="arr-confirm-sheet">
      <p className="arr-confirm__text arr-rel__confirm-title">{release.title}</p>
      <p className="arr-confirm__text" data-testid="reject-confirm-text">
        This release was rejected: {reasons.join('; ')}. Grab anyway?
      </p>
      <div className="arr-sheet__actions">
        <GlassButton className="arr-btn44" onClick={onCancel}>
          Cancel
        </GlassButton>
        <GlassButton className="arr-btn44 glass-button--danger" onClick={onConfirm}>
          Grab anyway
        </GlassButton>
      </div>
    </GlassSheet>
  );
}

// ---------------------------------------------------------------------------- one release

function ReleaseCard({
  release: r,
  serviceName,
  grabState,
  onDownload,
}: {
  release: ArrRelease;
  serviceName: string;
  grabState: ReturnType<ReturnType<typeof useGrabRelease>['state']>;
  onDownload: () => void;
}) {
  const [open, setOpen] = useState(false);
  const warn = needsConfirm(r);
  const reasons = warn ? warningReasons(r, serviceName) : [];
  const cf = r.customFormats;
  const cfShown = open ? cf : cf.slice(0, 2);
  const score = r.customFormatScore;
  const torrent = r.protocol === 'torrent';
  const lang = r.languages.filter((l) => l.toLowerCase() !== 'unknown');
  const pending = grabState?.status === 'pending';
  const sent = grabState?.status === 'sent';
  const failed = grabState?.status === 'error' ? grabState.message : '';
  return (
    <li className={cx('arr-rel', warn && 'arr-rel--rejected', open && 'arr-rel--open')}>
      <button type="button" className="arr-rel__head" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span className={cx('arr-rel__title', open && 'arr-rel__title--full')}>{breakable(r.title)}</span>
        <span className={cx('arr-pick__chev', open && 'arr-pick__chev--open')}>
          <ChevronIcon />
        </span>
      </button>
      <div className="arr-rel__badges">
        {r.quality ? <span className="arr-badge2 arr-badge2--quality">{r.quality}</span> : r.resolution ? <span className="arr-badge2 arr-badge2--quality">{`${r.resolution}p`}</span> : null}
        {r.protocol !== 'unknown' ? <span className={cx('arr-badge2', `arr-badge2--${r.protocol}`)}>{torrent ? 'Torrent' : 'Usenet'}</span> : null}
        {r.indexer ? <span className="arr-badge2">{r.indexer}</span> : null}
        {lang.slice(0, open ? lang.length : 2).map((l) => (
          <span key={l} className="arr-badge2">
            {l}
          </span>
        ))}
        {r.fullSeason ? <span className="arr-badge2">Season pack</span> : null}
        {cfShown.map((c) => (
          <span key={c} className="arr-badge2 arr-badge2--cf">
            {c}
          </span>
        ))}
        {!open && cf.length > 2 ? <span className="arr-badge2 arr-badge2--cf">{`+${cf.length - 2}`}</span> : null}
        {score !== undefined && (cf.length > 0 || score !== 0) ? (
          <span className={cx('arr-badge2', score < 0 ? 'arr-badge2--neg' : score > 0 ? 'arr-badge2--pos' : '')} title="Custom format score">{`CF ${score > 0 ? '+' : ''}${score}`}</span>
        ) : null}
      </div>
      {warn ? (
        <button type="button" className="arr-rel__warn" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          <WarnIcon />
          <span>{r.rejected ? 'Rejected' : 'May not match'}</span>
          <span className="arr-rel__warn-sum">{open ? '' : reasons.length === 1 ? `· ${reasons[0]}` : `· ${reasons.length} reasons`}</span>
        </button>
      ) : null}
      {open && warn ? (
        <ul className="arr-rel__reasons" aria-label="Why it was rejected">
          {reasons.map((x, i) => (
            <li key={i}>{x}</li>
          ))}
        </ul>
      ) : null}
      <div className="arr-rel__foot">
        <span className="arr-rel__meta">
          {r.size !== undefined ? <span>{formatBytes(r.size)}</span> : null}
          {r.ageMinutes !== undefined ? <span>{formatAge(r.ageMinutes)}</span> : null}
          {torrent && r.seeders !== undefined ? (
            <span className={cx(r.seeders === 0 && 'arr-warn-text')} aria-label={`${r.seeders} seeders${r.leechers !== undefined ? `, ${r.leechers} leechers` : ''}`}>
              {`${r.seeders} seeds${r.leechers !== undefined ? ` · ${r.leechers} leech` : ''}`}
            </span>
          ) : null}
        </span>
        <GlassButton
          variant="primary"
          className="arr-btn44 arr-rel__dl"
          disabled={pending || sent}
          aria-label={`${sent ? 'Sent' : 'Download'} ${r.title}`}
          onClick={onDownload}
        >
          {pending ? (
            <>
              <Spinner /> Sending
            </>
          ) : sent ? (
            <>
              <CheckIcon /> Sent
            </>
          ) : failed ? (
            'Try again'
          ) : (
            'Download'
          )}
        </GlassButton>
      </div>
      {failed ? (
        <p className="arr-rel__error" role="alert">
          {failed}
        </p>
      ) : null}
    </li>
  );
}
