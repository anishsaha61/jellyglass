// OWNER: music/offline agent. Thin MediaSession adapter (lock screen / notification / headset controls).
import { api } from '@/api/jellyfin';
import type { BaseItemDto } from '@/api/types';
import { getOfflineImageUrl } from '@/offline/downloads';

export interface MediaSessionActions {
  play: () => void;
  pause: () => void;
  prev: () => void;
  next: () => void;
  seekTo: (seconds: number) => void;
  seekBy: (delta: number) => void;
  stop: () => void;
}

const supported = typeof navigator !== 'undefined' && 'mediaSession' in navigator;

export function bindMediaSession(actions: MediaSessionActions): void {
  if (!supported) return;
  const ms = navigator.mediaSession;
  const set = (name: MediaSessionAction, fn: MediaSessionActionHandler | null) => {
    try {
      ms.setActionHandler(name, fn);
    } catch {
      /* action unsupported on this browser */
    }
  };
  set('play', () => actions.play());
  set('pause', () => actions.pause());
  set('previoustrack', () => actions.prev());
  set('nexttrack', () => actions.next());
  set('stop', () => actions.stop());
  set('seekto', (d) => {
    if (typeof d.seekTime === 'number') actions.seekTo(d.seekTime);
  });
  set('seekbackward', (d) => actions.seekBy(-(d.seekOffset ?? 10)));
  set('seekforward', (d) => actions.seekBy(d.seekOffset ?? 10));
}

export async function setMediaMetadata(item: BaseItemDto | null): Promise<void> {
  if (!supported) return;
  if (!item) {
    navigator.mediaSession.metadata = null;
    return;
  }
  const artwork: MediaImage[] = [];
  for (const size of [96, 256, 512]) {
    const url = api.imageUrl(item, 'Primary', { maxWidth: size, maxHeight: size });
    if (url) artwork.push({ src: url, sizes: `${size}x${size}` });
  }
  const meta = new MediaMetadata({
    title: item.Name ?? '',
    artist: item.Artists?.join(', ') || item.AlbumArtist || '',
    album: item.Album ?? '',
    artwork,
  });
  navigator.mediaSession.metadata = meta;
  // Offline: server artwork is unreachable, swap in the stored copy if we have one.
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    const local = await getOfflineImageUrl(item.Id);
    if (local && navigator.mediaSession.metadata === meta) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: meta.title,
        artist: meta.artist,
        album: meta.album,
        artwork: [{ src: local, sizes: '512x512' }],
      });
    }
  }
}

export function setPlaybackState(state: 'playing' | 'paused' | 'none'): void {
  if (supported) navigator.mediaSession.playbackState = state;
}

export function setPositionState(position: number, duration: number): void {
  if (!supported || !Number.isFinite(duration) || duration <= 0) return;
  try {
    navigator.mediaSession.setPositionState({
      duration,
      position: Math.max(0, Math.min(position, duration)),
      playbackRate: 1,
    });
  } catch {
    /* invalid state (e.g. position > duration) */
  }
}
