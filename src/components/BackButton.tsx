// OWNER: foundation (core). Shared floating Back chip, rendered once by <Shell/> on every non-tab screen.
import { useCallback, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { BackIcon } from '@/components/media/icons';
import { useGlassFloat } from '@/lib/glass/useGlassFloat';
import './BackButton.css';

/** Sensible parent when there is no in-app history to go back to (cold deep link, PWA launch, page reload). */
export function parentPath(pathname: string): string {
  if (pathname === '/settings/diagnostics') return '/settings';
  return '/'; // item, collection, collections, library, settings -> Home
}

export function BackButton({ fallback }: { fallback?: string }) {
  const navigate = useNavigate();
  const location = useLocation();
  const ref = useRef<HTMLButtonElement | null>(null);
  useGlassFloat(ref); // lens only in liquid mode; frosted/solid are pure CSS (navglass.css)
  const onClick = useCallback(() => {
    // location.key is 'default' only for the first entry of this session: nothing in-app to return to.
    if (location.key !== 'default') navigate(-1);
    else navigate(fallback ?? parentPath(location.pathname), { replace: true });
  }, [navigate, location.key, location.pathname, fallback]);

  return (
    <button
      ref={ref}
      type="button"
      className="jg-back glass-float"
      /* 44x44 circle: bezel 15 (engine caps at floor(44*.34)=14), scale <= 1.6*bezel, blur 6 */
      data-nav-lens="15/24/6/"
      data-lens-priority="80"
      aria-label="Back"
      onClick={onClick}
    >
      <BackIcon width={24} height={24} strokeWidth={2.4} />
    </button>
  );
}
