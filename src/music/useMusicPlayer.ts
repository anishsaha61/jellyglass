// OWNER: music/offline agent. Global music player store backed by ONE module-level <audio> (see audioEngine.ts).
// Public surface (stable): queue, index, current, playing, position, duration, shuffle, repeat,
// play(items, startIndex), next, prev, toggle, seek, stop.
// Added: pause, resume, enqueue, playNext, removeAt, reorder, clear, setVolume, playAt, toggleShuffle, cycleRepeat,
// setShuffle, setRepeat, volume, buffering.
import { create } from 'zustand';
import { api } from '@/api/jellyfin';
import type { BaseItemDto } from '@/api/types';
import { ticksToSeconds, secondsToTicks } from '@/lib/time';
import { useAuth } from '@/store/auth';
import { getDownloadBlobUrl, isDownloadedSync } from '@/offline/downloads';
import { isOnline } from '@/offline/useOnlineStatus';
import {
  attachEngine,
  clearSource,
  getAudio,
  loadSource,
  pauseAudio,
  playAudio,
  preloadUrl,
  seekAudio,
  setAudioVolume,
} from './audioEngine';
import { bindMediaSession, setMediaMetadata, setPlaybackState, setPositionState } from './mediaSession';

export type RepeatMode = 'off' | 'all' | 'one';

export interface MusicPlayerState {
  queue: BaseItemDto[];
  /** Index into `queue` of the current track, or -1 when idle. */
  index: number;
  current: BaseItemDto | null;
  playing: boolean;
  /** True while the element is stalled waiting for data. */
  buffering: boolean;
  /** Seconds. */
  position: number;
  /** Seconds. */
  duration: number;
  /** 0..1 */
  volume: number;
  shuffle: boolean;
  repeat: RepeatMode;

  /** Replace the queue and start playing `items[startIndex]`. */
  play: (items: BaseItemDto[], startIndex?: number) => void;
  /** Jump to an existing queue position and play it. */
  playAt: (index: number) => void;
  next: () => void;
  prev: () => void;
  /** Play/pause toggle. */
  toggle: () => void;
  pause: () => void;
  resume: () => void;
  /** Seek to absolute position in seconds. */
  seek: (seconds: number) => void;
  stop: () => void;

  /** Append to the end of the queue (starts playback if the queue was empty). */
  enqueue: (items: BaseItemDto | BaseItemDto[]) => void;
  /** Insert right after the current track (starts playback if the queue was empty). */
  playNext: (items: BaseItemDto | BaseItemDto[]) => void;
  removeAt: (index: number) => void;
  /** Move a queue entry; the current track keeps playing. */
  reorder: (from: number, to: number) => void;
  /** Remove everything except the current track. */
  clear: () => void;
  setVolume: (volume: number) => void;
  setShuffle: (on: boolean) => void;
  toggleShuffle: () => void;
  setRepeat: (mode: RepeatMode) => void;
  cycleRepeat: () => void;
}

/* ------------------------------------------------------------------ module state (not reactive) */

const VOLUME_KEY = 'jellyglass.music.volume';

function loadVolume(): number {
  try {
    const v = Number(localStorage.getItem(VOLUME_KEY));
    return Number.isFinite(v) && localStorage.getItem(VOLUME_KEY) !== null ? Math.max(0, Math.min(1, v)) : 1;
  } catch {
    return 1;
  }
}

let loadToken = 0; // invalidates in-flight async loads
let transitioning = false; // true between setTrack() and the first 'playing' event
let sessionId = '';
let reportedItem: BaseItemDto | null = null; // item for which Playing/Start was sent
let lastProgressAt = 0;
let lastPositionStateAt = 0;
let errorStreak = 0;
let preloadedFor = -2;
let nextSession: { itemId: string; sessionId: string } | null = null;
let unshuffled: BaseItemDto[] | null = null; // original order while shuffle is on
let playingOffline = false;

function uuid(): string {
  try {
    if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID().replace(/-/g, '');
  } catch {
    /* insecure context */
  }
  return Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
}

function shuffled<T>(arr: readonly T[]): T[] {
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

function runtimeSeconds(item: BaseItemDto | null | undefined): number {
  return item?.RunTimeTicks ? ticksToSeconds(item.RunTimeTicks) : 0;
}

function asArray(items: BaseItemDto | BaseItemDto[]): BaseItemDto[] {
  // Clone so the same track can appear twice in the queue with distinct identities (needed for shuffle bookkeeping).
  return (Array.isArray(items) ? items : [items]).map((i) => ({ ...i }));
}

/** Fire-and-forget API call that must never throw (offline, logged out, server hiccup). */
function safe(fn: () => Promise<unknown>): void {
  try {
    if (!api.isAuthenticated || !isOnline()) return;
    void fn().catch(() => undefined);
  } catch {
    /* ignore */
  }
}

/* ------------------------------------------------------------------ Jellyfin reporting */

function mediaSourceId(item: BaseItemDto): string {
  return item.MediaSources?.[0]?.Id ?? item.Id;
}

function positionTicks(): number {
  return secondsToTicks(getAudio().currentTime || 0);
}

function reportStart(item: BaseItemDto): void {
  reportedItem = item;
  lastProgressAt = Date.now();
  safe(() =>
    api.reportPlaybackStart({
      ItemId: item.Id,
      MediaSourceId: mediaSourceId(item),
      PlaySessionId: sessionId,
      PositionTicks: positionTicks(),
      IsPaused: false,
      CanSeek: true,
      PlayMethod: 'DirectPlay',
      VolumeLevel: Math.round(getAudio().volume * 100),
    }),
  );
}

function reportProgress(eventName: 'TimeUpdate' | 'Pause' | 'Unpause'): void {
  const item = reportedItem;
  if (!item) return;
  lastProgressAt = Date.now();
  safe(() =>
    api.reportPlaybackProgress({
      ItemId: item.Id,
      MediaSourceId: mediaSourceId(item),
      PlaySessionId: sessionId,
      PositionTicks: positionTicks(),
      IsPaused: getAudio().paused,
      CanSeek: true,
      PlayMethod: 'DirectPlay',
      EventName: eventName,
      VolumeLevel: Math.round(getAudio().volume * 100),
    }),
  );
}

function reportStop(failed = false, ticks?: number): void {
  const item = reportedItem;
  if (!item) return;
  reportedItem = null;
  const pos = ticks ?? positionTicks();
  safe(() =>
    api.reportPlaybackStopped({
      ItemId: item.Id,
      MediaSourceId: mediaSourceId(item),
      PlaySessionId: sessionId,
      PositionTicks: pos,
      Failed: failed || undefined,
    }),
  );
}

/* ------------------------------------------------------------------ source resolution */

async function resolveSource(item: BaseItemDto, session: string): Promise<{ url: string; offline: boolean }> {
  const local = await getDownloadBlobUrl(item.Id);
  if (local) return { url: local, offline: true };
  if (!isOnline()) throw new Error('Offline and this track is not downloaded');
  return { url: api.audioUrl(item.Id, { playSessionId: session }), offline: false };
}

/* ------------------------------------------------------------------ queue navigation helpers */

/** Index that follows `index` in natural order, or -1 at the end (honours repeat all; ignores repeat one). */
function followingIndex(index: number, length: number, repeat: RepeatMode): number {
  if (length === 0) return -1;
  if (index + 1 < length) return index + 1;
  return repeat === 'all' ? 0 : -1;
}

function prepareNext(): void {
  const { queue, index, repeat } = useMusicPlayer.getState();
  const ni = repeat === 'one' ? -1 : followingIndex(index, queue.length, repeat);
  const item = ni >= 0 ? queue[ni] : undefined;
  if (!item || ni === index || isDownloadedSync(item.Id) || !isOnline() || !api.isAuthenticated) {
    nextSession = null;
    preloadUrl(null);
    return;
  }
  nextSession = { itemId: item.Id, sessionId: uuid() };
  preloadUrl(api.audioUrl(item.Id, { playSessionId: nextSession.sessionId }));
}

/** Queue changed: forget any warmed next track so it is recomputed near the end of the current one. */
function invalidatePreload(): void {
  preloadedFor = -2;
  nextSession = null;
  preloadUrl(null);
}

function setTrack(index: number, autoplay: boolean): void {
  const item = useMusicPlayer.getState().queue[index];
  if (!item) return;
  reportStop();
  const token = ++loadToken;
  transitioning = true;
  preloadedFor = -2;
  useMusicPlayer.setState({
    index,
    current: item,
    position: 0,
    duration: runtimeSeconds(item),
    playing: autoplay,
    buffering: autoplay,
  });
  void loadTrack(item, autoplay, token);
}

async function loadTrack(item: BaseItemDto, autoplay: boolean, token: number): Promise<void> {
  sessionId = nextSession?.itemId === item.Id ? nextSession.sessionId : uuid();
  nextSession = null;
  void setMediaMetadata(item);
  let src: { url: string; offline: boolean };
  try {
    src = await resolveSource(item, sessionId);
  } catch (err) {
    if (token === loadToken) handleTrackError(err instanceof Error ? err.message : 'Could not resolve source');
    return;
  }
  if (token !== loadToken) return;
  playingOffline = src.offline;
  loadSource(src.url);
  if (!autoplay) {
    transitioning = false;
    return;
  }
  try {
    await playAudio();
  } catch (err) {
    if (token !== loadToken) return;
    if (err instanceof DOMException && err.name === 'AbortError') return; // superseded by a newer load
    // Autoplay blocked (NotAllowedError) or decode failure: stay paused; the error event handles real failures.
    transitioning = false;
    useMusicPlayer.setState({ playing: false, buffering: false });
  }
}

/** Natural end of the queue: stay on the last track, paused at 0. */
function finishQueue(): void {
  reportStop();
  transitioning = false;
  pauseAudio();
  try {
    seekAudio(0);
  } catch {
    /* no media */
  }
  useMusicPlayer.setState({ playing: false, buffering: false, position: 0 });
  setPlaybackState('paused');
}

function advance(): void {
  const { queue, index, repeat } = useMusicPlayer.getState();
  const ni = followingIndex(index, queue.length, repeat);
  if (ni < 0) finishQueue();
  else setTrack(ni, true);
}

function handleTrackError(message: string): void {
  const s = useMusicPlayer.getState();
  if (!s.current) return;
  console.warn('[music] playback error, skipping:', message);
  reportStop(true);
  errorStreak++;
  const ni = followingIndex(s.index, s.queue.length, s.repeat === 'one' ? 'off' : s.repeat);
  if (ni < 0 || errorStreak > Math.min(s.queue.length, 5)) {
    transitioning = false;
    useMusicPlayer.setState({ playing: false, buffering: false });
    setPlaybackState('paused');
    return;
  }
  setTrack(ni, true);
}

/* ------------------------------------------------------------------ the store */

export const useMusicPlayer = create<MusicPlayerState>()((set, get) => ({
  queue: [],
  index: -1,
  current: null,
  playing: false,
  buffering: false,
  position: 0,
  duration: 0,
  volume: loadVolume(),
  shuffle: false,
  repeat: 'off',

  play(items, startIndex = 0) {
    if (!items.length) return get().stop();
    const start = Math.min(Math.max(0, startIndex), items.length - 1);
    errorStreak = 0;
    invalidatePreload();
    if (get().shuffle) {
      const first = items[start]!;
      unshuffled = [...items];
      set({ queue: [first, ...shuffled(items.filter((_, i) => i !== start))] });
      setTrack(0, true);
    } else {
      unshuffled = null;
      set({ queue: [...items] });
      setTrack(start, true);
    }
  },

  playAt(index) {
    if (index < 0 || index >= get().queue.length) return;
    errorStreak = 0;
    setTrack(index, true);
  },

  next() {
    const { queue, index, repeat } = get();
    if (!queue.length) return;
    const ni = followingIndex(index, queue.length, repeat);
    if (ni < 0) return finishQueue();
    errorStreak = 0;
    setTrack(ni, true);
  },

  prev() {
    const { queue, index, repeat, position } = get();
    if (!queue.length) return;
    if (position > 3 || (index <= 0 && repeat !== 'all')) return get().seek(0);
    errorStreak = 0;
    setTrack(index > 0 ? index - 1 : queue.length - 1, true);
  },

  toggle() {
    if (!get().current) return;
    if (get().playing) get().pause();
    else get().resume();
  },

  pause() {
    if (!get().current) return;
    pauseAudio();
    set({ playing: false });
  },

  resume() {
    const { current, index } = get();
    if (!current) return;
    errorStreak = 0;
    const el = getAudio();
    if (!el.getAttribute('src')) return setTrack(index, true);
    set({ playing: true });
    void playAudio().catch((err: unknown) => {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      set({ playing: false });
    });
  },

  seek(seconds) {
    const { current, duration } = get();
    if (!current) return;
    const target = Math.max(0, duration > 0 ? Math.min(seconds, duration) : seconds);
    if (getAudio().getAttribute('src')) seekAudio(target);
    set({ position: target });
    reportProgress('TimeUpdate');
    setPositionState(target, duration);
  },

  stop() {
    reportStop();
    loadToken++;
    transitioning = false;
    errorStreak = 0;
    unshuffled = null;
    invalidatePreload();
    clearSource();
    set({ queue: [], index: -1, current: null, playing: false, buffering: false, position: 0, duration: 0 });
    void setMediaMetadata(null);
    setPlaybackState('none');
  },

  enqueue(items) {
    const added = asArray(items);
    if (!added.length) return;
    if (!get().queue.length) return get().play(added, 0);
    if (unshuffled) unshuffled = [...unshuffled, ...added];
    set((s) => ({ queue: [...s.queue, ...added] }));
    invalidatePreload();
  },

  playNext(items) {
    const added = asArray(items);
    if (!added.length) return;
    const { queue, index, current } = get();
    if (!queue.length) return get().play(added, 0);
    const q = [...queue];
    q.splice(index + 1, 0, ...added);
    if (unshuffled) {
      const u = [...unshuffled];
      const at = current ? u.indexOf(current) : -1;
      u.splice(at >= 0 ? at + 1 : u.length, 0, ...added);
      unshuffled = u;
    }
    set({ queue: q });
    invalidatePreload();
  },

  removeAt(i) {
    const { queue, index, playing } = get();
    const removed = queue[i];
    if (!removed) return;
    if (queue.length === 1) return get().stop();
    const q = queue.filter((_, k) => k !== i);
    if (unshuffled) unshuffled = unshuffled.filter((t) => t !== removed);
    if (i < index) {
      set({ queue: q, index: index - 1 });
    } else if (i > index) {
      set({ queue: q });
    } else {
      // Removed the playing track: continue with whatever slid into its slot (or wrap / stop at the end).
      set({ queue: q });
      const target = i < q.length ? i : get().repeat === 'all' ? 0 : -1;
      if (target >= 0) setTrack(target, playing);
      else {
        reportStop();
        loadToken++;
        clearSource();
        set({ index: q.length - 1, current: q[q.length - 1] ?? null, playing: false, position: 0, buffering: false });
      }
    }
    invalidatePreload();
  },

  reorder(from, to) {
    const { queue, index } = get();
    if (from === to || from < 0 || to < 0 || from >= queue.length || to >= queue.length) return;
    const q = [...queue];
    const [moved] = q.splice(from, 1);
    if (!moved) return;
    q.splice(to, 0, moved);
    let ni = index;
    if (from === index) ni = to;
    else if (from < index && to >= index) ni = index - 1;
    else if (from > index && to <= index) ni = index + 1;
    set({ queue: q, index: ni });
    invalidatePreload();
  },

  clear() {
    const { current } = get();
    if (!current) return;
    unshuffled = unshuffled ? [current] : null;
    set({ queue: [current], index: 0 });
    invalidatePreload();
  },

  setVolume(volume) {
    const v = Math.max(0, Math.min(1, volume));
    setAudioVolume(v);
    try {
      localStorage.setItem(VOLUME_KEY, String(v));
    } catch {
      /* private mode */
    }
    set({ volume: v });
  },

  setShuffle(on) {
    const { shuffle, queue, current } = get();
    if (on === shuffle) return;
    if (on) {
      unshuffled = [...queue];
      const rest = shuffled(queue.filter((t) => t !== current));
      set({ shuffle: true, queue: current ? [current, ...rest] : rest, index: current ? 0 : -1 });
    } else {
      const original = unshuffled ?? queue;
      // Keep entries added while shuffled (they were appended to `unshuffled` too) and drop removed ones.
      const alive = new Set(queue);
      const restored = original.filter((t) => alive.has(t));
      for (const t of queue) if (!restored.includes(t)) restored.push(t);
      unshuffled = null;
      set({ shuffle: false, queue: restored, index: current ? restored.indexOf(current) : -1 });
    }
    invalidatePreload();
  },

  toggleShuffle() {
    get().setShuffle(!get().shuffle);
  },

  setRepeat(mode) {
    set({ repeat: mode });
    invalidatePreload();
  },

  cycleRepeat() {
    const order: RepeatMode[] = ['off', 'all', 'one'];
    get().setRepeat(order[(order.indexOf(get().repeat) + 1) % order.length]!);
  },
}));

/* ------------------------------------------------------------------ engine wiring (runs once) */

if (typeof window !== 'undefined') {
  setAudioVolume(useMusicPlayer.getState().volume);

  attachEngine({
    onTime(position, duration) {
      const s = useMusicPlayer.getState();
      if (!s.current || transitioning) return;
      const d = Number.isFinite(duration) && duration > 0 ? duration : runtimeSeconds(s.current);
      if (Math.abs(position - s.position) >= 0.2 || d !== s.duration) useMusicPlayer.setState({ position, duration: d });
      const now = Date.now();
      if (!getAudio().paused) {
        if (now - lastProgressAt > 10_000) reportProgress('TimeUpdate');
        if (now - lastPositionStateAt > 1000) {
          lastPositionStateAt = now;
          setPositionState(position, d);
        }
        if (d > 0 && d - position < 20 && preloadedFor !== s.index) {
          preloadedFor = s.index;
          prepareNext();
        }
      }
    },
    onPlaying() {
      transitioning = false;
      errorStreak = 0;
      const s = useMusicPlayer.getState();
      if (!s.current) return;
      useMusicPlayer.setState({ playing: true, buffering: false });
      setPlaybackState('playing');
      if (!reportedItem) reportStart(s.current);
      else reportProgress('Unpause');
      setPositionState(getAudio().currentTime, s.duration);
    },
    onPause() {
      const el = getAudio();
      if (transitioning || el.ended || !useMusicPlayer.getState().current) return;
      useMusicPlayer.setState({ playing: false, buffering: false });
      setPlaybackState('paused');
      reportProgress('Pause');
    },
    onWaiting() {
      if (useMusicPlayer.getState().current) useMusicPlayer.setState({ buffering: true });
    },
    onEnded() {
      const s = useMusicPlayer.getState();
      if (!s.current) return;
      if (s.repeat === 'one') {
        reportStop(false, secondsToTicks(s.duration));
        sessionId = uuid();
        seekAudio(0);
        void playAudio().catch(() => undefined);
        return;
      }
      reportStop(false, s.current.RunTimeTicks ?? undefined);
      advance();
    },
    onError(message) {
      if (!useMusicPlayer.getState().current || !getAudio().getAttribute('src')) return;
      if (playingOffline) console.warn('[music] offline copy failed to play');
      handleTrackError(message);
    },
  });

  bindMusicSession();

  // Report the stop if the tab/PWA is closed mid-track (reportPlaybackStopped uses keepalive).
  window.addEventListener('pagehide', () => reportStop());

  // Logging out must silence the player.
  useAuth.subscribe((s, prev) => {
    if (prev.token && !s.token) useMusicPlayer.getState().stop();
  });
}

function bindMusicSession(): void {
  bindMediaSession({
    play: () => useMusicPlayer.getState().resume(),
    pause: () => useMusicPlayer.getState().pause(),
    prev: () => useMusicPlayer.getState().prev(),
    next: () => useMusicPlayer.getState().next(),
    stop: () => useMusicPlayer.getState().stop(),
    seekTo: (t) => useMusicPlayer.getState().seek(t),
    seekBy: (d) => useMusicPlayer.getState().seek(useMusicPlayer.getState().position + d),
  });
}

/**
 * Give the MediaSession back to the music engine (the downloads keep-alive borrows it while nothing is playing).
 * Re-installs the action handlers, the current track's metadata and the playback state.
 */
export function rebindMusicMediaSession(): void {
  bindMusicSession();
  const s = useMusicPlayer.getState();
  void setMediaMetadata(s.current ?? null);
  setPlaybackState(s.current ? (s.playing ? 'playing' : 'paused') : 'none');
}
