// OWNER: glass design system agent. Glass panel: a floating surface in the tab bar's material (.glass-float).
// Use for floating / hero surfaces (the login card, install / update banners, the player error card). For content groups
// use GlassCard / `.glass-group`. No lens by default (panels are big or long-lived): pass `lens` to request a budgeted one.
import { forwardRef, useRef, type HTMLAttributes } from 'react';
import { cx } from '@/lib/cx';
import { useGlassFloat } from '@/lib/glass/useGlassFloat';
import { useMergedRef } from './useMergedRef';

export interface GlassPanelProps extends HTMLAttributes<HTMLDivElement> {
  /** Tint strength: thin = clearest (floating chrome), regular, thick = most legible (text-heavy). */
  variant?: 'thin' | 'regular' | 'thick';
  /** Refraction in liquid mode (budgeted). true = float defaults, or a lens config "bezel/scale/blur/maxArea". */
  lens?: boolean | string;
  /** Pin the dark material (video player). */
  dark?: boolean;
}

export const GlassPanel = forwardRef<HTMLDivElement, GlassPanelProps>(function GlassPanel(
  { className, variant = 'regular', lens, dark, ...rest },
  ref,
) {
  const local = useRef<HTMLDivElement | null>(null);
  const setRef = useMergedRef(ref, local);
  useGlassFloat(local, !!lens);
  return (
    <div
      ref={setRef}
      data-nav-lens={typeof lens === 'string' ? lens : undefined}
      className={cx('glass-float', dark && 'glass-float--dark', `glass-panel--${variant}`, 'glass-panel', className)}
      {...rest}
    />
  );
});
