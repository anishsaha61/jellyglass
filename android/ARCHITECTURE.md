# Jellyglass Android: architecture

Native Android client for one user's Jellyfin server. v1: **browse + playback** (audio and subtitle track choice),
**background offline downloads**, **Sonarr/Radarr requests**. No music. The web PWA is a separate product: read it for
features and server quirks, never for structure.

Status labels: **[doc]** checked in official docs, **[src]** checked in library source, **[verify]** an assumption nobody
has tested on a phone yet (collected in section 14). Dated 2026-12-30.

## 0. Rules that must hold

1. **The Rust runtime belongs to the process, not to an Activity.** `Application.onCreate` starts it. UI, player and
   download service are three clients of it.
2. **One trust policy.** Every connection accepts a certificate if and only if Android does, user-installed CAs included.
   No "ignore certificate errors" switch, ever.
3. **State changes only in `update(state, msg) -> effects`.** No I/O in it, none in drawing code. It runs on the host.
4. **Feature crates know nothing about Android, JNI or the UI toolkit.** `cargo test` on Linux covers them.
5. **Anything that must survive a kill is on disk before it is acted on.** Assume no "about to die" callback.
6. **Tokens and API keys never reach** logs, `Intent`s, error text, the database, download records or cache keys.
7. **Never start a video transcode without the user agreeing.** The server is a weak laptop.

## 1. Modules

```
android/
  crates/
    jellyglass-core/       Jellyfin API, models, PlaybackInfo, device profile, image fetch + disk cache, TLS config, redaction
    jellyglass-downloads/  download engine and its own on-disk records
    jellyglass-arr/        Sonarr/Radarr client and pure view logic
    jellyglass-seerr/      Seerr client: discovery rows, a title's page, availability, requests
    jellyglass-qbit/       qBittorrent Web API client (its version differences: `lib.rs`), list, filters, sorting
    jellyglass-updates/    releases of this app on GitHub: which is newer, download, what may be installed
    jellyglass-store/      NEW  SQLite: cached pages, progress outbox, playback sessions, settings
    jellyglass-app/        NEW  State, Msg, Effect, update(), navigation, effect runner, ports (traits)
    jellyglass-ui/         toolkit code: widgets, glass renderer, State -> screen, input -> Msg
    jellyglass-android/    cdylib: JNI, startup, implements the ports
  app/                     Gradle project: thin Kotlin + Media3, manifest, resources
```

Dependencies point one way:

```
jellyglass-android -> jellyglass-ui -> jellyglass-app -> { store, downloads, arr, qbit, seerr } -> core
```

- `downloads` need not depend on `core`; it takes its transport from outside.
- Features never depend on each other. "Is this Radarr film already in Jellyfin?" is answered in `jellyglass-app`.
- Only `jellyglass-android` may use the `jni` crate (the toolkit's and the verifier's internal use aside).
- If foundation already has one app crate, start with `app`, `ui` and `android` as modules in it. The dependency rule
  matters now; the split can follow. Splitting `jellyglass-app` out first pays most: it holds the tests.

### UI toolkit
The user chose an almost-all-Rust UI. Foundation is building on **`egui` + `egui-wgpu`** with its own wgpu glass renderer
(seen in its working copy). Sound: `wgpu` gives us the backdrop texture that glass needs. The price is weak native text
input and no native look. Nothing below `jellyglass-ui` may depend on it. It must pass these on a real phone, in order:

1. **The Activity can be destroyed and recreated in a living process.** winit 0.30 allows one event loop per process
   and returns `RecreationAttempt` on the second **[src]**. Our process outlives the UI during downloads, so stock
   `winit`/`egui-winit` will fail on reopening. Slint's backend sits on `android-activity` directly, not winit **[src]**.
   So drive `egui` + `egui-wgpu` from `android-activity` ourselves. If that fails, Slint is the fallback.
2. **Text input**: soft keyboard, composition, paste, password fields (server address, login, search).
3. **Back** arrives as an event (section 7).
4. **Backdrop sampling** for the glass (section 9), at 60 fps while scrolling.
5. **Hindi/Bengali text** in titles and subtitle names: egui 0.38 shapes text with `harfrust` **[src]**, but we
   must load fallback fonts from `/system/fonts`.
6. TalkBack. A Rust-drawn UI may expose nothing to it. If so, record it as a known v1 limitation; do not hide it.

## 2. State and UI model

```rust
fn update(state: &mut State, msg: Msg) -> Vec<Effect>;   // pure, synchronous, no clock, no I/O
```

- `Msg`: user input, effect results, platform events (network, lifecycle, download events, player reports).
- `Effect`: data describing work, e.g. `FetchHome{gen}`, `Enqueue(spec)`, `StartPlayer(id)`, `SaveSetting`.
  Time comes in through messages.
- The runner executes effects on workers, sends the resulting `Msg` to a channel and wakes the UI. It is the only code
  that knows both sides.
- **Stale answers**: each screen load carries a generation number; `update` drops results with an old one. Needed
  because blocking HTTP calls cannot be cancelled.
- Remote data: `Load<T> { value: Option<T>, fetched_at, refreshing, error }`. Cached content and "refresh failed" can
  show together. Do not use an enum in which an error replaces data.
- Animation, scroll and drag positions are local to `jellyglass-ui`, not `State`.
- Redraw on change, input or running animation only. No constant 60 fps loop.

## 3. Threads and async

| Work | Where |
|---|---|
| UI + `update` | the toolkit's native thread (not Java's main thread) |
| Jellyfin + arr calls | blocking `ureq` on a bounded pool (6 threads) |
| Seerr | pool of 3 of its own, so that a hanging Seerr does not hold up Jellyfin |
| Interactive release search (up to 90 s) and grabs | separate pool of 2, so they cannot starve browsing |
| qBittorrent | one thread: answers build on each other |
| Image fetch + decode | separate pool of 4, newest request first |
| SQLite | one thread owning the connection |
| Downloads | the engine's own Tokio runtime |
| Player, services, dialogs | Java main thread (Kotlin) |

**Decision: blocking `ureq` for API calls, async only inside the download engine.** Request/response calls gain little from
async here and stay easy to test. The cost: two HTTP libraries in the APK (size not measured) and no true cancellation.
Timeouts plus generation numbers cover the latter. Do not add a third stack. Do not rewrite downloads to `ureq`: many long
streams with pause and cancel are where async earns its place.

Never hold a lock across a JNI call or a channel send. Channels to the UI are bounded; progress events coalesce to the
newest per job.

## 4. JNI boundary

| Owned by Rust | Owned by Kotlin |
|---|---|
| All state, networking, database, downloads, what to play, what to report | ExoPlayer and its UI, `Service`/notification objects, Keystore calls, permission prompts, connectivity callback |

Kotlin holds no business rules. If it needs an `if` about media, move that to Rust.

- **Startup**: `JellyglassApp.onCreate` loads the library and calls `nativeInit(context, dirs, versions)`: logger, panic
  hook, `rustls-platform-verifier` init, class references, database, engine opened with `start_enabled = false`. Idempotent;
  keep file scanning off the main thread.
- **Surface**: one Kotlin `object Native` (externals, Kotlin -> Rust) and one `object Bridge` (static methods, Rust ->
  Kotlin). Arguments are primitives, strings, or one JSON string with a `v` field. No Java object graphs.
- Cache `Bridge` as a global reference at init: `FindClass` on a Rust-created thread uses the system class loader and will
  not find app classes.
- Every external wraps its body in `catch_unwind` and returns an error value. Keep `panic = "unwind"` in release.
- Every Rust -> Kotlin call checks and clears a pending Java exception, then maps it to `AppError::Platform`.
- Calls from Java's main thread only enqueue and return: no network, no database.
- `Bridge` posts to the main looper itself. Rust never waits for the main thread.

### Lifecycle and process death

| Event | Response |
|---|---|
| Activity recreated | `MainActivity` is `singleTop` (with `singleTask` the launcher icon would close the player) with broad `configChanges`. The state lives in the process; the new surface draws it. |
| Process killed in background | On start: read session + saved navigation stack, show cached pages, refresh. Scroll position may be lost. |
| Killed during playback | The playback session row (section 8) was saved before launch and updated every 10 s. `PlayerActivity` restores only a session id; Rust rebuilds the request. If it cannot, finish to the detail page. |
| Killed during a download | The engine resumes from its last checkpoint (5 s by default) when the app next opens. |
| "Force stop" or Stop in the task manager | Everything ends without a callback. Same recovery. |

## 5. Background work

Checked rules:

- `dataSync` foreground services get **6 h per 24 h** in total when the app targets Android 15+. Bringing the app to the
  foreground resets this. At the limit `Service.onTimeout(int, int)` runs and the service must stop within seconds or the
  app crashes. Starting with no budget left throws `ForegroundServiceStartNotAllowedException`. **[doc]** [timeouts]
- The type needs `FOREGROUND_SERVICE` + `FOREGROUND_SERVICE_DATA_SYNC`, and cannot start from `BOOT_COMPLETED` when
  targeting 15+. **[doc]** [types]
- An app targeting 12+ cannot normally start a foreground service from the background. **[doc]** [bg-start]
- Google points user-started transfers to **user-initiated data transfer (UIDT) jobs**, API 34+: permission
  `RUN_USER_INITIATED_JOBS`, scheduled while visible, notification mandatory, exempt from standby quotas, and the system
  can still stop them (network, heat, memory). **[doc]** [uidt]
- WorkManager is meant for work under 10 minutes; longer work runs as a foreground service with the same limits. **[doc]** [transfer]

**Decision for v1: one `dataSync` foreground service on every Android version.** One code path. At the 5-6 MB/s the user
reports, 6 h is about 110-130 GB, and opening the app resets it. The honest cost: this is not Google's first choice on 14+,
and after a process kill nothing restarts until the app is opened. UIDT on API 34+ is milestone M4; it adds a system retry
after a memory kill. Its network request must not demand `INTERNET`/`VALIDATED`, and must drop `NOT_VPN`, or a LAN without
internet or a Tailscale route may never match **[verify]**.

**No WorkManager in v1.** Progress sync runs on app start, when the network returns, and while the download service lives.

`DownloadService` contract:

- Started by a user tap or on app open with unfinished jobs, always while visible. Calls `startForeground` at once.
- Then `nativeDownloadsStart()` -> `engine.set_enabled(true)`. Notification at most 1/s with Pause and Cancel.
- `Event::Idle` -> `stopForeground`, `stopSelf`.
- `onTimeout` -> `set_enabled(false)`, `stopSelf()` immediately, then a normal notification: "Open Jellyglass to continue".
- `START_NOT_STICKY`: a system restart in the background could hit the start restriction.
- Partial wake lock + Wi-Fi lock only while bytes flow. In Doze the system suspends network and ignores wake locks; a
  battery-optimisation exemption permits both **[doc]** [doze]. Whether a foreground service alone is enough with the
  screen off differs by phone **[verify]**. Offer the system battery settings page only after a real stall.
- `POST_NOTIFICATIONS` denied: downloads still run; say so in the UI.

## 6. Storage

| Data | Where | Why |
|---|---|---|
| Session token, arr and Seerr API keys, qBittorrent password and cookie | Keystore-encrypted file | secrets |
| Cached pages, outbox, playback sessions, settings | `files/jellyglass.db` | transactions, queries |
| Downloads: media, subtitles, records | `noBackupFilesDir/downloads/<id>/` | engine-owned, never backed up |
| Artwork of downloaded items | `noBackupFilesDir/artwork/` | must survive a cache clear |
| Other images | `cacheDir/images/`, 250 MB LRU | Android may delete it |

**SQLite through `rusqlite` (`bundled`)**, WAL, `synchronous=NORMAL`; use `FULL` for the transaction that writes the outbox.
It compiles C with the NDK clang, as `ring` already does. Rejected: JSON files (no atomic multi-row change), Room (moves
state to Kotlin).

```
page_cache(server_id, user_id, key, json, fetched_at)          -- droppable
outbox(id, server_id, user_id, item_id, position_ticks, played, occurred_at, attempts)
playback_session(id, item_id, source_id, play_session_id, local, position_ms, audio_index, subtitle_index, updated_at)
setting(key, value)
```

- Migrations: numbered SQL steps with `PRAGMA user_version`, one transaction each, tested from every old version. If one
  fails, rename the file, start fresh, tell the user. Downloads survive because **the engine's records, not this database,
  are the truth about downloads**. Never copy download status into SQLite.
- `DownloadSpec.metadata` holds item JSON with a version, so the offline library works with an empty database.
- Uninstalling deletes downloads: say so in Settings. Export to shared storage is after v1.

**Secrets**: Kotlin creates an AES-256-GCM key in `AndroidKeyStore` and exposes `encrypt`/`decrypt`; Rust stores
IV + ciphertext in `noBackupFilesDir`. No user-authentication requirement (downloads run while locked). A decryption failure
(key lost) means signed out, never a crash or loop. `allowBackup="false"`. This defends against file extraction, not against
a rooted phone.

## 7. Network, TLS, navigation

**Trust.** The server uses a Caddy local CA installed as a *user* CA. Apps targeting API 24+ ignore user CAs unless their
network security config opts in, and cleartext is off by default from API 28 **[doc]** [nsc].

| Client | How it is made to agree |
|---|---|
| Rust `ureq` (API, images, arr) | `RootCerts::PlatformVerifier`, `ring`. Done in `core::http`. |
| Rust `reqwest` (downloads) | `ReqwestTransport::with_rustls_config` with a platform-verifier `ClientConfig` from `core` |
| ExoPlayer | `DefaultHttpDataSource` (platform stack) + `network_security_config.xml` |

- The verifier loads `AndroidCAStore` with no filter on user entries, and skips revocation for non-public roots **[src]**.
  So user CAs should work in Rust; the phone test is still due **[verify]**. IP-address certificates need an IP SAN.
- `network_security_config.xml`: `base-config cleartextTrafficPermitted="true"`, trust anchors `system` + `user`. Cleartext
  has to be global because the address is typed at run time. This file governs the Java stack; Rust sockets do not consult it.
- Because the platform will not object, **Rust must police plain http**: show "not encrypted" at login; never fall back
  from https to http after a *certificate* error; never follow a redirect with credentials to another origin.
- Verifier Kotlin classes come from its Maven artifact, matched to `Cargo.lock`; add its ProGuard keep rule **[doc]** [rpv].
- Prefer the `Authorization` header everywhere. `ApiKey=` only where Jellyfin generates it (HLS transcode URLs).

**`targetSdk = 36`, not 37, for v1.** Targeting 37 on Android 17 makes local network access a runtime permission
(`ACCESS_LOCAL_NETWORK`); denial typically looks like a TCP timeout **[doc]** [lnp]. Everything here is on the LAN, so
moving to 37 means an explanation screen, a permission request, and a distinct error. The exemption at 36 is temporary.

**Back.** Targeting 36 on Android 16+, `KEYCODE_BACK` and `onBackPressed` no longer arrive **[doc]** [a16]. If the toolkit
relies on the key, set `android:enableOnBackInvokedCallback="false"` (a temporary opt-out), or register an
`OnBackInvokedCallback` that sends `Msg::Back`. Edge-to-edge is mandatory, so the UI needs the window insets.

**Navigation** is data: one stack per tab (Home, Search, Requests, Downloads, Settings) of `Route`s holding ids only, plus an overlay stack.
Back: close overlay -> pop route -> go to Home -> `moveTaskToBack(true)` (keeps the Activity warm). The stack is saved to
`setting` on pause.

## 8. Playback

1. `StartPlayer(item)`: choose **local file, if complete**, else `PlaybackInfo`.
2. Save the `playback_session` row. Launch `PlayerActivity` with only the session id.
3. Kotlin calls `Native.playRequest(id)` for JSON (URL, header, tracks, start position) and builds ExoPlayer.
4. Player events go to Rust: started, position every 10 s, pause, seek, track change, stop, error.

- **Device profile from the phone.** Kotlin reads `MediaCodecList` once and passes decoders to `core`. Claiming DTS/TrueHD on
  a phone that cannot decode them turns each such film into a failure plus a retry.
- **Fallback ladder**: direct play -> copy video, convert audio only (cheap) -> ask -> full transcode. A bundled FFmpeg audio
  decoder would remove most audio conversions, online and offline: M4, check licence and size.
- Track indexes: Jellyfin's stream index is not ExoPlayer's track index. Map by type and order; external subtitles by id.
- No background audio, so no `mediaPlayback` service. Pause in `onStop`. Picture in picture only by its button: Home still
  pauses. The app can be used behind the small window; starting something else there ends it first (`leave_window`).
- Words and choices about a file (`details`, chapters, segments, thumbnails) come from `core::details`. Of what the player
  gets, only `url` and `authorization` may hold the token. The stats overlay must not show an address.
- Kotlin: `PlayerActivity` (tracks, reports), `PlayerControls` (buttons, menus), `PlayerTools` (what they do),
  `PlayerGestures`, `PlayerOverlay` (what appears without the buttons), `PlayerStats`, `SubtitleDelay`, `Thumbnails`.
- What stays on the video without the buttons (stats, hints, "skip") is a plain slab, so that `Backdrop` can rest.
- HLS transcodes: always send Stopped, so the server ends its FFmpeg process.

**Reporting**: online, Playing / Progress / Stopped. A failed Stopped goes to the outbox.

**Offline sync**: each local playback writes one outbox row per item, newest wins. For each row when online:

1. Read the item's `UserData`. If the server's `LastPlayedDate` is newer than `occurred_at`, drop ours.
2. Otherwise write position, played flag and the original date through the user-data endpoint
   (`POST /UserItems/{id}/UserData`; check route and date handling on 12.4 **[verify]**).
3. Delete the row only on success. A 404 deletes it. A 401 keeps it and asks for sign-in.

Do not replay "Stopped" for old plays: Jellyfin stamps `LastPlayedDate` with the current time **[src]**. We must also apply
"near the end = watched" ourselves (90 % unless the server's setting is readable). Clock skew between phone and server can
pick the wrong winner; accepted.

## 9. Images and glass

- Memory LRU of GPU textures (limit by bytes, about 96 MB) -> disk cache -> server. Fixed widths (`bucket_width`).
- Deduplicate requests in flight; cancel queued ones for off-screen cells; decode off the UI thread; limit uploads per frame.
- Radarr/Sonarr posters go through the same pipeline via a source enum, with `X-Api-Key` as a header.
- Clear iOS 26 style on every control and all floating chrome; posters, artwork and text are not glass, and cards that hold
  text are flat panes with a rim. Three levels (`gpu.rs`): the page; its controls, which refract the page; floating chrome,
  which refracts both.
- Home cards (`screens/hero.rs`): the sharp picture melts into a 48x96 blurred copy of itself, made once by the image worker,
  so text is readable over any art without a blur per frame. Only the card shown and its neighbours are fetched, at the size
  of what is seen of them. The carousel is a paged region of `scroll.rs`: a swipe locks to one axis, so it cannot scroll the
  page and turn a card at once. Between turns (8 s) no frame is drawn.
- One blur per level, shared by all of its panels. A screen without controls in the page skips the middle level. Controls use
  a cheaper shader without colour fringes or shadow. "Less glass" draws controls as flat shapes.
- All controls go through `widgets::control` (tints: `Tone`) and `gpu::glass`. Draw them with the painter from `widgets::over`,
  or they end up under their own glass.
- `PlayerActivity` is Android views, and the video has a surface that views cannot read. While controls are visible,
  `Backdrop` copies a thumbnail of it up to 12 times per second (`PixelCopy`), blurs it once, and `GlassDrawable` bends it at
  the edge. An approximation of the lens, not the same shader. If the copy fails: a dark translucent slab.

## 10. Offline first

- Every screen shows cached data at once, then refreshes. Failure keeps the content and adds a small notice.
- "Offline" is inferred from failed requests to *this* server. Android's internet flag is only a hint to retry: the LAN
  may have no internet, and mobile data may have no route to the server.
- Downloads and playback of completed items need no server and no valid token.
- Marking watched is optimistic and goes through the outbox. Arr actions are **not** queued offline: a request firing
  hours later would surprise the user. Disable them and say why.
- qBittorrent (`update/qbit.rs`): `follow` runs after every message and starts or stops the polling, so it cannot go on off
  screen. `State` holds the merged list and the id of its last answer; a lost or dropped answer is repaired by the server. Only
  "can't be reached" is retried by itself. A rejected password is remembered as such, also across restarts, until it is entered
  anew. Tracker addresses are cut to the host: private ones hold the user's key.
- Cached pages are keyed by server and user. Signing out deletes secrets and cache; ask before deleting downloads.

## 11. Errors and logs

`AppError { kind, message, action, detail }`, kinds: `Offline`, `CertificateUntrusted`, `SignedOut`, `ServerRefused`, `NotFound`,
`Unsupported`, `StorageFull`, `Platform`, `Bug`. Feature crates keep their own errors; `jellyglass-app` maps them. The UI
branches on `kind`, never on text. Only transient errors retry automatically. A 401 from Jellyfin signs out; a 401 from arr
means a wrong API key and must not.

Logs: `log` -> logcat + a 1 MB ring file for "Copy diagnostics". **One redaction function in `core`** filters every line:
known secret values, `ApiKey`/`api_key`/`apikey` parameters, `Authorization` and `X-Api-Key` headers. Secret types get a manual
`Debug`. Titles and server addresses are private too: replace them in copied diagnostics.

## 11a. Updates of the app

`jellyglass-updates` (what is newer, download, `judge`) -> `update/app_update.rs` (when to ask, what is offered) ->
`SelfUpdate.kt` (describes APKs, runs a `PackageInstaller` session). Kotlin only reports facts; whether an APK may be
installed is decided in Rust and tested on the host.

- Only `api.github.com`, `github.com` and `*.githubusercontent.com`, https, every redirect checked. Anonymous: 60 requests per
  hour and internet address, hence the 12 hours between checks; after a refusal not before the time GitHub names.
- The file comes in parts of 2 MiB, so it resumes and each part has its own time limit. It lies in `cacheDir/updates`.
- The session copies the file and hashes the same bytes again, so nothing can change between check and installation.
- `USER_ACTION_NOT_REQUIRED` is only a wish, from API 31 on. If Android wants to ask, it sends an `Intent` that we open.
- The process ends with every update, and on some versions (reported for Android 11) also when the permission is given. So `SavedUpdate` is written
  first. After a restart the finished file is offered; it is never installed unasked, nor during playback.
- The address of the test server is a build-time resource (`TEST_RELEASES`), so no setting or intent can redirect a released app.

## 12. Tests, CI, signing

| Level | What | Where |
|---|---|---|
| Unit | `update` tables, parsers, migrations, redaction, back rules | `cargo test`, every push |
| Integration | crates against local mock servers, including a private-CA TLS server | same |
| Kill test | abort the engine at random points, resume, compare the hash | same |
| Build | fmt, clippy, `cargo ndk`, Gradle lint, APK | Actions |
| Smoke | x86_64 emulator: starts, login screen visible, Activity recreated, service starts | Actions, from M1 |
| Phone | the list in section 14 | the user |

- ABIs: `arm64-v8a` for release, `x86_64` for the emulator. `minSdk 26` proposed, `compileSdk 36`.
- 16 KB pages: NDK r28+ and AGP 8.5.1+ align by default **[doc]** [16k]. Check in CI with `zipalign -c -P 16 -v 4`.
- Pin the toolchain, NDK and Gradle wrapper; use `--locked`; run only on `android/**`.
- **Signing must be stable from the first APK the user installs.** Runner-generated debug keys differ, so an update would
  need an uninstall, which deletes all downloads. The user creates one keystore, keeps a backup, and adds it with its
  passwords as Actions secrets. Without the secrets, CI builds `*.debug` with a separate application id. No secrets on fork PRs.
- `versionCode` = CI run number; `versionName` from the release tag, else `0.0.0-dev.N`. Releases: [CONTRIBUTING.md](../CONTRIBUTING.md). Every release build keeps its unstripped symbols as an artifact.

## 13. Milestones and ownership

| | Goal | Done when |
|---|---|---|
| **M0** | Walking skeleton: signed APK, toolkit draws, `Application` owns the runtime | installs; Activity recreation, keyboard and back work; server reached through the user CA |
| **M1** | Login, home, library, detail, search, playback, reporting | a film plays with track switching and resumes on another client |
| **M2** | Downloads + offline playback + outbox | 10 GB download with the screen off; plays in airplane mode; progress syncs |
| **M3** | Requests (arr) | search, add, queue, missing, calendar, interactive search |
| **M4** | UIDT on 14+, FFmpeg audio, glass polish, `targetSdk 37` | |

State on 2026-12-30: M0 to M3 and qBittorrent are built and pass in the emulator against fake servers. The "done when" checks on a real phone,
and section 14, are still open. Not built: "Copy diagnostics", the battery settings page, TalkBack support.

M0 comes before screens: three of its checks can overturn the toolkit choice.

| Stream | Owns | Needs |
|---|---|---|
| A Foundation | `app/`, `jellyglass-android`, `jellyglass-ui`, `.github/workflows/android*`, root `Cargo.toml` | - |
| B Core | `jellyglass-core` (A, until split) | - |
| C Downloads | `jellyglass-downloads` | `core` TLS config |
| D Arr | `jellyglass-arr` | `core::http` |
| E State | `jellyglass-app` | public types of B, C, D |
| F Store + sync | `jellyglass-store` | trait defined in E |

Only the owner edits a directory. A sends out changes to workspace dependencies. B, C, D and F run in parallel; E can start
against mocks.

### Changes needed in code that exists now
Seen in pushed `core` and unpushed working copies on 2026-12-30; owners should recheck.

| Priority | Crate | Change |
|---|---|---|
| Must | downloads | The default transport trusts only bundled Mozilla roots, so it **will reject this user's server**. The app must use `with_rustls_config` with the platform verifier. Replace `rustls-tls-webpki-roots` with `rustls-tls-manual-roots-no-provider` so the wrong choice is impossible. |
| Must | core | `discover` tries `http://` even after `https://` failed on its certificate; login could then send the password unencrypted. Stop at a certificate error. |
| Must | foundation | Runtime in `Application`, not `android_main`; no stock winit loop; stable signing key before the first install. |
| Should | core | `SecretStore` holds one string; it needs named entries for arr keys. |
| Should | core | The device profile is hard-coded and claims DTS/TrueHD. Take the phone's decoder list. |
| Should | core | `force_transcode` jumps straight to a full retry with audio copy off. Offer audio-only conversion as its own step and ask before converting video. |
| Should | core | Export `tls::client_config()` and the shared redaction function. |
| Should | downloads | Use the workspace package settings and dependency versions. Edition 2024 in one crate is fine if the pinned toolchain supports it. Open with `start_enabled = false`. |
| Should | foundation | `strip = "symbols"` in the release profile discards what a crash report needs. Set `strip = "none"` and `debug = "line-tables-only"`; let Gradle strip the APK copy and archive the original. |
| Should | ui | `jellyglass-ui` depends on `core` directly. Fine for models; it must not call `Client` from drawing code. Route work through `Effect`s. |
| Fine | arr | Now on `ureq` through `core`, redirects off: matches this plan. |
| Fine | downloads | Checksummed atomic records, no credentials on disk, `Event::Idle`, separate Tokio runtime: keep. |

## 14. Unverified: test on the phone

1. A user-installed Caddy CA is accepted by Rust and by ExoPlayer, with an IP-address certificate.
2. Activity destroyed and reopened while a download runs.
3. Download with the screen off for over an hour, on battery; same through Tailscale.
4. `onTimeout`: shorten it with `adb shell device_config put activity_manager data_sync_fgs_timeout_duration 60000`.
5. Kill during playback and during a download, then reopen.
6. User-data endpoint on Jellyfin 12.4 keeps the date we send.
7. Glass frame rate; keyboard with an Indian-language or predictive input method.
8. UIDT with a LAN that has no internet (M4).

[timeouts]: https://developer.android.com/develop/background-work/services/fgs/timeout
[types]: https://developer.android.com/develop/background-work/services/fgs/service-types
[bg-start]: https://developer.android.com/develop/background-work/services/fgs/restrictions-bg-start
[uidt]: https://developer.android.com/about/versions/14/changes/user-initiated-data-transfers
[transfer]: https://developer.android.com/develop/background-work/background-tasks/data-transfer-options
[doze]: https://developer.android.com/training/monitoring-device-state/doze-standby
[nsc]: https://developer.android.com/privacy-and-security/security-config
[rpv]: https://docs.rs/crate/rustls-platform-verifier/latest
[lnp]: https://developer.android.com/privacy-and-security/local-network-permission
[a16]: https://developer.android.com/about/versions/16/behavior-changes-16
[16k]: https://developer.android.com/guide/practices/page-sizes
