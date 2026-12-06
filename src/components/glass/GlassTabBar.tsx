// OWNER: glass design system agent. Floating liquid-glass tab bar (phone) / rail (>= 900px) with a sliding bubble.
// Port of the reference "liquid glass" tab bar (glass-nav-reference.html):
//   nav.bottom-nav            the lens (SVG refraction via src/lib/glass/navLens.ts in liquid mode)
//     div.nav-pill-indicator  sliding selection bubble, first child, NOT a lens (nested backdrop root)
//     a.nav-item              children passed by the Shell (class `glass-tab nav-item`, + `active`)
// Bubble logic = the reference's updateNavPillIndicator + watchNavSize: geometry read once per nav size, first placement
// without transition, then a spring slide. Extra (Jellyglass): the geometry cache is dropped whenever the pill is hidden
// (commit 627ec77: "Home -> movie -> Home" must show the pill again), and a re-show is placed without a slide.
import { forwardRef, useEffect, useRef, type HTMLAttributes } from 'react';
import { cx } from '@/lib/cx';
import { useGlass } from '@/lib/glass/react';
import { useNavLens } from '@/lib/glass/navLens';
import { useMergedRef } from './useMergedRef';
import '@/styles/glass/navglass.css';

export interface GlassTabBarProps extends HTMLAttributes<HTMLElement> {
  /** 'bottom' = floating phone bar, 'rail' = vertical desktop rail. 'auto' = Shell decides via CSS media query. */
  orientation?: 'auto' | 'bottom' | 'rail';
  /** Show the sliding selected-tab bubble (default true). */
  bubble?: boolean;
  /** Refraction in liquid mode (default true). Uses the tab bar lens engine, not the app-wide `data-lens` presets. */
  lens?: boolean | string;
}

interface Geom {
  x: number;
  y: number;
  w: number;
  h: number;
  column: boolean;
}

export const GlassTabBar = forwardRef<HTMLElement, GlassTabBarProps>(function GlassTabBar(
  { className, orientation = 'auto', bubble = true, lens, children, ...rest },
  ref,
) {
  const navRef = useRef<HTMLElement | null>(null);
  const pillRef = useRef<HTMLDivElement | null>(null);
  const setRef = useMergedRef(ref, navRef);
  const { mode } = useGlass();
  useNavLens(navRef, mode === 'liquid' && lens !== false, mode !== 'solid');

  useEffect(() => {
    const nav = navRef.current;
    const indicator = pillRef.current;
    if (!bubble || !nav || !indicator) return;
    let navGeom = new WeakMap<Element, Geom>();
    let navWidth = -1;
    let placed = false; // false = next placement is a "first render" (no slide)
    let raf1 = 0;
    let raf2 = 0;

    const update = () => {
      const activeItem = nav.querySelector<HTMLElement>('.nav-item.active');
      if (!activeItem || activeItem.offsetParent !== nav) {
        indicator.style.opacity = '0';
        // Forget geometry: when a tab becomes active again it MUST be re-measured and shown (627ec77).
        navGeom = new WeakMap();
        placed = false;
        return;
      }
      const isFirstRender = !placed;
      if (isFirstRender) {
        cancelAnimationFrame(raf1);
        cancelAnimationFrame(raf2);
        indicator.style.transition = 'none'; // first placement: no slide from x=0
      }
      let g = navGeom.get(activeItem);
      if (!g) {
        g = {
          x: activeItem.offsetLeft,
          y: activeItem.offsetTop,
          w: activeItem.offsetWidth,
          h: activeItem.offsetHeight,
          column: getComputedStyle(nav).flexDirection === 'column',
        };
        if (g.w) navGeom.set(activeItem, g);
      }
      if (!g.w) {
        indicator.style.opacity = '0';
        placed = false;
        return;
      }
      indicator.style.opacity = '1';
      indicator.style.width = `${g.w}px`;
      if (g.column) {
        // Desktop rail: the bubble follows the tab vertically.
        indicator.style.height = `${g.h}px`;
        indicator.style.transform = `translateX(${g.x}px) translateY(${g.y}px)`;
      } else {
        indicator.style.removeProperty('height');
        indicator.style.transform = `translateY(-50%) translateX(${g.x}px)`;
      }
      placed = true;
      if (isFirstRender) {
        raf1 = requestAnimationFrame(() => {
          raf2 = requestAnimationFrame(() => {
            indicator.style.transition = '';
          });
        });
      }
    };

    update();
    // Route -> active class change: handled in the observer microtask, i.e. before the next paint.
    const mo = new MutationObserver(update);
    mo.observe(nav, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
    // watchNavSize: item geometry is read once per nav size.
    const ro =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver((entries) => {
            const last = entries[entries.length - 1];
            if (!last) return;
            const r = last.contentRect;
            const sizeKey = Math.round(r.width) * 100000 + Math.round(r.height);
            if (!r.width || sizeKey === navWidth) return;
            const first = navWidth < 0;
            navWidth = sizeKey;
            navGeom = new WeakMap();
            if (!first || !placed) update();
          })
        : null;
    ro?.observe(nav);
    // Late web fonts / bfcache restore can move tabs without resizing the nav.
    const remeasure = () => {
      navGeom = new WeakMap();
      update();
    };
    window.addEventListener('pageshow', remeasure);
    const fonts = (document as Document & { fonts?: FontFaceSet }).fonts;
    void fonts?.ready.then(remeasure);
    return () => {
      mo.disconnect();
      ro?.disconnect();
      window.removeEventListener('pageshow', remeasure);
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, [bubble]);

  return (
    <nav
      ref={setRef}
      aria-label="Main"
      className={cx(
        'glass-tabbar',
        'bottom-nav',
        `glass-tabbar--${orientation}`,
        !bubble && 'glass-tabbar--no-bubble',
        className,
      )}
      {...rest}
    >
      {bubble ? <div ref={pillRef} className="nav-pill-indicator" aria-hidden="true" style={{ opacity: 0 }} /> : null}
      {children}
    </nav>
  );
});
