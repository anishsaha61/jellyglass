// MediaSession artwork needs a URL the browser can fetch on its own. For mixed content (https page, http server) the
// plain URL is blocked, so swap in blob: URLs from the shared image loader. Plain URLs pass through untouched.
import { acquireImage, needsBlob } from './jellyImage';

export interface ArtworkSpec {
  src: string;
  sizes: string;
}

export interface ResolvedArtwork {
  artwork: MediaImage[];
  /** Release the blob URLs (call when the metadata is replaced or cleared). */
  release: () => void;
}

/** Entries that already work as plain URLs are returned right away by `immediate`; blob ones are filled in later. */
export function immediateArtwork(specs: ArtworkSpec[]): MediaImage[] {
  return specs.filter((s) => !needsBlob(s.src)).map((s) => ({ src: s.src, sizes: s.sizes }));
}

export async function resolveArtwork(specs: ArtworkSpec[], signal?: AbortSignal): Promise<ResolvedArtwork> {
  const releases: Array<() => void> = [];
  const artwork: MediaImage[] = [];
  await Promise.all(
    specs.map(async (s, i) => {
      if (!needsBlob(s.src)) {
        artwork[i] = { src: s.src, sizes: s.sizes };
        return;
      }
      try {
        const h = await acquireImage(s.src, signal);
        releases.push(h.release);
        artwork[i] = { src: h.src, sizes: s.sizes };
      } catch {
        /* skip: artwork is optional */
      }
    }),
  );
  return { artwork: artwork.filter(Boolean), release: () => releases.forEach((r) => r()) };
}
