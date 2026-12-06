// OWNER: glass design system agent. Glass pill button with gel press.
import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { cx } from '@/lib/cx';
import { lensAttr } from './useMergedRef';

export interface GlassButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'default' | 'primary' | 'ghost';
  size?: 'sm' | 'md' | 'lg';
  /** Optional leading icon node. With no children the button becomes a round icon button (add aria-label). */
  icon?: ReactNode;
  /**
   * Makes this a real FLOATING glass button (backdrop blur; refraction in liquid mode).
   * true = 'button' preset, or a preset / "bezel/scale/blur". Default off: buttons are flat translucent
   * controls (fill + hairline). Use it only for buttons floating over artwork/video.
   */
  lens?: boolean | string;
}

export const GlassButton = forwardRef<HTMLButtonElement, GlassButtonProps>(function GlassButton(
  { className, variant = 'default', size = 'md', icon, lens, children, type = 'button', ...rest },
  ref,
) {
  const iconOnly = icon != null && (children === undefined || children === null || children === false);
  return (
    <button
      ref={ref}
      type={type}
      data-lens={lensAttr(lens, 'button')}
      className={cx(
        'glass',
        'glass-button',
        'lg-press',
        `glass-button--${variant}`,
        `glass-button--${size}`,
        iconOnly && 'glass-button--icon-only',
        className,
      )}
      {...rest}
    >
      {icon ? <span className="glass-button__icon">{icon}</span> : null}
      {children}
    </button>
  );
});
