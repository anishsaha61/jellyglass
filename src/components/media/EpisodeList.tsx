// OWNER: pages agent. Episode rows: still + progress, title, runtime, overview, play button.
import { onImgError } from '@/store/imageErrors';
import { Link } from 'react-router-dom';
import type { BaseItemDto } from '@/api/types';
import { api } from '@/api/jellyfin';
import { PlayIcon } from '@/components/icons';
import { formatRemaining, formatRuntime } from '@/lib/time';
import { CheckIcon } from './icons';
import { ProgressBar } from './ProgressBar';
import { resumeFraction, watchHref } from './utils';

export function EpisodeList({ episodes, showSeriesName }: { episodes: BaseItemDto[]; showSeriesName?: boolean }) {
  if (!episodes.length) return <p className="jg-muted">No episodes found.</p>;
  return (
    <ol className="episode-list">
      {episodes.map((ep) => {
        const still =
          api.imageUrl(ep, 'Primary', { maxWidth: 420 }) ?? api.imageUrl(ep, 'Thumb', { maxWidth: 420 });
        const progress = resumeFraction(ep);
        const resumeTicks = ep.UserData?.PlaybackPositionTicks ?? 0;
        const num = ep.IndexNumber != null ? `${ep.IndexNumber}. ` : '';
        const label = `${resumeTicks > 0 ? 'Resume' : 'Play'} ${ep.Name ?? 'episode'}`;
        return (
          <li key={ep.Id} className="episode">
            <Link to={watchHref(ep)} className="episode__thumb" aria-label={label}>
              {still ? <img src={still} alt="" loading="lazy" decoding="async" draggable={false} onError={onImgError} /> : null}
              <span className="episode__play" aria-hidden="true">
                <PlayIcon width={22} height={22} />
              </span>
              <ProgressBar value={progress} className="media-card__progress" />
            </Link>
            <Link to={`/item/${ep.Id}`} className="episode__body">
              <span className="episode__title">
                {showSeriesName && ep.SeriesName ? `${ep.SeriesName} - ` : ''}
                {num}
                {ep.Name ?? 'Episode'}
                {ep.UserData?.Played ? (
                  <span className="episode__played" aria-label="Played">
                    <CheckIcon width={14} height={14} />
                  </span>
                ) : null}
              </span>
              <span className="episode__meta">
                {resumeTicks > 0 ? formatRemaining(ep.RunTimeTicks, resumeTicks) : formatRuntime(ep.RunTimeTicks)}
                {ep.PremiereDate ? ` · ${new Date(ep.PremiereDate).toLocaleDateString()}` : ''}
              </span>
              {ep.Overview ? <span className="episode__overview">{ep.Overview}</span> : null}
            </Link>
          </li>
        );
      })}
    </ol>
  );
}
