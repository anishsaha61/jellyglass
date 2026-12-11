// OWNER: foundation (core). Visibility of kept-alive tab screens (components/TabPager.tsx).
import { createContext, useContext } from 'react';

/**
 * Is the screen this component lives in the one on screen? False for tab screens kept alive in the background (and
 * for the neighbour peeking in during a swipe). True everywhere outside the pager. Use it to pause timers, autoplay,
 * polling and global side effects (ambient wallpaper) of hidden tabs.
 */
export const TabActiveContext = createContext(true);

export function useTabActive(): boolean {
  return useContext(TabActiveContext);
}
