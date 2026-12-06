// OWNER: glass design system agent. Builds the per-lens displacement and specular maps.
//
// Displacement map (one pixel per CSS px):
//   d       = distance from the rounded-rect edge (inside, px)
//   n       = outward surface normal of the rounded rect at that point
//   t       = 1 - d / bezel, clamped to [0, 1]   (1 at the outer rim, 0 where the flat centre starts)
//   m       = t^3 * 0.55 + t^2 * 0.45             (convex bezel profile)
//   R       = 128 - nx * m * 127                  (128 = no shift; rim samples inward = convex lens)
//   G       = 128 - ny * m * 127
//   B       = smoothstep(0, 1, t) * 255           (rim mask: where the refracted layer is used)
// Specular map: white, alpha ramps up toward the rim, brightest where n faces the light.
import { LIGHT_DIR } from './config';

export interface LensMaps {
  displacement: string; // data: URL (PNG)
  specular: string; // data: URL (PNG)
}

function smoothstep(x: number): number {
  const c = x < 0 ? 0 : x > 1 ? 1 : x;
  return c * c * (3 - 2 * c);
}

let scratch: HTMLCanvasElement | null = null;
function canvas(w: number, h: number): CanvasRenderingContext2D | null {
  scratch ??= document.createElement('canvas');
  scratch.width = w;
  scratch.height = h;
  return scratch.getContext('2d');
}

/**
 * Build both maps for a w x h rounded rectangle with corner radius r.
 * Only the rim band is computed per pixel; the flat centre is a constant fill.
 */
export function buildLensMaps(w: number, h: number, radius: number, bezel: number): LensMaps | null {
  const ctx = canvas(w, h);
  if (!ctx) return null;
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  const hw = w / 2;
  const hh = h / 2;
  const disp = ctx.createImageData(w, h);
  const spec = ctx.createImageData(w, h);
  const D = disp.data;
  const S = spec.data;
  const lx = LIGHT_DIR.x;
  const ly = LIGHT_DIR.y;

  for (let y = 0; y < h; y++) {
    const py = y + 0.5 - hh;
    const ay = Math.abs(py);
    const qy = ay - (hh - r);
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const px = x + 0.5 - hw;
      const ax = Math.abs(px);
      const qx = ax - (hw - r);

      // Signed distance (negative inside) and outward normal of the rounded rect.
      let dist: number;
      let nx: number;
      let ny: number;
      if (qx > 0 && qy > 0) {
        const len = Math.hypot(qx, qy);
        dist = len - r;
        nx = (qx / len) * Math.sign(px);
        ny = (qy / len) * Math.sign(py);
      } else if (qx > qy) {
        dist = qx - r;
        nx = Math.sign(px) || 1;
        ny = 0;
      } else {
        dist = qy - r;
        nx = 0;
        ny = Math.sign(py) || 1;
      }
      const d = -dist; // distance from the edge, inside = positive
      const t = d >= bezel ? 0 : Math.min(1, Math.max(0, 1 - d / bezel));

      if (t <= 0) {
        // Flat centre: no shift, no rim, no specular.
        D[i] = 128;
        D[i + 1] = 128;
        D[i + 2] = 0;
        D[i + 3] = 255;
        S[i + 3] = 0;
        continue;
      }
      const m = t * t * t * 0.55 + t * t * 0.45;
      D[i] = Math.round(128 - nx * m * 127);
      D[i + 1] = Math.round(128 - ny * m * 127);
      D[i + 2] = Math.round(smoothstep(t) * 255);
      D[i + 3] = 255;

      // Specular: a thin bright line at the very rim facing the light, weaker counter-light opposite.
      const facing = nx * lx + ny * ly; // LIGHT_DIR points toward the light; outward normals facing it are lit
      const lit = facing > 0 ? facing : -facing * 0.38;
      // Very thin: only the outermost px or two light up (iOS 26 clear glass has a crisp rim, not a glow).
      const ramp = Math.pow(t, 9);
      const a = Math.min(1, ramp * lit * 0.5);
      S[i] = 255;
      S[i + 1] = 255;
      S[i + 2] = 255;
      S[i + 3] = Math.round(a * 255);
    }
  }

  ctx.putImageData(disp, 0, 0);
  const displacement = ctx.canvas.toDataURL('image/png');
  ctx.clearRect(0, 0, w, h);
  ctx.putImageData(spec, 0, 0);
  const specular = ctx.canvas.toDataURL('image/png');
  return { displacement, specular };
}
