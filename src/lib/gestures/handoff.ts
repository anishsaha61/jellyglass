// OWNER: foundation (core). Edge hand-off between a horizontal scroller (poster rows, hero slider, chip rows) and the
// swipe pager, like WhatsApp / Android nested scrolling: while the row can scroll in the swipe direction it scrolls;
// at its start (or end) a swipe further outward moves the page instead.
//
// Why touch-action: a scroller has default touch behaviour, so Chrome pans it (and sends pointercancel to the pager)
// for any horizontal touch that starts on it, even when it is already at its edge. The browser decides at touch start,
// from CSS, so we keep each scroller's touch-action in step with its scroll position:
//   at the start  -> `pan-right pan-y pinch-zoom`  (only finger-left pans the row; finger-right goes to the pager)
//   at the end    -> `pan-left pan-y pinch-zoom`   (the mirror)
//   in between    -> stylesheet default (both directions scroll the row)
//   no overflow   -> `pan-y pinch-zoom`            (nothing to scroll horizontally)
// (`pan-right` = scrolling that starts toward the right, i.e. the finger moves left.)
// The pager also re-checks scrollLeft in JS at lock time (horizontalSwipe.ts scrollerOwning), so a scroller without
// this hook is never hijacked: it just doesn't get the edge hand-off.
import { useEffect, type RefObject } from 'react';
import { useGesturePrefs } from './prefs';

export function syncHandoff(el: HTMLElement): void {
  const max = el.scrollWidth - el.clientWidth;
  let v = '';
  if (max <= 1) v = 'pan-y pinch-zoom';
  else {
    const left = el.scrollLeft;
    if (left <= 1) v = 'pan-right pan-y pinch-zoom';
    else if (left >= max - 1) v = 'pan-left pan-y pinch-zoom';
  }
  if (el.style.touchAction !== v) el.style.touchAction = v;
}

/**
 * Keep a horizontal scroller's touch-action in step with its scroll position (only while swipe navigation is on).
 * `remountKey`: pass anything that changes when the scroller element itself is (re)rendered conditionally.
 */
export function useSwipeHandoff(ref: RefObject<HTMLElement | null>, remountKey?: unknown): void {
  const [{ swipeTabs }] = useGesturePrefs();
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (!swipeTabs) {
      el.style.touchAction = '';
      return;
    }
    let frame = 0;
    const sync = () => {
      frame = 0;
      syncHandoff(el);
    };
    const queue = () => {
      if (!frame) frame = requestAnimationFrame(sync);
    };
    sync();
    el.addEventListener('scroll', queue, { passive: true });
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(queue) : null;
    ro?.observe(el);
    // Items loading in change scrollWidth without resizing the scroller.
    const mo = new MutationObserver(queue);
    mo.observe(el, { childList: true });
    return () => {
      el.removeEventListener('scroll', queue);
      ro?.disconnect();
      mo.disconnect();
      if (frame) cancelAnimationFrame(frame);
      el.style.touchAction = '';
    };
  }, [ref, swipeTabs, remountKey]);
}
