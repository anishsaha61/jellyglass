// OWNER: glass design system agent. A floating control group in the tab bar's liquid-glass material (.glass-float in
// styles/glass/navglass.css), lensed by the same engine (lib/glass/navLens.ts). Use for player chrome, the mini player, ...
// Children that are round buttons must NOT be lenses (nested backdrop root): give them `glass-orb glass-bubble`.
import { forwardRef, useRef, type HTMLAttributes } from 'react';
import { cx } from '@/lib/cx';
import { useGlassFloat } from '@/lib/glass/useGlassFloat';
import { useMergedRef } from './useMergedRef';

export interface GlassFloatProps extends HTMLAttributes<HTMLDivElement> {
  /** Lens only while true (pass false while the group is hidden/fading: falls back to the frosted blur). Default true. */
  active?: boolean;
  /** Pin the dark tokens (video player). */
  dark?: boolean;
  /** Per-surface lens config "bezel/scale/blur/maxArea" (any part may be empty). */
  lensConfig?: string;
}

export const GlassFloat = forwardRef<HTMLDivElement, GlassFloatProps>(function GlassFloat(
  { className, active = true, dark, lensConfig, ...rest },
  ref,
) {
  const local = useRef<HTMLDivElement | null>(null);
  const setRef = useMergedRef(ref, local);
  useGlassFloat(local, active);
  return <div ref={setRef} data-nav-lens={lensConfig} className={cx('glass-float', dark && 'glass-float--dark', className)} {...rest} />;
});
