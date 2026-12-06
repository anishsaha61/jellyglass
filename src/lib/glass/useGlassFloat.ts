// OWNER: glass design system agent. Binds a `.glass-float` surface (player chrome, mini player, ...) to the tab bar lens engine.
import type { RefObject } from 'react';
import '@/styles/glass/navglass.css';
import { useGlass } from './react';
import { useNavLens } from './navLens';

/**
 * Lens `ref` while the glass mode is liquid AND `active` (pass false while the surface is hidden/fading: it then
 * falls back to the pre-lens frosted blur, so nothing filters moving video that nobody can see).
 * Frosted / solid modes (incl. reduced transparency) never build a lens; CSS handles those materials.
 */
export function useGlassFloat(ref: RefObject<HTMLElement | null>, active = true): void {
  const { mode } = useGlass();
  useNavLens(ref, mode === 'liquid' && active, mode !== 'solid');
}
