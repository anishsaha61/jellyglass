// OWNER: glass design system agent. The fixed wallpaper layer behind the whole app. Mount ONCE near
// the root (src/main.tsx). Variant comes from <html data-wallpaper>:
//   ambient (default)  the current item's artwork, tiny + heavily blurred + dimmed (see lib/glass/ambient)
//   aurora | accent    drifting colour orbs, bands and grain
//   plain              flat background
// Ambient crossfades with opacity only; the blur is rasterised once per image, never per frame.
import { forwardRef, useEffect, useState, type HTMLAttributes } from 'react';
import { cx } from '@/lib/cx';
import { useGlass } from '@/lib/glass';
import { useAmbient } from '@/lib/glass/ambient';
import '@/styles/glass/wallpaper.css';

export type GlassBackdropProps = HTMLAttributes<HTMLDivElement>;

interface Layer {
  id: number;
  url: string | null;
  shown: boolean;
}

const FADE_MS = 1100;
let seq = 0;

function isLowMemory(): boolean {
  const mem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  return typeof mem === 'number' && mem < 4;
}

function AmbientLayer() {
  const url = useAmbient((s) => s.url);
  const [layers, setLayers] = useState<Layer[]>([]);
  const [lowMem] = useState(isLowMemory);

  // Preload, then add the new layer hidden and reveal it on the next frames (opacity transition).
  useEffect(() => {
    let cancelled = false;
    const id = ++seq;
    const add = (u: string | null) => {
      if (cancelled) return;
      setLayers((prev) => {
        const last = prev[prev.length - 1];
        if (last && last.url === u) return prev;
        return [...prev.filter((l) => l.shown).slice(-1), { id, url: u, shown: false }];
      });
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (!cancelled) setLayers((prev) => prev.map((l) => (l.id === id ? { ...l, shown: true } : l)));
        }),
      );
    };
    if (!url) {
      add(null);
    } else {
      const img = new Image();
      img.decoding = 'async';
      img.onload = () => add(url);
      img.onerror = () => add(null);
      img.src = url;
    }
    return () => {
      cancelled = true;
    };
  }, [url]);

  // Drop layers that are fully covered once the newest one has faded in.
  useEffect(() => {
    if (layers.length < 2 || !layers[layers.length - 1]?.shown) return;
    const t = window.setTimeout(() => setLayers((prev) => prev.slice(-1)), FADE_MS + 100);
    return () => window.clearTimeout(t);
  }, [layers]);

  return (
    <div className="ambient" data-static={lowMem || undefined}>
      {layers.map((l) => (
        <div key={l.id} className="ambient__layer" data-shown={l.shown || undefined}>
          {l.url ? (
            <div className="ambient__img" style={{ backgroundImage: `url("${l.url}")` }} />
          ) : (
            <div className="ambient__fallback" />
          )}
        </div>
      ))}
    </div>
  );
}

export const GlassBackdrop = forwardRef<HTMLDivElement, GlassBackdropProps>(function GlassBackdrop(
  { className, ...rest },
  ref,
) {
  const g = useGlass();
  const ambient = g.wallpaper === 'ambient' && g.mode !== 'solid';
  return (
    <div ref={ref} className={cx('orb-layer', className)} aria-hidden="true" {...rest}>
      {ambient ? (
        <AmbientLayer />
      ) : (
        <>
          <div className="orb orb--1" />
          <div className="orb orb--2" />
          <div className="orb orb--3" />
          <div className="orb orb--4" />
        </>
      )}
    </div>
  );
});
