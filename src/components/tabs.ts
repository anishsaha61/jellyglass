// OWNER: foundation (core). The main tabs (tab bar + swipe pager), in bar order, and the screen each one shows.
// The tab screens are rendered by components/TabPager.tsx (kept alive), not by the route table's <Outlet/>.
// Whether a screen is the visible one: ./tabActivity.ts (separate module: pages import it, this module imports pages).
import { lazy, type ComponentType, type LazyExoticComponent } from 'react';
import { HomeIcon, SearchIcon, MusicIcon, DownloadIcon } from '@/components/icons';
import Home from '@/pages/Home';

const loadSearch = () => import('@/pages/Search');
const loadMusic = () => import('@/music/MusicPage');
const loadDownloads = () => import('@/offline/DownloadsPage');

export const TABS = [
  { to: '/', label: 'Home', Icon: HomeIcon, end: true },
  { to: '/search', label: 'Search', Icon: SearchIcon, end: false },
  { to: '/music', label: 'Music', Icon: MusicIcon, end: false },
  { to: '/downloads', label: 'Downloads', Icon: DownloadIcon, end: false },
] as const;

export type TabPath = (typeof TABS)[number]['to'];

export interface TabScreen {
  Component: ComponentType | LazyExoticComponent<ComponentType>;
  /** Fetch the screen's code ahead of time (idle prefetch of swipe neighbours). */
  preload: () => Promise<unknown>;
}

export const TAB_SCREENS: Record<TabPath, TabScreen> = {
  '/': { Component: Home, preload: () => Promise.resolve() },
  '/search': { Component: lazy(loadSearch), preload: loadSearch },
  '/music': { Component: lazy(loadMusic), preload: loadMusic },
  '/downloads': { Component: lazy(loadDownloads), preload: loadDownloads },
};

export function tabIndex(tab: TabPath): number {
  return TABS.findIndex((t) => t.to === tab);
}

/** Which tab owns this path? Null for pages that live under no tab (item, collection, library, settings, ...). */
export function tabForPath(pathname: string): TabPath | null {
  for (const t of TABS) {
    if (t.end ? pathname === t.to : pathname === t.to || pathname.startsWith(`${t.to}/`)) return t.to;
  }
  return null;
}

/** Route element for the tab paths in App.tsx: the Shell's TabPager renders the real screens. */
export function TabRoute(): null {
  return null;
}
