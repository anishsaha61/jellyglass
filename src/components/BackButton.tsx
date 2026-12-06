// OWNER: foundation (core). Shared floating Back chip, rendered once by <Shell/> on every non-tab screen.
import { useCallback } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { BackIcon } from '@/components/media/icons';
import './BackButton.css';

/** Sensible parent when there is no in-app history to go back to (cold deep link, PWA launch, page reload). */
export function parentPath(pathname: string): string {
  if (pathname === '/settings/diagnostics') return '/settings';
  return '/'; // item, collection, collections, library, settings -> Home
}

export function BackButton({ fallback }: { fallback?: string }) {
  const navigate = useNavigate();
  const location = useLocation();
  const onClick = useCallback(() => {
    // location.key is 'default' only for the first entry of this session: nothing in-app to return to.
    if (location.key !== 'default') navigate(-1);
    else navigate(fallback ?? parentPath(location.pathname), { replace: true });
  }, [navigate, location.key, location.pathname, fallback]);

  return (
    <button type="button" className="jg-back" aria-label="Back" onClick={onClick}>
      <BackIcon width={24} height={24} strokeWidth={2.4} />
    </button>
  );
}
