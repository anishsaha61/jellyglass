// OWNER: glass design system agent. Lens manager: adopts `[data-lens]` elements, sizes them with a
// ResizeObserver, builds/caches their refraction filter and writes `--lg-refract` + `data-lg-lens`.
//
// Rules (from the Expenser handoff):
//  - only opt-in floating chrome is a lens (elements carrying `data-lens`), never every card;
//  - sizes are quantised to 2 px; lenses < 24 px or > MAX_LENS_AREA are skipped (frosted fallback);
//  - elements inside another backdrop-filtered surface are skipped (nothing to bend there) unless they
//    carry `data-lens-nested` (the tab bar's selected-tab bubble);
//  - new elements are only observed; the map is built in the ResizeObserver callback after layout,
//    never by forcing layout during render.
import { MAX_LENS_AREA, MAX_SCALE_PER_BEZEL, MIN_LENS_SIDE, SIZE_QUANTUM, parseLensSpec } from './config';
import { acquireFilter, releaseFilter, type FilterParams } from './filters';

interface LensRecord {
  params: FilterParams | null;
  spec: string;
  nestedChecked: boolean;
  nested: boolean;
}

const LENS_SELECTOR = '[data-lens]';
const records = new Map<Element, LensRecord>();
let ro: ResizeObserver | null = null;
let mo: MutationObserver | null = null;
let running = false;

function q(n: number): number {
  return Math.max(SIZE_QUANTUM, Math.round(n / SIZE_QUANTUM) * SIZE_QUANTUM);
}

function hasBackdrop(style: CSSStyleDeclaration): boolean {
  const v = style.backdropFilter || (style as CSSStyleDeclaration & { webkitBackdropFilter?: string }).webkitBackdropFilter;
  return !!v && v !== 'none';
}

/** True if any ancestor already blurs its backdrop (then this element's backdrop is a flat fill). */
function insideBackdropSurface(el: Element): boolean {
  for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
    if (a.hasAttribute('data-lg-lens')) return true;
    if (hasBackdrop(getComputedStyle(a))) return true;
  }
  return false;
}

function strip(el: Element, rec: LensRecord | undefined): void {
  if (rec?.params) releaseFilter(rec.params);
  if (rec) rec.params = null;
  if (el instanceof HTMLElement || el instanceof SVGElement) {
    el.style.removeProperty('--lg-refract');
  }
  el.removeAttribute('data-lg-lens');
}

function update(el: Element, width: number, height: number): void {
  const rec = records.get(el);
  if (!rec || !(el instanceof HTMLElement)) return;

  if (!rec.nestedChecked) {
    rec.nestedChecked = true;
    rec.nested = !el.hasAttribute('data-lens-nested') && insideBackdropSurface(el);
    if (rec.nested) el.setAttribute('data-lg-skip', 'nested');
  }
  if (rec.nested) return strip(el, rec);

  const w = q(width);
  const h = q(height);
  if (w < MIN_LENS_SIDE || h < MIN_LENS_SIDE || w * h > MAX_LENS_AREA) {
    el.setAttribute('data-lg-skip', 'size');
    return strip(el, rec);
  }
  el.removeAttribute('data-lg-skip');

  const spec = parseLensSpec(el.getAttribute('data-lens'));
  const rawRadius = parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0;
  const radius = Math.round(Math.min(rawRadius, w / 2, h / 2));
  // Bezel can't exceed half the short side; scale obeys the <= 1.6 x bezel rule.
  const bezel = Math.max(2, Math.min(spec.bezel, Math.floor(Math.min(w, h) / 2)));
  const scale = Math.round(Math.min(spec.scale, bezel * MAX_SCALE_PER_BEZEL));
  const params: FilterParams = { w, h, radius, bezel, scale, blur: spec.blur };

  const prev = rec.params;
  if (
    prev &&
    prev.w === params.w &&
    prev.h === params.h &&
    prev.radius === params.radius &&
    prev.bezel === params.bezel &&
    prev.scale === params.scale &&
    prev.blur === params.blur
  ) {
    return;
  }
  const id = acquireFilter(params);
  if (prev) releaseFilter(prev);
  if (!id) {
    rec.params = null;
    strip(el, undefined);
    return;
  }
  rec.params = params;
  el.style.setProperty('--lg-refract', `url(#${id})`);
  if (!el.hasAttribute('data-lg-lens')) el.setAttribute('data-lg-lens', '');
}

function onResize(entries: ResizeObserverEntry[]): void {
  for (const entry of entries) {
    const box = entry.borderBoxSize?.[0];
    const w = box ? box.inlineSize : entry.contentRect.width;
    const h = box ? box.blockSize : entry.contentRect.height;
    update(entry.target, w, h);
  }
}

function adopt(el: Element): void {
  const spec = el.getAttribute('data-lens') ?? '';
  const rec = records.get(el);
  if (rec) {
    if (rec.spec !== spec) {
      // Spec changed: force a rebuild on the next measurement.
      rec.spec = spec;
      if (rec.params) releaseFilter(rec.params);
      rec.params = null;
      ro?.unobserve(el);
      ro?.observe(el, { box: 'border-box' });
    }
    return;
  }
  records.set(el, { params: null, spec, nestedChecked: false, nested: false });
  ro?.observe(el, { box: 'border-box' });
}

function drop(el: Element): void {
  const rec = records.get(el);
  if (!rec) return;
  ro?.unobserve(el);
  strip(el, rec);
  el.removeAttribute('data-lg-skip');
  records.delete(el);
}

function scan(root: ParentNode): void {
  if (root instanceof Element && root.matches(LENS_SELECTOR)) adopt(root);
  root.querySelectorAll(LENS_SELECTOR).forEach(adopt);
}

let sweepQueued = false;
function sweepDisconnected(): void {
  sweepQueued = false;
  for (const el of records.keys()) if (!el.isConnected) drop(el);
}

function onMutations(muts: MutationRecord[]): void {
  let removed = false;
  for (const m of muts) {
    if (m.type === 'attributes') {
      const t = m.target as Element;
      if (t.hasAttribute('data-lens')) adopt(t);
      else drop(t);
      continue;
    }
    m.addedNodes.forEach((n) => {
      if (n.nodeType === 1) scan(n as Element);
    });
    if (m.removedNodes.length) removed = true;
  }
  if (removed && !sweepQueued) {
    sweepQueued = true;
    queueMicrotask(sweepDisconnected);
  }
}

/** Start adopting lenses (liquid mode only). Idempotent. */
export function startLenses(): void {
  if (running || typeof ResizeObserver === 'undefined' || typeof MutationObserver === 'undefined') return;
  running = true;
  ro = new ResizeObserver(onResize);
  mo = new MutationObserver(onMutations);
  mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-lens'] });
  scan(document.body);
}

/** Stop and strip every lens (leaving frosted glass). Idempotent. */
export function stopLenses(): void {
  if (!running) return;
  running = false;
  mo?.disconnect();
  ro?.disconnect();
  mo = null;
  ro = null;
  for (const el of [...records.keys()]) {
    const rec = records.get(el);
    strip(el, rec);
    el.removeAttribute('data-lg-skip');
  }
  records.clear();
}

/** Re-check nesting/size for everything (e.g. after a mode or layout change). */
export function refreshLenses(): void {
  if (!running) return;
  for (const [el, rec] of records) {
    rec.nestedChecked = false;
    ro?.unobserve(el);
    ro?.observe(el, { box: 'border-box' });
  }
}

export function lensStats(): { tracked: number; active: number } {
  let active = 0;
  for (const rec of records.values()) if (rec.params) active++;
  return { tracked: records.size, active };
}
