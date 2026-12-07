// OWNER: music/offline agent. Route: /downloads. Reads only from IndexedDB / in-memory store, so it works with no network.
import { JellyImg } from '@/components/media/JellyImg';
import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { BaseItemDto } from '@/api/types';
import { GlassButton } from '@/components/glass';
import { cx } from '@/lib/cx';
import { formatRuntime } from '@/lib/time';
import { useMusicPlayer } from '@/music/useMusicPlayer';
import { CloseGlyph, FilmGlyph, NoteGlyph, PauseGlyph, PlayGlyph, TrashGlyph, WifiOffGlyph } from '@/music/icons';
import { removeDownload, useDownloadStore, cancelDownload, pauseDownload, resumeDownload, type DownloadRecord } from './downloads';
import { useArtwork } from './useArtwork';
import { statsLines } from './downloadStats';
import { useOnlineStatus } from './useOnlineStatus';
import '@/music/music.css';
import './offline.css';

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const v = bytes / 1024 ** i;
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

function subtitle(item: BaseItemDto): string {
  if (item.Type === 'Audio') return [item.Artists?.join(', ') || item.AlbumArtist, item.Album].filter(Boolean).join(' · ');
  if (item.Type === 'Episode') {
    const se = item.ParentIndexNumber != null && item.IndexNumber != null ? `S${item.ParentIndexNumber}E${item.IndexNumber}` : '';
    return [item.SeriesName, se].filter(Boolean).join(' · ');
  }
  return [item.ProductionYear, item.RunTimeTicks ? formatRuntime(item.RunTimeTicks) : ''].filter(Boolean).join(' · ');
}

function Poster({ item, kind }: { item: BaseItemDto; kind?: string }) {
  const art = useArtwork(item, 200);
  return (
    <span className={cx('dl-poster', kind === 'video' && 'dl-poster--video')}>
      {art.src ? (
        <JellyImg src={art.src} alt="" loading="lazy" onFail={art.onError} draggable={false} />
      ) : kind === 'video' ? (
        <FilmGlyph width={26} height={26} />
      ) : (
        <NoteGlyph width={26} height={26} />
      )}
    </span>
  );
}

function ProgressBar({ fraction }: { fraction: number }) {
  const pct = Math.round(Math.max(0, Math.min(1, fraction)) * 100);
  return (
    <span className="dl-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
      <span style={{ width: `${pct}%` }} />
    </span>
  );
}

export function formatSpeed(bytesPerSecond: number): string {
  return `${(bytesPerSecond / 1e6).toFixed(bytesPerSecond >= 10e6 ? 0 : 1)} MB/s`;
}

export function formatEta(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  if (seconds < 60) return `${Math.ceil(seconds)}s left`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s left`;
  return `${Math.floor(seconds / 3600)}h ${Math.round((seconds % 3600) / 60)}m left`;
}

function pausedText(rec: DownloadRecord): string {
  switch (rec.pauseReason) {
    case 'background':
      return 'Paused: screen off / app in background. Resumes when you return.';
    case 'offline':
      return 'Paused: no network. Resumes when you are back online.';
    case 'interrupted':
      return 'Interrupted: the app was closed. Resuming...';
    default:
      return 'Paused';
  }
}

/** Measured engine details (what is really happening, not what was configured), shown full-width under the row. */
function RowDetails({ rec, id }: { rec: DownloadRecord; id: string }) {
  if (!rec.stats) return null;
  return (
    <ul id={id} className="dl-details__list">
      {statsLines(rec.stats).map((l) => (
        <li key={l} className={l.startsWith('Verdict:') ? 'dl-details__verdict' : l.startsWith('  ') ? 'dl-details__note' : undefined}>
          {l.trim()}
        </li>
      ))}
    </ul>
  );
}

function ActiveRow({ rec }: { rec: DownloadRecord }) {
  const [details, setDetails] = useState(false);
  const detailsId = `dl-details-${rec.itemId}`;
  const failed = rec.status === 'error';
  const queued = rec.status === 'queued';
  const paused = rec.status === 'paused';
  const pct = Math.round((rec.progress ?? 0) * 100);
  const sizes = `${formatBytes(rec.size)}${rec.totalBytes ? ` of ${formatBytes(rec.totalBytes)}` : ''} · ${pct}%`;
  const live = rec.status === 'downloading' && rec.speed && rec.speed > 0 ? rec.speed : 0;
  const eta = live && rec.totalBytes ? formatEta((rec.totalBytes - rec.size) / live) : '';
  return (
    <li className="dl-row dl-row--active">
      <Poster item={rec.item} kind={rec.kind} />
      <div className="dl-row__body">
        <span className="dl-row__title">{rec.item.Name ?? 'Untitled'}</span>
        {failed ? (
          <span className="dl-row__sub jg-error">
            {rec.error ?? 'Download failed'}
            {rec.size > 0 ? ' Retry continues where it stopped.' : ''}
          </span>
        ) : (
          <>
            <ProgressBar fraction={rec.progress ?? 0} />
            <span className="dl-row__sub">{queued ? 'Waiting...' : sizes}</span>
            {paused ? <span className="dl-row__sub jg-muted">{pausedText(rec)}</span> : null}
            {live ? (
              <span className="dl-row__sub">
                {formatSpeed(live)}
                {eta ? ` · ${eta}` : ''}
                {rec.stats && rec.stats.path === 'in-page'
                  ? ` · ${rec.stats.active === rec.stats.effective ? rec.stats.active : `${rec.stats.active}/${rec.stats.effective}`} conn.`
                  : rec.connections && rec.connections > 1
                    ? ` · ${rec.connections} connections`
                    : ''}
              </span>
            ) : null}
          </>
        )}
        {rec.stats ? (
          <button type="button" className="dl-details__toggle" aria-expanded={details} aria-controls={detailsId} onClick={() => setDetails((v) => !v)}>
            {details ? 'Hide details' : 'Details'}
          </button>
        ) : null}
      </div>
      {failed ? (
        <>
          <GlassButton size="sm" onClick={() => resumeDownload(rec.itemId)}>
            Retry
          </GlassButton>
          <button type="button" className="music-iconbtn" aria-label={`Dismiss ${rec.item.Name ?? 'download'}`} onClick={() => void removeDownload(rec.itemId)}>
            <CloseGlyph width={18} height={18} />
          </button>
        </>
      ) : (
        <>
          {paused ? (
            <button type="button" className="music-iconbtn" aria-label={`Resume download of ${rec.item.Name ?? 'item'}`} onClick={() => resumeDownload(rec.itemId)}>
              <PlayGlyph width={18} height={18} />
            </button>
          ) : (
            <button type="button" className="music-iconbtn" aria-label={`Pause download of ${rec.item.Name ?? 'item'}`} onClick={() => pauseDownload(rec.itemId)}>
              <PauseGlyph width={18} height={18} />
            </button>
          )}
          <button type="button" className="music-iconbtn" aria-label={`Cancel download of ${rec.item.Name ?? 'item'}`} onClick={() => cancelDownload(rec.itemId)}>
            <CloseGlyph width={18} height={18} />
          </button>
        </>
      )}
      {details ? <RowDetails rec={rec} id={detailsId} /> : null}
    </li>
  );
}

function DoneRow({ rec, onPlay }: { rec: DownloadRecord; onPlay: () => void }) {
  const isCurrent = useMusicPlayer((s) => s.current?.Id === rec.itemId);
  return (
    <li className={cx('dl-row', isCurrent && 'is-current')}>
      <button type="button" className="dl-row__main" onClick={onPlay} aria-label={`Play ${rec.item.Name ?? 'item'}`}>
        <Poster item={rec.item} kind={rec.kind} />
        <span className="dl-row__body">
          <span className="dl-row__title">{rec.item.Name ?? 'Untitled'}</span>
          <span className="dl-row__sub">{subtitle(rec.item)}</span>
          <span className="dl-row__sub">{formatBytes(rec.size)}</span>
        </span>
        <span className="dl-row__play" aria-hidden="true">
          <PlayGlyph width={18} height={18} />
        </span>
      </button>
      <button
        type="button"
        className="music-iconbtn"
        aria-label={`Delete download ${rec.item.Name ?? ''}`}
        onClick={() => {
          if (window.confirm(`Remove "${rec.item.Name ?? 'this item'}" from this device?`)) void removeDownload(rec.itemId);
        }}
      >
        <TrashGlyph width={20} height={20} />
      </button>
    </li>
  );
}

export default function DownloadsPage() {
  const navigate = useNavigate();
  const online = useOnlineStatus();
  const records = useDownloadStore((s) => s.records);
  const ready = useDownloadStore((s) => s.ready);
  const storage = useDownloadStore((s) => s.storage);
  const refreshStorage = useDownloadStore((s) => s.refreshStorage);

  useEffect(() => {
    void refreshStorage();
  }, [refreshStorage]);

  const { active, audio, video } = useMemo(() => {
    const all = Object.values(records);
    const byDate = (a: DownloadRecord, b: DownloadRecord) => b.downloadedAt.localeCompare(a.downloadedAt);
    const done = all.filter((r) => r.status === 'done').sort(byDate);
    return {
      active: all.filter((r) => r.status !== 'done').sort(byDate),
      audio: done.filter((r) => r.kind !== 'video'),
      video: done.filter((r) => r.kind === 'video'),
    };
  }, [records]);

  const used = audio.concat(video).reduce((n, r) => n + r.size, 0);
  const quota = storage?.quota ?? 0;
  const deviceUsed = storage?.usage ?? 0;
  const pct = quota > 0 ? Math.min(100, (used / quota) * 100) : 0;
  const otherPct = quota > 0 ? Math.min(100 - pct, Math.max(0, ((deviceUsed - used) / quota) * 100)) : 0;
  const total = audio.length + video.length;

  return (
    <div className="jg-page dl-page">
      <h1>Downloads</h1>

      {!online ? (
        <div className="dl-banner" role="status">
          <WifiOffGlyph width={18} height={18} />
          <span>You are offline. Downloaded music and videos are still available.</span>
        </div>
      ) : null}

      <div className="dl-storage">
        <div className="dl-storage__head">
          <span>{formatBytes(used)} in downloads</span>
          <span className="jg-muted">{quota > 0 ? `${formatBytes(deviceUsed)} of ${formatBytes(quota)} browser storage used` : 'Storage size unknown'}</span>
        </div>
        <div className="dl-storage__meter" role="img" aria-label={`Downloads use ${pct.toFixed(1)} percent of available browser storage`}>
          <span className="dl-storage__downloads" style={{ width: `${pct}%` }} />
          <span className="dl-storage__other" style={{ width: `${otherPct}%` }} />
        </div>
        {storage && !storage.persisted ? (
          <span className="dl-storage__note jg-muted">The browser may clear downloads when the device is low on space. Installing the app helps keep them.</span>
        ) : null}
      </div>

      {active.length ? (
        <section aria-label="In progress">
          <h2 className="dl-h2">In progress</h2>
          <p className="dl-hint jg-muted">Keeping the screen on while downloading is the fastest and most reliable way to finish. If the screen turns off, downloads pause and continue when you come back.</p>
          <ul className="dl-list">
            {active.map((r) => (
              <ActiveRow key={r.itemId} rec={r} />
            ))}
          </ul>
        </section>
      ) : null}

      {audio.length ? (
        <section aria-label="Music">
          <h2 className="dl-h2">Music</h2>
          <ul className="dl-list">
            {audio.map((r, i) => (
              <DoneRow key={r.itemId} rec={r} onPlay={() => useMusicPlayer.getState().play(audio.map((a) => a.item), i)} />
            ))}
          </ul>
        </section>
      ) : null}

      {video.length ? (
        <section aria-label="Videos">
          <h2 className="dl-h2">Videos</h2>
          <ul className="dl-list">
            {video.map((r) => (
              <DoneRow key={r.itemId} rec={r} onPlay={() => navigate(`/watch/${r.itemId}`)} />
            ))}
          </ul>
        </section>
      ) : null}

      {ready && !total && !active.length ? <p className="jg-muted">No downloads yet. Use the download button on a song, movie or episode to keep it for offline use.</p> : null}
      {!ready ? <p className="jg-muted">Loading...</p> : null}
    </div>
  );
}
