// OWNER: glass design system agent. The fixed wallpaper layer behind the whole app (aurora orbs,
// bands, grain). Mount ONCE near the root (src/main.tsx). Variant comes from <html data-wallpaper>.
import { forwardRef, type HTMLAttributes } from 'react';
import { cx } from '@/lib/cx';
import '@/styles/glass/wallpaper.css';

export type GlassBackdropProps = HTMLAttributes<HTMLDivElement>;

export const GlassBackdrop = forwardRef<HTMLDivElement, GlassBackdropProps>(function GlassBackdrop(
  { className, ...rest },
  ref,
) {
  return (
    <div ref={ref} className={cx('orb-layer', className)} aria-hidden="true" {...rest}>
      <div className="orb orb--1" />
      <div className="orb orb--2" />
      <div className="orb orb--3" />
      <div className="orb orb--4" />
    </div>
  );
});
