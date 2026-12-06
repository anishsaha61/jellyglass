// OWNER: PWA/deploy agent. Install banner, iOS hint and update toast, exported as <PwaPrompts/>.
// Rendered outside the router (main.tsx). The install pill sits at the bottom: above the tab bar and
// mini player inside the Shell, at the bottom safe area elsewhere (Login), hidden on the video player.
// While visible it publishes --jg-banner-height on <html> so Shell/Login pad their content and never
// end up underneath it. The update toast sits at the top.
import { useLayoutEffect, useRef } from 'react';
import { GlassButton, GlassPanel } from '@/components/glass';
import { useInstallPrompt } from './useInstallPrompt';
import { useUpdatePrompt } from './useUpdatePrompt';
import './pwa.css';

export function InstallBanner() {
  const { canInstall, showIosHint, dismissed, install, dismiss } = useInstallPrompt();
  const visible = !dismissed && (canInstall || showIosHint);
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const root = document.documentElement;
    const el = ref.current;
    if (!visible || !el) {
      root.style.removeProperty('--jg-banner-height');
      return;
    }
    const apply = () => {
      const h = Math.ceil(el.getBoundingClientRect().height); // 0 while hidden (e.g. on the video player)
      root.style.setProperty('--jg-banner-height', h ? `${h + 8}px` : '0px');
    };
    apply();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(apply) : null;
    ro?.observe(el);
    return () => {
      ro?.disconnect();
      root.style.removeProperty('--jg-banner-height');
    };
  }, [visible]);

  if (!visible) return null;
  return (
    <GlassPanel ref={ref} className="pwa-banner pwa-banner--install" role="region" aria-label="Install Jellyglass">
      <div className="pwa-banner__text">
        <strong>Install Jellyglass</strong>
        {canInstall ? (
          <span className="pwa-banner__desc">Full-screen, app-like experience.</span>
        ) : (
          <span>
            Tap Share, then <b>Add to Home Screen</b>.
          </span>
        )}
      </div>
      <div className="pwa-banner__actions">
        <GlassButton size="sm" variant="ghost" onClick={dismiss}>
          Not now
        </GlassButton>
        {canInstall && (
          <GlassButton size="sm" variant="primary" onClick={() => void install()}>
            Install
          </GlassButton>
        )}
      </div>
    </GlassPanel>
  );
}

export function UpdateToast() {
  const { needRefresh, offlineReady, update, dismissUpdate, dismissOfflineReady } = useUpdatePrompt();
  if (!needRefresh && !offlineReady) return null;
  return (
    <GlassPanel className="pwa-banner pwa-banner--update" role="status" aria-live="polite">
      <div className="pwa-banner__text">
        <strong>{needRefresh ? 'Update available' : 'Ready to work offline'}</strong>
        <span>
          {needRefresh ? 'A new version of Jellyglass is ready.' : 'The app shell is cached for offline use.'}
        </span>
      </div>
      <div className="pwa-banner__actions">
        <GlassButton size="sm" variant="ghost" onClick={needRefresh ? dismissUpdate : dismissOfflineReady}>
          {needRefresh ? 'Later' : 'OK'}
        </GlassButton>
        {needRefresh && (
          <GlassButton size="sm" variant="primary" onClick={update}>
            Reload
          </GlassButton>
        )}
      </div>
    </GlassPanel>
  );
}

export function PwaPrompts() {
  return (
    <>
      <UpdateToast />
      <InstallBanner />
    </>
  );
}

export default PwaPrompts;
