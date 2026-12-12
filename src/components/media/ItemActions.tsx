// OWNER: pages agent. Play/Resume, Mark played, Favorite, Download buttons for an item.
import { useState, type CSSProperties } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { BaseItemDto, UserItemDataDto } from '@/api/types';
import { useApi } from '@/store/auth';
import { qk } from '@/lib/queryClient';
import { GlassButton, GlassSheet } from '@/components/glass';
import { DownloadIcon, PlayIcon } from '@/components/icons';
import {
  canDownloadItem,
  cancelDownload,
  downloadItem,
  downloadMany,
  removeDownload,
  useDownloadStore,
  type DownloadRecord,
  type DownloadVariant,
  type SidecarInfo,
} from '@/offline/downloads';
import { TrackPicker, hasOfflineTrackChoice } from '@/offline/TrackPicker';
import { analyzeCompatAsync, planFor, type CompatReport } from '@/offline/compat';
import { lastOnlineMethod, onlineDirectPlay } from '@/offline/onlineMirror';
import { ExternalActions } from '@/external/ExternalActions';
import { CheckIcon, HeartIcon, TrashIcon } from './icons';

/**
 * Download / cancel / remove for one item or a set (album tracks). State comes live from the offline store,
 * so progress started elsewhere (Music page, Downloads page) is reflected here too.
 */
function DownloadButton({ targets }: { targets: BaseItemDto[] }) {
  const items = targets.filter(canDownloadItem);
  const ready = useDownloadStore((s) => s.ready);
  const records = useDownloadStore((s) => s.records);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  /** Download-time warning: the original file will not (fully) play offline on this device. */
  const [prompt, setPrompt] = useState<{ item: BaseItemDto; report: CompatReport } | null>(null);
  /** Download-time choice of extra audio tracks / subtitles to keep offline (multi-track videos). */
  const [picker, setPicker] = useState<{ item: BaseItemDto; variant: DownloadVariant } | null>(null);
  const api = useApi();

  const recs = items.map((t) => records[t.Id]);
  const isDone = (r: DownloadRecord | undefined) => r?.status === 'done';
  const isActive = (r: DownloadRecord | undefined) => r?.status === 'queued' || r?.status === 'downloading';
  const doneCount = recs.filter(isDone).length;
  const active = recs.some(isActive);
  const allDone = items.length > 0 && doneCount === items.length;
  const error = recs.find((r) => r?.status === 'error')?.error;
  const progress = items.length
    ? recs.reduce((sum, r) => sum + (isDone(r) ? 1 : isActive(r) ? (r?.progress ?? 0) : 0), 0) / items.length
    : 0;

  if (!items.length) return null;

  const start = async (item: BaseItemDto, variant: DownloadVariant, sidecars?: SidecarInfo[]) => {
    setPrompt(null);
    setPicker(null);
    setBusy(true);
    try {
      await downloadItem(item, { variant, ...(sidecars?.length ? { sidecars } : {}) });
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') setMessage(err instanceof Error ? err.message : 'Download failed');
    } finally {
      setBusy(false);
    }
  };

  const onClick = async () => {
    setMessage(null);
    if (active) {
      for (const t of items) if (isActive(records[t.Id])) cancelDownload(t.Id);
      return;
    }
    setBusy(true);
    try {
      if (allDone) {
        await Promise.all(items.map((t) => removeDownload(t.Id)));
      } else if (items.length === 1 && items[0]) {
        const one = items[0];
        const prev = records[one.Id];
        // A NEW video download: check first that the original file will play offline here (codecs / container).
        if (!prev && one.MediaType !== 'Audio' && one.Type !== 'Audio') {
          let full = one;
          if (!full.MediaSources?.length) full = { ...one, ...(await api.getItem(one.Id).catch(() => one)) };
          const source = full.MediaSources?.[0];
          const report = await analyzeCompatAsync(source);
          // Mirror ONLINE playback: if this device does not direct-play the file online (Jellyfin converts it while
          // streaming), the original will not play offline either -> same prompt, plan = repackage/convert once.
          const mirror = onlineDirectPlay(source);
          const last = lastOnlineMethod(one.Id);
          if (report.verdict === 'ok' && source && (mirror?.direct === false || (last && last.method === 'Transcode'))) {
            report.verdict = 'container';
            report.reasons.push(
              last && last.method === 'Transcode'
                ? `When you played it online, Jellyfin converted it (${last.reasons ?? 'transcode'}): the original file is not what this device plays.`
                : mirror!.text,
            );
            report.plan = planFor(source, true, true);
          }
          if (report.verdict !== 'ok' && report.verdict !== 'unknown') {
            setPrompt({ item: full, report });
            return;
          }
          // Several audio tracks / text subtitles: choose what to keep offline (the browser plays only one embedded track).
          if (hasOfflineTrackChoice(full)) {
            setPicker({ item: full, variant: 'original' });
            return;
          }
        }
        await downloadItem(one);
      } else {
        await downloadMany(items.filter((t) => !isDone(records[t.Id])));
      }
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') setMessage(err instanceof Error ? err.message : 'Download failed');
    } finally {
      setBusy(false);
    }
  };

  const pct = Math.round(progress * 100);
  const label = allDone
    ? 'Remove download'
    : active
      ? `Cancel (${pct}%)`
      : doneCount > 0
        ? `Download ${items.length - doneCount} more`
        : recs.some((r) => r?.status === 'paused')
          ? 'Resume download'
          : error
          ? 'Retry download'
          : 'Download';
  const shownError = message ?? (!active && !allDone ? error : undefined);
  return (
    <>
      {prompt ? (
        <CompatPrompt
          prompt={prompt}
          onClose={() => setPrompt(null)}
          onPick={(v) => {
            if (hasOfflineTrackChoice(prompt.item)) {
              setPrompt(null);
              setPicker({ item: prompt.item, variant: v });
            } else void start(prompt.item, v);
          }}
        />
      ) : null}
      {picker ? (
        <TrackPicker
          item={picker.item}
          mode="download"
          variant={picker.variant}
          videoBytes={picker.variant === 'compatible' ? undefined : picker.item.MediaSources?.[0]?.Size}
          onClose={() => setPicker(null)}
          onConfirm={(sidecars) => void start(picker.item, picker.variant, sidecars)}
        />
      ) : null}
      <GlassButton
        icon={allDone ? <TrashIcon width={18} height={18} /> : <DownloadIcon width={18} height={18} />}
        onClick={() => void onClick()}
        disabled={!ready || (busy && !active)}
        aria-label={label}
        className={active ? 'item-actions__dl is-active' : 'item-actions__dl'}
        style={active ? ({ '--dl-progress': `${pct}%` } as CSSProperties) : undefined}
      >
        {label}
      </GlassButton>
      {shownError ? (
        <span className="item-actions__msg jg-warning" role="status">
          {shownError}
        </span>
      ) : null}
    </>
  );
}

const formatBytes = (n: number) => (n >= 1e9 ? `${(n / 1024 ** 3).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1024 ** 2))} MB`);

function CompatPrompt({
  prompt,
  onClose,
  onPick,
}: {
  prompt: { item: BaseItemDto; report: CompatReport };
  onClose: () => void;
  onPick: (variant: DownloadVariant) => void;
}) {
  const { item, report } = prompt;
  const plan = report.plan;
  const size = item.MediaSources?.[0]?.Size ?? 0;
  const title = report.verdict === 'no-audio' ? 'No sound when offline' : report.verdict === 'no-video' ? 'No picture when offline' : 'Will not play offline';
  return (
    <GlassSheet open onClose={onClose} title={title} aria-label="Offline playback warning" className="dl-compat">
      <p className="dl-compat__lead">
        <strong>{item.Name}</strong> is {report.summary}. Downloaded as is, it will not play properly on this device:
      </p>
      <ul className="dl-compat__reasons">
        {report.reasons.map((r) => (
          <li key={r}>{r}</li>
        ))}
      </ul>
      {plan ? (
        <div className="dl-compat__choice">
          <GlassButton variant="primary" onClick={() => onPick('compatible')}>
            {plan.heavy ? 'Download compatible copy (slow: server re-encodes)' : 'Download compatible copy (recommended)'}
          </GlassButton>
          <p className="dl-compat__note">
            {plan.what} {plan.estimatedBytes ? `About ${formatBytes(plan.estimatedBytes)}. ` : ''}It downloads over one connection and restarts from
            the beginning if interrupted.
          </p>
        </div>
      ) : null}
      <div className="dl-compat__choice">
        <GlassButton onClick={() => onPick('original')}>Download original anyway{size ? ` (${formatBytes(size)})` : ''}</GlassButton>
        <p className="dl-compat__note">Keeps the exact file. Plays offline only where these formats are supported; online playback still works.</p>
      </div>
      {report.notes.length ? <p className="dl-compat__note jg-muted">{report.notes.join(' ')}</p> : null}
      <div className="dl-compat__cancel">
        <GlassButton size="sm" onClick={onClose}>
          Cancel
        </GlassButton>
      </div>
    </GlassSheet>
  );
}

export interface ItemActionsProps {
  item: BaseItemDto;
  onPlay?: () => void;
  playLabel?: string;
  /** Items to download (defaults to [item]); pass [] to hide the download button. */
  downloadTargets?: BaseItemDto[];
}

export function ItemActions({ item, onPlay, playLabel = 'Play', downloadTargets }: ItemActionsProps) {
  const api = useApi();
  const qc = useQueryClient();
  const targets = downloadTargets ?? [item];

  const patchUserData = (patch: Partial<UserItemDataDto>) => {
    qc.setQueryData<BaseItemDto>(qk.item(item.Id), (old) =>
      old ? { ...old, UserData: { ...old.UserData, ...patch } } : old,
    );
  };
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: qk.item(item.Id) });
    void qc.invalidateQueries({ queryKey: qk.resume() });
    void qc.invalidateQueries({ queryKey: qk.nextUp() });
    void qc.invalidateQueries({ queryKey: ['jf', 'episodes'] });
    void qc.invalidateQueries({ queryKey: ['jf', 'items'] });
  };

  const played = !!item.UserData?.Played;
  const favorite = !!item.UserData?.IsFavorite;

  const playedMut = useMutation({
    mutationFn: () => (played ? api.markUnplayed(item.Id) : api.markPlayed(item.Id)),
    onMutate: () => patchUserData({ Played: !played, PlaybackPositionTicks: played ? undefined : 0 }),
    onError: () => patchUserData({ Played: played }),
    onSettled: refresh,
  });
  const favMut = useMutation({
    mutationFn: () => api.setFavorite(item.Id, !favorite),
    onMutate: () => patchUserData({ IsFavorite: !favorite }),
    onError: () => patchUserData({ IsFavorite: favorite }),
    onSettled: refresh,
  });

  const showPlayed = item.Type !== 'MusicArtist' && item.Type !== 'MusicAlbum' && item.Type !== 'Playlist';

  return (
    <>
      <div className="item-actions">
        {onPlay ? (
          <GlassButton variant="primary" size="lg" icon={<PlayIcon width={20} height={20} />} onClick={onPlay}>
            {playLabel}
          </GlassButton>
        ) : null}
        {showPlayed ? (
          <GlassButton
            icon={<CheckIcon width={18} height={18} />}
            aria-pressed={played}
            aria-label={played ? 'Mark as unplayed' : 'Mark as played'}
            disabled={playedMut.isPending}
            onClick={() => playedMut.mutate()}
            className={played ? 'is-on' : undefined}
          >
            {played ? 'Played' : 'Mark played'}
          </GlassButton>
        ) : null}
        <GlassButton
          icon={<HeartIcon width={18} height={18} filled={favorite} />}
          aria-pressed={favorite}
          aria-label={favorite ? 'Remove from favorites' : 'Add to favorites'}
          disabled={favMut.isPending}
          onClick={() => favMut.mutate()}
          className={favorite ? 'is-on is-fav' : undefined}
        >
          {favorite ? 'Favorited' : 'Favorite'}
        </GlassButton>
        {targets.length ? <DownloadButton targets={targets} /> : null}
      </div>
      <ExternalActions item={item} />
    </>
  );
}
