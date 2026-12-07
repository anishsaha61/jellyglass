// OWNER: pages agent. Play/Resume, Mark played, Favorite, Download buttons for an item.
import { useState, type CSSProperties } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { BaseItemDto, UserItemDataDto } from '@/api/types';
import { useApi } from '@/store/auth';
import { qk } from '@/lib/queryClient';
import { GlassButton } from '@/components/glass';
import { DownloadIcon, PlayIcon } from '@/components/icons';
import {
  canDownloadItem,
  cancelDownload,
  downloadItem,
  downloadMany,
  removeDownload,
  useDownloadStore,
  type DownloadRecord,
} from '@/offline/downloads';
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
        await downloadItem(items[0]);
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
  );
}
