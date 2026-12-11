// OWNER: foundation (core). Swipe pager for the main tabs (Home | Search | Music | Downloads), WhatsApp style:
// the page follows the finger, the neighbouring tab peeks in from the side, the tab bar bubble follows the progress,
// and a release past 35% of the width or a flick (> 0.5 px/ms) completes the slide; otherwise it springs back.
//
// Rendering model (ARCHITECTURE.md > "Swipe navigation"):
//  - Keep-alive: every tab screen that has been shown stays mounted (at most the 4 tabs). Each pane is in one mode:
//      flow   - the current tab, in normal document flow: the window scrolls it, exactly as before the pager;
//      peek   - the neighbour during a drag: position:fixed over the viewport, its content shifted by its saved scroll
//               offset so it appears where the user left it;
//      hidden - position:fixed + content-visibility:hidden + inert: no layout, paint or hit testing, state preserved.
//    Pages outside the tabs (item, library, settings, ...) render through the Shell's <Outlet/>; meanwhile every pane is
//    hidden, so "Home -> movie -> Back" returns to the live Home at its scroll position.
//  - Each pane gets frozen router contexts (location + route match of the last time it was the current route), so a
//    hidden screen never sees another tab's URL (useSearchParams in Search/Music would otherwise rewrite it) and does not
//    re-render on every navigation.
//  - Window scroll position is saved per tab (scroll listener, only while that tab is current) and restored when it
//    becomes the flow pane again.
//  - Hidden / peeking screens get TabActiveContext = false (components/tabActivity.ts): Home's hero autoplay, the
//    Requests chip polling and the ambient wallpaper pause there.
//  - A drag only writes `transform: translate3d()` on two panes (compositor work, no layout); the release animates with a
//    CSS transition so the settle keeps running even if React is busy rendering the newly active tab.
//  - Navigation: a committed swipe does exactly what tapping that tab does (history push to the tab's last location);
//    a snap-back changes nothing. Browser back/forward, deep links and reloads go through the router as before.
import {
  memo,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import {
  UNSAFE_LocationContext,
  UNSAFE_RouteContext,
  useLocation,
  useNavigate,
  useNavigationType,
  type Location,
} from 'react-router-dom';
import { Skeleton, SkeletonRow } from '@/components/media/Skeleton';
import { setTabBarDrag } from '@/components/glass/tabBarDrag';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { attachHorizontalSwipe, rubberBand, swipeBlockedReason, type SwipeHandle } from '@/lib/gestures/horizontalSwipe';
import { setPagerState } from '@/lib/gestures/diag';
import { TAB_SCREENS, TABS, tabIndex, tabForPath, type TabPath } from './tabs';
import { TabActiveContext } from './tabActivity';
import './TabPager.css';

type LocationCtx = React.ContextType<typeof UNSAFE_LocationContext>;
type RouteCtx = React.ContextType<typeof UNSAFE_RouteContext>;

export interface TabEntry {
  location: Location;
  loc: LocationCtx;
  route: RouteCtx;
}

/** Commit when released past this share of the width ... */
const COMMIT_DISTANCE = 0.35;
/** ... or flicked faster than this (px/ms) in the drag direction (and moved at least FLICK_MIN_PX). */
const COMMIT_VELOCITY = 0.5;
const FLICK_MIN_PX = 12;

/**
 * Shell hook: the router contexts each tab screen renders with, frozen at the last time that tab was the current route.
 * The Map is mutated in place (one per Shell); an entry object only changes when that tab's location changes.
 */
export function useTabEntries(current: TabPath | null): Map<TabPath, TabEntry> {
  const location = useLocation();
  const navigationType = useNavigationType();
  const route = useContext(UNSAFE_RouteContext);
  const ref = useRef<Map<TabPath, TabEntry> | null>(null);
  if (!ref.current) ref.current = new Map();
  if (current) {
    const prev = ref.current.get(current);
    if (!prev || prev.location !== location) {
      ref.current.set(current, { location, loc: { location, navigationType }, route: { ...route, outlet: null } });
    }
  }
  return ref.current;
}

/** Where tapping / swiping to `tab` goes: its last location (keeps Music's sub-tab, the search term, ...). */
export function tabDestination(entries: Map<TabPath, TabEntry>, tab: TabPath): { pathname: string; search: string; hash: string } {
  const l = entries.get(tab)?.location;
  return l ? { pathname: l.pathname, search: l.search, hash: l.hash } : { pathname: tab, search: '', hash: '' };
}

type Mode = 'flow' | 'peek' | 'hidden';

function TabSkeleton() {
  return (
    <div className="jg-page tab-skeleton" role="status" aria-label="Loading">
      <Skeleton className="tab-skeleton__title" />
      <SkeletonRow count={4} />
      <SkeletonRow count={4} />
    </div>
  );
}

interface PaneProps {
  tab: TabPath;
  mode: Mode;
  active: boolean;
  entry: TabEntry;
  bind: (tab: TabPath, el: HTMLDivElement | null, mode: Mode) => void;
}

const TabPane = memo(function TabPane({ tab, mode, active, entry, bind }: PaneProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    bind(tab, ref.current, mode);
  }, [tab, mode, bind]);
  useLayoutEffect(() => () => bind(tab, null, 'hidden'), [tab, bind]);
  const { Component } = TAB_SCREENS[tab];
  return (
    <div ref={ref} className="tab-pane" data-tab={tab} data-mode={mode} aria-hidden={mode === 'flow' ? undefined : true}>
      <div className="tab-pane__inner">
        <UNSAFE_LocationContext.Provider value={entry.loc}>
          <UNSAFE_RouteContext.Provider value={entry.route}>
            <TabActiveContext.Provider value={active}>
              <Suspense fallback={<TabSkeleton />}>
                <Component />
              </Suspense>
            </TabActiveContext.Provider>
          </UNSAFE_RouteContext.Provider>
        </UNSAFE_LocationContext.Provider>
      </div>
    </div>
  );
});

interface Drag {
  from: TabPath;
  /** Neighbour in the current drag direction, null at the first/last tab (rubber band). */
  target: TabPath | null;
  dx: number;
  width: number;
}

export interface TabPagerProps {
  /** Current route's tab, null on pages outside the tabs. */
  active: TabPath | null;
  entries: Map<TabPath, TabEntry>;
  /** Element that receives the swipe (the Shell's <main>). */
  surfaceRef: RefObject<HTMLElement | null>;
  /** User setting "Swipe between tabs". */
  swipe: boolean;
}

export function TabPager({ active, entries, surfaceRef, swipe }: TabPagerProps) {
  const navigate = useNavigate();
  const reduced = useReducedMotion();
  const [dragFrom, setDragFrom] = useState<TabPath | null>(null);
  const [peek, setPeek] = useState<TabPath | null>(null);
  const flow = dragFrom ?? active;

  // Keep-alive set: grows as tabs are shown (or peeked); never shrinks while the Shell lives.
  const mountedRef = useRef<Set<TabPath>>(new Set());
  if (active) mountedRef.current.add(active);
  if (peek) mountedRef.current.add(peek);

  // Synthetic contexts for a neighbour that has never been the current route (mounted by a peek).
  const synthetic = useRef(new Map<TabPath, TabEntry>());
  const fallbackRoute = useContext(UNSAFE_RouteContext);
  const entryFor = (tab: TabPath): TabEntry => {
    const e = entries.get(tab);
    if (e) return e;
    let s = synthetic.current.get(tab);
    if (!s) {
      const location: Location = { pathname: tab, search: '', hash: '', state: null, key: `peek-${tab}` };
      s = { location, loc: { location, navigationType: 'PUSH' as LocationCtx['navigationType'] }, route: { ...fallbackRoute, outlet: null } };
      synthetic.current.set(tab, s);
    }
    return s;
  };

  // ------------------------------------------------------------------ refs the (non-React) gesture code reads
  const els = useRef(new Map<TabPath, HTMLDivElement>());
  const scrolls = useRef(new Map<TabPath, number>());
  const drag = useRef<Drag | null>(null);
  const phase = useRef<'idle' | 'drag' | 'settle'>('idle');
  const activeRef = useRef(active);
  activeRef.current = active;
  const flowRef = useRef(flow);
  const reducedRef = useRef(reduced);
  reducedRef.current = reduced;
  const swipeRef = useRef(swipe);
  swipeRef.current = swipe;
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const fadeNext = useRef(false);
  const handle = useRef<SwipeHandle | null>(null);

  const setPhase = (p: 'idle' | 'drag' | 'settle') => {
    phase.current = p;
    setPagerState({ phase: p });
  };

  /** Write the current drag offset to the panes and the tab bar bubble (one frame). */
  const paint = useCallback(() => {
    const d = drag.current;
    if (!d) return;
    const offset = d.target ? d.dx : rubberBand(d.dx, d.width);
    const flowEl = els.current.get(d.from);
    if (flowEl) flowEl.style.transform = `translate3d(${offset}px,0,0)`;
    if (d.target) {
      const peekEl = els.current.get(d.target);
      if (peekEl) peekEl.style.transform = `translate3d(${offset + (offset < 0 ? d.width : -d.width)}px,0,0)`;
      setTabBarDrag({ from: tabIndex(d.from), to: tabIndex(d.target), t: Math.min(1, Math.abs(offset) / d.width), settle: false });
    }
  }, []);

  /** TabPane mode changes land here (layout effect: before paint). */
  const bind = useCallback(
    (tab: TabPath, el: HTMLDivElement | null, mode: Mode) => {
      if (!el) {
        els.current.delete(tab);
        return;
      }
      els.current.set(tab, el);
      el.inert = mode !== 'flow';
      if (mode === 'peek') {
        el.style.setProperty('--pane-scroll', `${scrolls.current.get(tab) ?? 0}px`);
        el.style.willChange = 'transform';
        el.style.transition = 'none';
        // Place it off-screen on its side right away (the first frame must not show it over the current page).
        const d = drag.current;
        if (d && d.target === tab) paint();
        else el.style.transform = `translate3d(${(tabIndex(tab) > tabIndex(flowRef.current ?? tab) ? 1 : -1) * window.innerWidth}px,0,0)`;
      } else {
        el.style.removeProperty('--pane-scroll');
        el.style.removeProperty('transform');
        el.style.removeProperty('transition');
        el.style.removeProperty('will-change');
      }
    },
    [paint],
  );

  // ------------------------------------------------------------------ flow pane change: restore that tab's scroll
  const prevFlow = useRef<TabPath | null | undefined>(undefined);
  useLayoutEffect(() => {
    flowRef.current = flow;
    const prev = prevFlow.current;
    prevFlow.current = flow;
    if (!flow || prev === flow) return;
    if (fadeNext.current) {
      fadeNext.current = false;
      const el = els.current.get(flow);
      if (el) {
        el.classList.remove('tab-pane--fade');
        void el.offsetWidth;
        el.classList.add('tab-pane--fade');
        el.addEventListener('animationend', () => el.classList.remove('tab-pane--fade'), { once: true });
      }
    }
    // First mount (deep link / reload): leave the browser's own scroll restoration alone.
    if (prev === undefined) return;
    window.scrollTo({ top: scrolls.current.get(flow) ?? 0, left: 0, behavior: 'instant' as ScrollBehavior });
  }, [flow]);

  // Save the window scroll for the tab on screen. Only while that tab is both the URL's tab and the flow pane, so a
  // popstate (URL already changed, pane not yet swapped) or the browser's own restoration never pollutes another tab.
  useEffect(() => {
    const onScroll = () => {
      const f = flowRef.current;
      if (!f || phase.current !== 'idle' || tabForPath(window.location.pathname) !== f) return;
      scrolls.current.set(f, window.scrollY);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  // ------------------------------------------------------------------ diagnostics + idle prefetch of neighbours
  const mountedList = TABS.map((t) => t.to).filter((t) => mountedRef.current.has(t));
  useEffect(() => {
    setPagerState({ enabled: swipe, tab: active, mounted: mountedList });
  });
  useEffect(() => {
    if (!active || !swipe) return;
    const i = tabIndex(active);
    const run = () => [TABS[i - 1], TABS[i + 1]].forEach((t) => t && void TAB_SCREENS[t.to].preload().catch(() => undefined));
    const ric = (window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
    if (ric) {
      const id = ric(run, { timeout: 4000 });
      return () => window.cancelIdleCallback?.(id);
    }
    const id = window.setTimeout(run, 1500);
    return () => window.clearTimeout(id);
  }, [active, swipe]);

  // ------------------------------------------------------------------ the gesture
  const onTab = active !== null;
  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface || !onTab || !swipe) return;

    const finishSettle = () => {
      // A pane that keeps its mode (the current tab after a snap-back / rubber band) gets no bind() call: clean it here.
      // After a commit both panes change mode and bind() clears them in the same React commit as the swap (no flash).
      const d = drag.current;
      if (d && flowRef.current === activeRef.current) {
        const el = els.current.get(d.from);
        if (el) ['transform', 'transition', 'will-change'].forEach((p) => el.style.removeProperty(p));
      }
      setPhase('idle');
      drag.current = null;
      setTabBarDrag(null);
      setDragFrom(null);
      setPeek(null);
    };

    const h = attachHorizontalSwipe(surface, {
      surface: 'pager',
      canStart: () => {
        if (!activeRef.current) return 'not on a tab screen';
        if (phase.current !== 'idle') return 'previous swipe still settling';
        const blocked = swipeBlockedReason();
        if (blocked) return blocked;
        if (window.getSelection()?.type === 'Range') return 'text selected';
        return true;
      },
      onLock: (dir) => {
        const from = activeRef.current;
        if (!from) return 'not on a tab screen';
        const next = TABS[tabIndex(from) - dir];
        const target = next ? next.to : null;
        drag.current = { from, target, dx: 0, width: window.innerWidth };
        setPhase('drag');
        if (!reducedRef.current) {
          const flowEl = els.current.get(from);
          if (flowEl) {
            flowEl.style.transition = 'none';
            flowEl.style.willChange = 'transform';
          }
          setDragFrom(from);
          setPeek(target);
        }
        return true;
      },
      onMove: (dx) => {
        const d = drag.current;
        if (!d) return;
        d.dx = dx;
        // Direction reversed past the start point: the other neighbour peeks in instead.
        const dir = dx > 0 ? 1 : dx < 0 ? -1 : 0;
        if (dir) {
          const next = TABS[tabIndex(d.from) - dir];
          const target = next ? next.to : null;
          if (target !== d.target) {
            const old = d.target ? els.current.get(d.target) : null;
            if (old) old.style.transform = `translate3d(${-dir * 2 * d.width}px,0,0)`;
            d.target = target;
            if (!reducedRef.current) setPeek(target);
            if (!target) setTabBarDrag(null);
          }
        }
        if (!reducedRef.current) paint();
      },
      onEnd: ({ dx, vx, cancelled }) => {
        const d = drag.current;
        if (!d) return { outcome: 'no drag' };
        d.dx = dx;
        const width = d.width;
        const target = d.target;
        let commit = false;
        if (!cancelled && target) {
          const sameWay = Math.sign(vx) === Math.sign(dx);
          commit = Math.abs(dx) > width * COMMIT_DISTANCE || (sameWay && Math.abs(vx) > COMMIT_VELOCITY && Math.abs(dx) > FLICK_MIN_PX);
          // A clear flick back toward the start cancels even a long drag.
          if (commit && !sameWay && Math.abs(vx) > 0.3) commit = false;
        }
        const outcome = commit
          ? Math.abs(dx) > width * COMMIT_DISTANCE
            ? 'commit (distance)'
            : 'commit (flick)'
          : cancelled
            ? 'cancelled: browser took the gesture'
            : target
              ? 'snap back'
              : 'rubber band (first/last tab)';
        const result = { outcome, from: d.from, to: commit && target ? target : undefined };

        if (commit && target) navigateRef.current(tabDestination(entriesRef.current, target));

        if (reducedRef.current) {
          // Reduced motion: no page movement; a committed swipe switches instantly with a short cross-fade.
          if (commit) fadeNext.current = true;
          finishSettle();
          return result;
        }

        const offset = target ? dx : rubberBand(dx, width);
        const end = commit ? (dx < 0 ? -width : width) : 0;
        const remaining = Math.abs(end - offset);
        const speed = Math.abs(vx);
        let duration = Math.min(380, Math.max(200, 150 + remaining * 0.5));
        if (commit && speed > COMMIT_VELOCITY) duration = Math.max(170, Math.min(duration, (remaining / speed) * 2));
        // Start the curve at the finger's speed (critically damped feel, no overshoot for whole pages).
        const slope = remaining > 0 ? (speed * duration) / remaining : 1;
        const y1 = Math.min(1, Math.max(0.3, 0.25 * slope));
        const transition = `transform ${Math.round(duration)}ms cubic-bezier(0.25, ${y1.toFixed(2)}, 0.25, 1)`;

        const flowEl = els.current.get(d.from);
        const peekEl = target ? els.current.get(target) : null;
        if (flowEl) {
          flowEl.style.transition = transition;
          flowEl.style.transform = `translate3d(${end}px,0,0)`;
        }
        if (peekEl) {
          peekEl.style.transition = transition;
          peekEl.style.transform = `translate3d(${end + (offset < 0 ? width : -width)}px,0,0)`;
        }
        if (target) setTabBarDrag({ from: tabIndex(d.from), to: tabIndex(target), t: commit ? 1 : 0, settle: true });
        else setTabBarDrag(null);
        setPhase('settle');

        let done = false;
        const complete = () => {
          if (done) return;
          done = true;
          window.clearTimeout(timer);
          flowEl?.removeEventListener('transitionend', onEnd);
          finishSettle();
        };
        const onEnd = (e: TransitionEvent) => {
          if (e.target === flowEl && e.propertyName === 'transform') complete();
        };
        flowEl?.addEventListener('transitionend', onEnd);
        const timer = window.setTimeout(complete, duration + 80);
        if (!flowEl || remaining < 0.5) complete();
        return result;
      },
    });
    handle.current = h;
    return () => {
      h.detach();
      handle.current = null;
      if (phase.current === 'drag') {
        drag.current = null;
        setPhase('idle');
        setTabBarDrag(null);
        setDragFrom(null);
        setPeek(null);
      }
    };
  }, [surfaceRef, onTab, swipe, paint]);

  // The route changed under a running drag (system back, a link): drop the gesture.
  useEffect(() => {
    const d = drag.current;
    if (phase.current === 'drag' && d && d.from !== active) handle.current?.abort();
  }, [active]);

  return (
    <div className="tab-pager" data-flow={flow ?? 'none'}>
      {TABS.filter((t) => mountedRef.current.has(t.to)).map(({ to }) => (
        <TabPane
          key={to}
          tab={to}
          mode={to === flow ? 'flow' : to === peek ? 'peek' : 'hidden'}
          active={to === active}
          entry={entryFor(to)}
          bind={bind}
        />
      ))}
    </div>
  );
}
