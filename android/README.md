# Jellyglass for Android

A Jellyfin client whose interface, networking and state are Rust; Kotlin provides the window, the keyboard connection and
the ExoPlayer screen. Design: [ARCHITECTURE.md](ARCHITECTURE.md).

## Install

Open the repository's **Releases** page on the phone and download `jellyglass.apk`:

- **Jellyglass for Android X.Y.Z**: a release. `jellyglass.apk.sha256` is its checksum. None has been made yet.
- **Android (latest build)**: a test build of the newest tested commit on main, version `0.0.0-dev.N`.

Both have the same key and rising build numbers, so the newer build installs over the older one, whichever kind it is.
Android refuses the older one, whatever its version name says.

`jellyglass-debug.apk` is a build without the signing key: it installs as a separate app and every new build needs
the old one uninstalled. What changed: [CHANGELOG.md](CHANGELOG.md). How to release: [CONTRIBUTING.md](../CONTRIBUTING.md).

The app updates itself from releases (not from test builds): [below](#updates).

### Set up signing (once)

On a computer with Java:

    keytool -genkeypair -v -keystore jellyglass.jks -alias jellyglass -keyalg RSA -keysize 4096 -validity 10000
    base64 -w0 jellyglass.jks > jellyglass.b64      # macOS: base64 -i jellyglass.jks -o jellyglass.b64

In GitHub: Settings > Secrets and variables > Actions > New repository secret, four times:

| Name | Value |
|---|---|
| `ANDROID_KEYSTORE_BASE64` | the contents of `jellyglass.b64` |
| `ANDROID_KEYSTORE_PASSWORD` | the keystore password |
| `ANDROID_KEY_ALIAS` | `jellyglass` |
| `ANDROID_KEY_PASSWORD` | the key password (same as the keystore's unless you chose another) |

Then run Actions > Android > Run workflow. Keep `jellyglass.jks` and its password somewhere safe, and never commit them:
without them no later build can update the installed app.

## Why egui

| | Text input on Android | Glass (reading the page behind) | Nested touch scrolling | Licence |
|---|---|---|---|---|
| **egui 0.38 + egui-wgpu** (chosen) | none usable of its own; we feed it from an Android `InputConnection` | full control of the render passes: real refraction | nested areas fight; own scroller | MIT/Apache |
| Slint 1.19 | built in, best of the group | callbacks only before and after the whole scene, so chrome cannot refract content and keep sharp labels | built in | GPL, commercial, or royalty-free with attribution |
| Makepad 1.0 | not examined in depth; its Java side is not in the published crate | custom shaders | not examined | MIT/Apache |
| Dioxus Native / Blitz 0.3, Freya 0.6 | alpha/beta | limited | varies | MIT/Apache |

Checked in the crates' sources, December 2026. Slint would be the choice if native-feeling text input mattered more than
the glass. winit is not used: it allows one event loop per process, and its Android backend has no text composition.

## What it does

- Home: large cards for what to continue and what is new, then rows. Browse, search, resume and mark watched. Pages seen before open without the server.
- Play in ExoPlayer with audio and subtitle choice; converts audio, or after asking video, if the phone can't decode it.
  The player: [below](#the-player).
- Download films, episodes and seasons over several connections, in the background, and play them offline. Progress made
  offline is sent later with its original date, unless the server has something newer.
- qBittorrent on the server (Settings, then Requests > Torrents): follow, pause, force, check, reorder, limit, delete and add torrents. [Below](#qbittorrent).
- Radarr and Sonarr (Settings): search and add, queue, missing (one entry per series), calendar, interactive search.
- Seerr (Settings): rows on Home with what is trending, popular and upcoming, and requests from there. [Below](#seerr).

Downloads belong to the app: uninstalling deletes them. From Android 15 on, background downloads get six hours a day; after
that the app has to be opened again. After a restart of the phone or a kill, downloads go on when the app is opened.

## Updates

When the app is opened, at most twice a day, it asks GitHub for a newer release (`android-vX.Y.Z`, no prereleases); Settings >
App updates asks at once. It shows the notes with Update, Later (a day) and Skip this version. Nothing is downloaded or
installed without a tap.

- Before Android gets the file: SHA-256 as published, same app, same signing certificate, higher version and build number.
- Android wants a permission first ("Install unknown apps" for Jellyglass) and may ask to confirm each update. Before
  Android 12 it always does; from then on it decides.
- Sign-in, settings and downloads stay. The app closes for the update; a notification opens the new version.
- Requests go to GitHub over https, without an account or anything about the phone. GitHub sees the internet address.
- `jellyglass-debug.apk` can't do this: each build has another key. Settings says so. A signed test build can move on to a
  release if that has a higher build number.

## The player

Buttons above the seek bar, and touches anywhere on the picture:

| Touch | Does |
|---|---|
| Tap | shows and hides the buttons |
| Double tap left / right / middle | 10 seconds back / on (more taps: more) / pause |
| Swipe up or down, left half / right half | brightness (of the player only) / volume |
| Swipe sideways | moves through the film, with a preview; let go to jump |
| Hold | double speed while held |
| Pinch | fills the screen, or shows the whole picture |

- **Stats for nerds**: direct play or converted and why, file, formats, decoders (hardware or software), buffer, network,
  frames per second and dropped frames.
- **Tracks** with codec, channels, sample rate and language. **Subtitles** can come earlier or later and in another size
  (not those of discs, which are pictures). Right after a jump, a delayed line that began before the target is missing.
- **Speed** in steps of 0.05, from 0.25 to 4.
- **Chapters**, "skip intro / credits" (Jellyfin's media segments, made by a server plugin) and thumbnails while scrubbing
  (Jellyfin's trickplay), if the server has them. Downloads keep chapters and segments, not thumbnails.
- While paused: **single frames**, exact at a constant frame rate. **Repeat from A to B**, **sleep timer**, **lock**,
  **small window** (picture in picture).
- Keyboard: `,` `.` frame, `[` `]` speed, `I` stats, `L` A to B, `Z` picture, space, media keys (next and previous: chapter).

There is no audio delay: Media3 has no such setting, and shifting its audio clock breaks the sync it keeps itself.

## qBittorrent

Settings > qBittorrent takes the address of its Web UI (with the path if a proxy adds one), user name and password. For
qBittorrent 4.1 and newer; it must have "Web User Interface" switched on.

- With `http://` the password travels unencrypted; the app says so. The app follows no redirects, so enter the `https://`
  address if a proxy redirects to it. A private CA works like for the other servers.
- "Refused this address": qBittorrent checks the name and port it is called by. Behind a proxy or a changed Docker port, add the
  name under Web UI > Server domains, or switch off Host header validation.
- A wrong password is tried once, never again by itself, because qBittorrent bans a phone after five failures.
- Password and session are kept like the other secrets, encrypted with a key of the Android Keystore, and are deleted by "Sign out".
- The list is refreshed every two seconds while it is on screen, and never in the background.
- Not there: .torrent files from the phone, choosing files, categories and tags of existing torrents, API keys (5.2 and newer).

## Seerr

Settings > Seerr takes its address (with the path if a proxy adds one) and the API key from Seerr's Settings > General.
The key acts as Seerr's first administrator: requests carry that name and are approved at once, whoever uses the phone.
Signing in as another Seerr user is not supported.

- Home gets the rows Trending, Popular and Upcoming below Jellyfin's. A poster says if a title is requested or there
  already; a tap opens its page, with "Request" at the top. For series, choose the seasons (if Seerr allows single
  ones); "Request" for them floats at the bottom.
- The page shows what Seerr knows; a part that it has nothing for, or fails to answer, is left out. The certification
  is that of the region set in Seerr, else of the US. "Trailer" opens YouTube in the phone's own app for it.
- "CSRF protection is on": Seerr then refuses every request made with a key. Switch off Settings > Network > "Enable
  CSRF Protection" and restart it.
- Posters and other pictures come from Seerr if it caches images, else from image.tmdb.org, as on its web page.
- The key is kept like the other secrets. With `http://` it travels unencrypted. A private CA works like elsewhere.
- Not there: searching Seerr, 4K requests, choosing profile or folder, approving or cancelling requests.

## Develop

    cargo test --workspace
    cargo run -p jellyglass-ui --example shot -- http://SERVER OUTDIR   # screenshots of every screen, no phone needed

With `home` as a third argument it shows only the home page, on phones and tablets both ways up (a fourth picks one, or
`offline`, `play`, `idle`).

`shot` signs in as demo / demo and expects a mock server's titles; for the request screens also a Radarr on port 17878 and a
Sonarr on 18989, e.g. `ci/fake_arr.py DIR 17878 18989` (DIR with a `poster.jpg` and no `server.pem`).

With `qbit ADDRESS` as further arguments it shows only qBittorrent, against `ci/fake_qbit.py DIR PORT 5.3`. The fake follows the
source of 4.6, 5.1 and 5.3. To run the client against a real one (it adds a torrent and deletes it):

    QBIT_URL=127.0.0.1:8080 QBIT_USER=admin QBIT_PASSWORD=... cargo test -p jellyglass-qbit real_server -- --nocapture

For every pull request and on main, CI builds the APK (`build-native.sh`, then Gradle) and runs it in Android 14 and 15 emulators against small fake servers with
a private CA (`ci/`): untrusted certificate, user-installed CA, sign-in, browsing, playback, killed processes, offline pages
and progress, downloads (notification, pause, kill, offline playback, Android 15's time limit), Radarr, Sonarr, qBittorrent and Seerr. Buttons are
found by name: with `adb shell setprop debug.jellyglass.trace 1` the app logs what is on screen and where.
No fake proves anything about a real Jellyfin, Radarr, Sonarr or Seerr. The qBittorrent client was also run against real 4.6.3 and 5.1.2 (December 2026).
