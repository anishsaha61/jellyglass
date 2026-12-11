// OWNER: glass design system agent. Modal bottom sheet (mobile, floating with inset margins) /
// centered dialog (desktop). Renders nothing when closed. Pours open; Escape and scrim click close it.
// Material: the tab bar's `.glass-float` (rim, sheen, shadow, frosted/solid modes from navglass.css) with a strong sheet
// tint (glass.css). Small sheets (confirm dialogs, <= SHEET_LENS maxArea) get a budgeted refraction lens (priority 90);
// bigger ones keep the frosted float material (Tier B). Content inside never uses backdrop-filter (the sheet is a
// backdrop root): nested groups get the inner glass fill instead.
import { forwardRef, useEffect, useId, useRef, type HTMLAttributes, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { cx } from '@/lib/cx';
import { useGlassFloat } from '@/lib/glass/useGlassFloat';
import { useMergedRef } from './useMergedRef';
import { usePortalContainer } from './usePortalContainer';

export interface GlassSheetProps extends Omit<HTMLAttributes<HTMLDivElement>, 'title'> {
  open: boolean;
  onClose?: () => void;
  title?: ReactNode;
  /** Element rendered at the right of the title row (e.g. a close / done button). */
  headerAction?: ReactNode;
  /** Render into document.body (default true) so the sheet escapes transformed / glass ancestors. While an
   *  element is fullscreen the sheet portals into that element instead (it would be invisible otherwise). */
  portal?: boolean;
  /** Refraction in liquid mode for small sheets (default true). A string is a lens config "bezel/scale/blur/maxArea". */
  lens?: boolean | string;
  /** Pin the dark material (sheets over the video player). */
  dark?: boolean;
}

/** bezel/scale/blur/maxArea: only dialog-sized sheets (<= 150k px², e.g. 374x400) are lensed. */
export const SHEET_LENS = '18/28/10/150000';

export const GlassSheet = forwardRef<HTMLDivElement, GlassSheetProps>(function GlassSheet(
  { className, open, onClose, title, headerAction, portal = true, lens, dark, children, ...rest },
  ref,
) {
  const localRef = useRef<HTMLDivElement | null>(null);
  const setRef = useMergedRef(ref, localRef);
  const titleId = useId();
  const container = usePortalContainer();
  useGlassFloat(localRef, open && lens !== false);

  useEffect(() => {
    if (!open || !onClose) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  // Move focus into the sheet on open and restore it on close.
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    localRef.current?.focus({ preventScroll: true });
    return () => previous?.focus?.({ preventScroll: true });
  }, [open]);

  if (!open) return null;
  const node = (
    <div className="glass-sheet__backdrop" onClick={onClose}>
      <div
        ref={setRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title && !rest['aria-label'] ? titleId : undefined}
        tabIndex={-1}
        data-nav-lens={typeof lens === 'string' ? lens : SHEET_LENS}
        data-lens-priority="90"
        className={cx('glass-float', dark && 'glass-float--dark', 'glass-sheet', 'lg-pour', className)}
        onClick={(e) => e.stopPropagation()}
        {...rest}
      >
        <div className="glass-sheet__grabber" aria-hidden="true" />
        {title || headerAction ? (
          <div className="glass-sheet__header">
            {title ? (
              <div className="glass-sheet__title" id={titleId}>
                {title}
              </div>
            ) : (
              <span />
            )}
            {headerAction}
          </div>
        ) : null}
        {children}
      </div>
    </div>
  );
  return portal && typeof document !== 'undefined' ? createPortal(node, container ?? document.body) : node;
});
