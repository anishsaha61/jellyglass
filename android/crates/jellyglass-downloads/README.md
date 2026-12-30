# jellyglass-downloads

Offline download engine: multi-GB media files plus external subtitles, over parallel HTTP Range requests, resumable
after pause, process kill, power loss and network loss. No Android code and no dependency on other Jellyglass crates.

## Integration contract

```rust
let engine = DownloadEngine::open(
    Config { start_enabled: false, ..Config::new(no_backup_files_dir.join("downloads")) },
    Arc::new(ReqwestTransport::with_rustls_config(client_config)?),
)?;
engine.set_server(ServerConfig::new(server_id, "https://jellyfin.example", token));
engine.enqueue(
    DownloadSpec::jellyfin_video(server_id, item_id, media_source_id, "mkv", "Film title")
        .with_jellyfin_subtitle(item_id, media_source_id, 3, "srt"),
)?;
let events = engine.subscribe();     // read on a thread of its own
engine.set_enabled(true);            // once the foreground service is up
```

**One engine per directory and process.** A second `open` fails with `Locked`. The engine owns the directory: do not
create, move or delete files in it. All methods may be called from any thread, but they do small synced disk writes, and
`delete`, `restart`, `shutdown` and drop wait for connections to stop: keep them off Android's main thread.

**TLS.** `ReqwestTransport` has no built-in roots; it trusts exactly what the injected `rustls::ClientConfig` trusts. On
Android pass `jellyglass_core::http::tls_client_config()` (`rustls-platform-verifier`), initialised through JNI before the first request, so that user-installed CAs
(Caddy's local CA) count. Plain `http://` needs no further setup. For another HTTP stack implement `http::Transport` and
turn off the default feature `reqwest-transport`.

**Credentials** live in memory only. Call `set_server` after every process start; until then jobs are `Queued` with
`blocked: no_server`. Call it again when the token or address changes: running jobs switch over, and jobs that failed with
`Auth`, `Tls` or `Network` are queued again. The token goes in the `Authorization` header by default (`AuthStyle::Query`
gives `?ApiKey=`). `base_url` must be the final address, since credentials are dropped on a redirect to another host or port.
The token is stripped from paths passed in, and never appears in logs, errors, events, `Debug` output or files. Put no
secrets in `title` or `metadata`: those are stored.

### Foreground service

| Situation | Call |
|---|---|
| Service is in the foreground | `set_enabled(true)` |
| `onTimeout`, Wi-Fi lost, metered network | `set_enabled(false)`: running jobs stop and stay queued |
| Connectivity callback says available | `notify_network_available()`: ends the back-off, re-queues network failures |
| User taps pause / resume / cancel | `pause` / `resume` / `delete` |
| `Event::Idle` | stop the service. If nothing could start at all there is no event, so also check `is_idle()` after enabling |
| Service destroyed | `set_enabled(false)`, or drop the engine |
| Sign-out | `remove_server`, then `delete` if the user wants the files gone |

Wake and Wi-Fi locks are the service's job. Hold them while the engine is not idle.

**Events are hints, snapshots are the truth.** The channel holds 1024 events and drops newer ones when full. `Snapshot`
and `Event` implement `Serialize`, so JSON can cross JNI. `Progress` comes every 500 ms per running job.

### Status and errors

`Queued` → `Running` (phase `preparing`, `downloading`, `verifying`, `subtitles`) → `Completed`, or `Paused` / `Failed`.
`pause` shows at once; connections wind down after it. Show `retrying` as "waiting for the server". `media_path` is set
only when the file is complete. A failed subtitle does not fail the film: `resume` on the completed job retries it.

`Failed` never discards data. `resume` continues, except for `RemoteChanged` (the file on the server is a different one),
which needs `restart`, and that deletes the saved part. Only `restart` and `delete` ever remove downloaded data.
`recovery_issues()` lists directories whose description was unreadable at startup: enqueue the same ID to adopt the
media, or `delete` it.

## How it works

- The file is divided into 16 MiB chunks (larger for files over 64 GiB); 1-8 connections each take the next one. The
  number of connections can therefore change between runs. HTTP/1.1 only: HTTP/2 would put all of them on one TCP connection.
- `<id>/job.json` and `<id>/progress.json` are checksummed, replaced atomically, and keep the previous version as `.bak`.
  Order at each checkpoint: note what was written, sync the media file, then write the claims. A claim is thus never ahead
  of the data. Claims are also cut to the real length of the media file on load.
- A kill costs at most the last checkpoint interval (5 s) plus 256 KiB per connection. Pause and errors cost nothing.
- Every response is checked against the size, `Last-Modified` and `ETag` seen at the start, and against the requested
  range. The finished file must have exactly the right size before it is renamed to its final name.
- Without Range support one connection reads the file from the start and skips what is already saved. Without a known
  size either (live conversions) each attempt starts from zero, and a clean end of the stream is the only check, unless
  `expected_size` is set.
- Free space must cover all active downloads plus 200 MiB before starting; the 200 MiB is also watched while running.
  256 KiB are set aside per job so that progress can be recorded even on a completely full disk.

**Not covered:** there is no content hash, because Jellyfin offers none: changes on the server that keep size and date go
unnoticed. FAT32 volumes cannot hold files over 4 GiB (`Storage` error). A higher priority does not interrupt a running job.

## Tests

`cargo test -p jellyglass-downloads` runs against a local server that drops, stalls, throttles, changes files and refuses
ranges; one test repeatedly kills a downloading process with SIGKILL. Two more need a setup, described next to them in
`tests/engine.rs`: `real_enospc` (a small file system) and `external_server` (any running Jellyfin or mock).
