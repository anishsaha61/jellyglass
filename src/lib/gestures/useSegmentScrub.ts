// OWNER: foundation (core). Drag along a segmented control (GlassSegmented, media Segmented, Music sections): the thumb
// follows the finger (fractional --seg-index, no transition) and the release selects the option under it, like iOS.
// The control is marked [data-no-swipe] so the tab pager never takes a drag that starts on it, and gets
// `touch-action: pan-y pinch-zoom` so the browser leaves horizontal drags to us. Taps keep working (a click only
// follows when the finger did not move past the slop).
import { useEffect, useRef, type RefObject } from 'react';
import { recordGesture } from './diag';
import { useGesturePrefs } from './prefs';
import './gestures.css';

const SLOP = 6;

export interface SegmentScrubOptions {
  count: number;
  index: number;
  /** Called with the option index under the finger on release (only if it differs from `index`). */
  onSelect: (index: number) => void;
  /** Option i cannot be selected (disabled). */
  isDisabled?: (index: number) => boolean;
  disabled?: boolean;
}

export function useSegmentScrub(ref: RefObject<HTMLElement | null>, opts: SegmentScrubOptions): void {
  const [{ swipeTabs }] = useGesturePrefs();
  const latest = useRef(opts);
  latest.current = opts;
  const enabled = swipeTabs && !opts.disabled && opts.count > 1;

  useEffect(() => {
    const el = ref.current;
    if (!el || !enabled) return;
    el.setAttribute('data-no-swipe', '');
    el.style.touchAction = 'pan-y pinch-zoom';

    let id = -1;
    let x0 = 0;
    let y0 = 0;
    let t0 = 0;
    let lock: 'x' | 'y' | null = null;
    let pos = 0;
    let frame = 0;

    /** Fractional option index under clientX (0 .. count-1), from the option buttons' own boxes. */
    const posAt = (clientX: number): number => {
      const items = el.querySelectorAll<HTMLElement>(':scope > button');
      const first = items[0];
      const last = items[items.length - 1];
      if (!first || !last) return latest.current.index;
      const a = first.getBoundingClientRect();
      const b = last.getBoundingClientRect();
      const n = items.length;
      const w = (b.right - a.left) / n;
      return Math.max(0, Math.min(n - 1, (clientX - a.left) / w - 0.5));
    };
    const paint = () => {
      frame = 0;
      el.style.setProperty('--seg-index', pos.toFixed(3));
    };
    const end = (commit: boolean, ev: PointerEvent) => {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      const { index, onSelect, isDisabled, count } = latest.current;
      if (lock === 'x') {
        let target = Math.round(pos);
        if (!commit || isDisabled?.(target)) target = index;
        el.removeAttribute('data-scrubbing');
        // React only writes --seg-index when its value changes: put back the exact index ourselves.
        el.style.setProperty('--seg-index', String(Math.max(0, target)));
        recordGesture({
          at: t0,
          surface: 'scrub',
          x: x0,
          y: y0,
          lock: 'x',
          dx: ev.clientX - x0,
          dy: ev.clientY - y0,
          vx: 0,
          outcome: target !== index ? `select ${target + 1}/${count}` : 'unchanged',
        });
        if (target !== index) onSelect(target);
        // The click that may follow belongs to the drag.
        const stop = (e: Event) => {
          e.preventDefault();
          e.stopPropagation();
        };
        el.addEventListener('click', stop, { capture: true, once: true });
        setTimeout(() => el.removeEventListener('click', stop, { capture: true }), 400);
      }
      try {
        if (el.hasPointerCapture(id)) el.releasePointerCapture(id);
      } catch {
        /* gone */
      }
      id = -1;
      lock = null;
    };

    const down = (e: PointerEvent) => {
      if (id !== -1 || !e.isPrimary || e.button > 0) return;
      id = e.pointerId;
      x0 = e.clientX;
      y0 = e.clientY;
      t0 = e.timeStamp;
      lock = null;
    };
    const move = (e: PointerEvent) => {
      if (e.pointerId !== id || lock === 'y') return;
      const dx = e.clientX - x0;
      const dy = e.clientY - y0;
      if (lock === null) {
        if (Math.hypot(dx, dy) < SLOP) return;
        if (Math.abs(dx) <= Math.abs(dy)) {
          lock = 'y';
          return;
        }
        lock = 'x';
        el.setAttribute('data-scrubbing', '');
        try {
          el.setPointerCapture(id);
        } catch {
          /* gone */
        }
      }
      pos = posAt(e.clientX);
      if (!frame) frame = requestAnimationFrame(paint);
    };
    const up = (e: PointerEvent) => {
      if (e.pointerId === id) end(true, e);
    };
    const cancel = (e: PointerEvent) => {
      if (e.pointerId === id) end(false, e);
    };
    const o: AddEventListenerOptions = { passive: true };
    el.addEventListener('pointerdown', down, o);
    el.addEventListener('pointermove', move, o);
    el.addEventListener('pointerup', up, o);
    el.addEventListener('pointercancel', cancel, o);
    return () => {
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', cancel);
      if (frame) cancelAnimationFrame(frame);
      el.removeAttribute('data-no-swipe');
      el.removeAttribute('data-scrubbing');
      el.style.removeProperty('touch-action');
    };
  }, [ref, enabled]);
}
