// React hook over src/lib/jellyImage: gives an <img>/CSS/MediaSession-safe URL for a Jellyfin image URL.
// Mixed content (https page + http server): loads via fetch() and returns a blob: URL. Otherwise returns the URL as is.
import { useEffect, useState } from 'react';
import { acquireImage, needsBlob, peekImage } from '@/lib/jellyImage';
import { recordImgError } from '@/store/imageErrors';

export type ImageStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface ImageSrc {
  /** URL to render. `undefined` while a blob is still loading (or failed). */
  src: string | undefined;
  status: ImageStatus;
  /** True when the image goes through fetch()+blob: instead of a plain <img src>. */
  viaBlob: boolean;
}

interface Resolved {
  url: string;
  src?: string;
  status: ImageStatus;
}

/**
 * @param url     Jellyfin image URL (undefined -> idle).
 * @param enabled Set false to postpone loading (e.g. until scrolled near the viewport). Ignored for plain URLs.
 * @param force   Use fetch()+blob: even where a plain URL is the default (retry after a failed <img>).
 */
export function useImageSrc(url: string | null | undefined, enabled = true, force = false): ImageSrc {
  const blob = needsBlob(url) || (force && !!url);
  const [state, setState] = useState<Resolved | null>(null);

  useEffect(() => {
    if (!blob || !url || !enabled) return;
    const ctrl = new AbortController();
    let release: (() => void) | undefined;
    let cancelled = false;
    setState((s) => (s && s.url === url ? s : { url, status: peekImage(url) ? 'ready' : 'loading', src: peekImage(url) }));
    acquireImage(url, ctrl.signal).then(
      (h) => {
        if (cancelled) return h.release();
        release = h.release;
        setState({ url, src: h.src, status: 'ready' });
      },
      (err) => {
        if (cancelled || (err instanceof DOMException && err.name === 'AbortError')) return;
        recordImgError(url);
        setState({ url, status: 'error' });
      },
    );
    return () => {
      cancelled = true;
      ctrl.abort();
      release?.();
    };
  }, [blob, url, enabled]);

  if (!url) return { src: undefined, status: 'idle', viaBlob: false };
  if (!blob) return { src: url, status: 'ready', viaBlob: false };
  const cur = state && state.url === url ? state : null;
  if (cur) return { src: cur.src, status: cur.status, viaBlob: true };
  const hit = peekImage(url);
  return { src: hit, status: hit ? 'ready' : enabled ? 'loading' : 'idle', viaBlob: true };
}
