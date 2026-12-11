// OWNER: glass design system agent. Dropdown / context menu on liquid glass.
//
//   <div style={{ position: 'relative' }}>
//     <GlassButton ref={btn} onClick={() => setOpen(o => !o)} aria-haspopup="menu" aria-expanded={open}>More</GlassButton>
//     <GlassMenu open={open} onClose={() => setOpen(false)} anchorRef={btn} align="end">
//       <GlassMenuItem icon={<HeartIcon/>} onSelect={...}>Favorite</GlassMenuItem>
//       <GlassMenuSeparator />
//       <GlassMenuItem danger onSelect={...}>Remove download</GlassMenuItem>
//     </GlassMenu>
//   </div>
//
// With `anchorRef` the menu is portaled to <body> and positioned (fixed) next to the anchor. This is the
// recommended form: a menu inside another backdrop-filtered surface would only "see" that surface.
// Without it the menu is absolutely positioned in its nearest positioned ancestor.
import {
  forwardRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { cx } from '@/lib/cx';
import { useGlassFloat } from '@/lib/glass/useGlassFloat';
import { useMergedRef } from './useMergedRef';
import { usePortalContainer } from './usePortalContainer';

export interface GlassMenuProps extends HTMLAttributes<HTMLDivElement> {
  open: boolean;
  onClose?: () => void;
  /** Element the menu opens from. Enables portal + fixed positioning, and is ignored for outside clicks. */
  anchorRef?: RefObject<HTMLElement | null>;
  side?: 'bottom' | 'top';
  align?: 'start' | 'end';
  /** Refraction in liquid mode (default true, budgeted, priority 90). A string is a lens config "bezel/scale/blur/maxArea". */
  lens?: boolean | string;
}

const GAP = 8;
const MARGIN = 12;

export const GlassMenu = forwardRef<HTMLDivElement, GlassMenuProps>(function GlassMenu(
  { className, open, onClose, anchorRef, side = 'bottom', align = 'start', lens, style, onKeyDown, children, ...rest },
  ref,
) {
  const localRef = useRef<HTMLDivElement | null>(null);
  const setRef = useMergedRef(ref, localRef);
  const [pos, setPos] = useState<{ left: number; top: number; side: 'bottom' | 'top' } | null>(null);
  const portaled = Boolean(anchorRef);
  const container = usePortalContainer();
  useGlassFloat(localRef, open && lens !== false);

  // Position next to the anchor (portal mode). Flip to the other side if it doesn't fit.
  useLayoutEffect(() => {
    if (!open || !anchorRef) return;
    const menu = localRef.current;
    const anchor = anchorRef.current;
    if (!menu || !anchor) return;
    const a = anchor.getBoundingClientRect();
    const mw = menu.offsetWidth;
    const mh = menu.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let s = side;
    if (s === 'bottom' && a.bottom + GAP + mh > vh - MARGIN && a.top - GAP - mh > MARGIN) s = 'top';
    if (s === 'top' && a.top - GAP - mh < MARGIN && a.bottom + GAP + mh < vh - MARGIN) s = 'bottom';
    let left = align === 'start' ? a.left : a.right - mw;
    left = Math.max(MARGIN, Math.min(left, vw - mw - MARGIN));
    const top = s === 'bottom' ? a.bottom + GAP : a.top - GAP - mh;
    setPos({ left: Math.round(left), top: Math.round(Math.max(MARGIN, top)), side: s });
  }, [open, anchorRef, side, align]);

  useEffect(() => {
    if (!open) setPos(null);
  }, [open]);

  // Close on outside pointer, Escape, resize; focus the first item on open.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (!t) return;
      if (localRef.current?.contains(t)) return;
      if (anchorRef?.current?.contains(t)) return;
      onClose?.();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose?.();
        anchorRef?.current?.focus?.();
      }
    };
    const onResize = () => onClose?.();
    document.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', onResize);
    const first = localRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)');
    first?.focus({ preventScroll: true });
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onResize);
    };
  }, [open, onClose, anchorRef]);

  const onMenuKey = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      onKeyDown?.(e);
      if (e.defaultPrevented) return;
      const items = Array.from(
        localRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? [],
      );
      if (!items.length) return;
      const i = items.indexOf(document.activeElement as HTMLElement);
      let next: HTMLElement | undefined;
      if (e.key === 'ArrowDown') next = items[(i + 1) % items.length];
      else if (e.key === 'ArrowUp') next = items[(i - 1 + items.length) % items.length];
      else if (e.key === 'Home') next = items[0];
      else if (e.key === 'End') next = items[items.length - 1];
      else if (e.key === 'Tab') onClose?.();
      if (next) {
        e.preventDefault();
        next.focus();
      }
    },
    [onKeyDown, onClose],
  );

  if (!open) return null;
  const effSide = pos?.side ?? side;
  const node = (
    <div
      ref={setRef}
      role="menu"
      data-nav-lens={typeof lens === 'string' ? lens : '16/24/10/120000'}
      data-lens-priority="90"
      className={cx(
        'glass-float',
        'glass-menu',
        portaled ? 'glass-menu--portal' : 'glass-menu--inline',
        `glass-menu--${effSide}`,
        `glass-menu--${align}`,
        (!portaled || pos) && 'lg-pour',
        className,
      )}
      style={
        portaled
          ? { left: pos?.left ?? 0, top: pos?.top ?? 0, visibility: pos ? undefined : 'hidden', ...style }
          : style
      }
      onKeyDown={onMenuKey}
      {...rest}
    >
      {children}
    </div>
  );
  return portaled && typeof document !== 'undefined' ? createPortal(node, container ?? document.body) : node;
});

export interface GlassMenuItemProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onSelect'> {
  icon?: ReactNode;
  danger?: boolean;
  /** Called on click / Enter. The menu does not close itself: close it from here if wanted. */
  onSelect?: () => void;
}

export const GlassMenuItem = forwardRef<HTMLButtonElement, GlassMenuItemProps>(function GlassMenuItem(
  { className, icon, danger, onSelect, onClick, children, type = 'button', ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      role="menuitem"
      tabIndex={-1}
      className={cx('glass-menu__item', danger && 'glass-menu__item--danger', className)}
      onClick={(e) => {
        onClick?.(e);
        if (!e.defaultPrevented) onSelect?.();
      }}
      {...rest}
    >
      {icon ? <span className="glass-menu__item-icon">{icon}</span> : null}
      <span className="glass-menu__item-label">{children}</span>
    </button>
  );
});

export function GlassMenuSeparator() {
  return <div role="separator" className="glass-menu__separator" />;
}
