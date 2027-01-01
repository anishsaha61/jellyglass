# Changelog of Jellyglass for Android

Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions: [SemVer](https://semver.org/spec/v2.0.0.html).
The web app (PWA) is not covered here.

## [Unreleased]

### Added

- Seerr: Settings takes its address and API key. Home then has rows of what is trending, popular and upcoming, with
  what is already there or requested marked on the poster. A tap shows details and requests it; for series, the
  seasons can be chosen.
- A title from Seerr has a full page: artwork, tagline, dates, length, rating, genres, scores of TMDB, Rotten
  Tomatoes and IMDb where Seerr has them, director and writers, cast with pictures, a trailer button, the other films
  of its collection, and recommended and similar titles that lead to pages of their own. Series show each season and
  what is there of it; the button for the chosen seasons stays at the bottom of the screen.
- Quality labels on posters and on the cards of Continue watching and Next up: 4K, HDR and DV (Dolby Vision), where
  the server knows the video stream. Series have none. On by default; Settings: "Quality labels on posters".
- Settings: "OLED black" for a true black background without the wallpaper's glow.

## [0.2.0] - 2026-12-31

The first release. Until now there were only test builds.

### Added

- Sign-in to a Jellyfin server, including one whose private CA the user installed in Android. Other untrusted
  certificates are refused.
- Home with large cards for what to continue and what is new (artwork, description, Play and Details), then rows.
- Browsing, search, resume and marking as watched. Pages seen before open without the server.
- Playback with ExoPlayer: choice of audio and subtitles; converts audio, or video after asking, if the phone cannot
  decode it.
- Player controls: gestures, speed, chapters, skipping of intros and credits, thumbnails while seeking, single frames,
  repeat from A to B, sleep timer, lock, small window, subtitle delay and size, stats for nerds.
- Downloads of films, episodes and seasons in the background, and offline playback. Progress made offline is sent later.
- Radarr and Sonarr: search and add, queue, missing, calendar, interactive search.
- Updates from within the app: it looks for new releases on GitHub when opened (twice a day at most) or from Settings,
  shows what is new and, after a tap, downloads, checks and installs them. Not in test builds with a throw-away key.
- qBittorrent 4.1 and newer: follow, pause, force, check, reorder, limit, delete and add torrents.
- Settings: "Show scrolling speed" shows the frame rate and the last flick over every page.

### Fixed

- Scrolling: a flick now starts at the speed of the finger and goes as far as in other Android apps. Before, about half
  the speed was lost, on a slow phone all of it, and swiping harder hardly made a difference.
- A swipe that starts at an angle scrolls the page. One that starts on a text field no longer opens the keyboard.
- Asks for the display's highest refresh rate while scrolling, instead of keeping the one it had when the app was opened.

### Known limits

- arm64 only. It asks for Android 8 or newer, but only 14 and 15 are tested. In an Android 11 emulator, which has no
  Vulkan, it crashes when it starts to draw.
- Tested automatically in Android 14 and 15 emulators against fake servers. That proves nothing about a real Jellyfin,
  Radarr or Sonarr server. CI never starts the arm64 APK itself.
- The qBittorrent client was also run against real 4.6.3 and 5.1.2 servers, not against other versions.
- The new scrolling is checked by simulation and in emulators. How it feels was not measured on a real phone.
- Updating from a real GitHub release is untried, as this is the first one; CI tests it against a fake server.
- No audio delay. Downloads keep no seek thumbnails.
- From Android 15 on, background downloads get six hours a day, then the app has to be opened again.
- Before the first update, Android wants a permission to install apps, and it may ask to confirm each update. The app
  closes for an update and has to be opened again.
