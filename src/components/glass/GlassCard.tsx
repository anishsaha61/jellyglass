// OWNER: glass design system agent. Content card.
// Default: an OPAQUE grouped surface (no backdrop-filter) - glass on every card is too expensive on
// mid-range phones and looks busy. Pass `glass` to opt into the real glass material.
import { forwardRef, type HTMLAttributes } from 'react';
import { cx } from '@/lib/cx';

export interface GlassCardProps extends HTMLAttributes<HTMLDivElement> {
  /** Adds hover/press (gel) affordances. */
  interactive?: boolean;
  /** Use the translucent glass material instead of the opaque surface. */
  glass?: boolean;
}

export const GlassCard = forwardRef<HTMLDivElement, GlassCardProps>(function GlassCard(
  { className, interactive = false, glass = false, ...rest },
  ref,
) {
  return (
    <div
      ref={ref}
      className={cx(
        'glass',
        'glass-card',
        glass && 'glass-card--glass',
        interactive && 'glass-card--interactive',
        interactive && 'lg-press',
        className,
      )}
      {...rest}
    />
  );
});
