// OWNER: foundation (core). App chrome: floating glass tab bar + routed outlet + overlay slot.
// The glass agent may restyle Shell.css; the music agent renders into the overlay via <MiniPlayer/>.
import { Suspense, useRef } from 'react';
import { Link, Outlet, useLocation } from 'react-router-dom';
import { GlassTabBar } from '@/components/glass';
import { HomeIcon, SearchIcon, MusicIcon, DownloadIcon } from '@/components/icons';
import { BackButton } from '@/components/BackButton';
import { MiniPlayer } from '@/music/MiniPlayer';
import { cx } from '@/lib/cx';
import './Shell.css';

export const TABS = [
  { to: '/', label: 'Home', Icon: HomeIcon, end: true },
  { to: '/search', label: 'Search', Icon: SearchIcon, end: false },
  { to: '/music', label: 'Music', Icon: MusicIcon, end: false },
  { to: '/downloads', label: 'Downloads', Icon: DownloadIcon, end: false },
] as const;

/** Which tab owns this path? Null for pages that live under no tab (item, collection, library, settings, ...). */
export function tabForPath(pathname: string): string | null {
  for (const t of TABS) {
    if (t.end ? pathname === t.to : pathname === t.to || pathname.startsWith(`${t.to}/`)) return t.to;
  }
  return null;
}

export function Shell() {
  const { pathname } = useLocation();
  // Pages that belong to no tab (movie detail, collection, settings, ...) keep the tab the user came from highlighted,
  // so the pill never disappears; a cold deep link falls back to Home.
  const lastTab = useRef('/');
  const own = tabForPath(pathname);
  if (own) lastTab.current = own;
  const active = own ?? lastTab.current;
  // Every non-tab screen gets the one shared floating Back chip; root tab pages navigate with the tab bar.
  const showBack = own === null;
  return (
    <div className={cx('shell', showBack && 'shell--back')}>
      {showBack ? <BackButton /> : null}
      <main className="shell__main">
        <Suspense fallback={<PageFallback />}>
          <Outlet />
        </Suspense>
      </main>
      <div className="shell__overlay">
        <MiniPlayer />
      </div>
      <GlassTabBar className="shell__tabbar">
        {TABS.map(({ to, label, Icon }) => (
          <Link
            key={to}
            to={to}
            className={cx('glass-tab', 'nav-item', active === to && 'active')}
            aria-current={own === to ? 'page' : active === to ? 'true' : undefined}
          >
            <span className="nav-icon" aria-hidden="true">
              <Icon className="glass-tab__icon" width={20} height={20} />
            </span>
            <span className="glass-tab__label nav-label">{label}</span>
          </Link>
        ))}
      </GlassTabBar>
    </div>
  );
}

export function PageFallback() {
  return (
    <div className="jg-center jg-muted" role="status">
      Loading...
    </div>
  );
}
