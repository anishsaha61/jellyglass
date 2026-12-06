// OWNER: pages agent. IntersectionObserver hook (sentinel for infinite scroll, lazy sections).
import { useEffect, useRef, useState } from 'react';

export function useInView<T extends Element = HTMLDivElement>(rootMargin = '600px 0px') {
  const ref = useRef<T | null>(null);
  const [inView, setInView] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (typeof IntersectionObserver === 'undefined') {
      setInView(true);
      return;
    }
    const io = new IntersectionObserver(([entry]) => setInView(!!entry?.isIntersecting), { rootMargin });
    io.observe(el);
    return () => io.disconnect();
  }, [rootMargin]);

  return { ref, inView };
}
