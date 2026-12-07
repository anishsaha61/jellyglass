// OWNER: arr integration. Pure helpers for the interactive-search result list: formatting, filtering, sorting.
import type { ArrRelease } from './types';

export type SortKey = 'best' | 'seeders' | 'size' | 'age' | 'quality';
export type ProtocolFilter = 'all' | 'torrent' | 'usenet';
/** A resolution bucket (2160 | 1080 | 720 | 480), 'other' (resolution unknown) or null (any). */
export type ResolutionFilter = number | 'other' | null;

export const SORT_OPTIONS: Array<{ value: SortKey; label: string }> = [
  { value: 'best', label: 'Best match' },
  { value: 'seeders', label: 'Seeders' },
  { value: 'size', label: 'Size' },
  { value: 'age', label: 'Newest' },
  { value: 'quality', label: 'Quality' },
];

export interface ReleaseFilters {
  protocol: ProtocolFilter;
  resolution: ResolutionFilter;
  hideRejected: boolean;
  text: string;
}

/** "45 min", "5 h", "12 d", "7 mo", "3.2 y". */
export function formatAge(minutes?: number): string {
  if (minutes === undefined || !Number.isFinite(minutes)) return '';
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${Math.round(minutes)} min`;
  const h = minutes / 60;
  if (h < 48) return `${Math.round(h)} h`;
  const d = h / 24;
  if (d < 60) return `${Math.round(d)} d`;
  if (d < 730) return `${Math.round(d / 30.4)} mo`;
  return `${(d / 365).toFixed(1)} y`;
}

/** Resolution buckets present in the list (largest first) and whether some releases have none. */
export function resolutionsIn(list: ArrRelease[]): { values: number[]; hasOther: boolean } {
  const set = new Set<number>();
  let hasOther = false;
  for (const r of list) {
    if (r.resolution) set.add(r.resolution);
    else hasOther = true;
  }
  return { values: [...set].sort((a, b) => b - a), hasOther };
}

export function protocolsIn(list: ArrRelease[]): Array<'torrent' | 'usenet'> {
  const out: Array<'torrent' | 'usenet'> = [];
  if (list.some((r) => r.protocol === 'torrent')) out.push('torrent');
  if (list.some((r) => r.protocol === 'usenet')) out.push('usenet');
  return out;
}

/** Everything except "hide rejected" (so the UI can count what that toggle hides). */
export function matchesOtherFilters(r: ArrRelease, f: Omit<ReleaseFilters, 'hideRejected'>): boolean {
  if (f.protocol !== 'all' && r.protocol !== f.protocol) return false;
  if (f.resolution === 'other' ? !!r.resolution : f.resolution !== null && r.resolution !== f.resolution) return false;
  const t = f.text.trim().toLowerCase();
  if (t && !t.split(/\s+/).every((w) => r.title.toLowerCase().includes(w))) return false;
  return true;
}

export function filterReleases(list: ArrRelease[], f: ReleaseFilters): ArrRelease[] {
  return list.filter((r) => matchesOtherFilters(r, f) && !(f.hideRejected && r.rejected));
}

export function sortReleases(list: ArrRelease[], key: SortKey): ArrRelease[] {
  const byIndex = (a: ArrRelease, b: ArrRelease) => a.index - b.index;
  const out = [...list];
  switch (key) {
    case 'best':
      return out.sort(byIndex);
    case 'seeders':
      return out.sort((a, b) => (b.seeders ?? -1) - (a.seeders ?? -1) || byIndex(a, b));
    case 'size':
      return out.sort((a, b) => (b.size ?? -1) - (a.size ?? -1) || byIndex(a, b));
    case 'age':
      return out.sort((a, b) => (a.ageMinutes ?? Infinity) - (b.ageMinutes ?? Infinity) || byIndex(a, b));
    case 'quality':
      return out.sort((a, b) => (b.qualityWeight ?? -1) - (a.qualityWeight ?? -1) || (b.resolution ?? 0) - (a.resolution ?? 0) || byIndex(a, b));
  }
}

/** A release needs an explicit "grab anyway" when the server rejected it or could not match it to the target. */
export function needsConfirm(r: ArrRelease): boolean {
  return r.rejected || r.downloadAllowed === false;
}

export function warningReasons(r: ArrRelease, serviceName: string): string[] {
  const out = [...r.rejections];
  if (r.downloadAllowed === false) out.push(`${serviceName} could not match this release to what you searched for`);
  if (!out.length && r.rejected) out.push('No reason given');
  return out;
}
