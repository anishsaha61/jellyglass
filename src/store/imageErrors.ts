// Tiny store that counts <img> load failures (posters, backdrops, logos) so the Diagnostics page can show them.
// No UI is rendered from here; the hook below is attached to image elements via onError.
import type { SyntheticEvent } from 'react';
import { create } from 'zustand';

interface ImageErrorState {
  count: number;
  firstUrl: string | null;
  /** Plain <img> loads that failed but then worked through the fetch()+blob fallback. */
  recovered: number;
  record: (url: string) => void;
  recordRecovered: () => void;
  reset: () => void;
}

export const useImageErrors = create<ImageErrorState>((set) => ({
  count: 0,
  firstUrl: null,
  recovered: 0,
  record: (url) => set((s) => ({ count: s.count + 1, firstUrl: s.firstUrl ?? url })),
  recordRecovered: () => set((s) => ({ recovered: s.recovered + 1 })),
  reset: () => set({ count: 0, firstUrl: null, recovered: 0 }),
}));

/** Shared `onError` handler for <img> elements that show Jellyfin artwork. */
export function onImgError(e: SyntheticEvent<HTMLImageElement>): void {
  const img = e.currentTarget;
  useImageErrors.getState().record(img.currentSrc || img.src);
}

/** Count a failure that did not come from an <img> onError event (blob loader). */
export function recordImgError(url: string): void {
  useImageErrors.getState().record(url);
}
