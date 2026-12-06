// OWNER: video player agent.
// Jellyfin 10.9+ trickplay (seek preview thumbnails). Optional: absent on older servers or
// when trickplay images were not generated; the seek tooltip then shows only the time.
import { useQuery } from '@tanstack/react-query';
import { api } from '@/api/jellyfin';
import type { BaseItemDto } from '@/api/types';
import { qk } from '@/lib/queryClient';

export interface TrickplayInfo {
  Width: number;
  Height: number;
  TileWidth: number;
  TileHeight: number;
  ThumbnailCount: number;
  /** ms between thumbnails */
  Interval: number;
  Bandwidth?: number;
}

type ItemWithTrickplay = BaseItemDto & { Trickplay?: Record<string, Record<string, TrickplayInfo>> };

export interface TrickplayHandle {
  info: TrickplayInfo;
  itemId: string;
  mediaSourceId: string;
}

/** Pick the trickplay resolution closest to ~320px wide for the given media source. */
export function pickTrickplay(item: ItemWithTrickplay | undefined, mediaSourceId: string | undefined): TrickplayHandle | null {
  if (!item?.Trickplay) return null;
  const bySource = (mediaSourceId && item.Trickplay[mediaSourceId]) || Object.values(item.Trickplay)[0];
  if (!bySource) return null;
  const sourceId = mediaSourceId && item.Trickplay[mediaSourceId] ? mediaSourceId : (Object.keys(item.Trickplay)[0] ?? item.Id);
  const infos = Object.values(bySource).filter((i) => i && i.Width > 0 && i.Interval > 0);
  if (!infos.length) return null;
  infos.sort((a, b) => Math.abs(a.Width - 320) - Math.abs(b.Width - 320));
  const info = infos[0];
  return info ? { info, itemId: item.Id, mediaSourceId: sourceId } : null;
}

export interface TrickplayFrame {
  url: string;
  /** CSS background-position / size for the sprite. */
  x: number;
  y: number;
  sheetWidth: number;
  sheetHeight: number;
  width: number;
  height: number;
}

export function trickplayFrame(handle: TrickplayHandle, seconds: number): TrickplayFrame | null {
  const { info } = handle;
  const perTile = info.TileWidth * info.TileHeight;
  if (perTile <= 0) return null;
  const idx = Math.min(info.ThumbnailCount - 1, Math.max(0, Math.floor((seconds * 1000) / info.Interval)));
  const tile = Math.floor(idx / perTile);
  const within = idx % perTile;
  const col = within % info.TileWidth;
  const row = Math.floor(within / info.TileWidth);
  const url = api.url(`/Videos/${handle.itemId}/Trickplay/${info.Width}/${tile}.jpg`, {
    MediaSourceId: handle.mediaSourceId,
    api_key: api.token ?? undefined,
  });
  return {
    url,
    x: col * info.Width,
    y: row * info.Height,
    sheetWidth: info.TileWidth * info.Width,
    sheetHeight: info.TileHeight * info.Height,
    width: info.Width,
    height: info.Height,
  };
}

/** Fetch the item's trickplay manifest (a tiny extra request with Fields=Trickplay). */
export function useTrickplay(itemId: string, mediaSourceId: string | undefined, enabled = true): TrickplayHandle | null {
  const { data } = useQuery({
    queryKey: [...qk.item(itemId), 'trickplay'],
    queryFn: async ({ signal }) => {
      const res = await api.getItems({ ids: [itemId], fields: ['Trickplay'], enableImageTypes: [], imageTypeLimit: 0 }, signal);
      return (res.Items[0] as ItemWithTrickplay | undefined) ?? null;
    },
    staleTime: 10 * 60_000,
    retry: false,
    enabled,
  });
  return enabled ? pickTrickplay(data ?? undefined, mediaSourceId) : null;
}
