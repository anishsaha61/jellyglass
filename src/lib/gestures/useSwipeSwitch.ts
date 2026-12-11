// OWNER: foundation (core). Swipe between the sections of one page (Library "Movies | Collections", Requests
// "Queue | Missing | Calendar"): the section content follows the finger (rubber band past the first/last section), a
// release past 35% of the width or a flick switches section (content slides out, the next one slides in from the other
// side), anything else springs back. Same recogniser and conflict rules as the tab pager (./horizontalSwipe.ts).
// Only for pages outside the tab pager, so the two never compete for the same drag.
import { useEffect, useRef, type RefObject } from 'react';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { attachHorizontalSwipe, rubberBand, swipeBlockedReason } from './horizontalSwipe';
import { useGesturePrefs } from './prefs';
import './gestures.css';

export interface SwipeSwitchOptions {
  /** Name in the gesture log. */
  surface: string;
  index: number;
  count: number;
  /** Switch to section `next` (0 .. count-1). */
  onSwitch: (next: number) => void;
  disabled?: boolean;
}

export function useSwipeSwitch(ref: RefObject<HTMLElement | null>, opts: SwipeSwitchOptions): void {
  const [{ swipeTabs }] = useGesturePrefs();
  const reduced = useReducedMotion();
  const latest = useRef({ ...opts, reduced });
  latest.current = { ...opts, reduced };
  const enabled = swipeTabs && !opts.disabled && opts.count > 1;

  useEffect(() => {
    const el = ref.current;
    if (!el || !enabled) return;
    el.setAttribute('data-swipe-sections', '');
    let target: number | null = null;
    let width = 1;
    let busy = false;
    const timers: number[] = [];
    const later = (fn: () => void, ms: number) => timers.push(window.setTimeout(fn, ms));

    const set = (x: number, opacity: number, transition = 'none') => {
      el.style.transition = transition;
      el.style.transform = x ? `translate3d(${x}px,0,0)` : '';
      el.style.opacity = opacity < 1 ? String(opacity) : '';
    };

    const h = attachHorizontalSwipe(el, {
      surface: opts.surface,
      canStart: () => {
        if (busy) return 'previous swipe still settling';
        return swipeBlockedReason() ?? true;
      },
      onLock: (dir) => {
        const { index, count } = latest.current;
        const next = index - dir;
        target = next >= 0 && next < count ? next : null;
        width = el.getBoundingClientRect().width || window.innerWidth;
        el.style.willChange = 'transform, opacity';
        return true;
      },
      onMove: (dx) => {
        if (latest.current.reduced) return;
        const { index, count } = latest.current;
        const next = index - (dx > 0 ? 1 : -1);
        target = next >= 0 && next < count ? next : null;
        const x = target === null ? rubberBand(dx, width) : dx;
        set(x, target === null ? 1 : 1 - Math.min(0.45, Math.abs(dx) / width / 1.5));
      },
      onEnd: ({ dx, vx, cancelled }) => {
        const { onSwitch, reduced: rm } = latest.current;
        let commit = false;
        if (!cancelled && target !== null) {
          const sameWay = Math.sign(vx) === Math.sign(dx);
          commit = Math.abs(dx) > width * 0.35 || (sameWay && Math.abs(vx) > 0.5 && Math.abs(dx) > 12);
          if (commit && !sameWay && Math.abs(vx) > 0.3) commit = false;
        }
        const outcome = commit ? `switch to section ${target! + 1}` : cancelled ? 'cancelled: browser took the gesture' : target === null ? 'rubber band (first/last section)' : 'snap back';
        if (!commit || target === null) {
          set(0, 1, rm ? 'none' : 'transform 320ms cubic-bezier(.34,1.56,.64,1), opacity 200ms ease-out');
          later(() => el.style.removeProperty('will-change'), 340);
          return { outcome };
        }
        const next = target;
        const dir = dx < 0 ? -1 : 1;
        if (rm) {
          set(0, 1);
          onSwitch(next);
          return { outcome };
        }
        busy = true;
        // Out with the old section, in with the new one from the opposite side.
        set(dir * width * 0.6, 0, 'transform 150ms cubic-bezier(.4,0,1,1), opacity 150ms linear');
        later(() => {
          onSwitch(next);
          set(-dir * width * 0.3, 0);
          requestAnimationFrame(() =>
            requestAnimationFrame(() => set(0, 1, 'transform 300ms cubic-bezier(.22,1,.36,1), opacity 220ms ease-out')),
          );
          later(() => {
            busy = false;
            el.style.removeProperty('will-change');
            el.style.removeProperty('transition');
          }, 340);
        }, 150);
        return { outcome };
      },
    });
    return () => {
      h.detach();
      timers.forEach((t) => window.clearTimeout(t));
      el.removeAttribute('data-swipe-sections');
      ['transform', 'opacity', 'transition', 'will-change'].forEach((p) => el.style.removeProperty(p));
    };
    // opts.surface is a constant per call site.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ref, enabled]);
}
