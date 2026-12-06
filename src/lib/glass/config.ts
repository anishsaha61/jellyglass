// OWNER: glass design system agent. Liquid glass engine: shared constants and lens presets.

export type GlassMode = 'liquid' | 'frosted' | 'solid';
export type GlassPreference = GlassMode | 'auto';
export type Wallpaper = 'ambient' | 'aurora' | 'accent' | 'plain';
/** Used when the user has never picked a wallpaper (an explicitly stored value always wins). */
export const DEFAULT_WALLPAPER: Wallpaper = 'ambient';

/** Optical parameters of one lens (all in CSS px). */
export interface LensSpec {
  /** Width of the curved rim band. The centre inside it stays flat (no distortion). */
  bezel: number;
  /** feDisplacementMap scale. Max shift is scale / 2 px. Clamped to <= 1.6 * bezel. */
  scale: number;
  /** Frost (Gaussian stdDeviation) applied to the flat centre inside the filter. */
  blur: number;
}

export const STORAGE_MODE_KEY = 'jellyglass.glassMode';
export const STORAGE_WALLPAPER_KEY = 'jellyglass.wallpaper';

/** Lenses larger than this (px^2) are skipped and fall back to frosted glass. */
export const MAX_LENS_AREA = 260_000;
/** Lenses smaller than this on either side are skipped. */
export const MIN_LENS_SIDE = 24;
/** Measured sizes are rounded to this step so sub-pixel jitter reuses cached filters. */
export const SIZE_QUANTUM = 2;
/** The doc's rule: scale above ~1.6x bezel overshoots the rim and shows ring artefacts. */
export const MAX_SCALE_PER_BEZEL = 1.6;

/** Light comes from the top-left (unit vector, screen coords: y grows downward). */
export const LIGHT_DIR = { x: -0.5, y: -0.866 } as const;

/**
 * Named presets usable as `data-lens="tabbar"` or `useLens(ref, 'pill')`.
 * Values follow the Expenser tuning (bezel / scale / blur), adjusted to the 1.6x rule.
 */
export const LENS_PRESETS = {
  tabbar: { bezel: 18, scale: 28, blur: 4 },
  rail: { bezel: 18, scale: 28, blur: 4 },
  bubble: { bezel: 14, scale: 22, blur: 2 },
  fab: { bezel: 16, scale: 26, blur: 4 },
  pill: { bezel: 12, scale: 19, blur: 4 },
  button: { bezel: 12, scale: 19, blur: 4 },
  menu: { bezel: 16, scale: 24, blur: 14 },
  bar: { bezel: 12, scale: 18, blur: 6 },
  sheet: { bezel: 20, scale: 30, blur: 14 },
  panel: { bezel: 20, scale: 30, blur: 12 },
  toast: { bezel: 12, scale: 19, blur: 8 },
} as const satisfies Record<string, LensSpec>;

export type LensPreset = keyof typeof LENS_PRESETS;

/** Parse a `data-lens` value: a preset name, "bezel/scale/blur", or empty (= 'pill'). */
export function parseLensSpec(value: string | null | undefined): LensSpec {
  const v = (value ?? '').trim();
  if (!v || v === 'true') return LENS_PRESETS.pill;
  if (v in LENS_PRESETS) return LENS_PRESETS[v as LensPreset];
  const parts = v.split('/').map((p) => Number(p));
  const [bezel, scale, blur] = parts;
  if (bezel !== undefined && Number.isFinite(bezel) && bezel > 0) {
    return {
      bezel,
      scale: scale !== undefined && Number.isFinite(scale) ? scale : bezel * 1.5,
      blur: blur !== undefined && Number.isFinite(blur) ? blur : 4,
    };
  }
  return LENS_PRESETS.pill;
}

/** Serialize a spec into a `data-lens` attribute value. */
export function formatLensSpec(spec: LensPreset | Partial<LensSpec> | undefined): string {
  if (spec === undefined) return 'pill';
  if (typeof spec === 'string') return spec;
  const base = LENS_PRESETS.pill;
  return `${spec.bezel ?? base.bezel}/${spec.scale ?? base.scale}/${spec.blur ?? base.blur}`;
}
