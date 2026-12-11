// OWNER: foundation (core). App chrome: floating glass tab bar + routed outlet + swipe pager + overlay slot.
// The glass agent may restyle Shell.css; the music agent renders into the overlay via <MiniPlayer/>.
// Tab screens (Home, Search, Music, Downloads) are rendered by <TabPager/> (kept alive, swipeable); every other page
// comes through <Outlet/> as before. See ARCHITECTURE.md > "Swipe navigation".
import { Suspense, useRef } from 'react';
import { Link, Outlet, useLocation } from 'react-router-dom';
import { GlassTabBar } from '@/components/glass';
import { BackButton } from '@/components/BackButton';
import { MiniPlayer } from '@/music/MiniPlayer';
import { useGesturePrefs } from '@/lib/gestures/prefs';
import { cx } from '@/lib/cx';
import { TABS, tabForPath, type TabPath } from './tabs';
import { TabPager, tabDestination, useTabEntries } from './TabPager';
import './Shell.css';

export { TABS, tabForPath };

export function Shell() {
  const { pathname } = useLocation();
  // Pages that belong to no tab (movie detail, collection, settings, ...) keep the tab the user came from highlighted,
  // so the pill never disappears; a cold deep link falls back to Home.
  const lastTab = useRef<TabPath>('/');
  const own = tabForPath(pathname);
  if (own) lastTab.current = own;
  const active = own ?? lastTab.current;
  // Every non-tab screen gets the one shared floating Back chip; root tab pages navigate with the tab bar.
  const showBack = own === null;
  const entries = useTabEntries(own);
  const mainRef = useRef<HTMLElement | null>(null);
  const [{ swipeTabs }] = useGesturePrefs();
  return (
    <div className={cx('shell', showBack && 'shell--back')}>
      {showBack ? <BackButton /> : null}
      <main ref={mainRef} className={cx('shell__main', own !== null && swipeTabs && 'shell__main--pager')}>
        {/* Non-tab page first: it is the visible one, so document-order queries (first h1, ...) find it. */}
        {own === null ? (
          <Suspense fallback={<PageFallback />}>
            <Outlet />
          </Suspense>
        ) : null}
        <TabPager active={own} entries={entries} surfaceRef={mainRef} swipe={swipeTabs} />
      </main>
      <div className="shell__overlay">
        <MiniPlayer />
      </div>
      <GlassTabBar className="shell__tabbar">
        {TABS.map(({ to, label, Icon }) => (
          <Link
            key={to}
            // Another tab: back to where it was left (Music sub-tab, search term). The current tab: its root, as before.
            to={own === to ? to : tabDestination(entries, to)}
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
