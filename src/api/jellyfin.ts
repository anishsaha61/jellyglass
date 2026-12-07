// OWNER: foundation (core). Typed Jellyfin REST client (no SDK, plain fetch).
// Other agents: add NEW methods freely (additive), but do not change existing signatures.
// Use the shared singleton `api` (configured from the auth store) instead of creating clients.

import type {
  AuthenticationResult,
  BaseItemDto,
  DeviceProfile,
  GetItemsParams,
  ImageType,
  ItemFields,
  ItemType,
  MediaSourceInfo,
  MediaStream,
  PlaybackInfoResponse,
  PlaybackProgressInfo,
  PlaybackStopInfo,
  PublicSystemInfo,
  QueryResult,
  UserDto,
  UserItemDataDto,
} from './types';
import { getDeviceId, getDeviceName } from '@/lib/device';

export const CLIENT_NAME = 'Jellyglass';
export const CLIENT_VERSION = '0.1.0';

/** Fields requested by default on list endpoints (cards need images + user data). */
export const DEFAULT_LIST_FIELDS: ItemFields[] = ['PrimaryImageAspectRatio', 'Overview', 'Genres'];
/** Fields requested by default for a single item detail page. */
export const DEFAULT_DETAIL_FIELDS: ItemFields[] = [
  'Overview',
  'Genres',
  'People',
  'Studios',
  'Taglines',
  'MediaSources',
  'MediaStreams',
  'Chapters',
  'PrimaryImageAspectRatio',
  'ChildCount',
  'RecursiveItemCount',
  'OriginalTitle',
  'DateCreated',
  'ProviderIds',
];

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class ApiError extends Error {
  readonly status: number;
  readonly url: string;
  readonly body?: string;
  constructor(status: number, url: string, message: string, body?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.url = url;
    this.body = body;
  }
}

/** True when the error is a network/CORS failure (fetch threw before getting a response). */
export function isNetworkError(err: unknown): boolean {
  return err instanceof TypeError || (err instanceof ApiError && err.status === 0);
}

// ---------------------------------------------------------------------------
// Server URL helpers
// ---------------------------------------------------------------------------

/**
 * Normalize user input into a base server URL with no trailing slash.
 * - trims whitespace, strips trailing "/", "/web", "/web/index.html", "#..." etc.
 * - adds a scheme when missing (https if the app is served over https, else http)
 */
export function normalizeServerUrl(input: string, defaultScheme?: 'http' | 'https'): string {
  let s = input.trim();
  if (!s) throw new Error('Server address is required');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    const scheme = defaultScheme ?? (pageIsHttps() ? 'https' : 'http');
    s = `${scheme}://${s}`;
  }
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    throw new Error(`"${input}" is not a valid server address`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Server address must start with http:// or https://');
  }
  let path = url.pathname.replace(/\/+$/, '');
  // Users often paste the jellyfin-web URL: strip "/web" and anything after it.
  path = path.replace(/\/web(\/.*)?$/i, '');
  return `${url.protocol}//${url.host}${path}`;
}

function pageIsHttps(): boolean {
  return typeof location !== 'undefined' && location.protocol === 'https:';
}

/** True if the browser will block requests to this server as mixed content (HTTPS page -> HTTP server). */
export function isMixedContent(serverUrl: string): boolean {
  return pageIsHttps() && /^http:\/\//i.test(serverUrl);
}

/** Candidate URLs to try for raw user input (scheme-less input tries https then http where allowed). */
export function serverUrlCandidates(input: string): string[] {
  const trimmed = input.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return [normalizeServerUrl(trimmed)];
  const https = normalizeServerUrl(trimmed, 'https');
  const http = normalizeServerUrl(trimmed, 'http');
  return pageIsHttps() ? [https] : [http, https];
}

/** GET /System/Info/Public on a base URL. Throws ApiError / TypeError (network/CORS) on failure. */
export async function fetchPublicSystemInfo(serverUrl: string, timeoutMs = 8000): Promise<PublicSystemInfo> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const url = `${serverUrl}/System/Info/Public`;
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { Accept: 'application/json' } });
    if (!res.ok) throw new ApiError(res.status, url, `Server responded ${res.status}`);
    const info = (await res.json()) as PublicSystemInfo;
    if (!info || (!info.Id && !info.Version)) throw new ApiError(res.status, url, 'Not a Jellyfin server');
    return info;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolve raw user input to a reachable Jellyfin server.
 * Tries each candidate URL; returns the first that answers /System/Info/Public.
 */
export async function resolveServer(input: string): Promise<{ url: string; info: PublicSystemInfo }> {
  const candidates = serverUrlCandidates(input);
  let lastErr: unknown;
  for (const url of candidates) {
    try {
      const info = await fetchPublicSystemInfo(url);
      return { url, info };
    } catch (e) {
      lastErr = e;
    }
  }
  const first = candidates[0] ?? input;
  if (isMixedContent(first)) {
    throw new Error(
      'This app is served over HTTPS, so the browser blocks connections to an HTTP Jellyfin server (mixed content). Use an HTTPS address for your server.',
    );
  }
  if (lastErr instanceof ApiError) throw new Error(`Could not reach Jellyfin at ${first}: ${lastErr.message}`);
  throw new Error(
    `Could not reach Jellyfin at ${first}. Check the address, that the server is running, and that CORS allows this origin.`,
  );
}

/** Parse "10.9.11" -> [10, 9, 11]. */
function parseVersion(v?: string): number[] {
  return (v ?? '').split('.').map((n) => parseInt(n, 10) || 0);
}

/**
 * Name of the query parameter that carries the access token in media URLs (<img>/<video>/<audio>
 * cannot send headers). Jellyfin 12 disabled legacy authorization by default, so lowercase `api_key`
 * is rejected there; `ApiKey` is the modern name (accepted by 10.9+ as well). Servers older than 10.9
 * keep the legacy `api_key`. Unknown version -> `ApiKey`.
 */
export function tokenParamName(version?: string | null): 'ApiKey' | 'api_key' {
  if (!version) return 'ApiKey';
  const [major = 0, minor = 0] = parseVersion(version);
  return major > 10 || (major === 10 && minor >= 9) ? 'ApiKey' : 'api_key';
}

/** Jellyfin >= 10.9 moved many /Users/{id}/... routes to /UserItems, /UserViews, /Items?userId=... */
export function supportsModernRoutes(version?: string): boolean {
  if (!version) return true;
  const [major = 0, minor = 0] = parseVersion(version);
  return major > 10 || (major === 10 && minor >= 9);
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export interface ClientConfig {
  serverUrl: string | null;
  token: string | null;
  userId: string | null;
  serverVersion?: string | null;
  deviceId?: string;
  deviceName?: string;
}

type QueryValue = string | number | boolean | undefined | null | Array<string | number>;
type Query = Record<string, QueryValue>;

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'DELETE' | 'PUT';
  query?: Query;
  body?: unknown;
  signal?: AbortSignal;
  /** Use fetch keepalive (for reporting stop during page unload). */
  keepalive?: boolean;
  /** Do not trigger the global 401 handler (e.g. bad-password login attempts). */
  skipAuthHandler?: boolean;
}

export interface ImageOptions {
  maxWidth?: number;
  maxHeight?: number;
  fillWidth?: number;
  fillHeight?: number;
  quality?: number;
  /** Backdrop index (default 0). */
  index?: number;
  format?: 'Jpg' | 'Webp' | 'Png';
}

export interface StreamUrlOptions {
  mediaSourceId?: string;
  playSessionId?: string;
  container?: string;
  startTimeTicks?: number;
  audioStreamIndex?: number;
  subtitleStreamIndex?: number;
  /** Extra query params passed through verbatim. */
  extra?: Query;
}

export interface HlsUrlOptions extends StreamUrlOptions {
  videoCodec?: string; // default "h264"
  audioCodec?: string; // default "aac"
  maxStreamingBitrate?: number;
  transcodingMaxAudioChannels?: number;
  segmentContainer?: 'ts' | 'mp4';
  subtitleMethod?: 'Encode' | 'Hls';
}

export interface AudioUrlOptions {
  playSessionId?: string;
  maxStreamingBitrate?: number;
  /** Containers the browser can direct-play, comma separated. */
  container?: string;
  transcodingContainer?: string; // default "mp3"
  transcodingProtocol?: 'http' | 'hls'; // default "http"
  audioCodec?: string; // default "mp3"
  startTimeTicks?: number;
}

export interface PlaybackInfoOptions {
  mediaSourceId?: string;
  startTimeTicks?: number;
  audioStreamIndex?: number;
  subtitleStreamIndex?: number;
  maxStreamingBitrate?: number;
  enableDirectPlay?: boolean;
  enableDirectStream?: boolean;
  enableTranscoding?: boolean;
  allowVideoStreamCopy?: boolean;
  allowAudioStreamCopy?: boolean;
  autoOpenLiveStream?: boolean;
}

const DEFAULT_AUDIO_DIRECT_CONTAINERS = 'opus,webm|opus,mp3,aac,m4a|aac,m4b|aac,flac,webma,webm|webma,wav,ogg';

function buildQuery(query?: Query): string {
  if (!query) return '';
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) {
      if (v.length === 0) continue;
      params.set(k, v.join(','));
    } else {
      params.set(k, String(v));
    }
  }
  const s = params.toString();
  return s ? `?${s}` : '';
}

function quoteHeaderValue(v: string): string {
  return encodeURIComponent(v);
}

export class JellyfinClient {
  private cfg: Required<Omit<ClientConfig, 'serverVersion'>> & { serverVersion: string | null };
  private unauthorizedHandler: (() => void) | null = null;

  constructor(config?: Partial<ClientConfig>) {
    this.cfg = {
      serverUrl: config?.serverUrl ?? null,
      token: config?.token ?? null,
      userId: config?.userId ?? null,
      serverVersion: config?.serverVersion ?? null,
      deviceId: config?.deviceId ?? getDeviceId(),
      deviceName: config?.deviceName ?? getDeviceName(),
    };
  }

  // ----- configuration -----------------------------------------------------

  configure(config: Partial<ClientConfig>): void {
    this.cfg = {
      ...this.cfg,
      ...Object.fromEntries(Object.entries(config).filter(([, v]) => v !== undefined)),
    } as typeof this.cfg;
  }

  /** Called on any 401 from an authenticated request (the auth store sets this to logout). */
  onUnauthorized(handler: (() => void) | null): void {
    this.unauthorizedHandler = handler;
  }

  get serverUrl(): string | null {
    return this.cfg.serverUrl;
  }
  get token(): string | null {
    return this.cfg.token;
  }
  get userId(): string | null {
    return this.cfg.userId;
  }
  get deviceId(): string {
    return this.cfg.deviceId;
  }
  get isAuthenticated(): boolean {
    return !!(this.cfg.serverUrl && this.cfg.token && this.cfg.userId);
  }

  private get modern(): boolean {
    return supportsModernRoutes(this.cfg.serverVersion ?? undefined);
  }

  /** Query-param name for the token in media URLs on this server (see tokenParamName). */
  get tokenParam(): 'ApiKey' | 'api_key' {
    return tokenParamName(this.cfg.serverVersion);
  }

  /** `{ ApiKey: token }` (or legacy `{ api_key: token }`) for building media URL queries; empty if signed out. */
  tokenQuery(): Query {
    return this.cfg.token ? { [this.tokenParam]: this.cfg.token } : {};
  }

  /** Append the token to an absolute URL unless it already carries `api_key`/`ApiKey` (case-insensitive). */
  withToken(url: string): string {
    if (!this.cfg.token || /[?&](api_key|apikey)=/i.test(url)) return url;
    return `${url}${url.includes('?') ? '&' : '?'}${this.tokenParam}=${encodeURIComponent(this.cfg.token)}`;
  }

  private requireServer(): string {
    if (!this.cfg.serverUrl) throw new Error('No Jellyfin server configured');
    return this.cfg.serverUrl;
  }

  private requireUser(): string {
    if (!this.cfg.userId) throw new Error('Not signed in');
    return this.cfg.userId;
  }

  /** Value for the `Authorization: MediaBrowser ...` header. */
  authHeader(token: string | null = this.cfg.token): string {
    const parts = [
      `Client="${quoteHeaderValue(CLIENT_NAME)}"`,
      `Device="${quoteHeaderValue(this.cfg.deviceName)}"`,
      `DeviceId="${quoteHeaderValue(this.cfg.deviceId)}"`,
      `Version="${quoteHeaderValue(CLIENT_VERSION)}"`,
    ];
    if (token) parts.push(`Token="${quoteHeaderValue(token)}"`);
    return `MediaBrowser ${parts.join(', ')}`;
  }

  /** Absolute URL for a server path + query. */
  url(path: string, query?: Query): string {
    const base = this.requireServer();
    const p = path.startsWith('/') ? path : `/${path}`;
    return `${base}${p}${buildQuery(query)}`;
  }

  /** Turn a server-relative URL (e.g. MediaSource.TranscodingUrl) into an absolute one. */
  absolutize(pathOrUrl: string): string {
    if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl;
    const base = this.requireServer();
    return `${base}${pathOrUrl.startsWith('/') ? '' : '/'}${pathOrUrl}`;
  }

  /** Low-level request. Returns parsed JSON, or undefined for empty (204) responses. */
  async request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
    const url = this.url(path, opts.query);
    const auth = this.authHeader();
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: auth,
      'X-Emby-Authorization': auth,
    };
    let body: BodyInit | undefined;
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(opts.body);
    }
    const res = await fetch(url, {
      method: opts.method ?? 'GET',
      headers,
      body,
      signal: opts.signal,
      keepalive: opts.keepalive,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      if (res.status === 401 && !opts.skipAuthHandler && this.cfg.token) {
        this.unauthorizedHandler?.();
      }
      throw new ApiError(res.status, url, `${opts.method ?? 'GET'} ${path} failed: ${res.status}`, text);
    }
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  /** Try the modern (10.9+) route; fall back to legacy on 404 (and vice versa for old servers). */
  private async dual<T>(modern: () => Promise<T>, legacy: () => Promise<T>): Promise<T> {
    const [first, second] = this.modern ? [modern, legacy] : [legacy, modern];
    try {
      return await first();
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return second();
      throw e;
    }
  }

  // ----- system / auth -----------------------------------------------------

  getPublicSystemInfo(): Promise<PublicSystemInfo> {
    return fetchPublicSystemInfo(this.requireServer());
  }

  /** POST /Users/AuthenticateByName. Does not mutate client config; the auth store does that. */
  async authenticateByName(serverUrl: string, username: string, password: string): Promise<AuthenticationResult> {
    const url = `${serverUrl}/Users/AuthenticateByName`;
    const auth = this.authHeader(null);
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: auth,
        'X-Emby-Authorization': auth,
      },
      body: JSON.stringify({ Username: username, Pw: password }),
    });
    if (!res.ok) {
      const msg =
        res.status === 401
          ? 'Incorrect username or password'
          : res.status === 403
            ? 'This account is not allowed to sign in'
            : `Sign-in failed (${res.status})`;
      throw new ApiError(res.status, url, msg, await res.text().catch(() => ''));
    }
    return (await res.json()) as AuthenticationResult;
  }

  /** POST /Sessions/Logout (best effort; ignores errors). */
  async logout(): Promise<void> {
    if (!this.cfg.serverUrl || !this.cfg.token) return;
    try {
      await this.request<void>('/Sessions/Logout', { method: 'POST', skipAuthHandler: true });
    } catch {
      /* ignore */
    }
  }

  getCurrentUser(): Promise<UserDto> {
    return this.request<UserDto>('/Users/Me');
  }

  // ----- browsing ----------------------------------------------------------

  /** User's library views (Movies, Shows, Music, ...). */
  getViews(signal?: AbortSignal): Promise<QueryResult<BaseItemDto>> {
    const userId = this.requireUser();
    return this.dual(
      () => this.request('/UserViews', { query: { userId }, signal }),
      () => this.request(`/Users/${userId}/Views`, { signal }),
    );
  }

  /** Continue watching / listening. */
  getResumeItems(
    opts: { limit?: number; mediaTypes?: string[]; parentId?: string; fields?: ItemFields[] } = {},
    signal?: AbortSignal,
  ): Promise<QueryResult<BaseItemDto>> {
    const userId = this.requireUser();
    const query: Query = {
      limit: opts.limit ?? 24,
      mediaTypes: opts.mediaTypes ?? ['Video'],
      parentId: opts.parentId,
      fields: opts.fields ?? DEFAULT_LIST_FIELDS,
      enableImageTypes: ['Primary', 'Backdrop', 'Thumb', 'Logo'],
      imageTypeLimit: 1,
      enableUserData: true,
    };
    return this.dual(
      () => this.request('/UserItems/Resume', { query: { ...query, userId }, signal }),
      () => this.request(`/Users/${userId}/Items/Resume`, { query, signal }),
    );
  }

  /** Latest additions in a library (returns a plain array, not a QueryResult). */
  getLatest(
    opts: { parentId?: string; limit?: number; includeItemTypes?: ItemType[]; fields?: ItemFields[]; groupItems?: boolean } = {},
    signal?: AbortSignal,
  ): Promise<BaseItemDto[]> {
    const userId = this.requireUser();
    const query: Query = {
      parentId: opts.parentId,
      limit: opts.limit ?? 24,
      includeItemTypes: opts.includeItemTypes,
      fields: opts.fields ?? DEFAULT_LIST_FIELDS,
      groupItems: opts.groupItems ?? true,
      enableImageTypes: ['Primary', 'Backdrop', 'Thumb', 'Logo'],
      imageTypeLimit: 1,
      enableUserData: true,
    };
    return this.dual(
      () => this.request('/Items/Latest', { query: { ...query, userId }, signal }),
      () => this.request(`/Users/${userId}/Items/Latest`, { query, signal }),
    );
  }

  /** Next episodes to watch across all series (or one series). */
  getNextUp(
    opts: { seriesId?: string; limit?: number; fields?: ItemFields[] } = {},
    signal?: AbortSignal,
  ): Promise<QueryResult<BaseItemDto>> {
    return this.request('/Shows/NextUp', {
      query: {
        userId: this.requireUser(),
        seriesId: opts.seriesId,
        limit: opts.limit ?? 24,
        fields: opts.fields ?? DEFAULT_LIST_FIELDS,
        enableImageTypes: ['Primary', 'Backdrop', 'Thumb', 'Logo'],
        imageTypeLimit: 1,
        enableUserData: true,
      },
      signal,
    });
  }

  /** Generic item query (library grids, filters, search). */
  getItems(params: GetItemsParams = {}, signal?: AbortSignal): Promise<QueryResult<BaseItemDto>> {
    const userId = this.requireUser();
    const query: Query = {
      parentId: params.parentId,
      includeItemTypes: params.includeItemTypes,
      excludeItemTypes: params.excludeItemTypes,
      sortBy: params.sortBy,
      sortOrder: params.sortOrder,
      startIndex: params.startIndex,
      limit: params.limit,
      searchTerm: params.searchTerm,
      fields: params.fields ?? DEFAULT_LIST_FIELDS,
      recursive: params.recursive ?? (params.includeItemTypes?.length || params.searchTerm ? true : undefined),
      filters: params.filters,
      genres: params.genres?.join('|'),
      years: params.years,
      personIds: params.personIds,
      artistIds: params.artistIds,
      albumArtistIds: params.albumArtistIds,
      albumIds: params.albumIds,
      ids: params.ids,
      isFavorite: params.isFavorite,
      enableImageTypes: params.enableImageTypes ?? ['Primary', 'Backdrop', 'Thumb', 'Logo'],
      imageTypeLimit: params.imageTypeLimit ?? 1,
      enableUserData: params.enableUserData ?? true,
      mediaTypes: params.mediaTypes,
      enableTotalRecordCount: true,
    };
    return this.dual(
      () => this.request('/Items', { query: { ...query, userId }, signal }),
      () => this.request(`/Users/${userId}/Items`, { query, signal }),
    );
  }

  /** Single item with detail fields. */
  getItem(itemId: string, signal?: AbortSignal): Promise<BaseItemDto> {
    const userId = this.requireUser();
    const query: Query = { fields: DEFAULT_DETAIL_FIELDS };
    return this.dual(
      () => this.request(`/Items/${itemId}`, { query: { ...query, userId }, signal }),
      () => this.request(`/Users/${userId}/Items/${itemId}`, { query, signal }),
    );
  }

  getSeasons(seriesId: string, signal?: AbortSignal): Promise<QueryResult<BaseItemDto>> {
    return this.request(`/Shows/${seriesId}/Seasons`, {
      query: { userId: this.requireUser(), fields: ['PrimaryImageAspectRatio', 'Overview', 'ChildCount'], enableUserData: true },
      signal,
    });
  }

  getEpisodes(
    seriesId: string,
    opts: { seasonId?: string; season?: number; startIndex?: number; limit?: number; fields?: ItemFields[] } = {},
    signal?: AbortSignal,
  ): Promise<QueryResult<BaseItemDto>> {
    return this.request(`/Shows/${seriesId}/Episodes`, {
      query: {
        userId: this.requireUser(),
        seasonId: opts.seasonId,
        season: opts.season,
        startIndex: opts.startIndex,
        limit: opts.limit,
        fields: opts.fields ?? ['Overview', 'PrimaryImageAspectRatio', 'MediaSources'],
        enableUserData: true,
        enableImageTypes: ['Primary', 'Backdrop', 'Thumb'],
        imageTypeLimit: 1,
      },
      signal,
    });
  }

  getSimilar(itemId: string, limit = 12, signal?: AbortSignal): Promise<QueryResult<BaseItemDto>> {
    return this.request(`/Items/${itemId}/Similar`, {
      query: { userId: this.requireUser(), limit, fields: DEFAULT_LIST_FIELDS },
      signal,
    });
  }

  /** Free-text search across common types. */
  search(
    term: string,
    opts: { limit?: number; includeItemTypes?: ItemType[]; startIndex?: number } = {},
    signal?: AbortSignal,
  ): Promise<QueryResult<BaseItemDto>> {
    return this.getItems(
      {
        searchTerm: term,
        recursive: true,
        limit: opts.limit ?? 50,
        startIndex: opts.startIndex,
        includeItemTypes: opts.includeItemTypes ?? [
          'Movie',
          'Series',
          'Episode',
          'BoxSet',
          'MusicAlbum',
          'MusicArtist',
          'Audio',
          'Playlist',
          'Person',
        ],
        fields: DEFAULT_LIST_FIELDS,
      },
      signal,
    );
  }

  // ----- images ------------------------------------------------------------

  /**
   * Image URL for an item with sensible fallbacks:
   * - Primary: item -> series (episodes/seasons) -> album (tracks) -> parent primary
   * - Backdrop: item backdrop -> parent backdrop
   * - Logo: item logo -> parent (series) logo
   * - Thumb: item thumb -> parent thumb -> backdrop chain
   * Returns undefined when no image exists. Includes `tag` for long-term caching.
   */
  imageUrl(item: BaseItemDto | null | undefined, type: ImageType, opts: ImageOptions = {}): string | undefined {
    if (!item || !this.cfg.serverUrl) return undefined;
    const src = resolveImageSource(item, type, opts.index ?? 0);
    if (!src) return undefined;
    return this.imageUrlById(src.itemId, src.type, { ...opts, index: src.index }, src.tag);
  }

  /** Raw image URL builder when you already know the item id (and optionally tag). */
  imageUrlById(itemId: string, type: ImageType, opts: ImageOptions = {}, tag?: string): string {
    const idx = type === 'Backdrop' && opts.index ? `/${opts.index}` : '';
    // <img> cannot send an Authorization header; Jellyfin 12 rejects unauthenticated image requests.
    return this.url(`/Items/${itemId}/Images/${type}${idx}`, {
      tag,
      maxWidth: opts.maxWidth,
      maxHeight: opts.maxHeight,
      fillWidth: opts.fillWidth,
      fillHeight: opts.fillHeight,
      quality: opts.quality ?? 90,
      format: opts.format,
      ...this.tokenQuery(),
    });
  }

  /** Avatar for a person (cast) entry. */
  personImageUrl(personId: string, tag?: string, opts: ImageOptions = {}): string | undefined {
    if (!tag || !this.cfg.serverUrl) return undefined;
    return this.imageUrlById(personId, 'Primary', opts, tag);
  }

  /** Avatar for a user. */
  userImageUrl(userId: string, tag?: string, opts: ImageOptions = {}): string | undefined {
    if (!tag || !this.cfg.serverUrl) return undefined;
    return this.url(`/Users/${userId}/Images/Primary`, {
      tag,
      maxWidth: opts.maxWidth,
      quality: opts.quality ?? 90,
      ...this.tokenQuery(),
    });
  }

  // ----- playback ----------------------------------------------------------

  /** POST /Items/{id}/PlaybackInfo with a device profile; server decides DirectPlay/Stream/Transcode. */
  getPlaybackInfo(
    itemId: string,
    deviceProfile: DeviceProfile,
    opts: PlaybackInfoOptions = {},
    signal?: AbortSignal,
  ): Promise<PlaybackInfoResponse> {
    const userId = this.requireUser();
    return this.request(`/Items/${itemId}/PlaybackInfo`, {
      method: 'POST',
      query: { userId },
      body: {
        UserId: userId,
        DeviceProfile: deviceProfile,
        MediaSourceId: opts.mediaSourceId,
        StartTimeTicks: opts.startTimeTicks,
        AudioStreamIndex: opts.audioStreamIndex,
        SubtitleStreamIndex: opts.subtitleStreamIndex,
        MaxStreamingBitrate: opts.maxStreamingBitrate ?? deviceProfile.MaxStreamingBitrate,
        EnableDirectPlay: opts.enableDirectPlay ?? true,
        EnableDirectStream: opts.enableDirectStream ?? true,
        EnableTranscoding: opts.enableTranscoding ?? true,
        AllowVideoStreamCopy: opts.allowVideoStreamCopy ?? true,
        AllowAudioStreamCopy: opts.allowAudioStreamCopy ?? true,
        AutoOpenLiveStream: opts.autoOpenLiveStream ?? true,
      },
      signal,
    });
  }

  /** Common query params every stream URL needs (auth via ApiKey/api_key since <video> can't send headers). */
  private streamAuth(): Query {
    return { ...this.tokenQuery(), DeviceId: this.cfg.deviceId };
  }

  /** Direct (static) file stream: /Videos/{id}/stream?static=true */
  directStreamUrl(itemId: string, opts: StreamUrlOptions = {}): string {
    const ext = opts.container ? `.${opts.container.split(',')[0]}` : '';
    return this.url(`/Videos/${itemId}/stream${ext}`, {
      static: true,
      MediaSourceId: opts.mediaSourceId,
      PlaySessionId: opts.playSessionId,
      ...this.streamAuth(),
      ...opts.extra,
    });
  }

  /** HLS master playlist built client-side: /Videos/{id}/master.m3u8 */
  hlsUrl(itemId: string, opts: HlsUrlOptions = {}): string {
    return this.url(`/Videos/${itemId}/master.m3u8`, {
      MediaSourceId: opts.mediaSourceId ?? itemId,
      PlaySessionId: opts.playSessionId,
      VideoCodec: opts.videoCodec ?? 'h264',
      AudioCodec: opts.audioCodec ?? 'aac',
      AudioStreamIndex: opts.audioStreamIndex,
      SubtitleStreamIndex: opts.subtitleStreamIndex,
      SubtitleMethod: opts.subtitleMethod,
      StartTimeTicks: opts.startTimeTicks,
      MaxStreamingBitrate: opts.maxStreamingBitrate,
      TranscodingMaxAudioChannels: opts.transcodingMaxAudioChannels ?? 2,
      SegmentContainer: opts.segmentContainer ?? 'ts',
      BreakOnNonKeyFrames: true,
      ...this.streamAuth(),
      ...opts.extra,
    });
  }

  /**
   * Best URL for a MediaSource returned by getPlaybackInfo:
   * TranscodingUrl (server-built; token appended if missing) if present, else direct static stream.
   */
  mediaSourceUrl(itemId: string, source: MediaSourceInfo, playSessionId?: string): { url: string; isHls: boolean; method: 'DirectPlay' | 'DirectStream' | 'Transcode' } {
    if (source.TranscodingUrl && !(source.SupportsDirectPlay || source.SupportsDirectStream)) {
      return {
        url: this.withToken(this.absolutize(source.TranscodingUrl)),
        isHls: source.TranscodingSubProtocol === 'hls' || /\.m3u8/i.test(source.TranscodingUrl),
        method: 'Transcode',
      };
    }
    return {
      url: this.directStreamUrl(itemId, { mediaSourceId: source.Id, playSessionId, container: source.Container }),
      isHls: false,
      method: source.SupportsDirectPlay ? 'DirectPlay' : 'DirectStream',
    };
  }

  /** Universal audio endpoint (server direct-plays or transcodes as needed). */
  audioUrl(itemId: string, opts: AudioUrlOptions = {}): string {
    return this.url(`/Audio/${itemId}/universal`, {
      UserId: this.cfg.userId ?? undefined,
      MaxStreamingBitrate: opts.maxStreamingBitrate ?? 140_000_000,
      Container: opts.container ?? DEFAULT_AUDIO_DIRECT_CONTAINERS,
      TranscodingContainer: opts.transcodingContainer ?? 'mp3',
      TranscodingProtocol: opts.transcodingProtocol ?? 'http',
      AudioCodec: opts.audioCodec ?? 'mp3',
      PlaySessionId: opts.playSessionId,
      StartTimeTicks: opts.startTimeTicks,
      EnableRedirection: true,
      EnableRemoteMedia: false,
      ...this.streamAuth(),
    });
  }

  /**
   * Subtitle URL. External/text subtitles: prefer stream.DeliveryUrl from PlaybackInfo,
   * otherwise build /Videos/{id}/{mediaSourceId}/Subtitles/{index}/0/Stream.{format}.
   */
  subtitleUrl(
    itemId: string,
    mediaSourceId: string,
    stream: Pick<MediaStream, 'Index' | 'DeliveryUrl'> | number,
    format: 'vtt' | 'srt' | 'ass' | 'ssa' = 'vtt',
  ): string {
    if (typeof stream !== 'number' && stream.DeliveryUrl) {
      const abs = this.absolutize(stream.DeliveryUrl);
      return this.withToken(abs);
    }
    const index = typeof stream === 'number' ? stream : stream.Index;
    return this.url(`/Videos/${itemId}/${mediaSourceId}/Subtitles/${index}/0/Stream.${format}`, {
      ...this.tokenQuery(),
    });
  }

  /** Trickplay / chapter image URL helper. */
  chapterImageUrl(itemId: string, chapterIndex: number, tag?: string, maxWidth = 400): string {
    return this.url(`/Items/${itemId}/Images/Chapter/${chapterIndex}`, { tag, maxWidth, quality: 80, ...this.tokenQuery() });
  }

  reportPlaybackStart(info: PlaybackProgressInfo): Promise<void> {
    return this.request('/Sessions/Playing', { method: 'POST', body: info });
  }

  reportPlaybackProgress(info: PlaybackProgressInfo): Promise<void> {
    return this.request('/Sessions/Playing/Progress', { method: 'POST', body: info });
  }

  /** Uses keepalive by default so it survives page unload. */
  reportPlaybackStopped(info: PlaybackStopInfo, keepalive = true): Promise<void> {
    return this.request('/Sessions/Playing/Stopped', { method: 'POST', body: info, keepalive });
  }

  /** Stop server-side transcoding for this device/session. */
  stopEncoding(playSessionId?: string): Promise<void> {
    return this.request('/Videos/ActiveEncodings', {
      method: 'DELETE',
      query: { deviceId: this.cfg.deviceId, playSessionId },
    });
  }

  // ----- user data ---------------------------------------------------------

  markPlayed(itemId: string): Promise<UserItemDataDto> {
    const userId = this.requireUser();
    return this.dual(
      () => this.request(`/UserPlayedItems/${itemId}`, { method: 'POST', query: { userId } }),
      () => this.request(`/Users/${userId}/PlayedItems/${itemId}`, { method: 'POST' }),
    );
  }

  markUnplayed(itemId: string): Promise<UserItemDataDto> {
    const userId = this.requireUser();
    return this.dual(
      () => this.request(`/UserPlayedItems/${itemId}`, { method: 'DELETE', query: { userId } }),
      () => this.request(`/Users/${userId}/PlayedItems/${itemId}`, { method: 'DELETE' }),
    );
  }

  setFavorite(itemId: string, favorite: boolean): Promise<UserItemDataDto> {
    const userId = this.requireUser();
    const method = favorite ? 'POST' : 'DELETE';
    return this.dual(
      () => this.request(`/UserFavoriteItems/${itemId}`, { method, query: { userId } }),
      () => this.request(`/Users/${userId}/FavoriteItems/${itemId}`, { method }),
    );
  }

  /** Toggle favorite given current state; returns new user data. */
  toggleFavorite(item: Pick<BaseItemDto, 'Id' | 'UserData'>): Promise<UserItemDataDto> {
    return this.setFavorite(item.Id, !item.UserData?.IsFavorite);
  }
}

// ---------------------------------------------------------------------------
// Image fallback resolution (pure; exported for tests / other helpers)
// ---------------------------------------------------------------------------

export function resolveImageSource(
  item: BaseItemDto,
  type: ImageType,
  index = 0,
): { itemId: string; type: ImageType; tag: string; index: number } | undefined {
  const tags = item.ImageTags ?? {};
  switch (type) {
    case 'Backdrop': {
      const own = item.BackdropImageTags?.[index] ?? item.BackdropImageTags?.[0];
      if (own) return { itemId: item.Id, type, tag: own, index: item.BackdropImageTags?.[index] ? index : 0 };
      const parent = item.ParentBackdropImageTags?.[0];
      if (parent && item.ParentBackdropItemId) return { itemId: item.ParentBackdropItemId, type, tag: parent, index: 0 };
      return undefined;
    }
    case 'Logo': {
      if (tags.Logo) return { itemId: item.Id, type, tag: tags.Logo, index: 0 };
      if (item.ParentLogoImageTag && item.ParentLogoItemId)
        return { itemId: item.ParentLogoItemId, type, tag: item.ParentLogoImageTag, index: 0 };
      return undefined;
    }
    case 'Thumb': {
      if (tags.Thumb) return { itemId: item.Id, type, tag: tags.Thumb, index: 0 };
      if (item.ParentThumbImageTag && item.ParentThumbItemId)
        return { itemId: item.ParentThumbItemId, type, tag: item.ParentThumbImageTag, index: 0 };
      return resolveImageSource(item, 'Backdrop', 0);
    }
    case 'Primary': {
      if (tags.Primary) return { itemId: item.Id, type, tag: tags.Primary, index: 0 };
      if (item.SeriesPrimaryImageTag && item.SeriesId)
        return { itemId: item.SeriesId, type, tag: item.SeriesPrimaryImageTag, index: 0 };
      if (item.AlbumPrimaryImageTag && item.AlbumId)
        return { itemId: item.AlbumId, type, tag: item.AlbumPrimaryImageTag, index: 0 };
      if (item.ParentPrimaryImageTag && item.ParentPrimaryImageItemId)
        return { itemId: item.ParentPrimaryImageItemId, type, tag: item.ParentPrimaryImageTag, index: 0 };
      return undefined;
    }
    default: {
      const tag = tags[type];
      return tag ? { itemId: item.Id, type, tag, index: 0 } : undefined;
    }
  }
}

/** Shared singleton. Configured by src/store/auth.ts; use via `useApi()` in components. */
export const api = new JellyfinClient();

/** Convenience wrapper so pages can call `imageUrl(item, 'Primary', {maxWidth: 400})`. */
export function imageUrl(item: BaseItemDto | null | undefined, type: ImageType, opts?: ImageOptions): string | undefined {
  return api.imageUrl(item, type, opts);
}
