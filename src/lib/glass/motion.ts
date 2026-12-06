// OWNER: glass design system agent. Wallpaper drift on touch devices.
//
// Each frame an orb moves, every backdrop-filter surface above it re-filters. On phones the CSS drift
// animations are paused and stepped at 10 Hz (currentTime += dt), frozen while a finger is down or the
// page scrolls. Desktop keeps native compositor-driven animation. Reduced motion: CSS removes the
// animations entirely, so there is nothing to step.

const STEP_MS = 100;
const RESCAN_MS = 5_000;

let on = false;
let timer = 0;
let anims: Animation[] = [];
let lastScan = 0;
let busy = false;
let scrollTimer = 0;
let fingerDown = false;

function scanAnimations(): void {
  lastScan = performance.now();
  if (typeof document.getAnimations !== 'function') {
    anims = [];
    return;
  }
  anims = document.getAnimations().filter((a) => {
    const effect = a.effect;
    if (!(effect instanceof KeyframeEffect)) return false;
    // Only the looping drift animations: never the ambient crossfade transitions.
    if (typeof CSSAnimation !== 'undefined' && !(a instanceof CSSAnimation)) return false;
    const target = effect.target;
    return !!target && !!target.closest?.('.orb-layer') && !target.closest?.('.ambient');
  });
  for (const a of anims) if (a.playState === 'running') a.pause();
}

function tick(): void {
  timer = window.setTimeout(tick, STEP_MS);
  if (document.hidden) return;
  if (performance.now() - lastScan > RESCAN_MS) scanAnimations();
  if (busy || fingerDown) return;
  for (const a of anims) {
    const t = a.currentTime;
    if (typeof t === 'number') a.currentTime = t + STEP_MS;
  }
}

const down = () => (fingerDown = true);
const up = () => (fingerDown = false);
function onScroll(): void {
  busy = true;
  window.clearTimeout(scrollTimer);
  scrollTimer = window.setTimeout(() => (busy = false), 180);
}

export function startWallpaperMotion(): void {
  if (on || typeof window === 'undefined') return;
  if (!window.matchMedia?.('(pointer: coarse)').matches) return;
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  on = true;
  window.addEventListener('pointerdown', down, { passive: true });
  window.addEventListener('pointerup', up, { passive: true });
  window.addEventListener('pointercancel', up, { passive: true });
  window.addEventListener('scroll', onScroll, { passive: true, capture: true });
  // Wait a frame so the orb layer's CSS animations exist.
  requestAnimationFrame(() => {
    if (!on) return;
    scanAnimations();
    tick();
  });
}

/** Call after the wallpaper changes (animations are recreated). */
export function rescanWallpaperMotion(): void {
  if (!on) return;
  requestAnimationFrame(() => on && scanAnimations());
}

export function stopWallpaperMotion(): void {
  if (!on) return;
  on = false;
  window.clearTimeout(timer);
  window.removeEventListener('pointerdown', down);
  window.removeEventListener('pointerup', up);
  window.removeEventListener('pointercancel', up);
  window.removeEventListener('scroll', onScroll, { capture: true });
  for (const a of anims) if (a.playState === 'paused') a.play();
  anims = [];
}
