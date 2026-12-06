// OWNER: foundation (core). App chrome: floating glass tab bar + routed outlet + overlay slot.
// The glass agent may restyle Shell.css; the music agent renders into the overlay via <MiniPlayer/>.
import { Suspense } from 'react';
import { NavLink, Outlet } from 'react-router-dom';
import { GlassTabBar } from '@/components/glass';
import { HomeIcon, SearchIcon, MusicIcon, DownloadIcon } from '@/components/icons';
import { MiniPlayer } from '@/music/MiniPlayer';
import { cx } from '@/lib/cx';
import './Shell.css';

export const TABS = [
  { to: '/', label: 'Home', Icon: HomeIcon, end: true },
  { to: '/search', label: 'Search', Icon: SearchIcon, end: false },
  { to: '/music', label: 'Music', Icon: MusicIcon, end: false },
  { to: '/downloads', label: 'Downloads', Icon: DownloadIcon, end: false },
] as const;

export function Shell() {
  return (
    <div className="shell">
      <main className="shell__main">
        <Suspense fallback={<PageFallback />}>
          <Outlet />
        </Suspense>
      </main>
      <div className="shell__overlay">
        <MiniPlayer />
      </div>
      <GlassTabBar className="shell__tabbar">
        {TABS.map(({ to, label, Icon, end }) => (
          <NavLink key={to} to={to} end={end} className={({ isActive }) => cx('glass-tab', isActive && 'active')}>
            <Icon className="glass-tab__icon" width={22} height={22} />
            <span className="glass-tab__label">{label}</span>
          </NavLink>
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
