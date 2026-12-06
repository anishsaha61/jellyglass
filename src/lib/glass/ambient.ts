// OWNER: glass design system agent. Ambient wallpaper source: the artwork of whatever the user is
// looking at (Home hero, item detail, first library item). <GlassBackdrop/> renders it as one fixed,
// heavily blurred, dimmed layer and crossfades (opacity only) when it changes.
// null = no artwork: the backdrop falls back to a soft accent-tinted gradient.
import { create } from 'zustand';

interface AmbientState {
  url: string | null;
}

export const useAmbient = create<AmbientState>(() => ({ url: null }));

/** Set (or clear with null) the ambient wallpaper image. Use a TINY image (maxWidth ~48-64). */
export function setAmbient(url: string | null): void {
  if (useAmbient.getState().url !== url) useAmbient.setState({ url });
}

export function getAmbient(): string | null {
  return useAmbient.getState().url;
}
