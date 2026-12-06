// OWNER: music/offline agent. Artwork URL for an item: server image when online, stored blob when offline/failed.
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/api/jellyfin';
import type { BaseItemDto, ImageType } from '@/api/types';
import { getOfflineImageUrl, useDownloadStore } from './downloads';
import { isOnline } from './useOnlineStatus';

export interface Artwork {
  src: string | undefined;
  /** Attach to <img onError>: switches to the offline copy if one exists. */
  onError: () => void;
}

export function useArtwork(item: BaseItemDto | null | undefined, maxWidth = 400, type: ImageType = 'Primary'): Artwork {
  const id = item?.Id;
  const hasOffline = useDownloadStore((s) => (id ? !!s.records[id]?.hasImage : false));
  const [offlineSrc, setOfflineSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
    setOfflineSrc(null);
  }, [id]);

  const wantOffline = hasOffline && (failed || !isOnline());
  useEffect(() => {
    let live = true;
    if (!id || !wantOffline) return;
    void getOfflineImageUrl(id).then((u) => live && setOfflineSrc(u));
    return () => {
      live = false;
    };
  }, [id, wantOffline]);

  const onError = useCallback(() => setFailed(true), []);
  const online = item ? api.imageUrl(item, type, { maxWidth }) : undefined;
  const src = wantOffline && offlineSrc ? offlineSrc : failed ? undefined : online;
  return { src, onError };
}
