// OWNER: arr integration. Typed Radarr / Sonarr v3 API client, called straight from the browser (no proxy).
//
// - Auth: `X-Api-Key` header on every API call (never the query string). Only local artwork URLs
//   (/MediaCover/...) carry `?apikey=` because <img> cannot send headers; `redactArr` masks it wherever text is shown.
// - Every call has a 10 s timeout (AbortController) linked to react-query's signal.
// - Failures become an `ArrError` with a `kind` the UI can explain in plain English:
//     network  : unreachable host, wrong port, blocked mixed content (https page -> http server), DNS, ...
//     cors     : the server answered but did not allow this origin. Detected by repeating the request with
//                `mode: 'no-cors'`: an opaque success there while the CORS request threw TypeError means CORS.
//     auth     : 401/403, wrong API key.
//     notfound : 404 on the API root, wrong base URL or not a v3 API (e.g. Sonarr v2, or missing URL base).
//     timeout, http (other status), badresponse (HTML instead of JSON: not Radarr/Sonarr), exists (already added).
// - Parsing is defensive: v3, v4 and v5 differ in small ways (queue paging, quality nesting, missing fields).
import type {
  ArrEpisode,
  ArrImage,
  ArrMovie,
  ArrSeason,
  ArrRelease,
  ArrSeries,
  ArrService,
  CalendarEntry,
  CommandResult,
  MissingEntry,
  MovieFileInfo,
  QualityProfile,
  QueueItem,
  QueueState,
  RawJson,
  ReleaseProtocol,
  ReleaseTarget,
  RootFolder,
  SonarrMonitor,
  SystemStatus,
} from './types';
import { SERVICE_DEFAULT_PORT, SERVICE_LABEL } from './types';
import { episodeCode, missingSummary, multiEpisodeLabel, seasonFromRelease, seriesFromRelease } from './sonarrNames';
import type { ArrServiceConfig } from './store';

export const ARR_TIMEOUT_MS = 10_000;
/** An interactive search asks every indexer live; Sonarr/Radarr can take a minute. */
export const RELEASE_SEARCH_TIMEOUT_MS = 90_000;
/** Handing a release to the download client is one quick call, but the client may be slow to answer. */
export const RELEASE_GRAB_TIMEOUT_MS = 30_000;

// ---------------------------------------------------------------------------
// URL helpers
// ---------------------------------------------------------------------------

/**
 * "192.168.1.5:7878/" -> "http://192.168.1.5:7878"; "https://host/radarr/api/v3" -> "https://host/radarr".
 * Adds http:// when the scheme is missing, drops query/hash, trailing slashes and a pasted /api or /api/v3 suffix.
 * Returns '' for input that is not a URL.
 */
export function normalizeArrUrl(input: string): string {
  let s = input.trim();
  if (!s) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `http://${s}`;
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    let path = u.pathname.replace(/\/+$/, '');
    path = path.replace(/\/api(\/v\d+)?$/i, '');
    return `${u.protocol}//${u.host}${path}`;
  } catch {
    return '';
  }
}

/** True when this page is https and the target is http (browsers may block it as mixed content). */
export function isMixed(url: string): boolean {
  if (typeof location === 'undefined' || location.protocol !== 'https:') return false;
  try {
    const u = new URL(url);
    return u.protocol === 'http:' && u.hostname !== 'localhost' && u.hostname !== '127.0.0.1' && u.hostname !== '[::1]';
  } catch {
    return false;
  }
}

/** Mask API keys in any text before it is shown, copied or logged. */
export function redactArr(text: string, keys: string[] = []): string {
  let out = text.replace(/([?&]apikey=)[^&#\s]*/gi, '$1***');
  for (const k of keys) if (k && k.length >= 4) out = out.split(k).join('***');
  return out;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type ArrErrorKind = 'network' | 'cors' | 'auth' | 'notfound' | 'timeout' | 'http' | 'badresponse' | 'exists' | 'config';

export class ArrError extends Error {
  readonly kind: ArrErrorKind;
  readonly status?: number;
  readonly service: ArrService;
  /** Server-side validation messages (400). */
  readonly details: string[];
  /** https page + http target. */
  readonly mixed: boolean;
  constructor(service: ArrService, kind: ArrErrorKind, message: string, opts: { status?: number; details?: string[]; mixed?: boolean } = {}) {
    super(message);
    this.name = 'ArrError';
    this.service = service;
    this.kind = kind;
    this.status = opts.status;
    this.details = opts.details ?? [];
    this.mixed = opts.mixed ?? false;
  }
}

export function isArrError(e: unknown): e is ArrError {
  return e instanceof ArrError;
}

export interface ArrExplanation {
  title: string;
  detail: string;
  fixes: string[];
}

/** Plain-English explanation of a failure, for Settings > Test connection and error states. */
export function explainArrError(err: unknown, service: ArrService, url?: string): ArrExplanation {
  const name = SERVICE_LABEL[service];
  const port = SERVICE_DEFAULT_PORT[service];
  if (!(err instanceof ArrError)) {
    return { title: `${name} request failed`, detail: err instanceof Error ? err.message : String(err), fixes: [] };
  }
  switch (err.kind) {
    case 'config':
      return { title: `${name} is not set up`, detail: err.message, fixes: [`Enter the ${name} address and API key in Settings > Integrations.`] };
    case 'cors':
      return {
        title: 'Blocked by CORS',
        detail: `${name} answered, but the browser blocked the reply because ${name} did not allow this app's origin (${
          typeof location !== 'undefined' ? location.origin : 'this site'
        }) to call it.`,
        fixes: [
          `CORS can't be fixed from the browser. Put a tiny reverse proxy in front of ${name} that adds the CORS headers (tap "Fix CORS" for copy-paste Caddy / nginx / Docker snippets), then use the proxy's address here.`,
          `Or serve ${name} under the same address as Jellyglass (same origin needs no CORS).`,
        ],
      };
    case 'network':
      return {
        title: `Can't reach ${name}`,
        detail: err.mixed
          ? `No response from ${url ?? 'the server'}. This page is https and ${name} is plain http, so the browser may also be blocking it as mixed content.`
          : `No response from ${url ?? 'the server'}.`,
        fixes: [
          `Check the address and port (${name}'s default port is ${port}) and that ${name} is running.`,
          'Make sure this device is on the same network (or VPN) as the server.',
          ...(err.mixed
            ? [
                `Mixed content: give ${name} an https address (reverse proxy with a certificate), or allow "Insecure content" for this site in the browser's site settings. Jellyfin works the same way on your device if it is http too.`,
              ]
            : []),
        ],
      };
    case 'timeout':
      return {
        title: `${name} did not answer in ${ARR_TIMEOUT_MS / 1000} s`,
        detail: 'The server is very slow or the address points to a host that drops the connection.',
        fixes: [`Check the address and that ${name} is not busy (large library scan).`, 'Try again.'],
      };
    case 'auth':
      return {
        title: 'Invalid API key',
        detail: `${name} rejected the API key (HTTP ${err.status ?? 401}).`,
        fixes: [`Copy the key from ${name} > Settings > General > Security > API Key and paste it again (no spaces).`],
      };
    case 'notfound':
      return {
        title: 'Wrong address or API version',
        detail: `${name} answered 404 for /api/v3. Either the address is missing the URL base, or this is not ${name} v3 or newer.`,
        fixes: [
          `If ${name} has a URL base (Settings > General > URL Base, e.g. /${service}), include it: http://host:${port}/${service}.`,
          `Jellyglass needs ${name} v3 or newer (v4/v5 are fine).`,
        ],
      };
    case 'badresponse':
      return {
        title: `That address doesn't look like ${name}`,
        detail: err.message,
        fixes: [`Point it at ${name} itself (default port ${port}), not at Jellyfin, a dashboard or a login page.`],
      };
    case 'exists':
      return { title: `Already in ${name}`, detail: err.message, fixes: [] };
    default:
      return {
        title: `${name} returned an error${err.status ? ` (HTTP ${err.status})` : ''}`,
        detail: [err.message, ...err.details].filter(Boolean).join(' '),
        fixes: ['Try again. If it keeps failing, check the logs in ' + name + ' (System > Logs).'],
      };
  }
}

// ---------------------------------------------------------------------------
// Request core
// ---------------------------------------------------------------------------

type Query = Record<string, string | number | boolean | undefined | null>;

export interface ArrRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  query?: Query;
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export function apiUrl(cfg: Pick<ArrServiceConfig, 'url'>, path: string, query?: Query): string {
  const u = new URL(`${cfg.url}/api/v3${path.startsWith('/') ? path : `/${path}`}`);
  for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
  return u.href;
}

/** Did the request fail because of CORS? A no-cors request to the same URL succeeds (opaque) when the server is up. */
async function probeCors(url: string): Promise<boolean> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 5000);
  try {
    const r = await fetch(url, { mode: 'no-cors', credentials: 'omit', cache: 'no-store', signal: ctrl.signal });
    return r.type === 'opaque' || r.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}

function messagesFrom(body: unknown): string[] {
  if (Array.isArray(body)) {
    return body
      .map((e) => (e && typeof e === 'object' ? String((e as RawJson).errorMessage ?? (e as RawJson).message ?? '') : String(e)))
      .filter(Boolean);
  }
  if (body && typeof body === 'object') {
    const o = body as RawJson;
    const m = o.message ?? o.error ?? o.description;
    return m ? [String(m)] : [];
  }
  return typeof body === 'string' && body && !body.trimStart().startsWith('<') ? [body.slice(0, 300)] : [];
}

function looksLikeExists(body: unknown, msgs: string[]): boolean {
  if (Array.isArray(body) && body.some((e) => e && typeof e === 'object' && /Exists|AlreadyExists/i.test(String((e as RawJson).errorCode ?? '')))) return true;
  return msgs.some((m) => /already (been )?(added|exists)|already in/i.test(m));
}

export async function arrRequest<T>(service: ArrService, cfg: ArrServiceConfig | null, path: string, opts: ArrRequestOptions = {}): Promise<T> {
  if (!cfg || !cfg.url || !cfg.apiKey) throw new ArrError(service, 'config', `${SERVICE_LABEL[service]} address or API key missing.`);
  const url = apiUrl(cfg, path, opts.query);
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, opts.timeoutMs ?? ARR_TIMEOUT_MS);
  const onAbort = () => ctrl.abort();
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  if (opts.signal?.aborted) ctrl.abort();
  const headers: Record<string, string> = { 'X-Api-Key': cfg.apiKey, Accept: 'application/json' };
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  let res: Response;
  try {
    res = await fetch(url, {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      credentials: 'omit',
      cache: 'no-store',
      signal: ctrl.signal,
    });
  } catch (err) {
    if (opts.signal?.aborted) throw err; // react-query cancelled it: not an error to explain
    if (timedOut) throw new ArrError(service, 'timeout', `No answer within ${(opts.timeoutMs ?? ARR_TIMEOUT_MS) / 1000} s.`, { mixed: isMixed(url) });
    // TypeError "Failed to fetch": unreachable, mixed content or CORS. Tell them apart with a no-cors probe.
    const cors = await probeCors(url);
    throw new ArrError(
      service,
      cors ? 'cors' : 'network',
      cors ? `${SERVICE_LABEL[service]} did not send CORS headers for this origin.` : `Could not connect to ${cfg.url}.`,
      { mixed: isMixed(url) },
    );
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
  }

  const text = await res.text().catch(() => '');
  const type = res.headers.get('content-type') ?? '';
  let body: unknown = undefined;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  if (res.status === 401 || res.status === 403) throw new ArrError(service, 'auth', 'API key rejected.', { status: res.status });
  if (!res.ok) {
    const msgs = messagesFrom(body);
    if (res.status === 404 && (path === '/system/status' || typeof body !== 'object')) {
      throw new ArrError(service, 'notfound', `Not found: ${redactArr(url)}`, { status: 404 });
    }
    if ((res.status === 400 || res.status === 409) && looksLikeExists(body, msgs)) {
      throw new ArrError(service, 'exists', msgs[0] ?? 'Already added.', { status: res.status, details: msgs });
    }
    throw new ArrError(service, res.status === 404 ? 'notfound' : 'http', msgs[0] ?? `HTTP ${res.status}`, { status: res.status, details: msgs.slice(1) });
  }
  if (text && typeof body === 'string') {
    // 200 with HTML: a SPA / login page / other app at that address.
    throw new ArrError(service, 'badresponse', `Expected JSON from ${redactArr(url)} but got ${type.split(';')[0] || 'text'}.`, { status: res.status });
  }
  return body as T;
}

// ---------------------------------------------------------------------------
// Defensive parsing
// ---------------------------------------------------------------------------

const isObj = (v: unknown): v is RawJson => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : typeof v === 'number' ? String(v) : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : undefined);
const bool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
/** Paged v3 endpoints return { records }, a few older builds return a bare array. */
const records = (v: unknown): unknown[] => (Array.isArray(v) ? v : isObj(v) ? arr(v.records) : []);

function parseImages(v: unknown): ArrImage[] {
  return arr(v)
    .filter(isObj)
    .map((i) => ({ coverType: str(i.coverType) ?? 'unknown', url: str(i.url), remoteUrl: str(i.remoteUrl) }))
    .filter((i) => i.url || i.remoteUrl);
}

/** "Bluray-1080p": v3/v4/v5 all nest it as quality.quality.name. */
function qualityName(v: unknown): string | undefined {
  if (!isObj(v)) return undefined;
  const q = v.quality;
  if (isObj(q)) return str(q.name);
  return str(v.name);
}

export function parseMovie(v: unknown): ArrMovie | null {
  if (!isObj(v)) return null;
  const title = str(v.title);
  if (!title) return null;
  const mf = isObj(v.movieFile) ? v.movieFile : undefined;
  const movieFile: MovieFileInfo | undefined = mf ? { quality: qualityName(mf.quality), size: num(mf.size), relativePath: str(mf.relativePath) } : undefined;
  const id = num(v.id);
  return {
    kind: 'movie',
    id: id && id > 0 ? id : undefined,
    title,
    year: num(v.year) || undefined,
    tmdbId: num(v.tmdbId) || undefined,
    imdbId: str(v.imdbId),
    overview: str(v.overview),
    images: parseImages(v.images),
    monitored: bool(v.monitored),
    hasFile: bool(v.hasFile) ?? (movieFile ? true : undefined),
    isAvailable: bool(v.isAvailable),
    status: str(v.status),
    sizeOnDisk: num(v.sizeOnDisk) ?? (isObj(v.statistics) ? num(v.statistics.sizeOnDisk) : undefined),
    qualityProfileId: num(v.qualityProfileId),
    minimumAvailability: str(v.minimumAvailability),
    inCinemas: str(v.inCinemas),
    digitalRelease: str(v.digitalRelease),
    physicalRelease: str(v.physicalRelease),
    movieFile,
    raw: v,
  };
}

function parseStats(v: unknown) {
  if (!isObj(v)) return undefined;
  return {
    episodeFileCount: num(v.episodeFileCount),
    episodeCount: num(v.episodeCount),
    totalEpisodeCount: num(v.totalEpisodeCount),
    sizeOnDisk: num(v.sizeOnDisk),
    seasonCount: num(v.seasonCount),
    percentOfEpisodes: num(v.percentOfEpisodes),
  };
}

export function parseSeries(v: unknown): ArrSeries | null {
  if (!isObj(v)) return null;
  const title = str(v.title);
  if (!title) return null;
  const seasons: ArrSeason[] = arr(v.seasons)
    .filter(isObj)
    .map((s) => ({ seasonNumber: num(s.seasonNumber) ?? 0, monitored: s.monitored === true, statistics: parseStats(s.statistics) }))
    .sort((a, b) => a.seasonNumber - b.seasonNumber);
  const id = num(v.id);
  return {
    kind: 'series',
    id: id && id > 0 ? id : undefined,
    title,
    year: num(v.year) || undefined,
    tvdbId: num(v.tvdbId) || undefined,
    tmdbId: num(v.tmdbId) || undefined,
    imdbId: str(v.imdbId),
    overview: str(v.overview),
    images: parseImages(v.images),
    monitored: bool(v.monitored),
    status: str(v.status),
    network: str(v.network),
    seriesType: str(v.seriesType),
    seasonFolder: bool(v.seasonFolder),
    seasons,
    statistics: parseStats(v.statistics),
    qualityProfileId: num(v.qualityProfileId),
    raw: v,
  };
}

export function parseEpisode(v: unknown): ArrEpisode | null {
  if (!isObj(v)) return null;
  const id = num(v.id);
  if (!id) return null;
  return {
    id,
    seriesId: num(v.seriesId),
    seasonNumber: num(v.seasonNumber),
    episodeNumber: num(v.episodeNumber),
    title: str(v.title),
    airDateUtc: str(v.airDateUtc) ?? str(v.airDate),
    monitored: bool(v.monitored),
    hasFile: bool(v.hasFile),
    series: parseSeries(v.series) ?? undefined,
  };
}

export { episodeCode };

/** Series list, cached per server for a minute: only fetched when a Sonarr reply omits the embedded `series` object. */
const seriesListCache = new Map<string, { at: number; p: Promise<Map<number, ArrSeries>> }>();
async function seriesById(cfg: Cfg, signal?: AbortSignal): Promise<Map<number, ArrSeries>> {
  const hit = seriesListCache.get(cfg?.url ?? '');
  if (hit && Date.now() - hit.at < 60_000) return hit.p;
  const p = arrRequest<unknown>('sonarr', cfg, '/series', { signal }).then((v) => {
    const m = new Map<number, ArrSeries>();
    for (const s of arr(v).map(parseSeries)) if (s?.id) m.set(s.id, s);
    return m;
  });
  seriesListCache.set(cfg?.url ?? '', { at: Date.now(), p });
  p.catch(() => seriesListCache.delete(cfg?.url ?? ''));
  return p;
}

/** Sonarr should embed `series` (includeSeries=true); when it only sends `seriesId`, resolve it from /series. Failure leaves the record as is. */
async function lookupSeriesFor(cfg: Cfg, need: boolean, signal?: AbortSignal): Promise<Map<number, ArrSeries> | undefined> {
  if (!need) return undefined;
  try {
    return await seriesById(cfg, signal);
  } catch {
    return undefined;
  }
}

function queueState(v: RawJson): QueueState {
  const status = (str(v.status) ?? '').toLowerCase();
  const tracked = (str(v.trackedDownloadStatus) ?? '').toLowerCase();
  const tstate = (str(v.trackedDownloadState) ?? '').toLowerCase();
  if (status === 'failed' || tracked === 'error' || tstate === 'failedpending' || tstate === 'failed') return 'failed';
  if (tracked === 'warning' || status === 'warning') return 'warning';
  if (tstate === 'importpending' || tstate === 'importing' || tstate === 'importblocked') return 'importing';
  if (status === 'completed' || tstate === 'imported') return 'completed';
  if (status === 'paused') return 'paused';
  if (status === 'queued' || status === 'delay' || status === 'downloadclientunavailable') return 'queued';
  if (status === 'downloading') return 'downloading';
  return status ? 'unknown' : 'queued';
}

export function parseQueueItem(service: ArrService, v: unknown, seriesLookup?: Map<number, ArrSeries>): QueueItem | null {
  if (!isObj(v)) return null;
  const id = num(v.id);
  if (id === undefined) return null;
  const movie = service === 'radarr' ? parseMovie(v.movie) : null;
  const seriesId = service === 'sonarr' ? num(v.seriesId) : undefined;
  const series = service === 'sonarr' ? (parseSeries(v.series) ?? (seriesId !== undefined ? seriesLookup?.get(seriesId) : undefined) ?? null) : null;
  const ep = isObj(v.episode) ? v.episode : undefined;
  const size = num(v.size);
  const sizeLeft = num(v.sizeleft) ?? num(v.sizeLeft);
  const progress = size && size > 0 && sizeLeft !== undefined ? Math.min(1, Math.max(0, 1 - sizeLeft / size)) : undefined;
  const messages = arr(v.statusMessages)
    .filter(isObj)
    .flatMap((m) => {
      const msgs = arr(m.messages).map(str).filter((s): s is string => !!s);
      return msgs.length ? msgs : [str(m.title)].filter((s): s is string => !!s);
    });
  const title = str(v.title) ?? 'Unknown release';
  // Primary line = series (never the episode); secondary = "S01E03 · Episode title", "S01E01-E03" (multi-episode) or "Season 1" (pack).
  const season = ep ? num(ep.seasonNumber) : (num(v.seasonNumber) ?? seasonFromRelease(title));
  const epLabel =
    service !== 'sonarr'
      ? undefined
      : multiEpisodeLabel(title) ??
        (ep ? [episodeCode(season, num(ep.episodeNumber)), str(ep.title)].filter(Boolean).join(' · ') : season !== undefined ? `Season ${season}` : undefined);
  return {
    service,
    id,
    title,
    mediaTitle: movie?.title ?? series?.title ?? (service === 'sonarr' ? seriesFromRelease(title) : undefined) ?? title,
    seriesId,
    episodeLabel: epLabel || undefined,
    state: queueState(v),
    rawStatus: str(v.status),
    size,
    sizeLeft,
    progress,
    timeLeft: str(v.timeleft) ?? str(v.timeLeft),
    estimatedCompletionTime: str(v.estimatedCompletionTime),
    protocol: str(v.protocol),
    downloadClient: str(v.downloadClient),
    indexer: str(v.indexer),
    quality: qualityName(v.quality),
    messages,
    errorMessage: str(v.errorMessage),
    images: movie?.images ?? series?.images ?? [],
  };
}

// ---------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------

type Cfg = ArrServiceConfig | null;

export async function getSystemStatus(service: ArrService, cfg: Cfg, signal?: AbortSignal): Promise<SystemStatus> {
  const v = await arrRequest<unknown>(service, cfg, '/system/status', { signal });
  if (!isObj(v) || (!str(v.version) && !str(v.appName))) {
    throw new ArrError(service, 'badresponse', 'The reply has no version/appName, so this is probably not Radarr or Sonarr.');
  }
  return { appName: str(v.appName) ?? SERVICE_LABEL[service], version: str(v.version) ?? '?', instanceName: str(v.instanceName), urlBase: str(v.urlBase) };
}

export interface TestResult {
  ok: boolean;
  status?: SystemStatus;
  error?: ArrError;
  /** Wrong app at that address (e.g. Sonarr's address in the Radarr row). */
  wrongApp?: boolean;
  explanation?: ArrExplanation;
}

export async function testConnection(service: ArrService, cfg: ArrServiceConfig): Promise<TestResult> {
  try {
    const status = await getSystemStatus(service, cfg);
    const wrongApp = !!status.appName && !status.appName.toLowerCase().includes(service);
    return { ok: !wrongApp, status, wrongApp };
  } catch (e) {
    let error = e instanceof ArrError ? e : new ArrError(service, 'http', e instanceof Error ? e.message : String(e));
    if (error.kind === 'cors') error = await refineCors(service, cfg, error);
    return { ok: false, error, explanation: explainArrError(error, service, cfg.url) };
  }
}

/**
 * A preflighted request (X-Api-Key) failed CORS. Repeat it as a "simple" request with no key and no custom headers:
 * if that reply is readable, the server does send CORS headers for simple requests, and its status tells more:
 * 404 = wrong address / not Radarr/Sonarr, HTML = some other web app; 401 = it IS the API, only the preflight is refused.
 */
async function refineCors(service: ArrService, cfg: ArrServiceConfig, err: ArrError): Promise<ArrError> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 5000);
  try {
    const res = await fetch(apiUrl(cfg, '/system/status'), { credentials: 'omit', cache: 'no-store', signal: ctrl.signal });
    const type = res.headers.get('content-type') ?? '';
    if (res.status === 404) return new ArrError(service, 'notfound', `Not found: ${apiUrl(cfg, '/system/status')}`, { status: 404 });
    if (res.ok && !type.includes('json')) return new ArrError(service, 'badresponse', `Expected JSON but got ${type.split(';')[0] || 'text'}.`, { status: res.status });
    return err;
  } catch {
    return err;
  } finally {
    clearTimeout(t);
  }
}

export async function getQualityProfiles(service: ArrService, cfg: Cfg, signal?: AbortSignal): Promise<QualityProfile[]> {
  const v = await arrRequest<unknown>(service, cfg, '/qualityprofile', { signal });
  return arr(v)
    .filter(isObj)
    .map((p) => ({ id: num(p.id) ?? 0, name: str(p.name) ?? `Profile ${String(p.id)}` }))
    .filter((p) => p.id > 0);
}

export async function getRootFolders(service: ArrService, cfg: Cfg, signal?: AbortSignal): Promise<RootFolder[]> {
  const v = await arrRequest<unknown>(service, cfg, '/rootfolder', { signal });
  return arr(v)
    .filter(isObj)
    .map((f) => ({ id: num(f.id) ?? 0, path: str(f.path) ?? '', freeSpace: num(f.freeSpace), accessible: bool(f.accessible) }))
    .filter((f) => f.path);
}

export async function lookupMovies(cfg: Cfg, term: string, signal?: AbortSignal): Promise<ArrMovie[]> {
  const v = await arrRequest<unknown>('radarr', cfg, '/movie/lookup', { query: { term }, signal });
  return arr(v).map(parseMovie).filter((m): m is ArrMovie => !!m);
}

export async function lookupSeries(cfg: Cfg, term: string, signal?: AbortSignal): Promise<ArrSeries[]> {
  const v = await arrRequest<unknown>('sonarr', cfg, '/series/lookup', { query: { term }, signal });
  return arr(v).map(parseSeries).filter((s): s is ArrSeries => !!s);
}

export interface AddMovieOptions {
  qualityProfileId: number;
  rootFolderPath: string;
  monitored: boolean;
  minimumAvailability: string;
  searchForMovie: boolean;
}

/** POST /movie. Starts from the lookup resource (what the Radarr UI sends) and overrides the chosen options. */
export async function addMovie(cfg: Cfg, movie: ArrMovie, o: AddMovieOptions): Promise<ArrMovie> {
  const { id: _id, ...base } = movie.raw;
  const body = {
    ...base,
    title: movie.title,
    year: movie.year,
    tmdbId: movie.tmdbId,
    qualityProfileId: o.qualityProfileId,
    rootFolderPath: o.rootFolderPath,
    monitored: o.monitored,
    minimumAvailability: o.minimumAvailability,
    images: movie.raw.images ?? [],
    addOptions: { searchForMovie: o.searchForMovie, monitor: o.monitored ? 'movieOnly' : 'none' },
  };
  const v = await arrRequest<unknown>('radarr', cfg, '/movie', { method: 'POST', body });
  return parseMovie(v) ?? movie;
}

export interface AddSeriesOptions {
  qualityProfileId: number;
  rootFolderPath: string;
  monitored: boolean;
  monitor: SonarrMonitor;
  seriesType: string;
  seasonFolder: boolean;
  searchForMissingEpisodes: boolean;
}

/** Season monitored flags matching a Sonarr monitor mode (Sonarr also applies addOptions.monitor itself). */
export function seasonsForMonitor(seasons: ArrSeason[], monitor: SonarrMonitor): Array<{ seasonNumber: number; monitored: boolean }> {
  const real = seasons.filter((s) => s.seasonNumber > 0).map((s) => s.seasonNumber);
  const first = real.length ? Math.min(...real) : 1;
  const last = real.length ? Math.max(...real) : 1;
  return seasons.map((s) => ({
    seasonNumber: s.seasonNumber,
    monitored:
      monitor === 'none'
        ? false
        : s.seasonNumber === 0
          ? false
          : monitor === 'firstSeason' || monitor === 'pilot'
            ? s.seasonNumber === first
            : monitor === 'latestSeason'
              ? s.seasonNumber === last
              : true,
  }));
}

export async function addSeries(cfg: Cfg, series: ArrSeries, o: AddSeriesOptions): Promise<ArrSeries> {
  const { id: _id, ...base } = series.raw;
  const body = {
    ...base,
    title: series.title,
    tvdbId: series.tvdbId,
    qualityProfileId: o.qualityProfileId,
    languageProfileId: num(base.languageProfileId) ?? 1, // Sonarr v3 requires it; v4 ignores it
    rootFolderPath: o.rootFolderPath,
    monitored: o.monitored && o.monitor !== 'none',
    seriesType: o.seriesType,
    seasonFolder: o.seasonFolder,
    seasons: seasonsForMonitor(series.seasons, o.monitor),
    images: series.raw.images ?? [],
    addOptions: { monitor: o.monitor, searchForMissingEpisodes: o.searchForMissingEpisodes, searchForCutoffUnmetEpisodes: false },
  };
  const v = await arrRequest<unknown>('sonarr', cfg, '/series', { method: 'POST', body });
  return parseSeries(v) ?? series;
}

export async function getQueue(service: ArrService, cfg: Cfg, signal?: AbortSignal): Promise<{ items: QueueItem[]; total: number }> {
  const query: Query =
    service === 'radarr'
      ? { page: 1, pageSize: 100, includeMovie: true, includeUnknownMovieItems: false }
      : { page: 1, pageSize: 100, includeSeries: true, includeEpisode: true, includeUnknownSeriesItems: false };
  const v = await arrRequest<unknown>(service, cfg, '/queue', { query, signal });
  const recs = records(v);
  const lookup = service === 'sonarr' ? await lookupSeriesFor(cfg, recs.some((r) => isObj(r) && !isObj(r.series) && num(r.seriesId) !== undefined), signal) : undefined;
  const items = recs
    .map((r) => parseQueueItem(service, r, lookup))
    .filter((q): q is QueueItem => !!q);
  const total = isObj(v) ? (num(v.totalRecords) ?? items.length) : items.length;
  return { items, total };
}

export async function removeFromQueue(service: ArrService, cfg: Cfg, id: number, o: { removeFromClient: boolean; blocklist: boolean }): Promise<void> {
  await arrRequest<unknown>(service, cfg, `/queue/${id}`, { method: 'DELETE', query: { removeFromClient: o.removeFromClient, blocklist: o.blocklist } });
}

const MISSING_PAGE_SIZE = 250;
const MISSING_MAX_PAGES = 8; // 2000 episodes; beyond that the list says "+" and the rest stays reachable via Search all

/** Sonarr: one entry per SERIES (total = number of series). Radarr: one per movie. */
export async function getMissing(service: ArrService, cfg: Cfg, signal?: AbortSignal): Promise<{ items: MissingEntry[]; total: number; truncated?: boolean }> {
  if (service === 'sonarr') {
    // /wanted/missing is paged per EPISODE, so a series can span pages: fetch pages (newest first) until everything is in
    // or the cap is hit, then group by series client-side.
    const eps: ArrEpisode[] = [];
    let totalEpisodes = 0;
    for (let page = 1; page <= MISSING_MAX_PAGES; page++) {
      const v = await arrRequest<unknown>('sonarr', cfg, '/wanted/missing', {
        query: { page, pageSize: MISSING_PAGE_SIZE, includeSeries: true, sortKey: 'airDateUtc', sortDirection: 'descending', monitored: true },
        signal,
      });
      const got = records(v).map(parseEpisode).filter((e): e is ArrEpisode => !!e);
      eps.push(...got);
      totalEpisodes = isObj(v) ? (num(v.totalRecords) ?? eps.length) : eps.length;
      if (!got.length || eps.length >= totalEpisodes) break;
    }
    const lookup = await lookupSeriesFor(cfg, eps.some((e) => !e.series && e.seriesId !== undefined), signal);
    const groups = new Map<string, { seriesId?: number; title: string; images: ArrImage[]; eps: ArrEpisode[] }>();
    for (const e of eps) {
      const series = e.series ?? (e.seriesId !== undefined ? lookup?.get(e.seriesId) : undefined);
      const key = e.seriesId !== undefined ? `id${e.seriesId}` : `t${series?.title ?? ''}`;
      const g = groups.get(key) ?? { seriesId: e.seriesId, title: series?.title ?? 'Unknown series', images: series?.images ?? [], eps: [] };
      g.eps.push(e);
      groups.set(key, g);
    }
    return {
      total: groups.size,
      truncated: eps.length < totalEpisodes,
      items: [...groups.values()].map((g) => {
        const sorted = [...g.eps].sort((a, b) => (a.seasonNumber ?? 0) - (b.seasonNumber ?? 0) || (a.episodeNumber ?? 0) - (b.episodeNumber ?? 0));
        return {
          service,
          id: g.seriesId ?? sorted[0]!.id,
          seriesId: g.seriesId,
          title: g.title,
          subtitle: missingSummary(sorted),
          date: g.eps[0]!.airDateUtc, // newest (the reply is newest first)
          images: g.images,
          episodes: sorted.map((e) => ({ id: e.id, seasonNumber: e.seasonNumber, episodeNumber: e.episodeNumber, title: e.title, date: e.airDateUtc })),
        };
      }),
    };
  }
  // Radarr v5+ has /wanted/missing; v3/v4 don't, so fall back to the movie list (monitored, available, no file).
  let movies: ArrMovie[];
  let total: number | undefined;
  try {
    const v = await arrRequest<unknown>('radarr', cfg, '/wanted/missing', {
      query: { page: 1, pageSize: 50, sortKey: 'movieMetadata.sortTitle', sortDirection: 'ascending', monitored: true },
      signal,
    });
    movies = records(v).map(parseMovie).filter((m): m is ArrMovie => !!m);
    total = isObj(v) ? num(v.totalRecords) : undefined;
  } catch (e) {
    if (!(e instanceof ArrError) || e.kind !== 'notfound') throw e;
    const all = await arrRequest<unknown>('radarr', cfg, '/movie', { signal });
    movies = arr(all)
      .map(parseMovie)
      .filter((m): m is ArrMovie => !!m && m.monitored === true && m.hasFile !== true && m.isAvailable !== false);
  }
  return {
    total: total ?? movies.length,
    items: movies
      .filter((m) => m.id)
      .map((m) => ({ service, id: m.id!, title: m.title, subtitle: [m.year, statusLabel(m.status)].filter(Boolean).join(' · '), images: m.images })),
  };
}

function statusLabel(s?: string): string {
  if (!s) return '';
  if (s === 'inCinemas') return 'In cinemas';
  if (s === 'released') return 'Released';
  if (s === 'announced') return 'Announced';
  return s;
}

export async function getCalendar(service: ArrService, cfg: Cfg, start: Date, end: Date, signal?: AbortSignal): Promise<CalendarEntry[]> {
  const query: Query = { start: start.toISOString(), end: end.toISOString(), unmonitored: false };
  if (service === 'sonarr') query.includeSeries = true;
  const v = await arrRequest<unknown>(service, cfg, '/calendar', { query, signal });
  const out: CalendarEntry[] = [];
  if (service === 'sonarr') {
    const eps = arr(v).map(parseEpisode);
    const lookup = await lookupSeriesFor(cfg, eps.some((e) => e && !e.series && e.seriesId !== undefined), signal);
    for (const e of eps) {
      if (!e || !e.airDateUtc) continue;
      const series = e.series ?? (e.seriesId !== undefined ? lookup?.get(e.seriesId) : undefined);
      out.push({
        service,
        key: `s${e.id}`,
        title: series?.title ?? 'Unknown series',
        subtitle: [episodeCode(e.seasonNumber, e.episodeNumber), e.title].filter(Boolean).join(' · '),
        date: e.airDateUtc,
        hasFile: e.hasFile === true,
        images: series?.images ?? [],
      });
    }
  } else {
    for (const m of arr(v).map(parseMovie)) {
      if (!m) continue;
      const events: Array<[string | undefined, string]> = [
        [m.inCinemas, 'In cinemas'],
        [m.digitalRelease, 'Digital release'],
        [m.physicalRelease, 'Physical release'],
      ];
      for (const [d, label] of events) {
        if (!d) continue;
        const t = Date.parse(d);
        if (!Number.isFinite(t) || t < start.getTime() || t > end.getTime()) continue;
        out.push({ service, key: `m${m.id ?? m.tmdbId}-${label}`, title: m.title, subtitle: [label, m.year].filter(Boolean).join(' · '), date: d, hasFile: m.hasFile === true, images: m.images });
      }
    }
  }
  return out.sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
}

export async function sendCommand(service: ArrService, cfg: Cfg, body: { name: string } & RawJson): Promise<CommandResult> {
  const v = await arrRequest<unknown>(service, cfg, '/command', { method: 'POST', body });
  return isObj(v) ? { id: num(v.id), name: str(v.name), status: str(v.status) } : {};
}

/** Find the Radarr movie for a Jellyfin item. */
export async function findMovie(cfg: Cfg, ids: { tmdb?: string; imdb?: string }, signal?: AbortSignal): Promise<ArrMovie | null> {
  if (ids.tmdb && /^\d+$/.test(ids.tmdb)) {
    const v = await arrRequest<unknown>('radarr', cfg, '/movie', { query: { tmdbId: ids.tmdb }, signal });
    const list = (Array.isArray(v) ? v : [v]).map(parseMovie).filter((m): m is ArrMovie => !!m && !!m.id);
    // Older builds ignore the filter and return everything: match ourselves.
    const hit = list.find((m) => String(m.tmdbId) === ids.tmdb);
    if (hit) return hit;
  }
  if (ids.imdb) {
    try {
      const v = await arrRequest<unknown>('radarr', cfg, '/movie/lookup/imdb', { query: { imdbId: ids.imdb }, signal });
      const m = parseMovie(Array.isArray(v) ? v[0] : v);
      if (m?.id) return m;
    } catch (e) {
      if (!(e instanceof ArrError) || (e.kind !== 'notfound' && e.kind !== 'http')) throw e;
    }
  }
  return null;
}

/** Find the Sonarr series for a Jellyfin item. */
export async function findSeries(cfg: Cfg, ids: { tvdb?: string; imdb?: string; tmdb?: string }, signal?: AbortSignal): Promise<ArrSeries | null> {
  if (ids.tvdb && /^\d+$/.test(ids.tvdb)) {
    const v = await arrRequest<unknown>('sonarr', cfg, '/series', { query: { tvdbId: ids.tvdb }, signal });
    const list = (Array.isArray(v) ? v : [v]).map(parseSeries).filter((s): s is ArrSeries => !!s && !!s.id);
    const hit = list.find((s) => String(s.tvdbId) === ids.tvdb);
    if (hit) return hit;
    return null;
  }
  if (ids.imdb || ids.tmdb) {
    // No server-side filter for these: scan the series list.
    const v = await arrRequest<unknown>('sonarr', cfg, '/series', { signal });
    const list = arr(v).map(parseSeries).filter((s): s is ArrSeries => !!s && !!s.id);
    return list.find((s) => (ids.imdb && s.imdbId === ids.imdb) || (ids.tmdb && String(s.tmdbId) === ids.tmdb)) ?? null;
  }
  return null;
}

export async function updateMovie(cfg: Cfg, movie: ArrMovie, patch: RawJson): Promise<ArrMovie> {
  if (!movie.id) throw new ArrError('radarr', 'http', 'Movie is not in Radarr.');
  const v = await arrRequest<unknown>('radarr', cfg, `/movie/${movie.id}`, { method: 'PUT', body: { ...movie.raw, ...patch } });
  return parseMovie(v) ?? { ...movie, ...(patch as Partial<ArrMovie>) };
}

export async function updateSeries(cfg: Cfg, series: ArrSeries, patch: RawJson): Promise<ArrSeries> {
  if (!series.id) throw new ArrError('sonarr', 'http', 'Series is not in Sonarr.');
  const v = await arrRequest<unknown>('sonarr', cfg, `/series/${series.id}`, { method: 'PUT', body: { ...series.raw, ...patch } });
  return parseSeries(v) ?? series;
}

/** Season monitored toggle: PUT the series with that season's flag changed (Sonarr updates its episodes to match). */
export function seasonPatch(series: ArrSeries, seasonNumber: number, monitored: boolean): RawJson {
  const rawSeasons = arr(series.raw.seasons).filter(isObj);
  return { seasons: rawSeasons.map((s) => (num(s.seasonNumber) === seasonNumber ? { ...s, monitored } : s)) };
}

export async function deleteMedia(service: ArrService, cfg: Cfg, id: number, deleteFiles: boolean): Promise<void> {
  await arrRequest<unknown>(service, cfg, service === 'radarr' ? `/movie/${id}` : `/series/${id}`, {
    method: 'DELETE',
    query: { deleteFiles, addImportExclusion: false, addImportListExclusion: false },
  });
}

// ---------------------------------------------------------------------------
// Artwork
// ---------------------------------------------------------------------------

/**
 * Poster URL for a lookup/library resource. Prefers the CDN `remoteUrl` when it is https (plain <img>, no key); otherwise
 * the server's local MediaCover URL, absolutised against the configured base. `?apikey=` is only appended when an apiKey
 * is passed (ArrPoster passes none and sends the X-Api-Key header from fetch() instead).
 */
export function arrImageUrl(cfg: Pick<ArrServiceConfig, 'url' | 'apiKey'> | null, images: ArrImage[], type = 'poster'): string | undefined {
  const img = images.find((i) => i.coverType === type) ?? (type === 'poster' ? undefined : images[0]);
  if (!img) return undefined;
  const pageHttps = typeof location !== 'undefined' && location.protocol === 'https:';
  if (img.remoteUrl && (img.remoteUrl.startsWith('https:') || !pageHttps)) return img.remoteUrl;
  if (img.url && cfg?.url) {
    try {
      const base = new URL(cfg.url);
      const basePath = base.pathname.replace(/\/+$/, '');
      const abs = /^https?:/i.test(img.url)
        ? new URL(img.url)
        : new URL(img.url.startsWith(basePath + '/') || !basePath ? `${base.origin}${img.url}` : `${base.origin}${basePath}${img.url}`);
      if (abs.origin === base.origin && cfg.apiKey) abs.searchParams.set('apikey', cfg.apiKey);
      return abs.href;
    } catch {
      /* fall through */
    }
  }
  return img.remoteUrl;
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

export function formatBytes(n?: number): string {
  if (n === undefined || !Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = -1;
  do {
    v /= 1024;
    i++;
  } while (v >= 1024 && i < units.length - 1);
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

/** "00:12:34" / "1.02:03:04" (d.hh:mm:ss) -> "12m" / "1d 2h". */
export function formatTimeLeft(s?: string): string {
  if (!s) return '';
  const m = /^(?:(\d+)\.)?(\d+):(\d+):(\d+)/.exec(s);
  if (!m) return s;
  const d = Number(m[1] ?? 0);
  const h = Number(m[2]);
  const min = Number(m[3]);
  const sec = Number(m[4]);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${min}m`;
  if (min) return `${min}m`;
  return `${sec}s`;
}

// ---------------------------------------------------------------------------
// Interactive search: list releases from the indexers, grab the one the user picks
// ---------------------------------------------------------------------------

/** 2160 / 1080 / 720 / 480 bucket from the server's resolution number or, failing that, the release title. */
export function resolutionBucket(resolution: number | undefined, title: string): number | undefined {
  let r = resolution && resolution > 0 ? resolution : undefined;
  if (!r) {
    const m = /(?:^|[^0-9])(2160|1440|1080|720|576|540|480|360)[pi]\b/i.exec(title);
    if (m) r = Number(m[1]);
    else if (/\b(4k|uhd)\b/i.test(title)) r = 2160;
  }
  if (!r) return undefined;
  if (r >= 2000) return 2160;
  if (r >= 1000) return 1080;
  if (r >= 700) return 720;
  return 480;
}

function ageMinutesOf(v: RawJson): number | undefined {
  const m = num(v.ageMinutes);
  if (m !== undefined && m > 0) return m;
  const h = num(v.ageHours);
  if (h !== undefined && h > 0) return h * 60;
  const d = num(v.age);
  if (d !== undefined && d > 0) return d * 1440;
  return m ?? h ?? d;
}

export function parseRelease(v: unknown, index = 0): ArrRelease | null {
  if (!isObj(v)) return null;
  const guid = str(v.guid);
  if (!guid) return null;
  const title = str(v.title) ?? str(v.releaseTitle) ?? 'Unknown release';
  const q = isObj(v.quality) && isObj(v.quality.quality) ? v.quality.quality : undefined;
  const rejections = arr(v.rejections)
    .map((r) => (isObj(r) ? str(r.reason) ?? str(r.message) : str(r)))
    .filter((r): r is string => !!r);
  const proto = (str(v.protocol) ?? '').toLowerCase();
  const protocol: ReleaseProtocol = proto === 'torrent' || proto === 'usenet' ? proto : 'unknown';
  const name = (x: unknown): string | undefined => (isObj(x) ? str(x.name) : str(x));
  return {
    guid,
    indexerId: num(v.indexerId) ?? 0,
    title,
    indexer: str(v.indexer),
    protocol,
    size: num(v.size),
    ageMinutes: ageMinutesOf(v),
    seeders: num(v.seeders),
    leechers: num(v.leechers),
    quality: qualityName(v.quality),
    resolution: resolutionBucket(q ? num(q.resolution) : undefined, title),
    qualityWeight: num(v.qualityWeight),
    releaseWeight: num(v.releaseWeight),
    languages: arr(v.languages).map(name).filter((n): n is string => !!n),
    customFormats: arr(v.customFormats).map(name).filter((n): n is string => !!n),
    customFormatScore: num(v.customFormatScore),
    rejected: v.rejected === true || rejections.length > 0,
    rejections,
    approved: bool(v.approved),
    downloadAllowed: bool(v.downloadAllowed),
    fullSeason: bool(v.fullSeason),
    seasonNumber: num(v.seasonNumber),
    index,
  };
}

export function releaseTargetKey(t: ReleaseTarget): string {
  return t.kind === 'movie' ? `movie:${t.movieId}` : t.kind === 'episode' ? `episode:${t.episodeId}` : `season:${t.seriesId}:${t.seasonNumber}`;
}

/** Human name of what is being searched, for headers and toasts. */
export function releaseTargetName(t: ReleaseTarget): string {
  if (t.kind === 'movie') return t.title;
  if (t.kind === 'episode') return [t.title, t.label].filter(Boolean).join(' ');
  return `${t.title} · ${t.seasonNumber === 0 ? 'Specials' : `Season ${t.seasonNumber}`}`;
}

/** GET /release: asks every enabled indexer, so it can take a long time (RELEASE_SEARCH_TIMEOUT_MS). */
export async function getReleases(cfg: Cfg, target: ReleaseTarget, signal?: AbortSignal): Promise<ArrRelease[]> {
  const query: Query =
    target.kind === 'movie' ? { movieId: target.movieId } : target.kind === 'episode' ? { episodeId: target.episodeId } : { seriesId: target.seriesId, seasonNumber: target.seasonNumber };
  const v = await arrRequest<unknown>(target.service, cfg, '/release', { query, signal, timeoutMs: RELEASE_SEARCH_TIMEOUT_MS });
  return records(v)
    .map((r, i) => parseRelease(r, i))
    .filter((r): r is ArrRelease => !!r);
}

/** POST /release {guid, indexerId}: the server looks the release up in its cache and sends it to the download client. */
export async function grabRelease(service: ArrService, cfg: Cfg, release: Pick<ArrRelease, 'guid' | 'indexerId'>): Promise<void> {
  await arrRequest<unknown>(service, cfg, '/release', {
    method: 'POST',
    body: { guid: release.guid, indexerId: release.indexerId },
    timeoutMs: RELEASE_GRAB_TIMEOUT_MS,
  });
}

export async function getEpisodes(cfg: Cfg, seriesId: number, signal?: AbortSignal): Promise<ArrEpisode[]> {
  const v = await arrRequest<unknown>('sonarr', cfg, '/episode', { query: { seriesId }, signal });
  return arr(v)
    .map(parseEpisode)
    .filter((e): e is ArrEpisode => !!e)
    .sort((a, b) => (a.seasonNumber ?? 0) - (b.seasonNumber ?? 0) || (a.episodeNumber ?? 0) - (b.episodeNumber ?? 0));
}

/** Plain-words explanation of a failed interactive search (timeouts here are 90 s, not the usual 10 s). */
export function explainSearchError(err: unknown, service: ArrService): ArrExplanation {
  const name = SERVICE_LABEL[service];
  if (err instanceof ArrError) {
    if (err.kind === 'timeout') {
      return {
        title: 'The search took too long',
        detail: `${name} did not finish asking your indexers within ${RELEASE_SEARCH_TIMEOUT_MS / 1000} s.`,
        fixes: [`One of ${name}'s indexers is probably slow or down. Try again, or check Settings > Indexers in ${name}.`],
      };
    }
    if (err.kind === 'http' || err.kind === 'notfound') {
      const msg = [err.message, ...err.details].filter((m) => m && !/^HTTP \d+$/.test(m)).join(' ');
      return {
        title: `${name} couldn't search`,
        detail: msg || `${name} answered with an error${err.status ? ` (HTTP ${err.status})` : ''}.`,
        fixes: [msg ? `${name} said: ${msg}` : `Check the logs in ${name} (System > Logs) and your indexers.`],
      };
    }
  }
  return explainArrError(err, service);
}

/** One plain sentence for a failed grab. */
export function explainGrabError(err: unknown, service: ArrService): string {
  const name = SERVICE_LABEL[service];
  if (err instanceof ArrError) {
    switch (err.kind) {
      case 'notfound':
        return `${name} no longer has this release cached. Refresh the list and try again.`;
      case 'timeout':
        return `${name} did not answer in time. Check the queue before trying again, it may have gone through.`;
      case 'http': {
        const msg = [err.message, ...err.details].filter((m) => m && !/^HTTP \d+$/.test(m)).join(' ');
        return msg ? `${name} refused it: ${msg}` : `${name} could not send it to the download client${err.status ? ` (HTTP ${err.status})` : ''}.`;
      }
      default:
        return explainArrError(err, service).title;
    }
  }
  return err instanceof Error ? err.message : 'Something went wrong.';
}
