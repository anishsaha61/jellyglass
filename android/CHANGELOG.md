# Changelog of Jellyglass for Android

Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions: [SemVer](https://semver.org/spec/v2.0.0.html).
The web app (PWA) is not covered here.

## [Unreleased]

No version has been released yet. This is what the test builds contain.

### Added

- Sign-in to a Jellyfin server, including one whose private CA the user installed in Android. Other untrusted
  certificates are refused.
- Home, browsing, search, resume and marking as watched. Pages seen before open without the server.
- Playback with ExoPlayer: choice of audio and subtitles; converts audio, or video after asking, if the phone cannot
  decode it.
- Player controls: gestures, speed, chapters, skipping of intros and credits, thumbnails while seeking, single frames,
  repeat from A to B, sleep timer, lock, small window, subtitle delay and size, stats for nerds.
- Downloads of films, episodes and seasons in the background, and offline playback. Progress made offline is sent later.
- Radarr and Sonarr: search and add, queue, missing, calendar, interactive search.
- Updates from within the app: it looks for new releases on GitHub when opened (twice a day at most) or from Settings,
  shows what is new and, after a tap, downloads, checks and installs them. Not in test builds with a throw-away key.
- qBittorrent 4.1 and newer: follow, pause, force, check, reorder, limit, delete and add torrents.

### Known limits

- arm64 phones with Android 8 or newer only.
- Tested automatically in Android 14 and 15 emulators against fake servers. That proves nothing about a real Jellyfin,
  Radarr or Sonarr server.
- No audio delay. Downloads keep no seek thumbnails.
- From Android 15 on, background downloads get six hours a day, then the app has to be opened again.
- Before the first update, Android wants a permission to install apps, and it may ask to confirm each update. The app
  closes for an update and has to be opened again.
