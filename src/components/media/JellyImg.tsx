// <img> for Jellyfin artwork. Plain <img src> everywhere except mixed content (https page + http image URL), where the
// bytes are fetched and shown via a blob: URL (see src/lib/jellyImage.ts). A plain <img> that fails is retried that way once. Failures are counted in the shared image-error
// store and reported through `onFail` so callers can keep their placeholder / fallback letter.
import { useEffect, useRef, useState, type ImgHTMLAttributes, type SyntheticEvent } from 'react';
import { useImageSrc } from '@/hooks/useJellyImage';
import { canRetryAsBlob, needsBlob } from '@/lib/jellyImage';
import { onImgError, useImageErrors } from '@/store/imageErrors';

export interface JellyImgProps extends Omit<ImgHTMLAttributes<HTMLImageElement>, 'src' | 'onError'> {
  src: string | undefined;
  /** Called when the image failed to load (plain or blob path). */
  onFail?: () => void;
}

const PIXEL = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';

/** Pick the srcSet candidate matching the device pixel ratio ("url 1x, url 2x"). */
function pickFromSrcSet(srcSet: string | undefined, fallback: string): string {
  if (!srcSet) return fallback;
  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
  let best: { url: string; d: number } | null = null;
  for (const part of srcSet.split(/,\s+/)) {
    const [url, desc] = part.trim().split(/\s+/);
    if (!url) continue;
    const d = desc?.endsWith('x') ? parseFloat(desc) : 1;
    if (!best || (best.d < dpr && d > best.d) || (d >= dpr && d < best.d && best.d >= dpr)) best = { url, d };
  }
  return best?.url ?? fallback;
}

export function JellyImg({ src, srcSet, onFail, onLoad, loading, ...rest }: JellyImgProps) {
  const [failedPlain, setFailedPlain] = useState<string | null>(null);
  const retrying = !!src && failedPlain === src;
  if (!needsBlob(src) && !retrying) {
    return (
      <img
        {...rest}
        src={src}
        srcSet={srcSet}
        loading={loading}
        onLoad={onLoad}
        onError={(e: SyntheticEvent<HTMLImageElement>) => {
          if (canRetryAsBlob(src)) return setFailedPlain(src); // counted only if the retry fails too
          onImgError(e);
          onFail?.();
        }}
      />
    );
  }
  return <BlobImg {...rest} src={pickFromSrcSet(srcSet, src!)} lazy={!retrying && loading === 'lazy'} retrying={retrying} onFail={onFail} onLoad={onLoad} />;
}

function BlobImg({ src, lazy, retrying, onFail, onLoad, alt, ...rest }: Omit<JellyImgProps, 'srcSet' | 'loading'> & { src: string; lazy: boolean; retrying: boolean }) {
  const ref = useRef<HTMLImageElement | null>(null);
  const [near, setNear] = useState(!lazy);
  const { src: blobSrc, status } = useImageSrc(src, near, retrying);

  // Native loading="lazy" does not apply to blob URLs: only start fetching when the element is near the viewport.
  useEffect(() => {
    if (near) return;
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') return setNear(true);
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setNear(true);
          io.disconnect();
        }
      },
      { rootMargin: '600px 300px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [near]);

  useEffect(() => {
    if (retrying && status === 'ready') useImageErrors.getState().recordRecovered();
  }, [retrying, status]);

  const failedRef = useRef<string | null>(null);
  useEffect(() => {
    if (status === 'error' && failedRef.current !== src) {
      failedRef.current = src;
      onFail?.();
    }
  }, [status, src, onFail]);

  if (status === 'error') return null;
  return (
    <img
      {...rest}
      ref={ref}
      alt={alt ?? ''}
      src={blobSrc ?? PIXEL}
      data-jg-blob={blobSrc ? 'ready' : 'pending'}
      onLoad={blobSrc ? onLoad : undefined}
      onError={(e) => {
        if (!blobSrc) return;
        onImgError(e);
        onFail?.();
      }}
    />
  );
}
