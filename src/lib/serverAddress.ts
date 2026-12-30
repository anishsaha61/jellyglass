// Pure helpers for a Jellyfin server whose address changed (typically http -> https behind a reverse proxy).

/** https addresses worth trying for a saved plain-http one: same port, the default https port, Jellyfin's own 8920. */
export function httpsCandidates(serverUrl: string | null | undefined): string[] {
  let u: URL;
  try {
    u = new URL(serverUrl ?? '');
  } catch {
    return [];
  }
  if (u.protocol !== 'http:') return [];
  const path = u.pathname.replace(/\/+$/, '');
  const hosts = [u.host, u.hostname, `${u.hostname}:8920`];
  return [...new Set(hosts)].map((h) => `https://${h}${path}`);
}

/** Same Jellyfin server? Ids are GUIDs, written with or without dashes. Unknown ids never match. */
export function sameServerId(a: string | null | undefined, b: string | null | undefined): boolean {
  const n = (s: string | null | undefined) => (s ?? '').replace(/-/g, '').toLowerCase();
  return !!n(a) && n(a) === n(b);
}
