# External player and Save to phone

Two escape hatches for files that Chrome Android cannot play well in the in-app `<video>` (it plays only the first audio track
and has limited MKV / HEVC / AC3 / DTS support). Both only exist while online, both only for movies and episodes.

Code: `src/external/` (`intent.ts` pure intent builder, `useExternalActions.tsx` actions, `ExternalActions.tsx` detail page block,
`ReturnPrompt.tsx`, `ExternalDiag.tsx`, `prefs.ts`, `urls.ts`). Tests: `npm test` (`tests/intent.test.ts`).

## Open in external player (intent)

Detail page (movie / episode), the player's **More** sheet (resumes from the current position and pauses the in-app video so audio
does not play twice) and the player error panel. Chrome Android turns a navigation to an `intent:` URL, started by a tap, into an
Android `ACTION_VIEW` intent.

The media URL is the ORIGINAL file, never transcoded, so every track is available:

`{server}/Videos/{id}/stream.{container}?static=true&MediaSourceId={msid}&ApiKey={token}&DeviceId=...`

(`ApiKey` is the token parameter name Jellyfin 10.9+ accepts; Jellyfin 12 rejects lowercase `api_key`; servers older than 10.9 get
`api_key`, see `tokenParamName`.) `/Items/{id}/Download` also works but needs the "Allow media downloads" permission and is logged as
a download, so it is only used for Save to phone. The extension is a hint for players that decide by file name.

Intent string:

```
intent://HOST[:PORT]/PATH?QUERY#Intent;scheme=http;action=android.intent.action.VIEW;type=video%2F*;
  [package=PKG;][S.title=..;][i.position=MS;]...[S.browser_fallback_url=<play store>;]end
```

Grammar = AOSP `Intent.parseUriInternal` (the part before the last `#` is the data URI without scheme, `scheme=` restores it, values are
`Uri.decode`d, so `;` `=` `#` `%` in titles are percent-encoded). `tests/intent.test.ts` contains a TypeScript port of that parser
(not the real Android class, no SDK here) and checks titles with `; & # % + unicode`, tokens with special characters, IPv4:port, https,
base paths like `/jellyfin`, with/without package and position.

### Extras, per player (all read from official sources, 2026-12-12)

| Player | Package | Extras sent | Source |
|---|---|---|---|
| VLC for Android | `org.videolan.vlc` | `S.title`, `l.position` (ms) | `Constants.kt` (`PLAY_EXTRA_ITEM_TITLE="title"`, `PLAY_EXTRA_START_TIME="position"`), `VideoPlayerActivity.kt` (`getLong("position")`, falls back to `getInt`), `StartActivity.kt` (forwards the VIEW intent with extras only if the type starts with `video`) |
| MX Player | `com.mxtech.videoplayer.ad` / `.pro` | `S.title`, `i.position` (ms), `B.secure_uri=true` (hides the URL in its properties dialog) | https://mx.j2inter.com/api "API - Intent definition" |
| mpv-android | `is.xyz.mpv` | `S.title`, `i.position` (ms, applied when > 0) | `MPVActivity.parseIntentExtras()`, http://mpv-android.github.io/mpv-android/intent.html |
| System chooser | none | `S.title`, `i.position` (int works for MX, mpv; VLC falls back to `getInt`) | derived from the above |
| Other (package) | user supplied | nothing but the package | no documented extras for an unknown app |

Deliberately NOT sent: `return_result` (Chrome intents cannot receive results), subtitle URLs (VLC `subtitles_location` exists but
nothing documents http URLs; MX `subs`, `headers` are Parcelable/String arrays, which have no intent-URI syntax), `from_start`.

If a package is chosen and not installed, `S.browser_fallback_url` (the Play Store page, https) is used by Chrome. Without a package the
system chooser appears. Chrome does nothing at all if no app handles an intent without fallback, so after navigating the page watches
for `blur` / `pagehide` / `visibilitychange: hidden` for 1.5 s; if none happens it shows "No player app responded. Install ..." (and
the in-app player resumes if it was playing). This is a heuristic.

Settings > **External player**: preferred player (default "Ask every time"), custom package, "Pass resume position", "Suggest it when the
app cannot play a file". The suggestion reuses `offline/compat.ts` + `offline/onlineMirror.ts`: when the original file is not
direct-playable here (HEVC, AC3, DTS, MKV...) the detail page shows a hint with a one-tap "Open in external player".

**Copy link** (detail page) copies the stream link or the download link for pasting into any app.

### Playback progress

External players do not report progress to Jellyfin and Chrome intents cannot receive a result. Jellyglass remembers that an external
player was launched and, when the page comes back to the foreground after having been hidden, shows "Finished X?" with a
**Mark watched** button (`ReturnPrompt.tsx`).

## Save to phone (browser download)

Detail page: **Save to phone**. A hidden anchor click (inside the tap) starts a normal Chrome download of
`{server}/Items/{id}/Download?ApiKey={token}`. Jellyfin (`LibraryController.GetDownload`) answers with the original file,
`Content-Disposition: attachment; filename=...` and range support, so Chrome's download manager keeps going in the background, shows a
progress notification, resumes after a connection loss and saves to the phone's Downloads folder. The name comes from the server; there is no
client-side rename. This does not use the offline player and is not tracked in Jellyglass.

Before starting, a `Range: bytes=0-0` GET checks the URL (a plain HEAD is not answered by ASP.NET `[HttpGet]` endpoints). Statuses:
403 means the Jellyfin user lacks "Allow media downloads" (`EnableContentDownloading`), 401 session expired, 400 the item cannot be
downloaded; each gets a message and no download starts. A probe that cannot connect at all is inconclusive and the download is still attempted.

### Insecure (http) downloads from the https app

Chrome blocks a download from an `http://` URL that was started on an `https://` page unless the site's "Insecure content" setting is Allow
(Chrome site settings). Measured with Chrome for Testing 158 headless on desktop (`e2e-ext/mixed-pref.mjs`, download behaviour `default`,
https page, http Jellyfin): download cancelled with the default site setting, completed with `mixed_script` = Allow for the page's origin
(a control https download completed in both). With CDP `behavior: allow` the block is bypassed whatever the flags. Android Chrome was not
tested. The toast itself stays short ("Download started in Chrome" / "Check your notifications. Saved to Downloads.", 4 s, tap or flick to
dismiss, frosted material, no lens); its **Help** action opens a sheet with the full explanation (Downloads folder, not tracked in Jellyglass,
the Insecure content setting, Copy download link). The same text is in Settings > External player. Errors (403 etc.) get a two-line toast
(8 s) with Help or Copy link.

## Security: the token is in the link

Both URLs contain the Jellyfin session access token (`ApiKey=`), because player apps and the download manager cannot send the
Authorization header. Jellyfin has no cheap per-use token for media URLs (a separate API key would need admin rights), so the session token
is used: acceptable for a personal LAN server, but anyone who sees the link can use your session until you sign out. The UI says this
once (dismissible note on the detail page) and in Settings. Rules in code: the token is never logged; every toast / diagnostics line passes
`redactWith(text, token)`; Diagnostics shows and copies `ApiKey=REDACTED`; MX Player gets `secure_uri`.

## Limits

- Android only (intents); on desktop Chrome the buttons still work for Copy link and Save to phone, but "Open in external player" shows the "no app responded" hint.
- No progress sync with Jellyfin (see above).
- Not verified on a real phone: Chrome Android's intent sanitising of these exact strings, whether VLC / MX / mpv accept the http URL
  with the token, Chrome Android's insecure-download handling, Jellyfin 12.4's `/Items/{id}/Download` policy behaviour (checked against the master source only).
- Diagnostics > External player / Save to phone: builds the sample intent (token redacted), "Test intent", and the range probe (status,
  length, Content-Disposition when CORS exposes it).
