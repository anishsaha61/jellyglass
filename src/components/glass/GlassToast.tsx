// OWNER: glass design system agent. Transient glass pill message.
// Controlled: render <GlassToast open={!!msg} onClose={() => setMsg(null)}>{msg}</GlassToast>.
// placement 'bottom' (default) floats above the tab bar + mini player; 'top' under the status bar;
// 'inline' leaves positioning to you.
import { forwardRef, useEffect, useRef, type HTMLAttributes, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { useGlassFloat } from '@/lib/glass/useGlassFloat';
import { createPortal } from 'react-dom';
import { cx } from '@/lib/cx';
import { useMergedRef } from './useMergedRef';
import { usePortalContainer } from './usePortalContainer';

export interface GlassToastProps extends HTMLAttributes<HTMLDivElement> {
  open: boolean;
  onClose?: () => void;
  /** Auto-dismiss after this many ms (default 3500). 0 = stay until closed. */
  duration?: number;
  icon?: ReactNode;
  /** Trailing element, e.g. <GlassButton size="sm" variant="ghost">Undo</GlassButton>. */
  action?: ReactNode;
  placement?: 'bottom' | 'top' | 'inline';
  /** 'polite' status (default) or 'assertive' alert. */
  tone?: 'polite' | 'assertive';
  lens?: boolean | string;
  /** Tap the toast (not its action) or flick it sideways / down to dismiss it. Needs onClose. */
  dismissible?: boolean;
}

export const GlassToast = forwardRef<HTMLDivElement, GlassToastProps>(function GlassToast(
  { className, open, onClose, duration = 3500, icon, action, placement = 'bottom', tone = 'polite', lens, dismissible = false, children, ...rest },
  ref,
) {
  const container = usePortalContainer();
  const local = useRef<HTMLDivElement | null>(null);
  const setRef = useMergedRef(ref, local);
  useGlassFloat(local, open && lens !== false);
  useEffect(() => {
    if (!open || !onClose || duration <= 0) return;
    const t = window.setTimeout(onClose, duration);
    return () => window.clearTimeout(t);
  }, [open, onClose, duration]);

  const down = useRef<{ x: number; y: number } | null>(null);
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    down.current = { x: e.clientX, y: e.clientY };
  };
  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = down.current;
    down.current = null;
    if (!d || !onClose) return;
    if ((e.target as HTMLElement).closest('button, a, [role="button"]')) return;
    const dx = Math.abs(e.clientX - d.x);
    const dy = e.clientY - d.y;
    if ((dx < 8 && Math.abs(dy) < 8) || dx > 40 || dy > 24) onClose();
  };

  if (!open) return null;
  const node = (
    <div
      ref={setRef}
      role={tone === 'assertive' ? 'alert' : 'status'}
      aria-live={tone}
      data-nav-lens={typeof lens === 'string' ? lens : '14/22/8/'}
      data-lens-priority="90"
      className={cx('glass-float', 'glass-toast', `glass-toast--${placement}`, 'lg-pour', className)}
      {...(dismissible && onClose ? { onPointerDown, onPointerUp, 'data-dismissible': '' } : null)}
      {...rest}
    >
      {icon ? <span className="glass-toast__icon">{icon}</span> : null}
      <span className="glass-toast__message">{children}</span>
      {action ? <span className="glass-toast__action">{action}</span> : null}
    </div>
  );
  return placement !== 'inline' && typeof document !== 'undefined' ? createPortal(node, container ?? document.body) : node;
});
