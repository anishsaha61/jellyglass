// OWNER: foundation (core). In-memory gesture log + live pager state for Settings > Diagnostics ("Gestures").
// Nothing here is persisted: it exists so a swipe that misbehaves on a phone can be explained from Copy report
// (which surface saw it, how the direction lock decided, distance, velocity and what happened).

export interface GestureRecord {
  /** performance.now() at pointerdown. */
  at: number;
  /** Which recogniser handled it: 'pager' (main tabs), 'section' (in-page sections), 'scrub' (segmented thumb). */
  surface: string;
  /** Start point in CSS px. */
  x: number;
  y: number;
  /** Direction lock: 'x' (horizontal, recognised), 'y' (vertical: left to the browser), 'none' (never moved past the slop). */
  lock: 'x' | 'y' | 'none';
  /** Final horizontal / vertical travel (px) and release velocity (px/ms, + = right). */
  dx: number;
  dy: number;
  vx: number;
  /** What happened: commit, snap-back, rubber-band, cancelled (browser took it), ignored:<reason>. */
  outcome: string;
  /** For the pager: tab paths. */
  from?: string;
  to?: string;
}

export interface PagerState {
  /** Swipe pager enabled by the user setting. */
  enabled: boolean;
  /** Current main tab ('/', '/search', ...) or null on a page that belongs to no tab. */
  tab: string | null;
  /** Tab screens kept mounted (keep-alive), in tab order. */
  mounted: string[];
  phase: 'idle' | 'drag' | 'settle';
}

const MAX = 20;
const log: GestureRecord[] = [];
let pager: PagerState = { enabled: true, tab: null, mounted: [], phase: 'idle' };
let version = 0;
const subs = new Set<() => void>();
let notifyQueued = false;

function notify(): void {
  version++;
  if (notifyQueued) return;
  notifyQueued = true;
  // Batch: a drag can update phase several times per frame.
  queueMicrotask(() => {
    notifyQueued = false;
    subs.forEach((fn) => fn());
  });
}

export function recordGesture(r: GestureRecord): void {
  log.push(r);
  if (log.length > MAX) log.splice(0, log.length - MAX);
  notify();
}

export function setPagerState(patch: Partial<PagerState>): void {
  const next = { ...pager, ...patch };
  if (
    next.enabled === pager.enabled &&
    next.tab === pager.tab &&
    next.phase === pager.phase &&
    next.mounted.join() === pager.mounted.join()
  ) {
    return;
  }
  pager = next;
  notify();
}

export function getPagerState(): PagerState {
  return pager;
}

export function gestureLog(): readonly GestureRecord[] {
  return log;
}

export function subscribeGestures(fn: () => void): () => void {
  subs.add(fn);
  return () => subs.delete(fn);
}

/** useSyncExternalStore snapshot (changes whenever the log or the pager state changes). */
export function gestureVersion(): number {
  return version;
}

const r1 = (n: number) => (Math.round(n * 10) / 10).toString();
const r2 = (n: number) => (Math.round(n * 100) / 100).toFixed(2);

export function describeGesture(g: GestureRecord): string {
  const route = g.from ? ` ${g.from}${g.to ? ` -> ${g.to}` : ''}` : '';
  return `${g.surface}: lock ${g.lock}, dx ${r1(g.dx)} dy ${r1(g.dy)} px, v ${r2(g.vx)} px/ms, ${g.outcome}${route} (start ${Math.round(g.x)},${Math.round(g.y)})`;
}

/** Lines for Diagnostics > Copy report. */
export function gestureLines(): string[] {
  const p = pager;
  const lines = [
    `swipe between tabs: ${p.enabled ? 'on' : 'off'}`,
    `current tab: ${p.tab ?? 'none (page outside the tabs)'}`,
    `mounted tab screens: ${p.mounted.length ? p.mounted.join(', ') : 'none'}`,
    `pager phase: ${p.phase}`,
  ];
  if (!log.length) return [...lines, 'no gestures recorded in this session'];
  const now = performance.now();
  return [
    ...lines,
    `last ${Math.min(log.length, 10)} gestures (newest first):`,
    ...log
      .slice(-10)
      .reverse()
      .map((g) => `  ${Math.round((now - g.at) / 1000)}s ago  ${describeGesture(g)}`),
  ];
}
