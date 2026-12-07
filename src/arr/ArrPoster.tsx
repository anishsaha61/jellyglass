// OWNER: arr integration. Poster thumbnail for Radarr/Sonarr resources with a letter placeholder.
// - https artwork (TMDB / TheTVDB CDN `remoteUrl`): plain <img>, no key involved.
// - anything else (the server's own /MediaCover/... or an http CDN URL on an https page): fetch() -> blob: URL, sending
//   the API key as the X-Api-Key header for the server's own images, so the key never sits in an <img src>.
//   Kept separate from JellyImg so arr URLs never land in the Jellyfin image-error store / Diagnostics report.
import { useEffect, useState } from 'react';
import { cx } from '@/lib/cx';
import { arrImageUrl } from './client';
import { useArrStore } from './store';
import type { ArrImage, ArrService } from './types';

const blobCache = new Map<string, string>(); // url -> object URL (small, process lifetime; posters are tiny)
const MAX_BLOBS = 150;

function useBlobImage(url: string | undefined, apiKey: string | undefined): { src?: string; failed: boolean } {
  const [state, setState] = useState<{ url?: string; src?: string; failed: boolean }>({ failed: false });
  useEffect(() => {
    if (!url) return;
    const hit = blobCache.get(url);
    if (hit) {
      setState({ url, src: hit, failed: false });
      return;
    }
    const ctrl = new AbortController();
    let cancelled = false;
    const timer = setTimeout(() => ctrl.abort(), 10_000);
    fetch(url, { credentials: 'omit', signal: ctrl.signal, headers: apiKey ? { 'X-Api-Key': apiKey } : undefined })
      .then(async (r) => {
        if (!r.ok) throw new Error(String(r.status));
        const b = await r.blob();
        if (!b.size || (b.type && !b.type.startsWith('image/'))) throw new Error('not an image');
        const obj = URL.createObjectURL(b);
        blobCache.set(url, obj);
        if (blobCache.size > MAX_BLOBS) {
          const first = blobCache.keys().next().value;
          if (first !== undefined) {
            URL.revokeObjectURL(blobCache.get(first)!);
            blobCache.delete(first);
          }
        }
        if (!cancelled) setState({ url, src: obj, failed: false });
      })
      .catch(() => {
        if (!cancelled) setState({ url, failed: true });
      })
      .finally(() => clearTimeout(timer));
    return () => {
      cancelled = true;
      ctrl.abort();
    };
  }, [url, apiKey]);
  if (!url || state.url !== url) return { src: url ? blobCache.get(url) : undefined, failed: false };
  return { src: state.src, failed: state.failed };
}

export function ArrPoster({
  service,
  images,
  title,
  className,
}: {
  service: ArrService;
  images: ArrImage[];
  title: string;
  className?: string;
}) {
  const cfg = useArrStore((s) => s[service]);
  const url = arrImageUrl(cfg.url ? { url: cfg.url, apiKey: '' } : null, images, 'poster');
  const plain = !!url && (url.startsWith('https:') || (typeof location !== 'undefined' && location.protocol === 'http:' && !isOwn(url, cfg.url)));
  const own = !!url && isOwn(url, cfg.url);
  const blob = useBlobImage(plain ? undefined : url, own ? cfg.apiKey : undefined);
  const [failed, setFailed] = useState<string | null>(null);
  const src = plain ? url : blob.src;
  const show = !!src && failed !== src && !(!plain && blob.failed);
  return (
    <span className={cx('arr-poster', className)} aria-hidden="true">
      <span className="arr-poster__letter">{(title.trim()[0] ?? '?').toUpperCase()}</span>
      {show ? <img src={src} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(src!)} /> : null}
    </span>
  );
}

function isOwn(url: string, base: string): boolean {
  try {
    return !!base && new URL(url).origin === new URL(base).origin;
  } catch {
    return false;
  }
}
