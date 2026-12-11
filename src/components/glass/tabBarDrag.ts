// OWNER: glass design system agent. Bridge between the swipe pager (components/TabPager.tsx) and the tab bar bubble
// (GlassTabBar.tsx): while a page is dragged the bubble sits between two tabs at the drag progress; on release it springs
// to the tab the page settles on. Indices are positions of `.nav-item` children in the bar (= TABS order).
// Only one tab bar exists, so a module-level store is enough.

export interface TabBarDrag {
  from: number;
  to: number;
  /** 0 = on `from`, 1 = on `to`. */
  t: number;
  /** false while the finger drives it (no transition); true for the release (bubble spring transition). */
  settle: boolean;
}

let state: TabBarDrag | null = null;
const subs = new Set<() => void>();

export function setTabBarDrag(next: TabBarDrag | null): void {
  state = next;
  subs.forEach((fn) => fn());
}

export function getTabBarDrag(): TabBarDrag | null {
  return state;
}

export function subscribeTabBarDrag(fn: () => void): () => void {
  subs.add(fn);
  return () => subs.delete(fn);
}
