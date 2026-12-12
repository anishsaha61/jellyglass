# Offline downloads: how they work, why one may not play, and how to troubleshoot speed

## A download finished but does not play: what to check

Open **Settings > Diagnostics > Offline playback test** (works offline). It takes your newest downloaded video and shows,
step by step: the file's format and whether this browser can decode it, whether every stored part is there, opening
the file, a 3-second play and a seek (once from the local file, once through the service worker), with the browser's
exact error if one fails. **Copy report** includes it, plus a line per download (format verdict, stored-data check, last
playback attempt). The same facts are under **Downloads > (video) > Details**, with **Verify download**, **Repair
download** and **Replace with compatible copy**. The test also reports whether this browser can switch the audio tracks
inside a file, lists the stored extra audio tracks / subtitles and plays one stored audio track for 3 s in sync with
the video (drift measured): see "Other audio tracks and subtitles offline" below.

The causes, most important first:

1. **Large files never started (fixed).** The player used to "re-wrap" the downloaded file with
   `fetch(blobUrl).blob()`, which makes Chrome COPY the whole file into its blob storage before playback. Chrome caps
   that storage: on Android at 6% of the phone's total storage (and 1% of RAM in memory), and it needs that much free
   space as well. A 4.1 GB film on a 64 GB phone (cap 3.8 GB), or on a phone without 4 GB free, failed with "Failed to
   fetch" and the app said "This download is not available on this device". Small test files (190 MB) never hit the
   cap. Measured in the sandbox: playing a 2.2 GB download grew Chrome's blob storage by 2201 MiB (a full copy); with
   the profile on a 4 GB filesystem (cap ~400 MB, like a phone) the copy failed in 9 ms and playback never started,
   while handing the stored Blob directly played in 1 s and seeked to 95% with 0 bytes copied. Now the stored Blob is
   handed to the player directly, and if that ever fails the player retries through the service worker, which serves
   real byte ranges from the stored parts.
2. **The file's format.** A download is the ORIGINAL file, played by the browser without the server. Online, Jellyfin
   converts what the phone cannot play; offline nothing does. Typical films that download fine but do not play
   properly offline: MKV with **AC3 / E-AC3 / DTS / TrueHD** audio (picture, no sound), **HEVC/H.265** on a phone
   without a hardware decoder for that profile, or 10-bit (black picture, sound only), MPEG-TS / AVI / WMV containers
   (do not open). These fail SILENTLY in Chrome (no error): the app now checks the format before downloading and the
   player warns "No picture" / "No sound" while playing.
   HEVC in MKV specifically: current Chromium lists HEVC (and AAC/H.264/AV1) as allowed inside `video/matroska`
   (`media/base/mime_util_internal.cc`), its FFmpeg demuxer allow-list includes Matroska (`ffmpeg_glue.cc`) and
   HEVC is decoded by the platform (Android MediaCodec) whatever the container. So HEVC+AAC in MKV plays offline
   exactly when this phone has an HEVC decoder for that profile, which is also exactly when the ONLINE player
   direct-plays it. The app asks the phone (canPlayType for the container AND for the codec, MediaCapabilities) instead
   of assuming; if it decodes HEVC but refuses it inside MKV, the offer is a remux to MP4 (stream copy, cheap).
   **Offline mirrors online:** the online player sends Jellyfin a device profile built from the same probes. If that
   profile would not direct-play the file, or the last online play was a server conversion (recorded per item:
   PlayMethod + TranscodeReasons), the original download will not play the same way and the download sheet offers
   the compatible copy. Downloads > Details and Diagnostics show both facts.
3. **Damaged or partly cleared data.** Every download is verified when it completes (every part present, sizes add up
   to the file size). A browser under storage pressure can still clear data later (more likely when "persistent
   storage" is not granted, see the note on the Downloads page). Verify/Repair in Details find and fix it.

## Downloading a file that would not play: "compatible copy"

When you tap Download on a video whose format this device cannot play offline, a sheet explains why and offers:

- **Download compatible copy (recommended)**: Jellyfin converts only what is needed into an MP4 the phone plays:
  - audio-only problem (e.g. AC3/DTS 5.1): audio becomes AAC stereo, the video is copied unchanged. Quick, light on the server.
  - video problem (e.g. HEVC 10-bit without a decoder): the video is re-encoded to H.264 (max 1080p, 8-bit, 2-8 Mbit/s).
    This is heavy: on a small server (e.g. an older i3 without hardware encoding) it can take longer than the film
    and the server must stay on. The user needs Jellyfin's "Allow video playback that requires transcoding".
  - A converted stream has no known size and cannot be resumed: one connection, progress is an estimate, an
    interruption (screen off, network) starts it again from the beginning.
- **Download original anyway**: keeps the exact file (plays where supported; online playback is unaffected).

A load that never errors and never gets metadata (the silent black screen) is now stopped after 20 s: the player
tries the service-worker route, then shows the error with the element's readyState / networkState and whether metadata
ever loaded; the same facts are stored as the download's "Last played".

A compatible copy is not resumable today: a remux is fast (disk speed) so restarting is cheap; a full re-encode is
slow, so keep the screen on. (Saving Jellyfin's HLS fMP4 segments one by one would make it resumable; not done yet.)

Downloads that do not need it (e.g. H.264 + AAC in MP4/MKV) start directly, as before. Online, a downloaded file whose
format does not play on this device is streamed from the server instead (the server converts it).

## Other audio tracks and subtitles offline ("sidecars")

**Why switching audio did nothing offline.** A downloaded film is played by a plain `<video>` from local storage.
Chrome plays exactly ONE audio track of the file and gives the page no way to pick another:
`HTMLMediaElement.audioTracks` is only exposed with the experimental "AudioVideoTracks" Blink feature
(`runtime_enabled_features.json5`, status "experimental": off by default on desktop AND Android). Which track plays is
decided by Chromium's demuxer (`media/filters/ffmpeg_demuxer.cc`): the FIRST supported audio stream in file order (in
MP4 the first "enabled" one) - not the stream flagged default in an MKV, and not Jellyfin's DefaultAudioStreamIndex.
Measured in the sandbox (Chrome 158 headless, 3-track MP4/MKV with 440/880/1320 Hz tones, WebAudio analyser): no
`audioTracks`; an MKV whose 2nd track carries the default flag still plays the 1st; and before this change picking
"Hindi" offline re-opened the same file, kept playing the 440 Hz track and the sheet ticked Hindi anyway. Online the
server sends a new stream with the chosen `AudioStreamIndex`, which is why it works there. Embedded subtitles of an
MKV/MP4 are not exposed by Chrome either; before this change the subtitle button was simply disabled offline.

**What the app does now.** The video file stays exactly as downloaded. Other audio tracks (and text subtitles) can be
kept as small separate files next to it:

- **When downloading** a video with several audio tracks or text subtitles, a sheet lists them: the track inside the file
  (always offline), the others with language, codec, channels and estimated size. Tracks in languages you kept before
  (or your Jellyfin audio/subtitle language preference) are pre-ticked, otherwise none.
- **Later, for a completed download:** Downloads > (video) > Details > **Audio & subtitles offline** lists every track
  with its state and has **Add audio tracks** (works offline for tracks taken from the download): never the video again. Each
  stored track can be deleted there. In the player (online, playing the download) a missing track has a **Download**
  button in the Audio / Subtitles sheet.
- **In the player, offline**, the Audio sheet lists ALL tracks: "Playing", "Available offline · in the video file",
  "Available offline · downloaded track", or greyed "Not downloaded — add it while online". A switch never silently does
  nothing: if a stored track cannot be opened, a message says why and the current track keeps playing. Online, a track
  that is not stored is streamed from the server (as before downloading). The choice is remembered per film.
- Subtitles: text subtitles (SRT/ASS/WebVTT...) are kept as WebVTT and shown offline; image subtitles (PGS, VobSub)
  can only be burned in by the server and are listed as "need the server".

**Where an extra audio track comes from (route, decided per track when it starts; `src/offline/audioExtract.ts`).**

| Route | When | Cost |
|---|---|---|
| **From your download** (`local-copy`) | The video is fully downloaded as the ORIGINAL file and this browser plays the track's codec (AAC incl. 5.1, MP3, Opus, FLAC, Vorbis; AC3/E-AC3 only where the phone plays them) | One sequential read of the stored file on the phone; no server, no network, works offline |
| **Converted on this device** (`local-convert`) | Same, but the codec does not play in `<audio>` while it can be decoded here: AC3 / E-AC3 (WebAssembly decoder), PCM, or multichannel AAC that failed the play test | Decode + re-encode to stereo Opus (AAC if Opus encoding is missing) with WebCodecs; still no server |
| **Converted on the server** (`server-transcode`) | The track is not in the stored file (compatible copy, external audio file, unreadable container such as AVI) or no decoder here (DTS, TrueHD) | The server DECODES THE WHOLE VIDEO: runtime / server speed |
| **Copied by the server** (`server-remux`) | As above, when the measured network speed makes it faster than the measured conversion | The server copies the video without decoding it; the whole file crosses the network, the app keeps only the audio |

Extraction is done in a Web Worker with **Mediabunny** (MPL-2.0, github.com/Vanilagy/mediabunny, actively maintained;
`@mediabunny/ac3` for AC3/E-AC3, MPL-2.0 wrapper around FFmpeg's LGPL AC-3 decoder compiled to WebAssembly). Both are
lazy-loaded only when a track is extracted: worker chunk ~700 KB (180 KB gzip), AC3 chunk ~1.2 MB (315 KB gzip, only
for AC3/E-AC3); the main bundle grew by ~18 KB. It reads the stored file (IndexedDB segments of any size, or a legacy
Cache API entry) as one disk-backed Blob, copies only that track's packets (no re-encoding) into a fragmented MP4 (WebM
for Vorbis) and stores it in 8 MiB parts with backpressure. The track is found by its position among the file's audio
tracks and must match Jellyfin's codec / channel count (else it is not extracted). Timing: the output keeps the
container timestamps relative to the track's first timestamp; that start (e.g. an Opus track starting 0.521 s after
the video in an MKV) is stored as the track's `offsetSec`, and MP4 edit lists / AAC priming are applied by the demuxer.
Each result is checked: right size, duration, and a short muted play test (audio really decoded); a failure falls back
to the next route (copy -> convert on device -> server). At download time the tracks are queued and run right after the
video completes. Jobs run in two lanes: one extraction on the phone and one server request at a time (never two server
transcodes at once). Measured in the sandbox (headless Chrome 158, fast local disk - a phone is slower):
2.39 GB MKV, AAC 5.1 track of a 30 min film extracted in 5-6.5 s (~370-470 MB/s), worker JS heap <= 15 MB, no main-thread
long task; a 10 min AC3 5.1 track converted to Opus in 6 s (100x real time). Read chunks the worker has finished with
are freed by V8 on its own schedule (up to ~200 MB of such garbage seen at 400 MB/s; not retained).
Not verified on a real phone: Android Chrome's storage read speed, whether it plays 5.1 AAC / AC3 from MP4 (the play
test decides and falls back), WebCodecs Opus encoding speed, and the AC3 decoder's nested worker (CSP needs
`'wasm-unsafe-eval'` and `worker-src blob:`, see nginx.conf).

**Why the server route is slow (Jellyfin `master` source read on GitHub in Dec 2026; not measured on a real server).**
Jellyfin ignores `AudioStreamIndex` on audio requests (`EncodingHelper.AttachMediaSourceInfo` picks the first audio
stream for non-video requests), so the app must ask for a VIDEO stream with that audio track:
`/Videos/{id}/stream.mp4?Static=false&Container=mp4&Context=Streaming&AudioStreamIndex=N&VideoCodec=h264&
AllowVideoStreamCopy=false&MaxWidth=160&MaxHeight=90&MaxFramerate=1&VideoBitRate=24000&...`. A video request always maps
a video stream (`GetMapArgs`: `-map 0:{video} -map 0:{audio}`, exactly one audio stream, so several tracks cannot
share one pass), and `MaxFramerate` becomes an `fps=1` FILTER placed after the decoder (`GetVideoProcessingFilterParam`):
every frame of the film is still decoded, in software unless hardware decoding is configured. A 60 s 1080p HEVC clip
transcoded this way in 7.5 s on a 2-vCPU sandbox Xeon, of which 6.9 s was decoding alone; copying the video instead took
1.1 s. An i3 of 2015 running other services is expected to be several times slower, so a 3 h HEVC film can take an hour
or more per track (estimate, not measured). **Throttling is not the cause:** "Throttle Transcodes" (`EnableThrottling`,
off by default) pauses ffmpeg only when the client falls behind - for progressive streams `TranscodingThrottler.
IsThrottleAllowed` compares bytes transcoded with bytes the client has READ (`ProgressiveFileStream`), and this client
reads continuously; the time-based rule uses `DownloadPositionTicks`, which only HLS segment requests set
(`DynamicHlsController`). So no playback reports or pings are needed (and none are sent: they would show the film as
"playing" on the server). The progressive job ends ~10 s after the connection closes; the app also calls
`DELETE /Videos/ActiveEncodings?playSessionId=` when it stops a request. Resuming an interrupted server track is not
done: Jellyfin would restart ffmpeg at a keyframe before `StartTimeTicks` with new AAC priming and timestamps from 0,
so the appended audio would need re-timing per fragment and could click at the seam; a track restarts from the
beginning (3 attempts). Asking for an audio-only container (`/Videos/{id}/stream.mka` / `.aac`) does not avoid the
decode: the video stream is still mapped (unverified against a real server).

The server routes keep the existing picture-stripping (`src/offline/mp4AudioOnly.ts`), which now also reads the media
time out of each fragment: Details shows the server's speed as a multiple of real time and an ETA, and the app
remembers it. **Diagnostics > Audio track speed test** asks the server for the first ~90 s of a track of the first
downloaded film (both routes) and reports e.g. "Server converts at 2.1x real time: a 3 h film takes ~1 h 26 min per
track"; until something is measured the app assumes 2x (stated as an estimate in the UI).

**What you see.** The picker marks each track "from your download · fast, no server", "converted on this device", or
(in amber) "needs server conversion · slow, ~X min" / "server copies the whole video · slow, ~X min", and pre-ticks your
preferred languages. Downloads > Details shows per track: route, a progress bar, live speed (MB/s, Nx real time),
time left, Pause/Resume and Cancel, and under "Measurements" the exact request parameters (no token), bytes in/out,
elapsed time and the last run's numbers. Diagnostics > Copy report includes all of it plus this browser's audio
capabilities. Running jobs count for the keep-alive / wake lock like downloads.

**How it plays.** The `<video>` keeps playing the picture (its own audio muted); a hidden `<audio>` plays the stored
track from a Blob URL and follows the video: play, pause, seek, rate, buffering, end, back from background. Every
250 ms the difference is measured; above 300 ms the audio jumps to the video time, between 40 and 300 ms its rate is
nudged by up to 3 % until it is back. Volume and mute act on the audible element. Measured in the sandbox (headless
Chrome, mock server): drift max 53 ms over 81 s including pause, 4 seeks, 1.5x and 0.75x (mean 3-37 ms per phase), and
the audible test tone matched the VIDEO time (a tone whose pitch changes every second) after every action. Jellyfin's
output starts at 0 like the film; a locally extracted track keeps the container's start time in `offsetSec`. Local
extraction (sandbox): Opus track starting 0.521 s after the video, 70 s with 4 seeks and a pause: drift <= 40 ms, the
stepped test tone matched the video time in every check; MP4 AAC (edit list) / Opus: <= 13 ms.
Not verified on a real phone: Android Chrome may pause a muted background video (screen off) - the audio then pauses
with it; a second media element costs some battery (no picture is decoded for it).

**Storage.** Sidecars live in IndexedDB (`tracks` store, parts of <= 8 MiB), count in the download's size and the
storage meter, and are deleted with the download. Downloads of older builds keep working unchanged (the database
upgrade only adds the store) and can get tracks added later.

## What the downloader does

- Downloads the ORIGINAL file (`/Videos/{id}/stream?static=true`), never a transcode, so the server's CPU and transcoding
  settings do not matter. (Exception: a "compatible copy" you choose for a file that would not play offline, see above.)
- A `Range: bytes=0-0` probe checks that the server supports Range requests. If it does, the file is split into 32 MiB
  segments (files smaller than 32 MiB x connections are cut into about one piece per connection, at least 1 MiB each, so
  they still use every connection) that are fetched over several parallel connections (Settings > Downloads > Parallel connections, 1-8).
- Finished segments go into a small in-memory write buffer and are saved to IndexedDB in the background, so a slow
  phone storage does not hold the network up (unless the buffer is full, which is measured and shown).
- The segment size is stored with each download. Downloads started by an older build (8 MiB segments) are resumed with
  8 MiB segments; only new downloads use 32 MiB. Nothing is re-downloaded or converted.
- Memory: each connection holds up to one segment in RAM while it is received, plus a bounded write buffer. The total is
  capped by a memory budget (256 MiB; 192 MiB on phones reporting <= 4 GB, 128 MiB on <= 2 GB, shared by downloads running
  at the same time). If connections x 32 MiB does not fit, the number of connections is reduced (the Details say "limited
  to N connections by memory budget"). 6 connections need ~192 MiB in flight + 64 MiB buffer. Pause, screen-off and
  connection errors save the received part of every half-received segment, and so does the moment the page is hidden or
  frozen (a checkpoint), so a tab killed in the background loses little. Only a kill that gives the page no warning at
  all (crash, out-of-memory) loses the in-flight data: up to one segment (32 MiB) per connection, up from 8 MiB.
- Pause, a closed app or screen-off keep everything already received: complete segments, plus the received part of
  segments that were still downloading. Only Cancel (or the file changing on the server) deletes stored data.
- On a plain-http server (no HTTP/2) the browser opens at most **6 connections to one server**. A setting of 8 runs 6
  (shared between downloads running at the same time). The row details say so.
- Background Fetch (only after Diagnostics > Background fetch test passes, which needs Jellyfin over HTTPS) is run by
  the browser itself. Chrome runs at most 2 of its requests at a time, whatever the connections setting.

Open **Downloads > (row) > Details** to see what a running download is really doing: the path in use, the Range probe
result, the connection counts (setting, effective, actually streaming, waiting), the memory budget and segment size, the network rate, how much of the time
IndexedDB was busy, and how long the connections waited for storage. **Diagnostics > Copy report** includes the same data.

## Troubleshooting speed

Run these on the phone (Settings > Diagnostics), on the Wi-Fi you normally download on:

1. **Download speed test.** Reads about 48 MB with 1, 4 and 8 parallel streams, then re-reads the first part with 4
   streams. Received data is thrown away, so this measures only the network + server, not the phone's storage.
2. **Storage write speed test.** Writes 16 x 8 MiB into IndexedDB the same way downloads are saved, then deletes them.
3. While a real download runs, open its **Details**.

| What you see | Where the limit is | What to do |
|---|---|---|
| 4/8 streams much faster than 1 stream | Per-connection limit (TCP window, latency, VPN per-flow limit) | Keep connections at 4-6. 8 runs 6 on plain http. |
| 1, 4 and 8 streams about the same, the **re-read** stage is much faster | **The server's disk**: a busy or slow hard disk (other downloads, torrent client, another stream on the same drive, disk waking from sleep) | Fewer connections (1-2) can be faster on a hard disk because it seeks less. Pause other disk-heavy work, or keep media on an SSD. |
| 1, 4 and 8 streams about the same, the re-read is **not** faster | **The network between phone and server**: Wi-Fi signal / band, the router, the server's own network link (e.g. a laptop whose Ethernet port runs at 100 Mbit/s, about 11 MB/s at most; a powerline adapter; a USB Ethernet dongle) | Test close to the router on 5 or 6 GHz. Check the server's link speed. Copy a file from the server to another device over the same network to confirm. The app cannot go faster than this. |
| Same as the previous row, with Tailscale ON on the phone | Traffic may go through the Tailscale subnet route even at home | Turn Tailscale off at home, or turn off "Use Tailscale subnets" on the phone, and test again. If Tailscale is already off, it is not the cause. |
| Storage write test only 1-2x the network speed, or Details shows connections waiting for storage for more than about 10% of the time | **The phone's storage** (nearly full, slow) | Free up space, close other apps, try again. |
| Details: "most at once" lower than "effective" | The browser or the server is holding requests back | Lower the connections setting to what actually runs. |
| Details: path "Background Fetch" | The browser schedules the download (max 2 requests at a time in Chrome) | Expected. Background Fetch keeps going with the screen off, but it is not faster. |
| Details: Range probe "200 (Range ignored)" | The server or a proxy in front of it does not support Range requests | Downloads use one connection and cannot resume. Fix the proxy (it must pass `Range` and expose `Content-Range`). |

A measured example: all three stages at about 4.6-4.9 MB/s (1, 4 and 8 streams) means the whole path is capped at
about 5 MB/s. The app cannot change that with more connections. Use the re-read stage and the table above to find out
whether the cap is the server's disk or the network.
