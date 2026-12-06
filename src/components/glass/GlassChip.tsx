// OWNER: glass design system agent. Small glass pill: filter chips, tags, toggles.
import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { cx } from '@/lib/cx';
import { lensAttr } from './useMergedRef';

export interface GlassChipProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** Toggle state. When defined, exposed as aria-pressed. */
  selected?: boolean;
  icon?: ReactNode;
  /** Refraction in liquid mode (default off: chips usually come in rows). */
  lens?: boolean | string;
}

export const GlassChip = forwardRef<HTMLButtonElement, GlassChipProps>(function GlassChip(
  { className, selected, icon, lens, children, type = 'button', ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      aria-pressed={selected === undefined ? undefined : selected}
      data-lens={lensAttr(lens, 'pill')}
      className={cx('glass', 'glass-chip', 'lg-press', selected && 'glass-chip--selected', className)}
      {...rest}
    >
      {icon ? <span className="glass-chip__icon">{icon}</span> : null}
      {children}
    </button>
  );
});
