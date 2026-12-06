// OWNER: glass design system agent. Glass panel (real backdrop glass).
// Use for floating / hero surfaces (sticky bars, the login card, overlays). For content groups use GlassCard.
import { forwardRef, type HTMLAttributes } from 'react';
import { cx } from '@/lib/cx';
import { lensAttr } from './useMergedRef';

export interface GlassPanelProps extends HTMLAttributes<HTMLDivElement> {
  /** Tint strength: thin = clearest (floating chrome), regular, thick = most legible. */
  variant?: 'thin' | 'regular' | 'thick';
  /**
   * Refraction in liquid mode. true = 'panel' preset, or a preset name / "bezel/scale/blur".
   * Defaults to true for `thick` panels (hero surfaces), false otherwise. Large panels (> ~260k px^2)
   * are skipped automatically and stay frosted.
   */
  lens?: boolean | string;
}

export const GlassPanel = forwardRef<HTMLDivElement, GlassPanelProps>(function GlassPanel(
  { className, variant = 'regular', lens, ...rest },
  ref,
) {
  const lensValue = lensAttr(lens ?? variant === 'thick', 'panel');
  return (
    <div
      ref={ref}
      data-lens={lensValue}
      className={cx('glass', `glass--${variant}`, 'glass-panel', className)}
      {...rest}
    />
  );
});
