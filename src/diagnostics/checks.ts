// Diagnostics engine: probes the environment and the image pipeline to find out why artwork does not load.
// Pure functions + one async runner; the UI lives in src/pages/Diagnostics.tsx.
import { redactArr } from '@/arr/client';
import { useArrStore } from '@/arr/store';
import { api, tokenParamName, fetchPublicSystemInfo } from '@/api/jellyfin';
import type { BaseItemDto } from '@/api/types';
import { useImageErrors } from '@/store/imageErrors';
import { IMAGE_CACHE_NAME, needsBlob } from '@/lib/jellyImage';
import { getGlassState } from '@/lib/glass/prefs';
import { NAV_LENSES, navLensParams, defaultMode as navDefaultMode } from '@/lib/glass/navLens';

export type Status = 'pass' | 'warn' | 'fail';
export interface CheckResult {
  id: string;
  group: string;
  status: Status;
  title: string;
  detail: string;
}
export interface Cause {
  severity: 'likely' | 'possible';
  title: string;
  fix: string;
}
export interface DiagnosticsReport {
  results: CheckResult[];
  causes: Cause[];
  startedAt: string;
}

const IMAGE_CACHE = IMAGE_CACHE_NAME;
const TIMEOUT_MS = 8000;

// ---------------------------------------------------------------------------
// Masking / redaction
// ---------------------------------------------------------------------------

/** Show only the first 4 characters of any token query value: ApiKey=abcd… */
export function maskUrl(url: string): string {
  return url.replace(/([?&](?:apikey|api_key)=)([^&#\s]{0,4})[^&#\s]*/gi, (_m, p: string, v: string) => `${p}${v}…`);
}

/** Remove every trace of the token for the copyable report. */
export function redact(text: string, token: string | null): string {
  let out = text;
  if (token) out = out.split(token).join('REDACTED').split(encodeURIComponent(token)).join('REDACTED');
  out = out.replace(/((?:apikey|api_key)=)[^&#\s"'…]*…?/gi, '$1REDACTED');
  out = out.replace(/(Token=")[^"]*(")/g, '$1REDACTED$2');
  return out;
}

// ---------------------------------------------------------------------------
// Host classification
// ---------------------------------------------------------------------------

export function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1') return true;
  if (/\.(local|lan|home|home\.arpa|internal|ts\.net|localdomain)$/.test(h)) return true;
  if (!h.includes('.') && !h.includes(':')) return true; // single-label host (e.g. "nas")
  if (/^fe80:|^f[cd][0-9a-f]{2}:/.test(h)) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return (
    a === 10 ||
    a === 127 ||
    (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127) // CGNAT / Tailscale
  );
}

function safeUrl(s: string | null | undefined): URL | null {
  try {
    return s ? new URL(s) : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Probes
// ---------------------------------------------------------------------------

interface FetchProbe {
  kind: 'response' | 'opaque' | 'error';
  status?: number;
  contentType?: string;
  error?: string;
}

function errText(e: unknown): string {
  if (e instanceof Error) return `${e.name}: ${e.message}`;
  return String(e);
}

async function probeFetch(url: string, init: RequestInit): Promise<FetchProbe> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal });
    if (res.type === 'opaque') return { kind: 'opaque' };
    void res.body?.cancel().catch(() => undefined);
    return { kind: 'response', status: res.status, contentType: res.headers.get('content-type') ?? undefined };
  } catch (e) {
    return { kind: 'error', error: errText(e) };
  } finally {
    clearTimeout(timer);
  }
}

interface ImageProbe {
  ok: boolean;
  detail: string;
}

function probeImage(url: string, referrerPolicy?: ReferrerPolicy): Promise<ImageProbe> {
  return new Promise((resolve) => {
    const img = new Image();
    let done = false;
    const finish = (r: ImageProbe) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
      resolve(r);
    };
    const timer = setTimeout(() => finish({ ok: false, detail: `timed out after ${TIMEOUT_MS / 1000}s` }), TIMEOUT_MS);
    img.onload = () => finish({ ok: img.naturalWidth > 0, detail: `loaded, naturalWidth=${img.naturalWidth}` });
    img.onerror = () => finish({ ok: false, detail: 'onerror fired (request blocked, failed, or not an image)' });
    if (referrerPolicy) img.referrerPolicy = referrerPolicy;
    img.src = url;
  });
}

/** fetch() the image, show it through a blob: URL in an <img> (what the app does under mixed content). */
async function probeBlobImage(url: string): Promise<ImageProbe> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  let objectUrl: string | null = null;
  try {
    const res = await fetch(url, { credentials: 'omit', signal: ctrl.signal });
    if (!res.ok) return { ok: false, detail: `fetch returned HTTP ${res.status}` };
    const blob = await res.blob();
    objectUrl = URL.createObjectURL(blob);
    const shown = await probeImage(objectUrl);
    return { ok: shown.ok, detail: `fetched ${blob.size} bytes (${blob.type || 'no type'}); blob <img>: ${shown.detail}` };
  } catch (e) {
    return { ok: false, detail: `fetch threw ${errText(e)}` };
  } finally {
    clearTimeout(timer);
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }
}

interface WorkerProbe {
  ok: boolean;
  detail: string;
  /** The active worker is from a build without the test handler. */
  unanswered?: boolean;
}

/** Ask the service worker (public/diag-sw.js) to fetch `url` itself. */
function probeWorker(worker: ServiceWorker, url: string, credentials: RequestCredentials): Promise<WorkerProbe> {
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    const finish = (r: WorkerProbe) => {
      clearTimeout(timer);
      ch.port1.close();
      resolve(r);
    };
    const timer = setTimeout(() => finish({ ok: false, unanswered: true, detail: 'no answer from the worker' }), TIMEOUT_MS + 2000);
    ch.port1.onmessage = (e: MessageEvent<{ ok: boolean; type?: string; error?: string }>) =>
      finish({ ok: e.data.ok, detail: e.data.ok ? `ok (${e.data.type})` : (e.data.error ?? 'failed') });
    worker.postMessage({ type: 'jg-diag-fetch', url, credentials }, [ch.port2]);
  });
}

let bust = 0;
/** The same image under a URL no cache has seen, so only a real network load can succeed. */
function uncached(url: string): string {
  const u = new URL(url);
  u.searchParams.set('jgdiag', `${Date.now()}-${++bust}`);
  return u.href;
}

function describeProbe(p: FetchProbe): string {
  if (p.kind === 'opaque') return 'opaque response (request was sent; status is hidden by the browser)';
  if (p.kind === 'error') {
    const sw = 'serviceWorker' in navigator && navigator.serviceWorker.controller;
    return `threw ${p.error}${sw ? ' (a controlling service worker turns HTTP errors like 401 into this too)' : ''}`;
  }
  return `HTTP ${p.status}${p.contentType ? `, ${p.contentType}` : ''}`;
}

const okImage = (p: FetchProbe): boolean => p.kind === 'response' && !!p.status && p.status >= 200 && p.status < 300;
const isAuthFail = (p: FetchProbe): boolean => p.kind === 'response' && (p.status === 401 || p.status === 403);

async function permissionState(): Promise<string> {
  if (!('permissions' in navigator)) return 'permissions API unavailable';
  const names = ['local-network-access', 'local-network', 'loopback-network'];
  const seen: string[] = [];
  for (const name of names) {
    try {
      const st = await navigator.permissions.query({ name: name as PermissionName });
      seen.push(`${name}=${st.state}`);
    } catch {
      /* unsupported name */
    }
  }
  return seen.length ? seen.join(', ') : 'not supported by this browser';
}

function loadedScripts(): string[] {
  return [...document.querySelectorAll<HTMLScriptElement>('script[src]')]
    .map((s) => new URL(s.src, location.href).pathname)
    .filter((p) => /\/assets\/.+\.js$/.test(p));
}

// ---------------------------------------------------------------------------
// Liquid glass tab bar
// ---------------------------------------------------------------------------

type AddFn = (group: string, id: string, status: Status, title: string, detail: string) => void;

/** Tab bar glass: mode, lens state, computed backdrop-filter, lens params, SVG-backdrop-filter support hints. */
export function glassChecks(add: AddFn): void {
  const G = 'Glass tab bar';
  const gs = getGlassState();
  add(
    G,
    'glass-mode',
    'pass',
    'Glass mode',
    `applied ${gs.mode} (preference ${gs.preference}, auto would pick ${gs.autoMode}; reference defaultMode() = ${navDefaultMode()})`,
  );
  const nav = document.querySelector<HTMLElement>('.bottom-nav');
  if (!nav) {
    add(G, 'glass-nav', 'warn', 'Tab bar', 'Not on screen (open Diagnostics from inside the app to inspect it)');
    return;
  }
  const cs = getComputedStyle(nav);
  const bf = cs.backdropFilter || (cs as CSSStyleDeclaration & { webkitBackdropFilter?: string }).webkitBackdropFilter || 'none';
  const lensBuilt = nav.hasAttribute('data-lg-lens');
  const p = navLensParams(nav);
  const cfg = NAV_LENSES[0];
  if (gs.mode === 'liquid') {
    const filterId = p ? p.id : null;
    const filterEl = filterId ? document.getElementById(filterId) : null;
    const ok = lensBuilt && !!filterEl && /url\(/.test(bf);
    add(
      G,
      'glass-lens',
      ok ? 'pass' : 'warn',
      'Refraction lens',
      ok
        ? `built: data-lg-lens set, backdrop-filter ${bf}`
        : `not built (data-lg-lens ${lensBuilt ? 'set' : 'missing'}, filter element ${filterEl ? 'present' : 'missing'}, backdrop-filter ${bf})`,
    );
    if (p) {
      add(
        G,
        'glass-lens-params',
        'pass',
        'Lens parameters',
        `${p.w}x${p.h} r${p.r} bezel ${p.bezel} scale ${p.scale}/${+(p.scale * 0.97).toFixed(1)}/${+(p.scale * 0.94).toFixed(1)} blur ${p.blur} (config bezel ${cfg?.bezel} scale ${cfg?.scale} blur ${cfg?.blur})`,
      );
    }
  } else {
    add(G, 'glass-lens', 'pass', 'Refraction lens', `off in ${gs.mode} mode (backdrop-filter ${bf})`);
  }
  if (!gs.supportsRefraction) {
    add(
      G,
      'glass-svg-backdrop',
      'warn',
      'SVG backdrop filters',
      'This browser does not render SVG filters inside backdrop-filter (only Chromium does: Chrome, Edge, Samsung Internet, Android WebView). Liquid is replaced by frosted glass.',
    );
  } else if (gs.mode === 'liquid' && !/url\(/.test(bf)) {
    add(
      G,
      'glass-svg-backdrop',
      'warn',
      'SVG backdrop filters',
      'The browser looks like Chromium but the computed backdrop-filter has no url(#...): the lens did not apply. Try reloading; if it persists, pick Frosted in Settings.',
    );
  } else {
    add(G, 'glass-svg-backdrop', 'pass', 'SVG backdrop filters', 'Supported (Chromium)');
  }
  // Sticky page header (Library / Collections): only on screen on those pages.
  const header = document.querySelector<HTMLElement>('.glass-header__surface');
  if (header && gs.mode === 'liquid') {
    const hp = navLensParams(header);
    const hbf = getComputedStyle(header).backdropFilter || 'none';
    const hok = header.hasAttribute('data-lg-lens') && !!hp && !!document.getElementById(hp.id) && /url\(.*lg-nav-/.test(hbf);
    add(
      G,
      'glass-header-lens',
      hok ? 'pass' : 'warn',
      'Page header lens',
      hok && hp ? `built: ${hp.w}x${hp.h} r${hp.r} bezel ${hp.bezel} scale ${hp.scale} blur ${hp.blur}, backdrop-filter ${hbf}` : `not built (backdrop-filter ${hbf}); header may exceed its maxArea`,
    );
  }
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export async function runDiagnostics(): Promise<DiagnosticsReport> {
  const results: CheckResult[] = [];
  const add = (group: string, id: string, status: Status, title: string, detail: string) =>
    results.push({ group, id, status, title, detail });
  const startedAt = new Date().toISOString();

  // ---- a. App / browser ----------------------------------------------------
  const G1 = 'App and browser';
  add(G1, 'build', 'pass', 'App build', `${__BUILD_ID__} (built ${__BUILD_TIME__})`);
  add(G1, 'origin', 'pass', 'Page origin', location.origin);
  add(
    G1,
    'secure',
    window.isSecureContext ? 'pass' : 'warn',
    'Secure context',
    window.isSecureContext ? 'isSecureContext is true' : 'isSecureContext is false: service worker and some APIs are unavailable',
  );

  glassChecks(add);

  let hasController = false;
  let waiting = false;
  if ('serviceWorker' in navigator) {
    hasController = !!navigator.serviceWorker.controller;
    let scriptURL = '-';
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      waiting = !!reg?.waiting;
      scriptURL = reg?.active?.scriptURL ?? reg?.installing?.scriptURL ?? reg?.waiting?.scriptURL ?? 'no registration';
    } catch (e) {
      scriptURL = `getRegistration failed: ${errText(e)}`;
    }
    add(
      G1,
      'sw-controller',
      'pass',
      'Service worker controlling this page',
      hasController
        ? `yes (script ${scriptURL}). Jellyfin requests do not go through it.`
        : `no (registration: ${scriptURL}). The offline app shell is not active yet.`,
    );
    add(
      G1,
      'sw-waiting',
      waiting ? 'fail' : 'pass',
      'Waiting (not yet applied) update',
      waiting ? 'A newer service worker is waiting: this device is still running an OLD build until the update is applied' : 'none',
    );
  } else {
    add(G1, 'sw-controller', 'pass', 'Service worker', 'not supported / not available in this context');
  }

  // Compare loaded bundle against what the server would serve right now.
  let stale = false;
  try {
    const html = await (await fetch('/index.html', { cache: 'no-store' })).text();
    const latest = [...html.matchAll(/\/assets\/[^"' ]+\.js/g)].map((m) => m[0]);
    const mine = loadedScripts();
    if (latest.length && mine.length) {
      stale = !latest.some((p) => mine.includes(p));
      add(
        G1,
        'fresh',
        stale ? 'fail' : 'pass',
        'Running the newest deployed build',
        stale ? `Loaded ${mine.join(', ')} but the server now serves ${latest.join(', ')}` : 'Loaded bundle matches the one the server serves now',
      );
    } else {
      add(G1, 'fresh', 'warn', 'Running the newest deployed build', 'Could not compare bundles (dev build or unexpected index.html)');
    }
  } catch (e) {
    add(G1, 'fresh', 'warn', 'Running the newest deployed build', `Could not fetch /index.html: ${errText(e)}`);
  }

  let cacheNames: string[] = [];
  try {
    cacheNames = 'caches' in window ? await caches.keys() : [];
    add(G1, 'caches', 'pass', 'Cache storage', cacheNames.length ? cacheNames.join(', ') : 'empty');
  } catch (e) {
    add(G1, 'caches', 'warn', 'Cache storage', `caches.keys() failed: ${errText(e)}`);
  }

  // ---- b. Server -----------------------------------------------------------
  const G2 = 'Server';
  const serverUrl = api.serverUrl;
  const token = api.token;
  const server = safeUrl(serverUrl);
  const pageHttps = location.protocol === 'https:';
  const serverHttp = server?.protocol === 'http:';
  let mixed = false;
  let publicToPrivate = false;
  let serverVersion: string | undefined;

  if (!server || !serverUrl) {
    add(G2, 'server', 'fail', 'Server URL', 'No server URL stored. Sign in first.');
  } else {
    add(G2, 'server', 'pass', 'Server URL', serverUrl);
    mixed = pageHttps && serverHttp;
    add(
      G2,
      'mixed',
      mixed ? 'fail' : 'pass',
      'Page protocol vs server protocol',
      `page ${location.protocol}//, server ${server.protocol}//` +
        (mixed ? ': MIXED CONTENT. Chrome blocks http fetches and auto-upgrades http images to https from an https page.' : ''),
    );
    publicToPrivate = !isPrivateHost(location.hostname) && isPrivateHost(server.hostname);
    add(
      G2,
      'pna',
      publicToPrivate ? 'warn' : 'pass',
      'Public site to private network',
      publicToPrivate
        ? `Page host ${location.hostname} is public but server host ${server.hostname} is private. Chrome Local Network Access / Private Network Access can block or prompt for this.`
        : `page host ${location.hostname}, server host ${server.hostname}: not a public-to-private request`,
    );
    const lna = await permissionState();
    add(
      G2,
      'lna',
      /denied/.test(lna) ? 'fail' : /(?:local-network|local-network-access)=prompt/.test(lna) && publicToPrivate ? 'warn' : 'pass',
      'Local network permission',
      lna + (/prompt/.test(lna) && !publicToPrivate ? ' (not relevant: this is not a public-to-private request)' : ''),
    );
    try {
      const info = await fetchPublicSystemInfo(serverUrl, TIMEOUT_MS);
      serverVersion = info.Version;
      add(G2, 'public', 'pass', 'GET /System/Info/Public', `HTTP 200, version ${info.Version ?? '?'}, name ${info.ServerName ?? '?'}`);
    } catch (e) {
      add(G2, 'public', 'fail', 'GET /System/Info/Public', `failed: ${errText(e)}`);
    }
    const chosen = api.tokenParam;
    const expected = tokenParamName(serverVersion ?? null);
    add(
      G2,
      'param',
      chosen === expected ? 'pass' : 'warn',
      'Token parameter for images',
      `app uses "${chosen}" (version ${serverVersion ?? 'unknown'} expects "${expected}")`,
    );
  }

  // ---- c. Image pipeline ---------------------------------------------------
  const G3 = 'Image pipeline';
  let imageOk: boolean | null = null; // exact-URL <img> load
  let corsProbe: FetchProbe | null = null;
  let noCorsProbe: FetchProbe | null = null;
  let headerProbe: FetchProbe | null = null;
  let lowerProbe: FetchProbe | null = null;
  let upgradedOk: boolean | null = null;
  let workerBlocked = false; // the worker cannot fetch an image that this page can
  let blobOk: boolean | null = null; // fetch -> blob: URL -> <img>
  let blobActive = false; // the app itself uses the blob path for this URL
  let cacheHit: string | null = null;
  let sampleUrl: string | undefined;

  if (!server || !token) {
    add(G3, 'sample', 'fail', 'Sample image', 'Not signed in: cannot test images.');
  } else {
    let sample: BaseItemDto | undefined;
    try {
      const res = await api.getItems({ recursive: true, limit: 20, includeItemTypes: ['Movie', 'Series', 'MusicAlbum', 'Episode'] });
      sample = res.Items.find((i) => i.ImageTags?.Primary);
    } catch (e) {
      add(G3, 'sample', 'fail', 'Sample item', `api.getItems failed: ${errText(e)}`);
    }
    sampleUrl = sample ? api.imageUrl(sample, 'Primary', { maxWidth: 320 }) : undefined;
    if (!sample || !sampleUrl) {
      if (!results.some((r) => r.id === 'sample')) add(G3, 'sample', 'fail', 'Sample item', 'No item with a Primary image found in the first 20 results.');
    } else {
      add(G3, 'sample', 'pass', 'Sample image URL', `${sample.Name ?? sample.Id}: ${maskUrl(sampleUrl)}`);

      // Is there already a cached entry for this exact (token-stripped) key?
      try {
        if ('caches' in window && cacheNames.includes(IMAGE_CACHE)) {
          const key = new URL(sampleUrl);
          for (const k of [...key.searchParams.keys()]) if (/^(apikey|api_key)$/i.test(k)) key.searchParams.delete(k);
          const hit = await (await caches.open(IMAGE_CACHE)).match(key.href);
          cacheHit = hit ? `type=${hit.type}, status=${hit.status}` : null;
          add(
            G3,
            'imgcache',
            hit && (hit.type === 'opaque' || hit.status !== 200) ? 'warn' : 'pass',
            `Entry in ${IMAGE_CACHE}`,
            hit
              ? `present (${cacheHit}). An opaque entry may be a cached failure: opaque responses hide 401s.`
              : 'none for this image',
          );
        }
      } catch (e) {
        add(G3, 'imgcache', 'warn', `Entry in ${IMAGE_CACHE}`, `lookup failed: ${errText(e)}`);
      }

      // Worker first: the page's own probes below open connections that the worker could then reuse.
      const worker = hasController ? navigator.serviceWorker.controller : null;
      if (!worker) {
        add(G3, 'sw-path', 'pass', 'Service worker image path', 'not tested: no worker controls this page');
      } else {
        const viaWorker = [
          { creds: 'include' as const, ...(await probeWorker(worker, uncached(sampleUrl), 'include')) },
          { creds: 'omit' as const, ...(await probeWorker(worker, uncached(sampleUrl), 'omit')) },
        ];
        const page = await probeImage(uncached(sampleUrl));
        const lines = `worker: ${viaWorker.map((w) => `credentials ${w.creds}: ${w.detail}`).join('; ')}. Same image loaded by the page: ${page.detail}.`;
        if (viaWorker.some((w) => w.unanswered)) {
          add(G3, 'sw-path', 'warn', 'Service worker image path', `not tested: ${lines} The active worker may be from an older build.`);
        } else if (viaWorker.every((w) => w.ok)) {
          add(G3, 'sw-path', 'pass', 'Service worker image path', `${lines} This does not prove that the certificate is trusted: the worker can reuse a connection the page opened. For a strict test, force-stop Chrome, then open /settings/diagnostics directly.`);
        } else {
          workerBlocked = page.ok;
          add(
            G3,
            'sw-path',
            page.ok ? 'warn' : 'fail',
            'Service worker image path',
            lines + (page.ok ? ' Only the worker is blocked. The app loads images from the page, so they still work.' : ''),
          );
        }
      }

      corsProbe = await probeFetch(sampleUrl, { mode: 'cors' });
      add(G3, 'fetch-cors', okImage(corsProbe) ? 'pass' : 'fail', 'fetch (cors) with ApiKey', describeProbe(corsProbe));

      noCorsProbe = await probeFetch(sampleUrl, { mode: 'no-cors' });
      add(G3, 'fetch-nocors', noCorsProbe.kind === 'error' ? 'fail' : 'pass', 'fetch (no-cors) with ApiKey', describeProbe(noCorsProbe));

      const bare = new URL(sampleUrl);
      for (const k of [...bare.searchParams.keys()]) if (/^(apikey|api_key)$/i.test(k)) bare.searchParams.delete(k);
      headerProbe = await probeFetch(bare.href, { mode: 'cors', headers: { Authorization: api.authHeader() } });
      add(G3, 'fetch-header', okImage(headerProbe) ? 'pass' : 'fail', 'fetch with Authorization header, no ApiKey', describeProbe(headerProbe));

      const lower = new URL(bare.href);
      lower.searchParams.set('api_key', token);
      lowerProbe = await probeFetch(lower.href, { mode: 'cors' });
      add(
        G3,
        'fetch-lower',
        okImage(lowerProbe) ? 'pass' : 'warn',
        'fetch (cors) with lowercase api_key',
        `${describeProbe(lowerProbe)} (Jellyfin 12 is expected to reject this)`,
      );

      const img = await probeImage(sampleUrl);
      imageOk = img.ok;
      add(G3, 'img', img.ok ? 'pass' : 'fail', '<img> load of the exact URL', `${img.detail} (may come from the browser cache)`);

      const fresh = await probeImage(uncached(sampleUrl));
      imageOk = img.ok && fresh.ok;
      add(G3, 'img-fresh', fresh.ok ? 'pass' : 'fail', '<img> load bypassing every cache', fresh.detail);

      const imgNoRef = await probeImage(sampleUrl, 'no-referrer');
      add(G3, 'img-noref', imgNoRef.ok ? 'pass' : 'fail', '<img> load with referrerPolicy no-referrer', imgNoRef.detail);

      const blobProbe = await probeBlobImage(sampleUrl);
      blobOk = blobProbe.ok;
      blobActive = needsBlob(sampleUrl);
      add(G3, 'img-blob', blobProbe.ok ? 'pass' : 'fail', 'Image via fetch->blob', blobProbe.detail);
      add(G3, 'img-path', 'pass', 'How the app loads this image', blobActive ? 'fetch->blob (mixed-content workaround active)' : 'plain <img src>, then fetch->blob if that fails');

      if (serverHttp) {
        const up = sampleUrl.replace(/^http:/i, 'https:');
        const upr = await probeImage(up);
        upgradedOk = upr.ok;
        add(
          G3,
          'img-https',
          upr.ok ? 'pass' : mixed ? 'fail' : 'warn',
          '<img> load of the https-upgraded URL',
          `${maskUrl(up)}: ${upr.detail}` + (mixed ? ' (this is what Chrome tries after auto-upgrading)' : ''),
        );
      }
    }
  }

  // ---- d. Image error counter ---------------------------------------------
  const ie = useImageErrors.getState();
  if (ie.recovered > 0) add('Live app', 'img-recovered', 'warn', 'Images that needed the fallback', `${ie.recovered} failed as a plain <img> and then loaded through fetch->blob`);
  add(
    'Live app',
    'img-errors',
    ie.count > 0 ? 'fail' : 'pass',
    'Image failures seen by the app since launch',
    ie.count > 0 ? `${ie.count} failed. First: ${maskUrl(ie.firstUrl ?? '?')}` : 'none recorded (open Home first, then run again)',
  );

  // ---- Likely cause --------------------------------------------------------
  const causes: Cause[] = [];
  const imgFailing = imageOk === false || (imageOk === null && ie.count > 0);

  if (stale || waiting) {
    causes.push({
      severity: 'likely',
      title: 'This device is running an OLD build',
      fix: 'Press "Reset app" below (it unregisters the service worker, clears caches and reloads), then run the checks again. Fixes shipped later will not reach the phone until the update is applied.',
    });
  }
  if (workerBlocked && server?.protocol === 'https:') {
    causes.push({
      severity: 'likely',
      title: 'The Jellyfin certificate is probably not trusted by this device',
      fix: 'The page reaches the server but the service worker does not. Chrome behaves like this when the certificate warning was tapped through instead of the certificate being trusted. Install the root certificate of your certificate authority on this phone (Caddy "tls internal": root.crt in its data folder, pki/authorities/local; Android: Settings > Security > Encryption & credentials > Install a certificate > CA certificate), then fully close and reopen the app.',
    });
  }
  if (imgFailing && blobOk === true) {
    // Plain <img> fails but fetch->blob works.
    causes.push(
      blobActive || mixed
        ? {
            severity: 'likely',
            title: 'Mixed content handled: the app\'s blob workaround is active, images should be fine',
            fix: `A plain <img> cannot load http images on this https page, but fetch->blob works, and the app loads artwork that way${ie.count > 0 ? ` (the ${ie.count} failure(s) counted since launch may predate the update: press "Reset app" and reopen Home)` : ''}. If posters are still broken, make sure the newest build is running (see the checks above) and press "Reset app".`,
          }
        : {
            severity: 'likely',
            title: 'Plain <img> fails but fetch->blob works',
            fix: 'The browser blocks the <img> request but allows fetch. Force the app\'s blob loader: run localStorage.setItem("jellyglass.forceBlobImages","1") in the console (or Settings > Advanced if available) and reload.',
          },
    );
  } else if (imgFailing) {
    if (corsProbe && noCorsProbe && isAuthFail(corsProbe) && isAuthFail(headerProbe ?? { kind: 'error' })) {
      causes.push({
        severity: 'likely',
        title: `Server rejects the token for images (HTTP ${corsProbe.status})`,
        fix: 'Both the ApiKey parameter and the Authorization header are refused. The stored token is probably expired or revoked: sign out and sign in again. If that does not help, check the Jellyfin server log for the image request.',
      });
    } else if (corsProbe && isAuthFail(corsProbe) && headerProbe && okImage(headerProbe)) {
      causes.push({
        severity: 'likely',
        title: `Server rejects the ApiKey query parameter (HTTP ${corsProbe.status}) but accepts the header`,
        fix: lowerProbe && okImage(lowerProbe)
          ? 'The server accepts api_key instead of ApiKey: switch the app to the lowercase parameter for this server version.'
          : 'Images cannot use the Authorization header from an <img> tag. Load images with fetch() plus the header and show them through blob: URLs, or allow query-string tokens on the server.',
      });
    }
    if (mixed) {
      if (blobOk === false && hasController) {
        causes.push({
          severity: 'possible',
          title: 'An older service worker may be intercepting image fetches',
          fix: 'fetch->blob fails while the page is controlled by a service worker. Press "Reset app" so the newest worker (which leaves http images alone) takes over.',
        });
      }
      if (corsProbe?.kind === 'error' || upgradedOk === false) {
        causes.push({
          severity: 'likely',
          title: 'Mixed content: https page, http Jellyfin server',
          fix: 'Chrome upgrades http images on an https page to https, and the server does not speak https on that port, so the image fails. Serve Jellyfin over HTTPS (reverse proxy with a certificate, for example on Coolify or Caddy, and use that https address as the server URL), or host this app over plain http on the LAN.',
        });
      }
    }
    if (publicToPrivate && !mixed) {
      causes.push({
        severity: 'possible',
        title: 'Chrome Local Network Access is blocking a public site from reaching a private IP',
        fix: 'In Chrome on the phone open Site settings for this app and allow "Local network access" (or the Nearby devices permission), or reach Jellyfin through a public https address instead of a LAN IP.',
      });
    } else if (publicToPrivate && mixed) {
      causes.push({
        severity: 'possible',
        title: 'Public site to private IP (Local Network Access) can also block this',
        fix: 'Even after fixing https, Chrome may ask for or deny local network permission. Prefer a real https hostname for Jellyfin that is reachable from the phone.',
      });
    }
    if (corsProbe?.kind === 'error' && noCorsProbe && noCorsProbe.kind !== 'error' && !mixed) {
      causes.push({
        severity: 'possible',
        title: 'CORS: the server answers but does not allow this origin',
        fix: 'Add this site to the allowed CORS origins in Jellyfin (Dashboard > Networking > Known proxies / CORS), or serve both over the same origin through a reverse proxy.',
      });
    }
    if (!causes.length) {
      causes.push({
        severity: 'possible',
        title: 'No single cause identified',
        fix: 'Copy the report and share it. Look at which of the fetch and <img> checks above differ: fetch working but <img> failing points at the browser (mixed content, Local Network Access, service worker); both failing with 401 points at the server.',
      });
    }
  } else if (imageOk === true) {
    causes.push({
      severity: 'likely',
      title: 'Images load fine in this test',
      fix: ie.count > 0
        ? `The exact sample URL loads, but the app recorded ${ie.count} failure(s) earlier (first: ${maskUrl(ie.firstUrl ?? '?')}). Compare that URL with the sample URL above: it is probably a different image type or a stale cached entry. Try "Reset app".`
        : 'The sample image loaded as an <img>. If posters still look broken, press "Reset app" to drop stale caches.',
    });
  } else {
    causes.push({ severity: 'possible', title: 'Not enough data', fix: 'Sign in and make sure the server is reachable, then run the checks again.' });
  }

  return { results, causes, startedAt };
}

// ---------------------------------------------------------------------------
// Report text + reset
// ---------------------------------------------------------------------------

export function reportText(report: DiagnosticsReport, extra: { imageErrors: number; firstFailingUrl: string | null; extraSections?: string[][] }): string {
  const lines: string[] = [];
  lines.push(`Jellyglass diagnostics ${report.startedAt}`);
  lines.push(`Build: ${__BUILD_ID__} (${__BUILD_TIME__})`);
  lines.push(`User agent: ${navigator.userAgent}`);
  lines.push(`Server URL: ${api.serverUrl ?? '-'}`);
  lines.push('');
  let group = '';
  for (const r of report.results) {
    if (r.group !== group) {
      group = r.group;
      lines.push(`== ${group} ==`);
    }
    lines.push(`[${r.status.toUpperCase()}] ${r.title}: ${r.detail}`);
  }
  lines.push('');
  lines.push(`Image failures counted by app: ${extra.imageErrors}${extra.firstFailingUrl ? `, first: ${maskUrl(extra.firstFailingUrl)}` : ''}`);
  lines.push('');
  lines.push('== Likely cause ==');
  for (const c of report.causes) lines.push(`(${c.severity}) ${c.title}\n  Fix: ${c.fix}`);
  for (const sec of extra.extraSections ?? []) {
    lines.push('');
    lines.push(...sec);
  }
  // Radarr/Sonarr keys never belong in a report either (defence in depth: nothing above includes them today).
  const arr = useArrStore.getState();
  return redactArr(redact(lines.join('\n'), api.token), [arr.radarr.apiKey, arr.sonarr.apiKey]);
}

export async function resetApp(): Promise<void> {
  try {
    if ('serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister()));
    }
  } catch {
    /* ignore */
  }
  try {
    if ('caches' in window) {
      const names = await caches.keys();
      await Promise.all(names.map((n) => caches.delete(n)));
    }
  } catch {
    /* ignore */
  }
  location.reload();
}
