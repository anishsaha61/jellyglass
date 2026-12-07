// OWNER: arr integration. "Not in your library? Request" block under the Jellyfin search results.
// Queries Radarr /movie/lookup and Sonarr /series/lookup with the same (debounced) term. Hidden offline or when neither
// service is configured.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { GlassToast } from '@/components/glass';
import { Skeleton } from '@/components/media';
import { cx } from '@/lib/cx';
import { explainArrError } from './client';
import { useArrAvailable, useLookup } from './hooks';
import { ArrPoster } from './ArrPoster';
import { RequestSheet, mediaStatus } from './RequestSheet';
import { SERVICE_LABEL, type ArrMedia, type ArrService } from './types';
import '@/pages/Settings.css';
import './arr.css';

const MAX_RESULTS = 8;

export function RequestSection({ term }: { term: string }) {
  const avail = useArrAvailable();
  const [sheet, setSheet] = useState<{ media: ArrMedia; service: ArrService } | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  if (!avail.any || term.length < 2) return null;
  return (
    <section className="arr-request" aria-label="Request from Radarr and Sonarr">
      <h2 className="arr-request__title">Not in your library? Request</h2>
      {avail.radarr ? <LookupGroup service="radarr" term={term} onPick={(media) => setSheet({ media, service: 'radarr' })} /> : null}
      {avail.sonarr ? <LookupGroup service="sonarr" term={term} onPick={(media) => setSheet({ media, service: 'sonarr' })} /> : null}
      <RequestSheet media={sheet?.media ?? null} service={sheet?.service ?? 'radarr'} onClose={() => setSheet(null)} onMessage={setToast} />
      <GlassToast open={!!toast} onClose={() => setToast(null)}>
        {toast}
      </GlassToast>
    </section>
  );
}

function LookupGroup({ service, term, onPick }: { service: ArrService; term: string; onPick: (m: ArrMedia) => void }) {
  const q = useLookup(service, term);
  const label = service === 'radarr' ? 'Movies' : 'Shows';
  const items = (q.data ?? []).slice(0, MAX_RESULTS);
  return (
    <div className="settings__section arr-request__group">
      <h3 className="settings__h2">
        {label} · {SERVICE_LABEL[service]}
      </h3>
      <div className="settings__group">
        {q.isLoading ? (
          [0, 1, 2].map((i) => (
            <div key={i} className="settings__row arr-item" aria-hidden="true">
              <Skeleton className="arr-poster" />
              <span className="arr-item__text">
                <Skeleton className="skeleton--line" style={{ width: '60%' }} />
                <Skeleton className="skeleton--line" style={{ width: '35%' }} />
              </span>
            </div>
          ))
        ) : q.isError ? (
          <ErrorRow service={service} error={q.error} onRetry={() => void q.refetch()} />
        ) : !items.length ? (
          <div className="settings__row jg-muted">No matches on {SERVICE_LABEL[service]}.</div>
        ) : (
          items.map((m) => {
            const st = mediaStatus(m);
            return (
              <button key={`${m.kind}-${m.kind === 'movie' ? m.tmdbId : m.tvdbId}-${m.title}`} type="button" className="settings__row settings__row--button arr-item" onClick={() => onPick(m)}>
                <ArrPoster service={service} images={m.images} title={m.title} />
                <span className="arr-item__text">
                  <span className="arr-item__title">
                    {m.title}
                    {m.year ? <span className="jg-muted"> ({m.year})</span> : null}
                  </span>
                  {m.overview ? <span className="arr-item__overview jg-muted">{m.overview}</span> : null}
                  <span className={cx('arr-pill', `arr-pill--${st.tone}`)}>{st.label}</span>
                </span>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}

export function ErrorRow({ service, error, onRetry }: { service: ArrService; error: unknown; onRetry?: () => void }) {
  const x = explainArrError(error, service);
  return (
    <div className="settings__row arr-error" role="alert">
      <span className="arr-item__text">
        <strong className="arr-error__title">{x.title}</strong>
        <span className="jg-muted arr-error__detail">{x.fixes[0] ?? x.detail}</span>
        <span className="arr-error__links">
          {onRetry ? (
            <button type="button" className="link-button" onClick={onRetry}>
              Try again
            </button>
          ) : null}
          <Link to="/settings#integrations" className="link-button">
            {SERVICE_LABEL[service]} settings
          </Link>
        </span>
      </span>
    </div>
  );
}
