// OWNER: glass design system agent. The glass slab behind a sticky page header (Library / Collections ...).
// A real lens in the tab bar's material (.glass-float, lib/glass/navLens.ts) that is a SIBLING layer behind the header
// controls, never their ancestor: an element with backdrop-filter is a backdrop root, so lensing the header container
// would blind every control inside it. The host must be `position: relative|sticky`; put this as its first child.
// Lens lifecycle (ResizeObserver, SVG filter, mode switches) is owned by useGlassFloat: released on unmount.
import { useRef } from 'react';
import { useGlassFloat } from '@/lib/glass/useGlassFloat';
import './GlassHeaderSurface.css';

/** Tuned for a ~390x200 slab (bezel capped by the engine at 34% of the short side); maxArea raised so wide
 *  desktop headers (1500x200) still get the lens instead of silently falling back to plain blur. */
export const HEADER_LENS = '24/36/8/800000';

export function GlassHeaderSurface() {
  const ref = useRef<HTMLSpanElement | null>(null);
  useGlassFloat(ref);
  return <span ref={ref} className="glass-float glass-header__surface" data-nav-lens={HEADER_LENS} data-lens-priority="60" aria-hidden="true" />;
}
