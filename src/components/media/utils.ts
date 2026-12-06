// OWNER: pages agent. Shared helpers for media cards / pages.
import type { BaseItemDto } from '@/api/types';
import { api } from '@/api/jellyfin';
import { progressFraction } from '@/lib/time';

export type CardShape = 'poster' | 'thumb' | 'square';

const FOLDER_VIEW_TYPES = new Set(['CollectionFolder', 'UserView', 'Folder']);

/** Route for an item card. Library-like folders open the library grid; everything else the detail page. */
export function itemHref(item: BaseItemDto): string {
  if (FOLDER_VIEW_TYPES.has(item.Type)) return `/library/${item.Id}`;
  if (item.Type === 'BoxSet') return `/collection/${item.Id}`;
  return `/item/${item.Id}`;
}

export function isVideoPlayable(item: BaseItemDto): boolean {
  return (
    item.Type === 'Movie' ||
    item.Type === 'Episode' ||
    item.Type === 'Video' ||
    item.Type === 'MusicVideo' ||
    item.Type === 'Trailer' ||
    (item.MediaType === 'Video' && !item.IsFolder)
  );
}

export function isAudioItem(item: BaseItemDto): boolean {
  return item.Type === 'Audio' || item.MediaType === 'Audio';
}

/** `/watch/:id?t=<ticks>` */
export function watchHref(item: Pick<BaseItemDto, 'Id' | 'UserData'>, resume = true): string {
  const t = resume ? item.UserData?.PlaybackPositionTicks : 0;
  return t && t > 0 ? `/watch/${item.Id}?t=${Math.floor(t)}` : `/watch/${item.Id}`;
}

export function resumeFraction(item: BaseItemDto): number {
  const ticks = item.UserData?.PlaybackPositionTicks;
  if (ticks && item.RunTimeTicks) return progressFraction(ticks, item.RunTimeTicks);
  const pct = item.UserData?.PlayedPercentage;
  return pct && pct > 0 && pct < 100 ? pct / 100 : 0;
}

export function episodeLabel(item: BaseItemDto): string {
  const s = item.ParentIndexNumber;
  const e = item.IndexNumber;
  if (s == null && e == null) return '';
  const end = item.IndexNumberEnd && item.IndexNumberEnd !== e ? `-${item.IndexNumberEnd}` : '';
  if (s != null && e != null) return `S${s}:E${e}${end}`;
  return e != null ? `E${e}${end}` : `S${s}`;
}

export function titleOf(item: BaseItemDto): string {
  return item.Name ?? 'Untitled';
}

/** Title + subtitle shown under a card for the given shape. */
export function cardText(item: BaseItemDto, shape: CardShape): { title: string; subtitle: string } {
  switch (item.Type) {
    case 'Episode': {
      const label = episodeLabel(item);
      if (shape === 'poster') return { title: item.SeriesName ?? titleOf(item), subtitle: [label, item.Name].filter(Boolean).join(' · ') };
      return { title: item.SeriesName ?? titleOf(item), subtitle: [label, item.Name].filter(Boolean).join(' · ') };
    }
    case 'Season':
      return { title: item.SeriesName ?? titleOf(item), subtitle: item.Name ?? '' };
    case 'MusicAlbum':
      return { title: titleOf(item), subtitle: [item.AlbumArtist, item.ProductionYear].filter(Boolean).join(' · ') };
    case 'Audio':
      return { title: titleOf(item), subtitle: item.Artists?.join(', ') || item.AlbumArtist || item.Album || '' };
    case 'MusicArtist':
      return { title: titleOf(item), subtitle: 'Artist' };
    default:
      return { title: titleOf(item), subtitle: item.ProductionYear ? String(item.ProductionYear) : '' };
  }
}

export interface CardImage {
  src?: string;
  srcSet?: string;
}

/** Best image for a card shape (with sensible fallbacks, e.g. series poster for episodes). */
export function cardImage(item: BaseItemDto, shape: CardShape, width: number): CardImage {
  const build = (w: number): string | undefined => {
    switch (shape) {
      case 'poster':
        if (item.Type === 'Episode' && item.SeriesId && item.SeriesPrimaryImageTag) {
          return api.imageUrlById(item.SeriesId, 'Primary', { maxWidth: w }, item.SeriesPrimaryImageTag);
        }
        return api.imageUrl(item, 'Primary', { maxWidth: w });
      case 'square':
        return api.imageUrl(item, 'Primary', { maxWidth: w });
      case 'thumb':
      default:
        // Episodes: their own still looks best; otherwise Thumb -> Backdrop -> Primary.
        if (item.Type === 'Episode' && item.ImageTags?.Primary) return api.imageUrl(item, 'Primary', { maxWidth: w });
        return api.imageUrl(item, 'Thumb', { maxWidth: w }) ?? api.imageUrl(item, 'Primary', { maxWidth: w });
    }
  };
  const src = build(width);
  const src2 = build(width * 2);
  return { src, srcSet: src && src2 && src2 !== src ? `${src} 1x, ${src2} 2x` : undefined };
}

export function shapeForItem(item: BaseItemDto): CardShape {
  switch (item.Type) {
    case 'MusicAlbum':
    case 'MusicArtist':
    case 'Audio':
    case 'Playlist':
      return 'square';
    case 'Episode':
    case 'Video':
    case 'MusicVideo':
      return 'thumb';
    default:
      return 'poster';
  }
}

export function ratingLine(item: BaseItemDto): string[] {
  const parts: string[] = [];
  if (item.ProductionYear) parts.push(String(item.ProductionYear));
  return parts;
}

export function errorMessage(err: unknown, fallback = 'Something went wrong'): string {
  return err instanceof Error && err.message ? err.message : fallback;
}
