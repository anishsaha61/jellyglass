// OWNER: pages agent. Feed the ambient wallpaper from an item's artwork (tiny Backdrop, else Primary).
// Pass null for "no artwork here" (accent gradient fallback). Pass undefined to leave the current
// ambient untouched (e.g. while data is still loading, so the wallpaper does not flash).
import { useEffect } from 'react';
import type { BaseItemDto } from '@/api/types';
import { api } from '@/api/jellyfin';
import { setAmbient } from '@/lib/glass/ambient';
import { useTabActive } from '@/components/tabActivity';

const SIZE = { maxWidth: 64, quality: 60 } as const;

export function ambientUrlFor(item: BaseItemDto | null | undefined): string | null {
  if (!item) return null;
  return api.imageUrl(item, 'Backdrop', SIZE) ?? api.imageUrl(item, 'Primary', SIZE) ?? null;
}

export function useAmbientFromItem(item: BaseItemDto | null | undefined): void {
  const url = item === undefined ? undefined : ambientUrlFor(item);
  // Tab screens kept alive in the background must not repaint the wallpaper; re-applied when the tab comes back.
  const active = useTabActive();
  useEffect(() => {
    if (url === undefined || !active) return;
    setAmbient(url);
  }, [url, active]);
}
