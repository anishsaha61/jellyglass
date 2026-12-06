// OWNER: glass design system agent. One SVG filter per distinct (w, h, radius, bezel, scale, blur),
// cached and reference counted. Filter graph (all in the lens's own px space):
//
//   map, spec      <- feImage (displacement map, specular map)
//   frost          <- feGaussianBlur(SourceGraphic, blur)            flat frosted centre
//   dR / dG / dB   <- feDisplacementMap(SourceGraphic, map, scale * 1 / .97 / .94)
//   cR / cG / cB   <- feColorMatrix isolating one channel each
//   refr           <- screen(cR, cG, cB)                             chromatic fringe at the rim
//   mask           <- feColorMatrix(map): alpha = B (rim mask)
//   rim            <- refr IN mask
//   glass          <- rim OVER frost
//   out            <- spec OVER glass
import { buildLensMaps } from './maps';

const SVG_NS = 'http://www.w3.org/2000/svg';

interface Entry {
  id: string;
  node: SVGFilterElement;
  refs: number;
  dropTimer: number | undefined;
}

let host: SVGSVGElement | null = null;
let defs: SVGDefsElement | null = null;
let seq = 0;
const cache = new Map<string, Entry>();
/** Unreferenced filters are kept briefly so a remount / route change can reuse them. */
const DROP_DELAY_MS = 20_000;

function ensureHost(): SVGDefsElement {
  if (defs && host?.isConnected) return defs;
  host = document.createElementNS(SVG_NS, 'svg');
  host.setAttribute('aria-hidden', 'true');
  host.setAttribute('focusable', 'false');
  host.setAttribute('width', '0');
  host.setAttribute('height', '0');
  host.setAttribute('data-lg-filters', '');
  // display:none would disable the filters; keep it rendered but empty.
  host.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;pointer-events:none;left:-9999px;top:0';
  defs = document.createElementNS(SVG_NS, 'defs');
  host.appendChild(defs);
  document.body.appendChild(host);
  return defs;
}

function el<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number>,
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

const ISOLATE = {
  R: '1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0',
  G: '0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0',
  B: '0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0',
} as const;

export interface FilterParams {
  w: number;
  h: number;
  radius: number;
  bezel: number;
  scale: number;
  blur: number;
}

export function filterKey(p: FilterParams): string {
  return `${p.w}x${p.h}r${p.radius}b${p.bezel}s${p.scale}f${p.blur}`;
}

function build(id: string, p: FilterParams): SVGFilterElement | null {
  const maps = buildLensMaps(p.w, p.h, p.radius, p.bezel);
  if (!maps) return null;
  const f = el('filter', {
    id,
    x: 0,
    y: 0,
    width: p.w,
    height: p.h,
    filterUnits: 'userSpaceOnUse',
    primitiveUnits: 'userSpaceOnUse',
    'color-interpolation-filters': 'sRGB',
  });
  const img = (href: string, result: string) => {
    const node = el('feImage', { x: 0, y: 0, width: p.w, height: p.h, preserveAspectRatio: 'none', result });
    node.setAttribute('href', href);
    node.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', href);
    return node;
  };
  f.appendChild(img(maps.displacement, 'map'));
  f.appendChild(img(maps.specular, 'spec'));
  f.appendChild(el('feGaussianBlur', { in: 'SourceGraphic', stdDeviation: p.blur, edgeMode: 'duplicate', result: 'frost' }));
  const channels: Array<[keyof typeof ISOLATE, number]> = [
    ['R', 1],
    ['G', 0.97],
    ['B', 0.94],
  ];
  for (const [ch, k] of channels) {
    f.appendChild(
      el('feDisplacementMap', {
        in: 'SourceGraphic',
        in2: 'map',
        scale: +(p.scale * k).toFixed(2),
        xChannelSelector: 'R',
        yChannelSelector: 'G',
        result: `d${ch}`,
      }),
    );
    f.appendChild(el('feColorMatrix', { in: `d${ch}`, type: 'matrix', values: ISOLATE[ch], result: `c${ch}` }));
  }
  f.appendChild(el('feBlend', { in: 'cR', in2: 'cG', mode: 'screen', result: 'rg' }));
  f.appendChild(el('feBlend', { in: 'rg', in2: 'cB', mode: 'screen', result: 'refr' }));
  f.appendChild(
    el('feColorMatrix', {
      in: 'map',
      type: 'matrix',
      values: '0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 1 0 0',
      result: 'mask',
    }),
  );
  f.appendChild(el('feComposite', { in: 'refr', in2: 'mask', operator: 'in', result: 'rim' }));
  f.appendChild(el('feComposite', { in: 'rim', in2: 'frost', operator: 'over', result: 'glass' }));
  f.appendChild(el('feComposite', { in: 'spec', in2: 'glass', operator: 'over' }));
  return f;
}

/** Get (building if needed) the filter for these params; returns its id or null. Adds a reference. */
export function acquireFilter(p: FilterParams): string | null {
  const key = filterKey(p);
  const hit = cache.get(key);
  if (hit) {
    hit.refs++;
    if (hit.dropTimer !== undefined) {
      window.clearTimeout(hit.dropTimer);
      hit.dropTimer = undefined;
    }
    return hit.id;
  }
  const id = `lg-${++seq}`;
  const node = build(id, p);
  if (!node) return null;
  ensureHost().appendChild(node);
  cache.set(key, { id, node, refs: 1, dropTimer: undefined });
  return id;
}

/** Drop one reference; the filter is removed some time after its last user goes away. */
export function releaseFilter(p: FilterParams): void {
  const key = filterKey(p);
  const hit = cache.get(key);
  if (!hit) return;
  hit.refs = Math.max(0, hit.refs - 1);
  if (hit.refs > 0 || hit.dropTimer !== undefined) return;
  hit.dropTimer = window.setTimeout(() => {
    if (hit.refs === 0) {
      hit.node.remove();
      cache.delete(key);
    }
    hit.dropTimer = undefined;
  }, DROP_DELAY_MS);
}

/** Number of cached filters (debug / tests). */
export function filterCount(): number {
  return cache.size;
}
