// OWNER: pages agent. Writes --jg-parallax (px) on the given element as the page scrolls. No-op under reduced motion.
import { useEffect, type RefObject } from 'react';

export function useParallax(ref: RefObject<HTMLElement | null>, factor = 0.35, maxScroll = 700): void {
  useEffect(() => {
    const el = ref.current;
    if (!el || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    let raf = 0;
    const apply = () => {
      raf = 0;
      const y = Math.min(window.scrollY, maxScroll);
      el.style.setProperty('--jg-parallax', `${(y * factor).toFixed(1)}px`);
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(apply);
    };
    apply();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [ref, factor, maxScroll]);
}
