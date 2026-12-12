// OWNER: music/offline agent. Route: /downloads. Reads only from IndexedDB / in-memory store, so it works with no network.
import { JellyImg } from '@/components/media/JellyImg';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useTabActive } from '@/components/tabActivity';
import type { BaseItemDto } from '@/api/types';
import { GlassButton } from '@/components/glass';
import { cx } from '@/lib/cx';
import { formatRuntime } from '@/lib/time';
import { useMusicPlayer } from '@/music/useMusicPlayer';
import { CloseGlyph, FilmGlyph, NoteGlyph, PauseGlyph, PlayGlyph, TrashGlyph, WifiOffGlyph } from '@/music/icons';
import { removeDownload, useDownloadStore, cancelDownload, pauseDownload, resumeDownload, downloadItem, verifyDownload, repairDownload, storedSizeOf, type DownloadRecord, type SidecarInfo } from './downloads';
import { addSidecars, embeddedAudioIndexOf, holdSidecar, removeSidecar, retrySidecar, trackOptions, type TrackOption } from './sidecars';
import { isSlowRoute, liveLine, planLabel, ROUTE_SHORT, runLines } from './sidecarStats';
import { useAudioCaps } from './useAudioCaps';
import { TrackPicker } from './TrackPicker';
import { compatOf } from './playback';
import { lastOnlineMethod, onlineDirectPlay, onlineFactText } from './onlineMirror';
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
  if (rec.variant === 'compatible') return 'Paused. A compatible copy cannot resume: it starts again from the beginning.';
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
  const sizes =
    rec.variant === 'compatible' && !rec.totalBytes
      ? `${formatBytes(rec.size)}${rec.estimatedBytes ? ` of about ${formatBytes(rec.estimatedBytes)}` : ''} · converting on the server`
      : `${formatBytes(rec.size)}${rec.totalBytes ? ` of ${formatBytes(rec.totalBytes)}` : ''} · ${pct}%`;
  const live = rec.status === 'downloading' && rec.speed && rec.speed > 0 ? rec.speed : 0;
  const eta = live && rec.totalBytes ? formatEta((rec.totalBytes - rec.size) / live) : '';
  return (
    <li className="dl-row dl-row--active">
      <Poster item={rec.item} kind={rec.kind} />
      <div className="dl-row__body">
        <span className="dl-row__title">{rec.item.Name ?? 'Untitled'}</span>
        {rec.variant === 'compatible' ? <span className="dl-row__sub">Compatible copy (converted by the server)</span> : null}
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

function when(iso: string | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });
}

/**
 * "File & playback" details of a completed download: what the file is, whether it plays offline on THIS device and why
 * not, the stored-data check, and the last playback attempt; with Verify and "Replace with compatible copy".
 */
function FileDetails({ rec, id }: { rec: DownloadRecord; id: string }) {
  const online = useOnlineStatus();
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const compat = useMemo(() => compatOf(rec), [rec]);
  const v = rec.verify;
  const lp = rec.lastPlayback;
  const lines: Array<{ t: string; cls?: string }> = [];
  lines.push({ t: rec.variant === 'compatible' ? 'Copy: compatible copy (converted by the server for offline playback)' : 'Copy: original file' });
  if (compat) {
    lines.push({ t: `Format: ${compat.summary}` });
    lines.push(
      compat.verdict === 'ok'
        ? { t: 'Offline playback on this device: should play', cls: 'dl-details__verdict' }
        : compat.verdict === 'unknown'
          ? { t: 'Offline playback on this device: unknown (no stream information)', cls: 'dl-details__verdict' }
          : { t: `Offline playback on this device: ${compat.verdict === 'no-audio' ? 'no sound' : compat.verdict === 'no-video' ? 'no picture' : 'will not play'}`, cls: 'dl-details__verdict dl-details__bad' },
    );
    for (const r of compat.reasons) lines.push({ t: r, cls: 'dl-details__note' });
    for (const n of compat.notes) lines.push({ t: n, cls: 'dl-details__note' });
  }
  if (rec.kind === 'video' && rec.variant !== 'compatible') {
    const m = onlineDirectPlay(rec.item.MediaSources?.[0]);
    if (m) lines.push({ t: m.text, cls: m.direct ? undefined : 'dl-details__bad' });
  }
  const lastOnline = onlineFactText(lastOnlineMethod(rec.itemId));
  if (lastOnline) lines.push({ t: lastOnline });
  if (v) {
    lines.push(
      v.ok
        ? { t: `Stored data: complete (${v.segments} part${v.segments === 1 ? '' : 's'}, ${formatBytes(v.bytes)}, checked ${when(v.at)})` }
        : { t: `Stored data: PROBLEM (checked ${when(v.at)})`, cls: 'dl-details__verdict dl-details__bad' },
    );
    for (const p of v.problems) lines.push({ t: p, cls: 'dl-details__note' });
    for (const w of v.warnings) lines.push({ t: w, cls: 'dl-details__note' });
  } else lines.push({ t: 'Stored data: not checked yet (downloaded by an older version). Tap Verify.' });
  if (lp) {
    lines.push(
      lp.ok
        ? { t: `Last played: OK (${lp.via === 'sw' ? 'service worker' : 'local file'}, ${when(lp.at)})` }
        : { t: `Last played: ${lp.warnings?.length ? 'with problems' : 'FAILED'} (${when(lp.at)})`, cls: 'dl-details__verdict dl-details__bad' },
    );
    if (!lp.ok && !lp.warnings?.length) lines.push({ t: lp.message, cls: 'dl-details__note' });
    for (const w of lp.warnings ?? []) lines.push({ t: w, cls: 'dl-details__note' });
  }
  const canReplace = rec.kind === 'video' && rec.variant !== 'compatible' && (!!compat?.plan || onlineDirectPlay(rec.item.MediaSources?.[0])?.direct === false);

  const verify = async () => {
    setBusy('verify');
    setNote(null);
    try {
      const r = await verifyDownload(rec.itemId);
      setNote(r ? (r.ok ? 'Check passed: every part is stored and the sizes add up.' : `Check failed: ${r.problems.join(' ')}`) : 'Nothing to check.');
    } finally {
      setBusy(null);
    }
  };
  const repair = async () => {
    setBusy('repair');
    try {
      setNote(await repairDownload(rec.itemId));
    } finally {
      setBusy(null);
    }
  };
  const replace = async () => {
    const extra = (rec.sidecars ?? []).length;
    if (!window.confirm(`Delete the downloaded original of "${rec.item.Name ?? 'this item'}" (${formatBytes(storedSizeOf(rec))}) and download a compatible copy instead? The server converts it; this can take a while.${extra ? ` Its ${extra} extra track${extra === 1 ? '' : 's'} will be downloaded again with it.` : ''}`)) return;
    setBusy('replace');
    try {
      // The extra tracks are fetched again for the copy (same streams, fresh files).
      const again: SidecarInfo[] = (rec.sidecars ?? []).map((sc) => ({ ...sc, status: 'queued', size: 0, progress: 0, parts: undefined, error: undefined, attempts: 0, durationSec: undefined }));
      await removeDownload(rec.itemId);
      void downloadItem(rec.item, { variant: 'compatible', ...(again.length ? { sidecars: again } : {}) }).catch(() => undefined);
    } finally {
      setBusy(null);
    }
  };
  return (
    <div id={id} className="dl-details__list dl-file">
      <ul className="dl-file__lines">
        {lines.map((l, i) => (
          <li key={i} className={l.cls}>
            {l.t}
          </li>
        ))}
      </ul>
      <div className="dl-file__actions">
        <GlassButton size="sm" onClick={() => void verify()} disabled={!!busy}>
          {busy === 'verify' ? 'Checking...' : 'Verify download'}
        </GlassButton>
        {v && !v.ok ? (
          <GlassButton size="sm" onClick={() => void repair()} disabled={!!busy || !online}>
            Repair download
          </GlassButton>
        ) : null}
        {canReplace ? (
          <GlassButton size="sm" onClick={() => void replace()} disabled={!!busy || !online}>
            Replace with compatible copy
          </GlassButton>
        ) : null}
      </div>
      {(canReplace || (v && !v.ok)) && !online ? <span className="dl-details__note">Repair and Replace need the server: connect to your network first.</span> : null}
      {note ? <span className="dl-file__result" role="status">{note}</span> : null}
      {rec.kind === 'video' ? <OfflineTracks rec={rec} /> : null}
    </div>
  );
}

const trackStateText = (o: TrackOption): string => {
  const sc = o.sidecar;
  switch (o.state) {
    case 'embedded':
      return 'In the video file (plays offline)';
    case 'done':
      return `Downloaded · ${formatBytes(sc?.size ?? 0)}${sc?.codec ? ` · ${sc.codec.toUpperCase()}${sc.channels ? ` ${sc.channels} ch` : ''}` : ''}${sc?.route ? ` · ${ROUTE_SHORT[sc.route].toLowerCase()}` : ''}`;
    case 'queued':
      if (sc?.held) return 'Paused';
      return `Waiting${o.plan ? ` · ${planLabel(o.plan)}` : ' (after the video download)'}`;
    case 'downloading':
      return sc ? liveLine(sc) : 'Downloading';
    case 'error':
      return `Failed: ${sc?.error ?? 'unknown error'}`;
    case 'unsupported':
      return 'Image subtitles: cannot be kept offline';
    default:
      return 'Not downloaded (online only)';
  }
};

/** Audio tracks / subtitles of a downloaded video: what plays offline, and "Add audio tracks" without re-downloading. */
function OfflineTracks({ rec }: { rec: DownloadRecord }) {
  const online = useOnlineStatus();
  const caps = useAudioCaps();
  const [picking, setPicking] = useState(false);
  const embedded = embeddedAudioIndexOf(rec);
  const t = useMemo(() => trackOptions(rec.item, { variant: rec.variant, embeddedAudioIndex: embedded, sidecars: rec.sidecars, caps, rec }), [rec, embedded, caps]);
  const all = [...t.audio, ...t.subtitles];
  if (!all.length) return null;
  const canAdd = all.some((o) => o.state === 'missing' || o.state === 'error');
  // Adding needs the server only for tracks that cannot come from the stored file (and for subtitles).
  const addNeedsServer = !all.some((o) => (o.state === 'missing' || o.state === 'error') && o.kind === 'audio' && (o.plan?.route === 'local-copy' || o.plan?.route === 'local-convert'));
  return (
    <div className="dl-file__trackbox">
      <span className="dl-details__verdict">Audio &amp; subtitles offline</span>
      <ul className="dl-file__tracks">
        {all.map((o) => (
          <li key={`${o.kind}${o.index}`}>
            <span className="dl-file__track-text">
              <span>
                {o.kind === 'audio' ? 'Audio' : 'Subtitles'}: {o.label}
              </span>
              <span className={`dl-file__track-state${o.state === 'error' ? ' is-bad' : (o.state === 'queued' || o.state === 'downloading') && isSlowRoute(o.sidecar?.route ?? o.plan?.route) ? ' is-slow' : ''}`}>{trackStateText(o)}</span>
              {o.state === 'downloading' ? (
                <span className="dl-file__track-bar" aria-hidden="true">
                  <i style={{ width: `${Math.round((o.sidecar?.progress ?? 0) * 100)}%` }} />
                </span>
              ) : null}
              {o.sidecar?.fallbackNote && o.state !== 'done' ? <span className="dl-file__track-state">{o.sidecar.fallbackNote}; using the next route.</span> : null}
            </span>
            {o.state === 'error' ? (
              <GlassButton size="sm" onClick={() => void retrySidecar(rec.itemId, o.sidecar!.key)}>
                Retry
              </GlassButton>
            ) : null}
            {o.sidecar && (o.state === 'queued' || o.state === 'downloading') ? (
              <GlassButton size="sm" aria-label={`${o.sidecar.held ? 'Resume' : 'Pause'} ${o.label}`} onClick={() => void holdSidecar(rec.itemId, o.sidecar!.key, !o.sidecar!.held)}>
                {o.sidecar.held ? 'Resume' : 'Pause'}
              </GlassButton>
            ) : null}
            {o.sidecar ? (
              <GlassButton
                size="sm"
                aria-label={`Delete ${o.label}`}
                onClick={() => {
                  if (window.confirm(`Delete the downloaded track "${o.label}" from this device?`)) void removeSidecar(rec.itemId, o.sidecar!.key);
                }}
              >
                {o.state === 'queued' || o.state === 'downloading' ? 'Cancel' : 'Delete'}
              </GlassButton>
            ) : null}
            {o.sidecar?.live || o.sidecar?.run ? (
              <details className="dl-file__track-run">
                <summary>{o.sidecar.live ? 'Measurements' : 'Measurements of the last run'}</summary>
                <span>{runLines((o.sidecar.live ?? o.sidecar.run)!, o.sidecar.live ? 'Now' : 'Last run').join('\n')}</span>
              </details>
            ) : null}
          </li>
        ))}
      </ul>
      {canAdd ? (
        <div className="dl-file__actions">
          <GlassButton size="sm" onClick={() => setPicking(true)} disabled={!online && addNeedsServer}>
            Add audio tracks
          </GlassButton>
        </div>
      ) : null}
      {canAdd && !online ? (
        <span className="dl-details__note">
          {addNeedsServer ? 'Adding these tracks needs the server: connect to your network first.' : 'Tracks marked "from your download" can be added offline; the others wait for the network.'}
        </span>
      ) : null}
      {picking ? (
        <TrackPicker
          item={rec.item}
          mode="add"
          variant={rec.variant}
          embeddedAudioIndex={embedded}
          sidecars={rec.sidecars}
          rec={rec}
          onClose={() => setPicking(false)}
          onConfirm={(sidecars) => {
            setPicking(false);
            void addSidecars(rec.itemId, sidecars);
          }}
        />
      ) : null}
    </div>
  );
}

function DoneRow({ rec, onPlay, focus }: { rec: DownloadRecord; onPlay: () => void; focus?: boolean }) {
  const isCurrent = useMusicPlayer((s) => s.current?.Id === rec.itemId);
  const [details, setDetails] = useState(!!focus);
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (focus) {
      setDetails(true);
      ref.current?.scrollIntoView({ block: 'center' });
    }
  }, [focus]);
  const detailsId = `dl-file-${rec.itemId}`;
  const bad =
    (rec.verify && !rec.verify.ok) || (rec.lastPlayback && !rec.lastPlayback.ok) || (rec.kind === 'video' && rec.variant !== 'compatible' && rec.compat && rec.compat.verdict !== 'ok' && rec.compat.verdict !== 'unknown');
  return (
    <li ref={ref} className={cx('dl-row', 'dl-row--done', isCurrent && 'is-current')}>
      <button type="button" className="dl-row__main" onClick={onPlay} aria-label={`Play ${rec.item.Name ?? 'item'}`}>
        <Poster item={rec.item} kind={rec.kind} />
        <span className="dl-row__body">
          <span className="dl-row__title">{rec.item.Name ?? 'Untitled'}</span>
          <span className="dl-row__sub">{subtitle(rec.item)}</span>
          <span className="dl-row__sub">
            {formatBytes(storedSizeOf(rec))}
            {rec.variant === 'compatible' ? ' · compatible copy' : ''}
            {(() => {
              const n = (rec.sidecars ?? []).filter((x) => x.status === 'done').length;
              const busy = (rec.sidecars ?? []).some((x) => x.status === 'queued' || x.status === 'downloading');
              return n || busy ? ` · ${n ? `+${n} track${n === 1 ? '' : 's'}` : ''}${busy ? `${n ? ', ' : ''}adding tracks…` : ''}` : '';
            })()}
            {bad ? <span className="dl-row__warn"> · may not play offline</span> : null}
          </span>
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
      <button type="button" className="dl-details__toggle dl-details__toggle--done" aria-expanded={details} aria-controls={detailsId} onClick={() => setDetails((x) => !x)}>
        {details ? 'Hide details' : 'Details'}
      </button>
      {details ? <FileDetails rec={rec} id={detailsId} /> : null}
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
  const [params] = useSearchParams();
  const focusId = params.get('item');

  // Kept alive by the swipe pager: refresh the storage estimate each time Downloads becomes the tab on screen.
  const tabActive = useTabActive();
  useEffect(() => {
    if (tabActive) void refreshStorage();
  }, [refreshStorage, tabActive]);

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

  const used = audio.concat(video).reduce((n, r) => n + storedSizeOf(r), 0);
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
              <DoneRow key={r.itemId} rec={r} focus={focusId === r.itemId} onPlay={() => useMusicPlayer.getState().play(audio.map((a) => a.item), i)} />
            ))}
          </ul>
        </section>
      ) : null}

      {video.length ? (
        <section aria-label="Videos">
          <h2 className="dl-h2">Videos</h2>
          <ul className="dl-list">
            {video.map((r) => (
              <DoneRow key={r.itemId} rec={r} focus={focusId === r.itemId} onPlay={() => navigate(`/watch/${r.itemId}`)} />
            ))}
          </ul>
        </section>
      ) : null}

      {ready && !total && !active.length ? <p className="jg-muted">No downloads yet. Use the download button on a song, movie or episode to keep it for offline use.</p> : null}
      {!ready ? <p className="jg-muted">Loading...</p> : null}
    </div>
  );
}
