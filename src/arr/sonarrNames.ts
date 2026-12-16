// OWNER: arr integration. Pure helpers (no imports) for naming Sonarr things: the series behind a release title, episode
// codes / ranges, and the compact "5 missing · S01E03-E07" summary of a series' missing episodes.

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

export function episodeCode(season?: number, episode?: number): string {
  if (season === undefined || episode === undefined) return '';
  return `S${pad(season)}E${pad(episode)}`;
}

/** "Orbital.Station.S02E04.1080p.WEB-MOCK" -> "Orbital Station" (undefined when no season/episode marker is found). */
export function seriesFromRelease(release: string): string | undefined {
  const m = /^(.*?)[\s._-]+(?:S\d{1,2}(?:E\d{1,3}|[\s._-]|$)|\d{1,2}x\d{1,3}|Season[\s._]?\d)/i.exec(release.trim());
  const name = m?.[1]?.replace(/[._]+/g, ' ').replace(/\s+-\s*$/, '').replace(/\s+/g, ' ').trim();
  return name || undefined;
}

/** Season of a release title ("...S01E03..." or a season pack "...S01...") or undefined. */
export function seasonFromRelease(release: string): number | undefined {
  const m = /(?:^|[\s._-])S(\d{1,2})(?:E\d|[\s._-]|$)|Season[\s._]?(\d{1,2})/i.exec(release);
  const n = m ? Number(m[1] ?? m[2]) : NaN;
  return Number.isFinite(n) ? n : undefined;
}

/** Multi-episode release ("S01E01E02E03", "S01E01-E03", "S01E01-03") -> "S01E01-E03"; undefined for a single episode. */
export function multiEpisodeLabel(release: string): string | undefined {
  const m = /S(\d{1,2})(E\d{1,3}-\d{1,3}(?!\d)|(?:[\s._-]?E\d{1,3})+)/i.exec(release);
  if (!m) return undefined;
  const nums = [...m[2]!.matchAll(/\d+/g)].map((x) => Number(x[0]));
  if (nums.length < 2 || nums[nums.length - 1] === nums[0]) return undefined;
  return `S${pad(Number(m[1]))}E${pad(nums[0]!)}-E${pad(nums[nums.length - 1]!)}`;
}

/** [1,2,3,5] -> [[1,3],[5,5]] */
export function compressRanges(nums: number[]): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const n of [...new Set(nums)].sort((a, b) => a - b)) {
    const last = out[out.length - 1];
    if (last && n === last[1] + 1) last[1] = n;
    else out.push([n, n]);
  }
  return out;
}

export interface EpRef {
  seasonNumber?: number;
  episodeNumber?: number;
}

/** "5 missing · S01E03-E07" (one season, at most 2 ranges), otherwise "12 missing · Seasons 1-2" / "Seasons 1, 3". */
export function missingSummary(eps: EpRef[]): string {
  const bySeason = new Map<number, number[]>();
  for (const e of eps) {
    if (e.seasonNumber === undefined || e.episodeNumber === undefined) continue;
    bySeason.set(e.seasonNumber, [...(bySeason.get(e.seasonNumber) ?? []), e.episodeNumber]);
  }
  const seasons = [...bySeason.keys()].sort((a, b) => a - b);
  const count = `${eps.length} missing`;
  if (!seasons.length) return count;
  const parts: string[] = [];
  for (const s of seasons) {
    for (const [a, b] of compressRanges(bySeason.get(s)!)) parts.push(a === b ? episodeCode(s, a) : `${episodeCode(s, a)}-E${pad(b)}`);
  }
  if (seasons.length === 1 && parts.length <= 2) return `${count} · ${parts.join(', ')}`;
  const sr = compressRanges(seasons).map(([a, b]) => (a === b ? String(a) : `${a}-${b}`));
  return `${count} · ${seasons.length === 1 ? 'Season' : 'Seasons'} ${sr.join(', ')}`;
}
