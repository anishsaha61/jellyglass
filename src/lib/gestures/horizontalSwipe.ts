// OWNER: foundation (core). Horizontal swipe recogniser shared by the tab pager (components/TabPager.tsx) and the
// in-page section swipes (hooks/useSwipeSwitch.ts).
//
// Rules (see ARCHITECTURE.md > "Swipe navigation"):
//  - touch / pen only (a mouse drag stays text selection / clicks);
//  - the surface carries `touch-action: pan-y pinch-zoom`, so Chrome itself keeps vertical scrolling native: if the first
//    movement is mostly vertical the browser scrolls and sends pointercancel (we drop the gesture); if it is mostly
//    horizontal the browser does nothing and we get the pointermoves. Our own lock (10 px, |dx| > |dy|) mirrors that;
//  - ignored starts: within EDGE_GUARD px of the left/right screen edge (Android system back gesture), on text inputs,
//    sliders, `[data-no-swipe]`, while a sheet / menu / modal / fullscreen element is open;
//  - horizontally scrollable content wins while it can still scroll in the swipe direction; at its start/end the swipe
//    is handed to us (see ./handoff.ts, which also updates the scroller's touch-action so the browser agrees);
//  - listeners are passive; setPointerCapture only after the horizontal lock; the click that may follow a recognised
//    drag is swallowed once.
import { recordGesture } from './diag';

export const EDGE_GUARD = 24;
export const LOCK_SLOP = 10;

/** Starting a swipe on any of these never moves pages. */
export const NO_SWIPE_SELECTOR = [
  'input:not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="reset"])',
  'textarea',
  'select',
  '[contenteditable]:not([contenteditable="false"])',
  '[role="slider"]',
  '[data-no-swipe]',
].join(', ');

/** While one of these is in the document the pager and section swipes are off. */
export const BLOCKING_LAYERS = '.glass-sheet__backdrop, .glass-menu--portal, [aria-modal="true"], [data-swipe-block]';

export function swipeBlockedReason(): string | null {
  if (document.fullscreenElement) return 'fullscreen';
  if (document.querySelector(BLOCKING_LAYERS)) return 'overlay open';
  return null;
}

export function isNoSwipeTarget(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest(NO_SWIPE_SELECTOR);
}

/** True when `el` can scroll horizontally further in the direction a finger moving by `dir` (+1 right, -1 left) asks. */
export function canScrollToward(el: Element, dir: 1 | -1): boolean {
  const max = el.scrollWidth - el.clientWidth;
  if (max <= 1) return false;
  const left = Math.abs(el.scrollLeft); // RTL is not supported; abs keeps negative scrollLeft sane anyway
  return dir < 0 ? left < max - 1 : left > 1;
}

function scrollsX(el: Element): boolean {
  if (el.scrollWidth - el.clientWidth <= 1) return false;
  const o = getComputedStyle(el).overflowX;
  return o === 'auto' || o === 'scroll';
}

/** The horizontally scrollable ancestor (target .. boundary) that still owns a swipe in `dir`, if any. */
export function scrollerOwning(target: EventTarget | null, boundary: Element, dir: 1 | -1): HTMLElement | null {
  let el = target instanceof Element ? target : null;
  while (el && el !== boundary) {
    if (el instanceof HTMLElement && scrollsX(el) && canScrollToward(el, dir)) return el;
    el = el.parentElement;
  }
  return null;
}

/** iOS-style rubber band: resistance grows with distance, never passes `dim`. */
export function rubberBand(offset: number, dim: number, c = 0.55): number {
  const sign = Math.sign(offset);
  const x = Math.abs(offset);
  return sign * (1 - 1 / ((x * c) / dim + 1)) * dim;
}

export interface SwipeEnd {
  dx: number;
  dy: number;
  /** Release velocity, px/ms (+ = finger moving right). */
  vx: number;
  /** The browser took the pointer (pointercancel) or the gesture was aborted. */
  cancelled: boolean;
}

export interface SwipeOutcome {
  outcome: string;
  from?: string;
  to?: string;
}

export interface HorizontalSwipeOptions {
  /** Name in the gesture log. */
  surface: string;
  edgeGuard?: number;
  /** true to track this pointer, or a reason string to ignore it (logged if the pointer then moves). */
  canStart(e: PointerEvent): true | string;
  /** Horizontal lock: `dir` = +1 finger moving right, -1 left. Return a reason string to refuse (logged). */
  onLock(dir: 1 | -1): true | string;
  /** Finger travel since the start (px), called at most once per animation frame. */
  onMove(dx: number): void;
  onEnd(end: SwipeEnd): SwipeOutcome;
}

interface Track {
  id: number;
  x0: number;
  y0: number;
  t0: number;
  dx: number;
  dy: number;
  lock: 'x' | 'y' | null;
  /** Finger travel at the moment of the lock: subtracted so the page starts moving from 0 (no 10 px jump). */
  offset: number;
  /** When set the pointer is only watched so an ignored swipe can be logged. */
  ignored: string | null;
  target: EventTarget | null;
  samples: Array<{ x: number; t: number }>;
}

export interface SwipeHandle {
  detach(): void;
  /** Drop a running gesture (e.g. the route changed under it). Calls onEnd with cancelled = true if it was locked. */
  abort(): void;
}

export function attachHorizontalSwipe(el: HTMLElement, opts: HorizontalSwipeOptions): SwipeHandle {
  const guard = opts.edgeGuard ?? EDGE_GUARD;
  let t: Track | null = null;
  let frame = 0;

  const log = (lock: 'x' | 'y' | 'none', outcome: string, vx = 0, extra: Partial<SwipeOutcome> = {}) => {
    if (!t) return;
    recordGesture({ at: t.t0, surface: opts.surface, x: t.x0, y: t.y0, lock, dx: t.dx, dy: t.dy, vx, outcome, ...extra });
  };

  const flush = () => {
    frame = 0;
    if (t?.lock === 'x') opts.onMove(t.dx - t.offset);
  };

  const velocity = (now: number): number => {
    if (!t || t.samples.length < 2) return 0;
    const last = t.samples[t.samples.length - 1]!;
    if (now - last.t > 120) return 0; // finger rested before lifting
    let first = last;
    for (let i = t.samples.length - 1; i >= 0; i--) {
      const s = t.samples[i]!;
      if (last.t - s.t > 100) break;
      first = s;
    }
    const dt = last.t - first.t;
    return dt > 0 ? (last.x - first.x) / dt : 0;
  };

  const swallowNextClick = () => {
    const stop = (e: Event) => {
      e.preventDefault();
      e.stopPropagation();
      window.removeEventListener('click', stop, true);
    };
    window.addEventListener('click', stop, true);
    setTimeout(() => window.removeEventListener('click', stop, true), 400);
  };

  const finish = (cancelled: boolean, now: number) => {
    if (!t) return;
    if (frame) {
      cancelAnimationFrame(frame);
      frame = 0;
    }
    if (t.lock === 'x') {
      const vx = cancelled ? 0 : velocity(now);
      const res = opts.onEnd({ dx: t.dx - t.offset, dy: t.dy, vx, cancelled });
      log('x', res.outcome, vx, res);
      if (!cancelled) swallowNextClick();
    } else if (t.ignored && Math.hypot(t.dx, t.dy) >= LOCK_SLOP && Math.abs(t.dx) > Math.abs(t.dy)) {
      log('none', `ignored: ${t.ignored}`);
    } else if (t.lock === null && cancelled && Math.hypot(t.dx, t.dy) >= LOCK_SLOP) {
      // The browser started its own pan (vertical scroll, a scroller) before our lock.
      log('none', 'cancelled: browser took the gesture');
    }
    try {
      if (el.hasPointerCapture(t.id)) el.releasePointerCapture(t.id);
    } catch {
      /* already released */
    }
    t = null;
  };

  const onDown = (e: PointerEvent) => {
    if (e.pointerType === 'mouse') return;
    if (t) {
      // Second finger (pinch) or a stray pointer: give up on the current gesture.
      finish(true, e.timeStamp);
      return;
    }
    if (!e.isPrimary || e.button > 0) return;
    let ignored: string | null = null;
    const w = window.innerWidth;
    if (e.clientX < guard || e.clientX > w - guard) ignored = 'screen edge (system back gesture)';
    else if (isNoSwipeTarget(e.target)) ignored = 'input / slider / [data-no-swipe]';
    else {
      const ok = opts.canStart(e);
      if (ok !== true) ignored = ok;
    }
    t = {
      id: e.pointerId,
      x0: e.clientX,
      y0: e.clientY,
      t0: e.timeStamp,
      dx: 0,
      dy: 0,
      lock: null,
      offset: 0,
      ignored,
      target: e.target,
      samples: [{ x: e.clientX, t: e.timeStamp }],
    };
  };

  const onMove = (e: PointerEvent) => {
    if (!t || e.pointerId !== t.id) return;
    t.dx = e.clientX - t.x0;
    t.dy = e.clientY - t.y0;
    if (t.ignored || t.lock === 'y') return;
    if (t.lock === null) {
      if (Math.hypot(t.dx, t.dy) < LOCK_SLOP) return;
      if (Math.abs(t.dx) <= Math.abs(t.dy)) {
        t.lock = 'y';
        log('y', 'vertical: left to the browser');
        return;
      }
      const dir: 1 | -1 = t.dx > 0 ? 1 : -1;
      const owner = scrollerOwning(t.target, el, dir);
      if (owner) {
        t.ignored = `horizontal scroller can still scroll (${owner.className.split(' ')[0] || owner.tagName.toLowerCase()})`;
        return;
      }
      const ok = opts.onLock(dir);
      if (ok !== true) {
        t.ignored = ok;
        return;
      }
      t.lock = 'x';
      t.offset = t.dx;
      try {
        el.setPointerCapture(t.id);
      } catch {
        /* pointer already gone */
      }
    }
    t.samples.push({ x: e.clientX, t: e.timeStamp });
    if (t.samples.length > 12) t.samples.shift();
    if (!frame) frame = requestAnimationFrame(flush);
  };

  const onUp = (e: PointerEvent) => {
    if (!t || e.pointerId !== t.id) return;
    t.dx = e.clientX - t.x0;
    t.dy = e.clientY - t.y0;
    if (t.lock === 'x') t.samples.push({ x: e.clientX, t: e.timeStamp });
    finish(false, e.timeStamp);
  };

  const onCancel = (e: PointerEvent) => {
    if (!t || e.pointerId !== t.id) return;
    finish(true, e.timeStamp);
  };

  const opt: AddEventListenerOptions = { passive: true };
  el.addEventListener('pointerdown', onDown, opt);
  el.addEventListener('pointermove', onMove, opt);
  el.addEventListener('pointerup', onUp, opt);
  el.addEventListener('pointercancel', onCancel, opt);

  return {
    detach() {
      if (t) finish(true, performance.now());
      el.removeEventListener('pointerdown', onDown);
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onCancel);
    },
    abort() {
      if (t) finish(true, performance.now());
    },
  };
}
