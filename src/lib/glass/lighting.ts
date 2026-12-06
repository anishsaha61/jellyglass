// OWNER: glass design system agent. Moving light.
//
// Pointer (fine pointers): rAF-throttled; writes --lg-x / --lg-y (percent of the hovered glass surface)
//   only when the rounded value changes. Touch gets the CSS press bloom instead.
// Tilt (coarse pointers, liquid mode, no reduced motion, page visible): deviceorientation gamma clamped to
//   +-30 deg, angle = 135 + gamma * 1.2 in 0.5 deg steps, written through ONE generated rule whose selector
//   is the union of every selector that reads var(--lg-angle). --lg-angle is a registered, non-inherited
//   property, so a tilt step restyles only those surfaces. Held still while a finger is down or scrolling.

const SHEEN_TARGET = '.glass, [data-lg-sheen]';
/** Always included in the tilt rule, in case a stylesheet can't be read (cross-origin). */
const TILT_FALLBACK_SELECTORS = ['.glass', '.glass-tabbar__bubble', '[data-lg-angle]'];

// ---------------------------------------------------------------- pointer sheen
let pointerOn = false;
let hovered: HTMLElement | null = null;
let lastX = NaN;
let lastY = NaN;
let pendingEvent: PointerEvent | null = null;
let rafId = 0;

function clearSheen(el: HTMLElement | null): void {
  if (!el) return;
  el.style.removeProperty('--lg-x');
  el.style.removeProperty('--lg-y');
}

function flushPointer(): void {
  rafId = 0;
  const e = pendingEvent;
  pendingEvent = null;
  if (!e) return;
  const target = e.target instanceof Element ? (e.target.closest(SHEEN_TARGET) as HTMLElement | null) : null;
  if (target !== hovered) {
    clearSheen(hovered);
    hovered = target;
    lastX = NaN;
    lastY = NaN;
  }
  if (!target) return;
  // One rect read per frame, for one element, only while hovering glass.
  const r = target.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return;
  const x = Math.round(((e.clientX - r.left) / r.width) * 100);
  const y = Math.round(((e.clientY - r.top) / r.height) * 100);
  if (x !== lastX) target.style.setProperty('--lg-x', `${x}%`);
  if (y !== lastY) target.style.setProperty('--lg-y', `${y}%`);
  lastX = x;
  lastY = y;
}

function onPointerMove(e: PointerEvent): void {
  if (e.pointerType !== 'mouse' && e.pointerType !== 'pen') return;
  pendingEvent = e;
  if (!rafId) rafId = requestAnimationFrame(flushPointer);
}

function onPointerLeaveWindow(): void {
  clearSheen(hovered);
  hovered = null;
}

export function startPointerLight(): void {
  if (pointerOn || typeof window === 'undefined') return;
  if (!window.matchMedia?.('(hover: hover) and (pointer: fine)').matches) return;
  pointerOn = true;
  window.addEventListener('pointermove', onPointerMove, { passive: true });
  document.documentElement.addEventListener('pointerleave', onPointerLeaveWindow);
}

export function stopPointerLight(): void {
  if (!pointerOn) return;
  pointerOn = false;
  window.removeEventListener('pointermove', onPointerMove);
  document.documentElement.removeEventListener('pointerleave', onPointerLeaveWindow);
  if (rafId) cancelAnimationFrame(rafId);
  rafId = 0;
  onPointerLeaveWindow();
}

// ---------------------------------------------------------------- tilt
let tiltOn = false;
let tiltStyle: HTMLStyleElement | null = null;
let tiltRule: CSSStyleRule | null = null;
let knownSheetCount = -1;
let lastAngle = 135;
let pendingGamma: number | null = null;
let tiltRaf = 0;
let fingerDown = false;
let scrolling = false;
let scrollTimer = 0;
let permissionHooked = false;

function collectAngleSelectors(): string[] {
  const out = new Set<string>(TILT_FALLBACK_SELECTORS);
  const walk = (rules: CSSRuleList) => {
    for (const rule of Array.from(rules)) {
      if (rule instanceof CSSStyleRule) {
        if (rule.style.cssText.includes('var(--lg-angle') && rule.selectorText) {
          // Skip the generated rule itself.
          if (rule !== tiltRule) rule.selectorText.split(',').forEach((s) => out.add(s.trim()));
        }
        // Nested rules (CSS nesting) are walked too.
        if ('cssRules' in rule && (rule as CSSStyleRule & { cssRules?: CSSRuleList }).cssRules) {
          walk((rule as CSSStyleRule & { cssRules: CSSRuleList }).cssRules);
        }
      } else if ('cssRules' in rule) {
        walk((rule as CSSGroupingRule).cssRules);
      }
    }
  };
  for (const sheet of Array.from(document.styleSheets)) {
    if (sheet.ownerNode === tiltStyle) continue;
    try {
      walk(sheet.cssRules);
    } catch {
      /* cross-origin sheet: unreadable, fallback selectors cover our surfaces */
    }
  }
  return [...out].filter(Boolean);
}

function rebuildTiltRule(): void {
  knownSheetCount = document.styleSheets.length;
  const selectors = collectAngleSelectors();
  if (!tiltStyle) {
    tiltStyle = document.createElement('style');
    tiltStyle.setAttribute('data-lg-tilt', '');
    document.head.appendChild(tiltStyle);
  }
  const sheet = tiltStyle.sheet;
  if (!sheet) return;
  while (sheet.cssRules.length) sheet.deleteRule(0);
  try {
    sheet.insertRule(`${selectors.join(',')}{--lg-angle:${lastAngle}deg}`, 0);
  } catch {
    // One bad selector (e.g. unsupported pseudo) poisons the list; fall back to the known-safe set.
    sheet.insertRule(`${TILT_FALLBACK_SELECTORS.join(',')}{--lg-angle:${lastAngle}deg}`, 0);
  }
  tiltRule = sheet.cssRules[0] as CSSStyleRule;
}

function flushTilt(): void {
  tiltRaf = 0;
  const gamma = pendingGamma;
  pendingGamma = null;
  if (gamma === null || fingerDown || scrolling || document.hidden) return;
  if (document.styleSheets.length !== knownSheetCount) rebuildTiltRule();
  const g = Math.max(-30, Math.min(30, gamma));
  const angle = Math.round((135 + g * 1.2) * 2) / 2;
  if (angle === lastAngle || !tiltRule) return;
  lastAngle = angle;
  tiltRule.style.setProperty('--lg-angle', `${angle}deg`);
}

function onOrientation(e: DeviceOrientationEvent): void {
  if (e.gamma === null) return;
  pendingGamma = e.gamma;
  if (!tiltRaf) tiltRaf = requestAnimationFrame(flushTilt);
}
function onDown(): void {
  fingerDown = true;
}
function onUp(): void {
  fingerDown = false;
}
function onScroll(): void {
  scrolling = true;
  window.clearTimeout(scrollTimer);
  scrollTimer = window.setTimeout(() => (scrolling = false), 160);
}

type OrientationCtor = typeof DeviceOrientationEvent & { requestPermission?: () => Promise<'granted' | 'denied'> };

function needsPermission(): boolean {
  const C = (typeof DeviceOrientationEvent !== 'undefined' ? DeviceOrientationEvent : undefined) as
    | OrientationCtor
    | undefined;
  return typeof C?.requestPermission === 'function';
}

/**
 * iOS: DeviceOrientationEvent.requestPermission() must run inside a user gesture. Call this from a click
 * handler, or let the one-shot gesture hook installed by startTilt() do it on the first tap.
 */
export async function requestTiltPermission(): Promise<boolean> {
  const C = (typeof DeviceOrientationEvent !== 'undefined' ? DeviceOrientationEvent : undefined) as
    | OrientationCtor
    | undefined;
  if (!C) return false;
  if (typeof C.requestPermission !== 'function') return true;
  try {
    return (await C.requestPermission()) === 'granted';
  } catch {
    return false;
  }
}

function attachOrientation(): void {
  window.addEventListener('deviceorientation', onOrientation, { passive: true });
}

export function startTilt(): void {
  if (tiltOn || typeof window === 'undefined' || typeof DeviceOrientationEvent === 'undefined') return;
  if (!window.matchMedia?.('(pointer: coarse)').matches) return;
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  tiltOn = true;
  rebuildTiltRule();
  window.addEventListener('pointerdown', onDown, { passive: true });
  window.addEventListener('pointerup', onUp, { passive: true });
  window.addEventListener('pointercancel', onUp, { passive: true });
  window.addEventListener('scroll', onScroll, { passive: true, capture: true });
  if (needsPermission()) {
    if (!permissionHooked) {
      permissionHooked = true;
      const once = () => {
        window.removeEventListener('click', once, true);
        void requestTiltPermission().then((ok) => {
          if (ok && tiltOn) attachOrientation();
        });
      };
      window.addEventListener('click', once, true);
    }
  } else {
    attachOrientation();
  }
}

export function stopTilt(): void {
  if (!tiltOn) return;
  tiltOn = false;
  window.removeEventListener('deviceorientation', onOrientation);
  window.removeEventListener('pointerdown', onDown);
  window.removeEventListener('pointerup', onUp);
  window.removeEventListener('pointercancel', onUp);
  window.removeEventListener('scroll', onScroll, { capture: true });
  if (tiltRaf) cancelAnimationFrame(tiltRaf);
  tiltRaf = 0;
  lastAngle = 135;
  tiltStyle?.remove();
  tiltStyle = null;
  tiltRule = null;
}
