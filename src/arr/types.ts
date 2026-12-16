// OWNER: arr integration. Normalised shapes for the parts of the Radarr / Sonarr v3 API (also served by v4/v5) that
// Jellyglass uses. Every field the servers may omit is optional; `raw` keeps the original JSON so PUT / POST can send the
// resource back unchanged except for the fields we edit (the servers reject partial resources on PUT).

export type ArrService = 'radarr' | 'sonarr';

export const SERVICE_LABEL: Record<ArrService, string> = { radarr: 'Radarr', sonarr: 'Sonarr' };
export const SERVICE_DEFAULT_PORT: Record<ArrService, number> = { radarr: 7878, sonarr: 8989 };

export type RawJson = Record<string, unknown>;

export interface ArrImage {
  coverType: string; // poster | fanart | banner | ...
  url?: string; // local: /MediaCover/12/poster.jpg?lastWrite=... (needs the API key)
  remoteUrl?: string; // TMDB / TheTVDB CDN, normally https
}

export interface SystemStatus {
  appName: string;
  version: string;
  instanceName?: string;
  urlBase?: string;
}

export interface QualityProfile {
  id: number;
  name: string;
}

export interface RootFolder {
  id: number;
  path: string;
  freeSpace?: number;
  accessible?: boolean;
}

export interface MovieFileInfo {
  quality?: string;
  size?: number;
  relativePath?: string;
}

export interface ArrMovie {
  kind: 'movie';
  /** > 0 when the movie is already added to Radarr. */
  id?: number;
  title: string;
  year?: number;
  tmdbId?: number;
  imdbId?: string;
  overview?: string;
  images: ArrImage[];
  monitored?: boolean;
  hasFile?: boolean;
  isAvailable?: boolean;
  status?: string;
  sizeOnDisk?: number;
  qualityProfileId?: number;
  minimumAvailability?: string;
  inCinemas?: string;
  digitalRelease?: string;
  physicalRelease?: string;
  movieFile?: MovieFileInfo;
  raw: RawJson;
}

export interface SeasonStats {
  episodeFileCount?: number;
  /** Monitored, aired episodes (what Sonarr counts as "wanted"). */
  episodeCount?: number;
  totalEpisodeCount?: number;
  sizeOnDisk?: number;
}

export interface ArrSeason {
  seasonNumber: number;
  monitored: boolean;
  statistics?: SeasonStats;
}

export interface ArrSeries {
  kind: 'series';
  id?: number;
  title: string;
  year?: number;
  tvdbId?: number;
  tmdbId?: number;
  imdbId?: string;
  overview?: string;
  images: ArrImage[];
  monitored?: boolean;
  status?: string;
  network?: string;
  seriesType?: string;
  seasonFolder?: boolean;
  seasons: ArrSeason[];
  statistics?: SeasonStats & { seasonCount?: number; percentOfEpisodes?: number };
  qualityProfileId?: number;
  raw: RawJson;
}

export type ArrMedia = ArrMovie | ArrSeries;

export interface ArrEpisode {
  id: number;
  seriesId?: number;
  seasonNumber?: number;
  episodeNumber?: number;
  title?: string;
  airDateUtc?: string;
  monitored?: boolean;
  hasFile?: boolean;
  series?: ArrSeries;
}

export type QueueState = 'downloading' | 'queued' | 'paused' | 'warning' | 'failed' | 'completed' | 'importing' | 'unknown';

export interface QueueItem {
  service: ArrService;
  id: number;
  title: string;
  /** Movie or series title the release belongs to (falls back to the release title). */
  mediaTitle: string;
  /** Secondary line: "S01E03 · Episode title", "S01E01-E03" (multi-episode release) or "Season 1" (pack). Sonarr only. */
  episodeLabel?: string;
  /** Sonarr series the release belongs to. */
  seriesId?: number;
  state: QueueState;
  rawStatus?: string;
  size?: number;
  sizeLeft?: number;
  /** 0..1, undefined when the size is unknown. */
  progress?: number;
  timeLeft?: string;
  estimatedCompletionTime?: string;
  protocol?: string;
  downloadClient?: string;
  indexer?: string;
  quality?: string;
  messages: string[];
  errorMessage?: string;
  images: ArrImage[];
}

export interface MissingEpisode {
  id: number;
  seasonNumber?: number;
  episodeNumber?: number;
  title?: string;
  date?: string;
}

export interface MissingEntry {
  service: ArrService;
  /** movie id (Radarr) or series id (Sonarr: one entry per series). */
  id: number;
  /** Sonarr only. */
  seriesId?: number;
  /** Movie / series title. */
  title: string;
  /** Movie: "2009 · Released". Series: "5 missing · S01E03-E07". */
  subtitle: string;
  /** Sonarr only: the missing episodes of this series, oldest first. */
  episodes?: MissingEpisode[];
  date?: string;
  images: ArrImage[];
}

export interface CalendarEntry {
  service: ArrService;
  key: string;
  title: string;
  subtitle: string;
  /** ISO date-time of the event. */
  date: string;
  hasFile: boolean;
  images: ArrImage[];
}

export interface CommandResult {
  id?: number;
  name?: string;
  status?: string;
}

export type SonarrMonitor = 'all' | 'future' | 'missing' | 'existing' | 'firstSeason' | 'latestSeason' | 'pilot' | 'none';

// ---- Interactive search (manual release picking) ----

export type ReleaseProtocol = 'torrent' | 'usenet' | 'unknown';

/** One release an indexer returned for a search (GET /api/v3/release). Everything but guid/title is optional on the wire. */
export interface ArrRelease {
  guid: string;
  indexerId: number;
  title: string;
  indexer?: string;
  protocol: ReleaseProtocol;
  size?: number;
  ageMinutes?: number;
  seeders?: number;
  leechers?: number;
  /** "Bluray-1080p" */
  quality?: string;
  /** Normalised vertical resolution bucket: 2160 | 1080 | 720 | 480 (undefined when unknown). */
  resolution?: number;
  qualityWeight?: number;
  releaseWeight?: number;
  languages: string[];
  customFormats: string[];
  customFormatScore?: number;
  rejected: boolean;
  rejections: string[];
  approved?: boolean;
  /** False when the server could not map the release to the movie / episode (a grab may then fail). */
  downloadAllowed?: boolean;
  fullSeason?: boolean;
  seasonNumber?: number;
  /** Position in the reply (the server's own "best first" order). */
  index: number;
}

/** What an interactive search is for. `label` is the secondary line ("S02E03 · Undertow", "2018"). */
export type ReleaseTarget =
  | { kind: 'movie'; service: 'radarr'; movieId: number; title: string; label?: string }
  | { kind: 'episode'; service: 'sonarr'; episodeId: number; title: string; label?: string }
  | { kind: 'season'; service: 'sonarr'; seriesId: number; seasonNumber: number; title: string; label?: string };

/** What opens the interactive search sheet: a concrete target, or a series (pick a season / episode first). */
export type SearchSubject =
  | { kind: 'target'; target: ReleaseTarget }
  | { kind: 'series'; service: 'sonarr'; seriesId: number; title: string; seasons: ArrSeason[]; initialSeason?: number };
