// OWNER: pages agent. Track list for albums / playlists / artists. Clicking a row plays the queue from there.
import type { BaseItemDto } from '@/api/types';
import { formatTicksClock } from '@/lib/time';
import { cx } from '@/lib/cx';

export function TrackList({
  tracks,
  onPlay,
  activeId,
  showArtist,
}: {
  tracks: BaseItemDto[];
  onPlay: (index: number) => void;
  activeId?: string | null;
  showArtist?: boolean;
}) {
  if (!tracks.length) return <p className="jg-muted">No tracks found.</p>;
  const multiDisc = new Set(tracks.map((t) => t.ParentIndexNumber ?? 1)).size > 1;
  return (
    <ol className="track-list">
      {tracks.map((t, i) => {
        const showDisc = multiDisc && (i === 0 || tracks[i - 1]?.ParentIndexNumber !== t.ParentIndexNumber);
        return (
          <li key={t.Id} className="track-list__li">
            {showDisc ? <div className="track-list__disc">Disc {t.ParentIndexNumber ?? 1}</div> : null}
            <button
              type="button"
              className={cx('track', activeId === t.Id && 'is-active')}
              onClick={() => onPlay(i)}
              aria-label={`Play ${t.Name ?? 'track'}`}
            >
              <span className="track__num">{t.IndexNumber ?? i + 1}</span>
              <span className="track__main">
                <span className="track__title">{t.Name ?? 'Untitled'}</span>
                {showArtist && (t.Artists?.length || t.AlbumArtist) ? (
                  <span className="track__artist">{t.Artists?.join(', ') || t.AlbumArtist}</span>
                ) : null}
              </span>
              <span className="track__time">{formatTicksClock(t.RunTimeTicks)}</span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}
