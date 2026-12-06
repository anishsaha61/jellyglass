// OWNER: glass design system agent. Floating glass tab bar / rail with a sliding selected-tab bubble.
// Container only: the Shell passes <NavLink className="glass-tab"> children (+ `active` class).
// The bubble is a second, thicker lens riding inside the bar; it follows `.glass-tab.active`.
import { forwardRef, useEffect, useRef, type HTMLAttributes } from 'react';
import { cx } from '@/lib/cx';
import { lensAttr, useMergedRef } from './useMergedRef';

export interface GlassTabBarProps extends HTMLAttributes<HTMLElement> {
  /** 'bottom' = floating mobile bar, 'rail' = vertical desktop rail. Shell decides via CSS media query by default. */
  orientation?: 'auto' | 'bottom' | 'rail';
  /** Show the sliding selected-tab bubble (default true). */
  bubble?: boolean;
  /** Refraction for the bar in liquid mode (default 'tabbar' preset). */
  lens?: boolean | string;
}

const MOVE_MS = 380;

export const GlassTabBar = forwardRef<HTMLElement, GlassTabBarProps>(function GlassTabBar(
  { className, orientation = 'auto', bubble = true, lens, children, ...rest },
  ref,
) {
  const navRef = useRef<HTMLElement | null>(null);
  const bubbleRef = useRef<HTMLSpanElement | null>(null);
  const setRef = useMergedRef(ref, navRef);

  useEffect(() => {
    const nav = navRef.current;
    const pill = bubbleRef.current;
    if (!bubble || !nav || !pill) return;
    let last = '';
    let moveTimer = 0;
    let raf = 0;
    let readyRaf = 0;

    const hide = () => {
      // Forget the measurement: when the same tab becomes active again the pill MUST be shown again.
      // (Caching the key across a hide made "Home -> movie -> Home" leave the pill invisible.)
      last = '';
      pill.removeAttribute('data-visible');
    };

    const place = () => {
      raf = 0;
      const active = nav.querySelector<HTMLElement>('.glass-tab.active');
      if (!active || active.offsetParent !== nav || active.offsetWidth === 0) {
        hide();
        return;
      }
      // Layout reads happen here, after React commit / inside observers - never during render.
      const x = active.offsetLeft;
      const y = active.offsetTop;
      const w = active.offsetWidth;
      const h = active.offsetHeight;
      const key = `${x},${y},${w},${h}`;
      const shown = pill.hasAttribute('data-visible');
      if (key === last && shown) return;
      const moved = last !== '' && shown;
      last = key;
      pill.style.setProperty('--bubble-x', `${x}px`);
      pill.style.setProperty('--bubble-y', `${y}px`);
      pill.style.setProperty('--bubble-w', `${w}px`);
      pill.style.setProperty('--bubble-h', `${h}px`);
      pill.setAttribute('data-visible', '');
      if (moved) {
        // Gel stretch while sliding, then spring back.
        pill.setAttribute('data-moving', '');
        window.clearTimeout(moveTimer);
        moveTimer = window.setTimeout(() => pill.removeAttribute('data-moving'), MOVE_MS * 0.45);
      }
      if (!pill.hasAttribute('data-ready')) {
        // First placement without animation; enable transitions on the next frame.
        readyRaf = requestAnimationFrame(() => pill.setAttribute('data-ready', ''));
      }
    };
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(place);
    };

    place();
    // Class changes (route -> active tab) are handled synchronously in the observer microtask, i.e. before the next paint,
    // so the pill starts sliding in the same frame the tab becomes active.
    const mo = new MutationObserver(place);
    mo.observe(nav, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null;
    ro?.observe(nav);
    nav.querySelectorAll('.glass-tab').forEach((t) => ro?.observe(t));
    // Things that move tabs without resizing the nav: viewport / orientation changes, web fonts arriving late (label widths),
    // bfcache restore, and the tab bar being re-shown after display:none.
    window.addEventListener('resize', schedule);
    window.addEventListener('orientationchange', schedule);
    window.addEventListener('pageshow', schedule);
    window.visualViewport?.addEventListener('resize', schedule);
    const fonts = (document as Document & { fonts?: FontFaceSet }).fonts;
    void fonts?.ready.then(schedule);
    fonts?.addEventListener?.('loadingdone', schedule);
    return () => {
      mo.disconnect();
      ro?.disconnect();
      window.removeEventListener('resize', schedule);
      window.removeEventListener('orientationchange', schedule);
      window.removeEventListener('pageshow', schedule);
      window.visualViewport?.removeEventListener('resize', schedule);
      fonts?.removeEventListener?.('loadingdone', schedule);
      if (raf) cancelAnimationFrame(raf);
      if (readyRaf) cancelAnimationFrame(readyRaf);
      window.clearTimeout(moveTimer);
    };
  }, [bubble]);

  return (
    <nav
      ref={setRef}
      aria-label="Main"
      data-lens={lensAttr(lens ?? true, orientation === 'rail' ? 'rail' : 'tabbar')}
      className={cx(
        'glass',
        'glass--thin',
        'glass-tabbar',
        `glass-tabbar--${orientation}`,
        !bubble && 'glass-tabbar--no-bubble',
        className,
      )}
      {...rest}
    >
      {bubble ? (
        <span ref={bubbleRef} className="glass-tabbar__bubble" aria-hidden="true" data-lens="bubble" data-lens-nested="" />
      ) : null}
      {children}
    </nav>
  );
});
