// OWNER: glass design system agent. Tab bar refraction engine, ported VERBATIM from the liquid-glass reference
// (glass-nav-reference.html / the Expenser app's src/liquid-glass.js): buildMap, buildSpecular, ensureDefs,
// ensureFilter, updateLens, clearLens, startLenses / stopLenses, supportsRefraction, defaultMode.
//
// Only wrapped: module scope + TypeScript types + a React hook (useNavLens). The maths, channel scales (1 / .97 / .94),
// filter graph, size quantisation and bezel/scale rules are unchanged. It lenses ONLY the tab bar (`.bottom-nav`).
//
// Coexistence with the app-wide lens engine (./lenses.ts, ./filters.ts):
//  - separate <svg data-lg-nav-filters><defs> container, separate cache, filter ids `lg-nav-N` (the app engine uses `lg-N`);
//  - the tab bar carries no `data-lens` attribute, so ./lenses.ts never adopts it (no double application);
//  - mode handling: the app's prefs store (jellyglass.glassMode, Auto/Liquid/Frosted/Solid, ./prefs.ts) decides the mode on
//    <html data-glass>; it implements the same semantics as the reference's defaultMode()/applyMode() (iOS -> frosted,
//    non-Chromium -> frosted, deviceMemory < 4 or Save-Data -> frosted, prefers-reduced-transparency -> solid).
//    useNavLens() starts the lens in liquid mode and clears it otherwise (= the reference's applyMode() start/stop).
import { useEffect, type RefObject } from 'react';

interface LensConfig {
  sel: string;
  bezel: number;
  scale: number;
  blur: number;
  maxArea?: number;
  /** Budget priority (higher wins a lens slot first). Per element: data-lens-priority="N". */
  priority?: number;
}

/**
 * Elements that act as lenses.
 * bezel: width of the curved edge in px (capped to a share of the element)
 * blur:  frost (px) in the flat centre; the bezel shows the backdrop sharp and bent
 * scale: refraction strength; the edge pixel samples from scale/2 px inward.
 *        Keep scale <= 1.6 x bezel or the sample overshoots the bezel (ring artefacts).
 * At 364x62 the tab bar resolves to: r 31, bezel min(22, floor(62x.34)=21) = 21,
 * scale min(36, round(21x1.6)=34) = 34 (G 33, B 32), blur 10.
 */
export const NAV_LENSES: readonly LensConfig[] = [
  { sel: '.bottom-nav', bezel: 22, scale: 36, blur: 10, maxArea: 320000, priority: 100 },
  // Floating control groups that share the tab bar material (player chrome, mini player, up-next card). One engine, same
  // maths; sizes follow the same rules (bezel <= 34% of the short side, scale <= 1.6 x bezel, skip < 24px or > maxArea).
  // Per-surface override: data-nav-lens="bezel/scale/blur/maxArea" (any part may be left empty).
  { sel: '.glass-float', bezel: 20, scale: 30, blur: 10, maxArea: 200000, priority: 50 },
  // Not lensed on purpose: .nav-pill-indicator sits inside the tab bar's backdrop-filter (a backdrop root),
  // so its backdrop is only the bar's flat fill.
];
const MAX_AREA = 260000; // px², skip very large surfaces
const FILTER_ID_PREFIX = 'lg-nav-';

/**
 * LENS BUDGET. A refraction lens is a full-surface SVG filter evaluated inside backdrop-filter every frame the backdrop
 * changes (scrolling): the dominant GPU cost of the glass. At most MAX_ACTIVE_LENSES lenses are live at once. Candidates
 * (every surface bound with useNavLens) that are on screen (IntersectionObserver) and inside the size limits compete by
 * priority (tab bar 100 > sheets/menus/toasts 90 > Back 80 > mini player 70 > page header 60 > default 50; ties: first
 * registered). Losers keep the pre-lens material (.glass-float without [data-lg-lens] = frosted blur, the Tier B look)
 * and carry [data-lg-over] for inspection. Lenses built by the app-wide [data-lens] engine (./lenses.ts) count against the
 * same budget. Off-screen or unbound surfaces release their slot immediately.
 */
export const MAX_ACTIVE_LENSES = 3;
/** Modal layers (GlassSheet scrim): while one is open, lenses outside it are released. */
const MODAL_LAYER = '.glass-sheet__backdrop';

export interface NavLensParams {
  w: number;
  h: number;
  r: number;
  bezel: number;
  scale: number;
  blur: number;
  id: string;
}

let svgDefs: SVGDefsElement | null = null;
const filterCache = new Map<string, string>(); // key -> filter id
const lensState = new WeakMap<Element, string>(); // element -> current key
const lensParams = new WeakMap<Element, NavLensParams>();
let resizeObserver: ResizeObserver | null = null;
const observed = new Set<HTMLElement>();

interface Candidate {
  seq: number;
  box: { inlineSize: number; blockSize: number } | null;
  visible: boolean;
}
const candidates = new Map<HTMLElement, Candidate>();
let candidateSeq = 0;
let intersection: IntersectionObserver | null = null;
let allocQueued = false;
const budgetListeners = new Set<() => void>();
let externalActive: () => number = () => 0;
/** Lenses owned by another engine that count against MAX_ACTIVE_LENSES (wired by ./index.ts). */
export function setExternalLensCounter(fn: () => number): void {
  externalActive = fn;
}

interface NavigatorExtras {
  userAgentData?: { brands?: Array<{ brand: string }> };
  deviceMemory?: number;
  connection?: { saveData?: boolean };
}

/** Verbatim from the reference. (The app's prefs.ts uses the same rules plus a CSS.supports guard.) */
export function supportsRefraction(): boolean {
  const ua = navigator.userAgent || '';
  const isIOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (isIOS) return false; // every iOS browser is WebKit
  const brands = (navigator as Navigator & NavigatorExtras).userAgentData?.brands;
  if (Array.isArray(brands) && brands.some((b) => /Chromium/i.test(b.brand))) return true;
  return /Chrome\/\d+/.test(ua) && !/Firefox\//.test(ua);
}

/** Verbatim from the reference (for diagnostics; the live mode comes from ./prefs.ts, same semantics). */
export function defaultMode(): 'liquid' | 'frosted' | 'solid' {
  try {
    if (window.matchMedia('(prefers-reduced-transparency: reduce)').matches) return 'solid';
  } catch {
    /* unsupported */
  }
  if (!supportsRefraction()) return 'frosted';
  const nav = navigator as Navigator & NavigatorExtras;
  if (nav.deviceMemory && nav.deviceMemory < 4) return 'frosted';
  if (nav.connection?.saveData) return 'frosted';
  return 'liquid';
}

/** Displacement map: R = x offset, G = y offset (128 = none), B = rim mask. */
function buildMap(w: number, h: number, r: number, bezel: number): string {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  const img = ctx.createImageData(w, h);
  const data = img.data;
  const hw = w / 2,
    hh = h / 2;
  const innerW = hw - r,
    innerH = hh - r;
  for (let y = 0; y < h; y++) {
    const py = y + 0.5 - hh;
    const ay = Math.abs(py);
    const sy = py < 0 ? -1 : 1;
    for (let x = 0; x < w; x++) {
      const px = x + 0.5 - hw;
      const ax = Math.abs(px);
      const sx = px < 0 ? -1 : 1;
      // Distance from the edge (d) and outward surface normal (nx, ny)
      let d: number, nx: number, ny: number;
      const qx = ax - innerW,
        qy = ay - innerH;
      if (qx > 0 && qy > 0) {
        const len = Math.hypot(qx, qy) || 1;
        d = r - len;
        nx = (qx / len) * sx;
        ny = (qy / len) * sy;
      } else {
        const dx = hw - ax,
          dy = hh - ay;
        if (dx < dy) {
          d = dx;
          nx = sx;
          ny = 0;
        } else {
          d = dy;
          nx = 0;
          ny = sy;
        }
      }
      // Convex bezel profile: flat in the middle, steepening toward the rim
      let m = 0,
        mask = 0;
      if (d >= 0 && d < bezel) {
        const t = 1 - d / bezel;
        m = t * t * t * 0.55 + t * t * 0.45;
        const k = Math.min(1, t / 0.55); // where the sharp rim replaces the frosted centre
        mask = k * k * (3 - 2 * k);
      }
      const i = (y * w + x) * 4;
      data[i] = 128 - nx * m * 127;
      data[i + 1] = 128 - ny * m * 127;
      data[i + 2] = Math.round(mask * 255); // B = rim mask (not a displacement channel)
      data[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas.toDataURL('image/png');
}

/** Specular rim: white, alpha ramp along the edge, brightest facing the light (top-left). */
function buildSpecular(w: number, h: number, r: number, rim: number): string {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  const img = ctx.createImageData(w, h);
  const data = img.data;
  const hw = w / 2,
    hh = h / 2;
  const innerW = hw - r,
    innerH = hh - r;
  const lx = -0.5,
    ly = -0.866; // direction towards the light
  for (let y = 0; y < h; y++) {
    const py = y + 0.5 - hh,
      ay = Math.abs(py),
      sy = py < 0 ? -1 : 1;
    for (let x = 0; x < w; x++) {
      const px = x + 0.5 - hw,
        ax = Math.abs(px),
        sx = px < 0 ? -1 : 1;
      let d: number, nx: number, ny: number;
      const qx = ax - innerW,
        qy = ay - innerH;
      if (qx > 0 && qy > 0) {
        const len = Math.hypot(qx, qy) || 1;
        d = r - len;
        nx = (qx / len) * sx;
        ny = (qy / len) * sy;
      } else {
        const dx = hw - ax,
          dy = hh - ay;
        if (dx < dy) {
          d = dx;
          nx = sx;
          ny = 0;
        } else {
          d = dy;
          nx = 0;
          ny = sy;
        }
      }
      let a = 0;
      if (d >= 0 && d < rim) {
        const t = 1 - d / rim;
        const dot = nx * lx + ny * ly;
        const lit = Math.max(0, dot),
          back = Math.max(0, -dot);
        a = t * t * (0.5 * lit + 0.3 * back + 0.08);
      }
      const i = (y * w + x) * 4;
      data[i] = data[i + 1] = data[i + 2] = 255;
      data[i + 3] = Math.round(Math.min(1, a) * 255);
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas.toDataURL('image/png');
}

function ensureDefs(): SVGDefsElement {
  if (svgDefs && svgDefs.isConnected) return svgDefs;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('data-lg-nav-filters', '');
  svg.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;pointer-events:none;';
  svgDefs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
  svg.appendChild(svgDefs);
  document.body.appendChild(svg);
  filterCache.clear(); // a fresh container holds none of the cached filters
  return svgDefs;
}

function ensureFilter(w: number, h: number, r: number, bezel: number, scale: number, blur: number): string {
  const defs = ensureDefs();
  const key = `${w}x${h}r${r}b${bezel}s${scale}f${blur}`;
  const cached = filterCache.get(key);
  if (cached) return cached;
  const id = `${FILTER_ID_PREFIX}${filterCache.size}`;
  const map = buildMap(w, h, r, bezel);
  const spec = buildSpecular(w, h, r, Math.max(3, Math.min(7, Math.round(bezel * 0.35))));
  const channel = (matrix: string, s: number, name: string) => `
    <feDisplacementMap in="SourceGraphic" in2="map" scale="${s}" xChannelSelector="R" yChannelSelector="G" result="d${name}"/>
    <feColorMatrix in="d${name}" type="matrix" values="${matrix}" result="${name}"/>`;
  // Centre: the backdrop frosted (blur). Rim: the unblurred backdrop bent inward by
  // the map, with slightly different strength per colour channel -> prismatic fringe.
  // The map's B channel masks the sharp rim over the frosted centre; specular on top.
  defs.insertAdjacentHTML(
    'beforeend',
    `
    <filter id="${id}" x="0" y="0" width="${w}" height="${h}" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB">
      <feImage href="${map}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none" result="map"/>
      <feImage href="${spec}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none" result="spec"/>
      <feGaussianBlur in="SourceGraphic" stdDeviation="${blur}" edgeMode="duplicate" result="frost"/>
      ${channel('1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0', scale, 'r')}
      ${channel('0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0', +(scale * 0.97).toFixed(1), 'g')}
      ${channel('0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0', +(scale * 0.94).toFixed(1), 'b')}
      <feBlend in="r" in2="g" mode="screen" result="rg"/>
      <feBlend in="rg" in2="b" mode="screen" result="refracted"/>
      <feColorMatrix in="map" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 1 0 0" result="mask"/>
      <feComposite in="refracted" in2="mask" operator="in" result="rim"/>
      <feComposite in="rim" in2="frost" operator="over" result="glass"/>
      <feComposite in="spec" in2="glass" operator="over"/>
    </filter>`,
  );
  filterCache.set(key, id);
  return id;
}

function configFor(el: Element): LensConfig | undefined {
  const base = NAV_LENSES.find((l) => el.matches(l.sel));
  const o = (el as HTMLElement).dataset?.navLens;
  if (!base || !o) return base;
  const [bezel, scale, blur, maxArea] = o.split('/').map((v) => (v.trim() === '' ? NaN : Number(v)));
  return {
    ...base,
    ...(Number.isFinite(bezel) ? { bezel: bezel as number } : {}),
    ...(Number.isFinite(scale) ? { scale: scale as number } : {}),
    ...(Number.isFinite(blur) ? { blur: blur as number } : {}),
    ...(Number.isFinite(maxArea) ? { maxArea: maxArea as number } : {}),
  };
}

// Sizes come from the ResizeObserver entry (measured after layout): no forced layout.
function updateLens(el: HTMLElement, box?: { inlineSize: number; blockSize: number } | null): void {
  if (!el.isConnected) return;
  const cfg = configFor(el);
  if (!cfg) {
    clearLens(el);
    return;
  }
  const bw = box ? box.inlineSize : el.offsetWidth;
  const bh = box ? box.blockSize : el.offsetHeight;
  // Quantise so tiny layout jitters reuse the cached filter
  const w = Math.round(Math.round(bw) / 2) * 2;
  const h = Math.round(Math.round(bh) / 2) * 2;
  if (w < 24 || h < 24 || w * h > (cfg.maxArea || MAX_AREA)) {
    clearLens(el);
    return;
  }
  const cs = getComputedStyle(el);
  const r = Math.max(0, Math.min(Math.round(parseFloat(cs.borderTopLeftRadius) || 0), Math.floor(Math.min(w, h) / 2)));
  const bezel = Math.max(4, Math.min(cfg.bezel, Math.floor(Math.min(w, h) * 0.34)));
  const blur = cfg.blur ?? 8;
  const key = `${w}x${h}r${r}b${bezel}s${cfg.scale}f${blur}`;
  if (lensState.get(el) === key && svgDefs?.isConnected) return;
  const scale = Math.min(cfg.scale, Math.round(bezel * 1.6));
  const id = ensureFilter(w, h, r, bezel, scale, blur);
  el.style.setProperty('--lg-refract', `url(#${id})`);
  el.setAttribute('data-lg-lens', '');
  lensState.set(el, key);
  const params = { w, h, r, bezel, scale, blur, id };
  lensParams.set(el, params);
  el.dataset.lgParams = JSON.stringify(params); // for inspection (Diagnostics)
}

function clearLens(el: HTMLElement): void {
  if (!lensState.has(el) && !el.hasAttribute('data-lg-lens')) return;
  el.style.removeProperty('--lg-refract');
  el.removeAttribute('data-lg-lens');
  delete el.dataset.lgParams;
  lensState.delete(el);
  lensParams.delete(el);
}

function priorityOf(el: HTMLElement): number {
  const own = Number(el.dataset.lensPriority);
  if (el.dataset.lensPriority && Number.isFinite(own)) return own;
  return configFor(el)?.priority ?? 50;
}

/** Same size rules as updateLens (quantised, min 24px, maxArea). */
function sizeEligible(el: HTMLElement, box: { inlineSize: number; blockSize: number }): boolean {
  const cfg = configFor(el);
  if (!cfg) return false;
  const w = Math.round(Math.round(box.inlineSize) / 2) * 2;
  const h = Math.round(Math.round(box.blockSize) / 2) * 2;
  return !(w < 24 || h < 24 || w * h > (cfg.maxArea || MAX_AREA));
}

function scheduleAllocate(): void {
  if (allocQueued) return;
  allocQueued = true;
  queueMicrotask(() => {
    allocQueued = false;
    allocate();
  });
}

/** Grant lens slots to the highest-priority visible candidates; everyone else keeps the frosted material. */
function allocate(): void {
  const cap = Math.max(0, MAX_ACTIVE_LENSES - externalActive());
  // While a modal sheet is open the page under its scrim is dimmed and inert: only surfaces inside the top-most modal
  // layer compete (the tab bar / header / mini player underneath keep the cheaper frosted material).
  const modals = document.querySelectorAll(MODAL_LAYER);
  const modal = modals.length ? modals[modals.length - 1] : null;
  const eligible: HTMLElement[] = [];
  for (const [el, c] of candidates) {
    if (!el.isConnected || !c.visible || !c.box || !sizeEligible(el, c.box)) continue;
    if (modal && !modal.contains(el)) continue;
    eligible.push(el);
  }
  eligible.sort((a, b) => priorityOf(b) - priorityOf(a) || candidates.get(a)!.seq - candidates.get(b)!.seq);
  const granted = new Set(eligible.slice(0, cap));
  for (const [el, c] of candidates) {
    if (granted.has(el)) {
      el.removeAttribute('data-lg-over');
      updateLens(el, c.box);
    } else {
      clearLens(el);
      if (eligible.includes(el)) el.setAttribute('data-lg-over', '');
      else el.removeAttribute('data-lg-over');
    }
  }
  budgetListeners.forEach((fn) => fn());
}

/** Observe one lens element (the reference observes document.querySelectorAll(LENS_SELECTOR)). */
function startLenses(el: HTMLElement): void {
  if (typeof ResizeObserver === 'undefined') return;
  if (!resizeObserver) {
    resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const c = candidates.get(entry.target as HTMLElement);
        const b = entry.borderBoxSize?.[0];
        if (c) c.box = b ? { inlineSize: b.inlineSize, blockSize: b.blockSize } : { inlineSize: entry.contentRect.width, blockSize: entry.contentRect.height };
      }
      scheduleAllocate();
    });
  }
  if (!intersection && typeof IntersectionObserver !== 'undefined') {
    intersection = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const c = candidates.get(entry.target as HTMLElement);
        if (c) c.visible = entry.isIntersecting;
      }
      scheduleAllocate();
    });
  }
  if (observed.has(el)) return;
  observed.add(el);
  candidates.set(el, { seq: candidateSeq++, box: null, visible: !intersection });
  resizeObserver.observe(el, { box: 'border-box' });
  intersection?.observe(el);
}

function stopLenses(el: HTMLElement): void {
  if (observed.delete(el)) {
    resizeObserver?.unobserve(el);
    intersection?.unobserve(el);
  }
  candidates.delete(el);
  clearLens(el);
  el.removeAttribute('data-lg-over');
  if (!observed.size) {
    resizeObserver?.disconnect();
    resizeObserver = null;
    intersection?.disconnect();
    intersection = null;
  }
  scheduleAllocate();
}

export interface NavLensBudget {
  max: number;
  /** Lenses built by this engine right now. */
  active: number;
  /** Lenses built by the app-wide [data-lens] engine (count against max). */
  external: number;
  /** Bound, on-screen surfaces that wanted a lens but were over the budget (frosted fallback). */
  over: number;
  /** Bound surfaces (on or off screen). */
  candidates: number;
  /** Short names of the lensed surfaces. */
  surfaces: string[];
}

function surfaceName(el: Element): string {
  const cls = [...el.classList].filter((c) => !/^(glass-float|glass-float--dark|glass-press|lg-pour|glass|active)$/.test(c));
  return cls[0] ?? el.tagName.toLowerCase();
}

export function navLensBudget(): NavLensBudget {
  let active = 0;
  let over = 0;
  const surfaces: string[] = [];
  for (const el of candidates.keys()) {
    if (lensState.has(el)) {
      active++;
      surfaces.push(surfaceName(el));
    } else if (el.hasAttribute('data-lg-over')) over++;
  }
  return { max: MAX_ACTIVE_LENSES, active, external: externalActive(), over, candidates: candidates.size, surfaces };
}

export function subscribeNavLensBudget(fn: () => void): () => void {
  budgetListeners.add(fn);
  return () => budgetListeners.delete(fn);
}

/** Lens params of a tab bar (null when no lens is built). */
export function navLensParams(el: Element | null): NavLensParams | null {
  return (el && lensParams.get(el)) ?? null;
}

// ---------------------------------------------------------------- pointer sheen (reference initLighting)
const SHEEN_SURFACES = '.bottom-nav, .glass-float';
let sheenUsers = 0;
let sheenFrame = 0;
let sheenLast: PointerEvent | null = null;
let sheenCurrent: HTMLElement | null = null;
let sheenX = '';
let sheenY = '';
function sheenFlush(): void {
  sheenFrame = 0;
  const last = sheenLast;
  if (!last) return;
  const el = last.target instanceof Element ? (last.target.closest(SHEEN_SURFACES) as HTMLElement | null) : null;
  if (sheenCurrent && sheenCurrent !== el) {
    sheenCurrent.style.removeProperty('--lg-x');
    sheenCurrent.style.removeProperty('--lg-y');
  }
  if (sheenCurrent !== el) sheenX = sheenY = '';
  sheenCurrent = el;
  if (!el) return;
  const rect = el.getBoundingClientRect();
  const x = `${(((last.clientX - rect.left) / rect.width) * 100).toFixed(1)}%`;
  const y = `${(((last.clientY - rect.top) / rect.height) * 100).toFixed(1)}%`;
  if (x !== sheenX) el.style.setProperty('--lg-x', (sheenX = x));
  if (y !== sheenY) el.style.setProperty('--lg-y', (sheenY = y));
}
function sheenMove(e: PointerEvent): void {
  if (e.pointerType === 'touch') return; // touch gets the press gel instead
  sheenLast = e;
  if (!sheenFrame) sheenFrame = requestAnimationFrame(sheenFlush);
}
function sheenLeave(): void {
  if (sheenCurrent) {
    sheenCurrent.style.removeProperty('--lg-x');
    sheenCurrent.style.removeProperty('--lg-y');
    sheenCurrent = null;
  }
}
function startSheen(): () => void {
  if (sheenUsers++ === 0) {
    document.addEventListener('pointermove', sheenMove, { passive: true });
    document.addEventListener('pointerleave', sheenLeave);
  }
  return () => {
    if (--sheenUsers > 0) return;
    document.removeEventListener('pointermove', sheenMove);
    document.removeEventListener('pointerleave', sheenLeave);
    if (sheenFrame) cancelAnimationFrame(sheenFrame);
    sheenFrame = 0;
    sheenLeave();
  };
}

/**
 * React binding: lens the tab bar while `enabled` (liquid mode), and run the pointer sheen while `sheen`
 * (any non-solid mode). Tilt (--lg-angle) is handled app-wide by ./lighting.ts (coarse pointer + liquid only);
 * the tab bar does not read --lg-angle, same as the reference.
 */
export function useNavLens(ref: RefObject<HTMLElement | null>, enabled: boolean, sheen = true): void {
  useEffect(() => {
    const el = ref.current;
    if (!el || !enabled) return;
    startLenses(el);
    return () => stopLenses(el);
  }, [ref, enabled]);
  useEffect(() => {
    if (!sheen) return;
    return startSheen();
  }, [sheen]);
}
