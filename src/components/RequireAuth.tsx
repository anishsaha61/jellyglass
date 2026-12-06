// OWNER: foundation (core). Route guard: unauthenticated users go to /login (with return path).
import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { useIsAuthenticated } from '@/store/auth';

export function RequireAuth() {
  const authed = useIsAuthenticated();
  const location = useLocation();
  if (!authed) return <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />;
  return <Outlet />;
}

/** Inverse guard for /login: signed-in users are sent home. */
export function RedirectIfAuthed() {
  const authed = useIsAuthenticated();
  if (authed) return <Navigate to="/" replace />;
  return <Outlet />;
}
