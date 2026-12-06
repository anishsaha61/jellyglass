// OWNER: music/offline agent. Thin MediaSession adapter (lock screen / notification / headset controls).
import { api } from '@/api/jellyfin';
import type { BaseItemDto } from '@/api/types';
import { getOfflineImageUrl } from '@/offline/downloads';
import { immediateArtwork, resolveArtwork, type ArtworkSpec } from '@/lib/mediaArtwork';
import { needsBlob } from '@/lib/jellyImage';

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

let artworkRelease: (() => void) | null = null;
let metadataToken = 0;

export async function setMediaMetadata(item: BaseItemDto | null): Promise<void> {
  if (!supported) return;
  const token = ++metadataToken;
  artworkRelease?.();
  artworkRelease = null;
  if (!item) {
    navigator.mediaSession.metadata = null;
    return;
  }
  const specs: ArtworkSpec[] = [];
  for (const size of [96, 256, 512]) {
    const url = api.imageUrl(item, 'Primary', { maxWidth: size, maxHeight: size });
    if (url) specs.push({ src: url, sizes: `${size}x${size}` });
  }
  const info = {
    title: item.Name ?? '',
    artist: item.Artists?.join(', ') || item.AlbumArtist || '',
    album: item.Album ?? '',
  };
  const meta = new MediaMetadata({ ...info, artwork: immediateArtwork(specs) });
  navigator.mediaSession.metadata = meta;
  // Mixed content (https page, http server): the plain artwork URLs are blocked, so use blob: URLs from the image loader.
  if (specs.some((s) => needsBlob(s.src))) {
    const resolved = await resolveArtwork(specs);
    if (token !== metadataToken) {
      resolved.release();
      return;
    }
    artworkRelease = resolved.release;
    if (resolved.artwork.length) navigator.mediaSession.metadata = new MediaMetadata({ ...info, artwork: resolved.artwork });
  }
  // Offline: server artwork is unreachable, swap in the stored copy if we have one.
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    const local = await getOfflineImageUrl(item.Id);
    if (local && token === metadataToken) {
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
