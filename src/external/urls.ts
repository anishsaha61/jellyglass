// URLs handed to other apps. They carry the Jellyfin access token (query `ApiKey=`, or `api_key=` on servers < 10.9) because
// a player app / the browser download manager cannot send the Authorization header. Never log or display them unredacted.
import type { JellyfinClient } from '@/api/jellyfin';
import type { BaseItemDto } from '@/api/types';
import { normalizeContainer } from '@/offline/compat';

type Api = Pick<JellyfinClient, 'directStreamUrl' | 'url' | 'tokenQuery'>;

/**
 * The ORIGINAL file, never transcoded, so every audio track / subtitle / codec is available to the player:
 * `/Videos/{id}/stream.{container}?static=true&MediaSourceId=...&ApiKey=...` (Jellyfin VideoController.GetVideoStream with
 * `static=true` = direct file stream with HTTP range support). The extension is only a hint for players that decide by
 * file name (MX Player does when no MIME type is given). `/Items/{id}/Download` would work too but it needs the
 * "Allow media downloads" permission and is logged as a download, so streaming is used for playback.
 */
export function streamUrl(api: Api, item: BaseItemDto, mediaSourceId?: string): string {
  const src = item.MediaSources?.find((s) => s.Id === mediaSourceId) ?? item.MediaSources?.[0];
  const container = normalizeContainer(src?.Container, src?.Path);
  return api.directStreamUrl(item.Id, { mediaSourceId: src?.Id ?? item.Id, ...(container ? { container } : {}) });
}

/** `/Items/{id}/Download`: Jellyfin LibraryController.GetDownload (original file, Content-Disposition: attachment, ranges). */
export function downloadUrl(api: Api, item: Pick<BaseItemDto, 'Id'>): string {
  return api.url(`/Items/${item.Id}/Download`, api.tokenQuery());
}

export interface DownloadProbe {
  status: number;
  contentLength: number | null;
  /** Total size from Content-Range (206) or Content-Length (200). */
  totalBytes: number | null;
  contentDisposition: string | null;
  acceptRanges: string | null;
  /** True when the response headers could not be read (CORS) or the request failed before a status. */
  error?: string;
}

/**
 * Range probe of a download URL: GET with `Range: bytes=0-0`, body discarded. (A plain HEAD is not used: ASP.NET [HttpGet]
 * endpoints, which Jellyfin's are, do not answer HEAD.) Content-Disposition is only readable cross-origin when the server
 * lists it in Access-Control-Expose-Headers, so `null` there is not an error.
 */
export async function probeDownload(url: string, timeoutMs = 6000): Promise<DownloadProbe> {
  const ctl = new AbortController();
  const timer = window.setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { method: 'GET', headers: { Range: 'bytes=0-0' }, signal: ctl.signal, cache: 'no-store' });
    void r.body?.cancel().catch(() => undefined);
    const len = r.headers.get('content-length');
    const range = /\/(\d+)$/.exec(r.headers.get('content-range') ?? '');
    return {
      status: r.status,
      contentLength: len ? Number(len) : null,
      totalBytes: range ? Number(range[1]) : r.status === 200 && len ? Number(len) : null,
      contentDisposition: r.headers.get('content-disposition'),
      acceptRanges: r.headers.get('accept-ranges'),
    };
  } catch (e) {
    // Error texts of fetch never include the URL, but keep the message generic anyway.
    return { status: 0, contentLength: null, totalBytes: null, contentDisposition: null, acceptRanges: null, error: ctl.signal.aborted ? 'timed out' : e instanceof Error ? e.name : 'network error' };
  } finally {
    window.clearTimeout(timer);
  }
}

/** Actionable text for a failing download probe status; null = fine. */
/** Two-line toast version of downloadProblem. */
export function downloadProblemShort(status: number): { title: string; detail?: string } {
  if (status === 401) return { title: 'Session expired', detail: 'Sign in again, then retry.' };
  if (status === 403) return { title: 'Download refused (403)', detail: 'Your user may not download media.' };
  if (status === 404) return { title: 'File not found (404)', detail: 'The server no longer has this file.' };
  if (status === 400) return { title: 'Cannot be downloaded (400)', detail: 'The server rejected this item.' };
  if (status >= 500) return { title: `Server error (${status})`, detail: 'The server failed to serve the file.' };
  return { title: `Unexpected answer (${status})` };
}

export function downloadProblem(status: number): string | null {
  if (status === 200 || status === 206) return null;
  if (status === 401) return 'Your session expired. Sign in again, then retry.';
  if (status === 403) return 'The server refused the download (403). Your Jellyfin user needs "Allow media downloads" (Dashboard > Users > your user > Profile). Ask the server admin.';
  if (status === 404) return 'The server does not have this file any more (404).';
  if (status === 400) return 'The server says this item cannot be downloaded (400).';
  if (status >= 500) return `The server failed to serve the file (${status}).`;
  return `Unexpected answer from the server (${status}).`;
}
