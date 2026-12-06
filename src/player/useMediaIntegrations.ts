// OWNER: video player agent.
// Browser integrations for the video player: MediaSession, Screen Wake Lock, pausing global music.
import { useEffect, useRef, type RefObject } from 'react';
import { api } from '@/api/jellyfin';
import type { BaseItemDto } from '@/api/types';
import { immediateArtwork, resolveArtwork, type ArtworkSpec } from '@/lib/mediaArtwork';
import { needsBlob } from '@/lib/jellyImage';
import { useMusicPlayer, type MusicPlayerState } from '@/music/useMusicPlayer';

export function displayTitle(item: BaseItemDto | undefined): { title: string; subtitle: string } {
  if (!item) return { title: '', subtitle: '' };
  if (item.Type === 'Episode') {
    const se =
      item.ParentIndexNumber !== undefined && item.IndexNumber !== undefined
        ? `S${item.ParentIndexNumber}:E${item.IndexNumber}${item.IndexNumberEnd ? `-${item.IndexNumberEnd}` : ''}`
        : item.IndexNumber !== undefined
          ? `E${item.IndexNumber}`
          : '';
    return { title: item.SeriesName ?? item.Name ?? '', subtitle: [se, item.Name].filter(Boolean).join(' · ') };
  }
  return { title: item.Name ?? '', subtitle: item.ProductionYear ? String(item.ProductionYear) : '' };
}

export interface MediaSessionHandlers {
  onPrevious?: () => void;
  onNext?: () => void;
}

/** Media Session metadata + action handlers bound to the <video>. */
export function useMediaSession(videoRef: RefObject<HTMLVideoElement>, item: BaseItemDto | undefined, handlers: MediaSessionHandlers) {
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator) || !item) return;
    const ms = navigator.mediaSession;
    const { title, subtitle } = displayTitle(item);
    const specs: ArtworkSpec[] = [];
    const primary =
      item.Type === 'Episode' && item.SeriesId && item.SeriesPrimaryImageTag
        ? api.imageUrlById(item.SeriesId, 'Primary', { maxWidth: 512 }, item.SeriesPrimaryImageTag)
        : api.imageUrl(item, 'Primary', { maxWidth: 512 });
    if (primary) specs.push({ src: primary, sizes: '512x512' });
    const backdrop = api.imageUrl(item, 'Backdrop', { maxWidth: 1280 });
    if (backdrop) specs.push({ src: backdrop, sizes: '1280x720' });
    const metaInfo = { title: item.Type === 'Episode' ? (item.Name ?? title) : title, artist: item.Type === 'Episode' ? title : subtitle, album: item.SeasonName ?? '' };
    try {
      ms.metadata = new MediaMetadata({ ...metaInfo, artwork: immediateArtwork(specs) });
    } catch {
      /* ignore */
    }
    // Mixed content (https page, http server): swap in blob: artwork once loaded.
    const artCtrl = new AbortController();
    let artRelease: (() => void) | undefined;
    if (specs.some((s) => needsBlob(s.src))) {
      void resolveArtwork(specs, artCtrl.signal).then((r) => {
        if (artCtrl.signal.aborted) return r.release();
        artRelease = r.release;
        try {
          if (r.artwork.length) ms.metadata = new MediaMetadata({ ...metaInfo, artwork: r.artwork });
        } catch {
          /* ignore */
        }
      });
    }

    const v = () => videoRef.current;
    const set = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      try {
        ms.setActionHandler(action, handler);
      } catch {
        /* unsupported action */
      }
    };
    set('play', () => void v()?.play().catch(() => undefined));
    set('pause', () => v()?.pause());
    set('seekbackward', (d) => {
      const el = v();
      if (el) el.currentTime = Math.max(0, el.currentTime - (d.seekOffset ?? 10));
    });
    set('seekforward', (d) => {
      const el = v();
      if (el) el.currentTime = Math.min(el.duration || Infinity, el.currentTime + (d.seekOffset ?? 10));
    });
    set('seekto', (d) => {
      const el = v();
      if (!el || d.seekTime === undefined) return;
      const fast = (el as HTMLVideoElement & { fastSeek?: (t: number) => void }).fastSeek;
      if (d.fastSeek && typeof fast === 'function') fast.call(el, d.seekTime);
      else el.currentTime = d.seekTime;
    });
    set('previoustrack', handlersRef.current.onPrevious ? () => handlersRef.current.onPrevious?.() : null);
    set('nexttrack', handlersRef.current.onNext ? () => handlersRef.current.onNext?.() : null);
    set('stop', () => v()?.pause());

    const el = videoRef.current;
    const updatePosition = () => {
      if (!el || !Number.isFinite(el.duration) || el.duration <= 0) return;
      try {
        ms.setPositionState({ duration: el.duration, playbackRate: el.playbackRate || 1, position: Math.min(el.currentTime, el.duration) });
      } catch {
        /* ignore */
      }
    };
    const onPlay = () => {
      ms.playbackState = 'playing';
      updatePosition();
    };
    const onPause = () => {
      ms.playbackState = 'paused';
      updatePosition();
    };
    el?.addEventListener('play', onPlay);
    el?.addEventListener('pause', onPause);
    el?.addEventListener('seeked', updatePosition);
    el?.addEventListener('durationchange', updatePosition);
    el?.addEventListener('ratechange', updatePosition);

    return () => {
      artCtrl.abort();
      artRelease?.();
      el?.removeEventListener('play', onPlay);
      el?.removeEventListener('pause', onPause);
      el?.removeEventListener('seeked', updatePosition);
      el?.removeEventListener('durationchange', updatePosition);
      el?.removeEventListener('ratechange', updatePosition);
      for (const a of ['play', 'pause', 'seekbackward', 'seekforward', 'seekto', 'previoustrack', 'nexttrack', 'stop'] as MediaSessionAction[]) {
        set(a, null);
      }
      try {
        ms.metadata = null;
        ms.playbackState = 'none';
      } catch {
        /* ignore */
      }
    };
    // handlers are read through a ref; re-register only when presence of prev/next changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoRef, item, Boolean(handlers.onPrevious), Boolean(handlers.onNext)]);
}

type WakeLockSentinelLike = { released: boolean; release(): Promise<void>; addEventListener(t: 'release', cb: () => void): void };

/** Keep the screen awake while the video is playing; re-acquire after the tab becomes visible again. */
export function useWakeLock(videoRef: RefObject<HTMLVideoElement>) {
  useEffect(() => {
    const nav = navigator as Navigator & { wakeLock?: { request(type: 'screen'): Promise<WakeLockSentinelLike> } };
    const el = videoRef.current;
    if (!nav.wakeLock || !el) return;
    let sentinel: WakeLockSentinelLike | null = null;
    let disposed = false;

    const acquire = async () => {
      if (disposed || el.paused || document.visibilityState !== 'visible') return;
      if (sentinel && !sentinel.released) return;
      try {
        const s = await nav.wakeLock!.request('screen');
        if (disposed) {
          void s.release().catch(() => undefined);
          return;
        }
        sentinel = s;
        s.addEventListener('release', () => {
          if (sentinel === s) sentinel = null;
        });
      } catch {
        /* denied (battery saver, not visible, ...) */
      }
    };
    const release = () => {
      const s = sentinel;
      sentinel = null;
      if (s && !s.released) void s.release().catch(() => undefined);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void acquire();
    };
    const onPlaying = () => void acquire();
    el.addEventListener('playing', onPlaying);
    el.addEventListener('pause', release);
    el.addEventListener('ended', release);
    document.addEventListener('visibilitychange', onVisibility);
    void acquire();
    return () => {
      disposed = true;
      el.removeEventListener('playing', onPlaying);
      el.removeEventListener('pause', release);
      el.removeEventListener('ended', release);
      document.removeEventListener('visibilitychange', onVisibility);
      release();
    };
  }, [videoRef]);
}

/** Pause the global music player (only when it is actually playing; never throws). */
export function pauseMusicPlayer() {
  try {
    const s: MusicPlayerState = useMusicPlayer.getState();
    if (!s.playing) return;
    if (typeof s.pause === 'function') s.pause();
    else if (typeof s.toggle === 'function') s.toggle();
  } catch {
    /* ignore */
  }
}
