# Offline downloads: how they work and how to troubleshoot speed

## What the downloader does

- Downloads the ORIGINAL file (`/Videos/{id}/stream?static=true`), never a transcode, so the server's CPU and transcoding
  settings do not matter.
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
