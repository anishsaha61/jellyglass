// Android `intent:` URL builder for "Open in external player". Pure functions, no DOM, no imports (unit-tested with
// node --test against a re-implementation of AOSP's Intent.parseUri, see tests/intent.test.ts).
//
// Grammar (AOSP frameworks/base core/java/android/content/Intent.java `parseUriInternal`, also documented at
// https://developer.chrome.com/docs/android/intents):
//   intent:<data without scheme>#Intent;scheme=<scheme>;action=..;type=..;package=..;S.key=value;i.key=123;end
//   - the part before the LAST '#' is the data URI with its scheme removed ("//host:port/path?query"); `scheme=`
//     puts it back ("http" + ":" + "//host...").
//   - the fragment is `name=value;` items, values are percent-decoded with android.net.Uri.decode (so they must be
//     encoded: ';' '=' '#' '%' would otherwise break the grammar). `+` is NOT decoded to a space.
//   - extras: `S.` String, `B.` boolean, `b.` byte, `c.` char, `d.` double, `f.` float, `i.` int, `l.` long, `s.` short.
//   - Chrome removes `S.browser_fallback_url` before launching and opens it when no app can handle the intent.
//
// Extras per player (each one read from the player's own source / docs on 2026-12-12; anything unverified is omitted):
//  VLC for Android (package org.videolan.vlc), videolan/vlc-android:
//    - StartActivity.startPlaybackFromApp() forwards the VIEW intent (extras included) to VideoPlayerActivity only when
//      `intent.type` starts with "video" -> we always set type=video/*.
//    - application/resources/.../Constants.kt: PLAY_EXTRA_ITEM_TITLE="title", PLAY_EXTRA_START_TIME="position",
//      PLAY_EXTRA_FROM_START="from_start", PLAY_EXTRA_SUBTITLES_LOCATION="subtitles_location".
//    - VideoPlayerActivity.kt (~l.2215): `startTime = extras.getLong("position")` ("position passed in by intent (ms)"),
//      and when that is 0 it falls back to `extras.getInt("position")`. So both `l.position` and `i.position` work.
//    - subtitles_location is NOT passed: VLC feeds it to service.addSubtitleTrack(path) and nothing documents http URLs.
//  MX Player (com.mxtech.videoplayer.ad free / .pro), https://mx.j2inter.com/api ("API - Intent definition"):
//    - position: int, resume position in ms ("presence of this extra forces to resume"), title: String,
//      secure_uri: boolean ("video uri will not be displayed in the property dialog box": hides the token-bearing URL).
//    - The page's own FAQ uses `intent:http://...#Intent;package=com.mxtech.videoplayer.ad;S.title=..;end`.
//    - NOT passed: return_result (Chrome intents cannot receive results), subs / subs.enable / headers (Parcelable[] /
//      String[] extras have no intent-URI syntax), video_list*.
//  mpv-android (is.xyz.mpv), mpv-android/mpv-android MPVActivity.parseIntentExtras() (see also
//  http://mpv-android.github.io/mpv-android/intent.html): `extras.getInt("position")` ms (only applied when > 0) and
//  `extras.getString("title")` -> force-media-title. Its manifest has an http(s) VIEW filter with mimeType video/*.
//  Other player (user supplied package): only `package` is set; no extra is documented for an unknown app.
//  System chooser (no package): `S.title` + `i.position` (an INT): MX and mpv read an int; VLC reads getLong first and
//  falls back to getInt (see above), so the same intent resumes correctly in all three.
//
// Not verified on a real device: how Chrome Android handles each of these (it sanitises intents before launching).

export type PlayerId = 'ask' | 'vlc' | 'mx' | 'mxpro' | 'mpv' | 'other';

export interface PlayerDef {
  id: PlayerId;
  label: string;
  /** Android package; undefined = no package, the system shows its chooser. */
  pkg?: string;
  /** Marketing name used in hints ("install VLC"). */
  short: string;
}

export const PLAYERS: PlayerDef[] = [
  { id: 'ask', label: 'Ask every time (system chooser)', short: 'a player app' },
  { id: 'vlc', label: 'VLC', pkg: 'org.videolan.vlc', short: 'VLC' },
  { id: 'mx', label: 'MX Player (free)', pkg: 'com.mxtech.videoplayer.ad', short: 'MX Player' },
  { id: 'mxpro', label: 'MX Player Pro', pkg: 'com.mxtech.videoplayer.pro', short: 'MX Player Pro' },
  { id: 'mpv', label: 'mpv', pkg: 'is.xyz.mpv', short: 'mpv' },
  { id: 'other', label: 'Other (package name)', short: 'the player app' },
];

export function playerDef(id: PlayerId): PlayerDef {
  return PLAYERS.find((p) => p.id === id) ?? PLAYERS[0]!;
}

/** Android application id: dot separated Java identifiers, at least two segments. */
export const PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
export const isValidPackage = (s: string): boolean => PACKAGE_RE.test(s.trim());

export interface IntentOptions {
  /** Absolute http(s) URL of the media (the Jellyfin direct stream). */
  url: string;
  player: PlayerId;
  /** Package for player === 'other'. */
  customPackage?: string;
  title?: string;
  /** Resume position in milliseconds; omitted / <= 0 -> no position extra. */
  positionMs?: number;
}

/** Package that the intent targets (undefined = chooser). 'other' with an invalid package falls back to the chooser. */
export function packageFor(player: PlayerId, customPackage?: string): string | undefined {
  if (player === 'other') {
    const p = (customPackage ?? '').trim();
    return isValidPackage(p) ? p : undefined;
  }
  return playerDef(player).pkg;
}

/** Percent-encode a value for an intent URI fragment (Uri.decode on the Android side). */
const enc = (s: string): string => encodeURIComponent(s);

export function playStoreUrl(pkg: string): string {
  return `https://play.google.com/store/apps/details?id=${encodeURIComponent(pkg)}`;
}

/**
 * Build the `intent:` URL. Throws for a non-http(s) media URL. The media URL's query is kept verbatim (it is the data
 * URI as the player will see it); everything in the fragment is percent-encoded.
 */
export function buildIntentUrl(o: IntentOptions): string {
  const u = new URL(o.url);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Only http(s) media URLs can be opened in a player app');
  const scheme = u.protocol.slice(0, -1);
  // userinfo is dropped on purpose: credentials belong in the query token, never in the authority.
  const data = `//${u.host}${u.pathname}${u.search}`;
  const pkg = packageFor(o.player, o.customPackage);

  const parts: string[] = [`scheme=${scheme}`, 'action=android.intent.action.VIEW', `type=${enc('video/*')}`];
  if (pkg) parts.push(`package=${enc(pkg)}`);

  const pos = o.positionMs !== undefined && Number.isFinite(o.positionMs) ? Math.max(0, Math.floor(o.positionMs)) : 0;
  const title = o.title?.trim();
  if (o.player === 'vlc') {
    if (title) parts.push(`S.title=${enc(title)}`);
    if (pos > 0) parts.push(`l.position=${pos}`);
  } else if (o.player === 'mx' || o.player === 'mxpro') {
    if (title) parts.push(`S.title=${enc(title)}`);
    if (pos > 0) parts.push(`i.position=${Math.min(pos, 2147483647)}`);
    parts.push('B.secure_uri=true');
  } else if (o.player === 'mpv' || o.player === 'ask') {
    if (title) parts.push(`S.title=${enc(title)}`);
    if (pos > 0) parts.push(`i.position=${Math.min(pos, 2147483647)}`);
  }
  // 'other': nothing documented beyond the package.

  // No handler for this package: send the user to the store page (Chrome opens it when the intent cannot be resolved).
  if (pkg) parts.push(`S.browser_fallback_url=${enc(playStoreUrl(pkg))}`);

  return `intent:${data}#Intent;${parts.join(';')};end`;
}

/** Replace the access token in any URL / intent URL / text with REDACTED (query `ApiKey=`/`api_key=`, any case). */
export function redactToken(text: string): string {
  return text.replace(/((?:api_?key)=)[^&#;\s"'<>]*/gi, '$1REDACTED');
}

/** Same, plus remove one specific token value wherever it appears (raw or URI-encoded). */
export function redactWith(text: string, token: string | null | undefined): string {
  let out = text;
  if (token) out = out.split(token).join('REDACTED').split(encodeURIComponent(token)).join('REDACTED');
  return redactToken(out);
}
