# jellyglass-arr

Sonarr (v3/v4) and Radarr (v3+) client and view-model logic. Pure Rust, no Android or UI code.
Behaviour follows the web app's `src/arr/`.

Verified only against mock servers, never a real Sonarr or Radarr.

```sh
cargo test      # in-process mock server, no external files
cargo clippy --all-targets
```

## Setup

```rust
use jellyglass_arr::*;

let config = ArrConfig::new(Service::Sonarr, "192.168.1.5:8989", key)?; // adds http://, strips /api/v3
let sonarr = ArrClient::new(Service::Sonarr, config);                   // one per server, cheap to clone
```

- Calls are **blocking** (`ureq`): run them on a worker thread. A request cannot be cancelled; when
  the user leaves a screen (or closes interactive search), discard the late result.
- `ArrClient::new` uses `jellyglass_core::http::agent`, i.e. the platform certificate verifier, so
  user-installed CAs work once the Android glue has run `rustls_platform_verifier::android::init_with_env`.
  `ArrClient::with_agent` takes another agent.
- Persist `config.url()` and `config.api_key()` in the Keystore-encrypted secrets file
  (ARCHITECTURE.md section 6); never log the key.
- When `!config.is_encrypted()`, show "not encrypted". A certificate error never falls back to http.
- The key is sent only as the `X-Api-Key` header. Redirects are not followed. `Debug` and error text
  are redacted.

## Calls (`ArrClient`)

| Screen | Method | Returns |
|---|---|---|
| Settings "Test connection" | `test_connection()` | `ConnectionTest { status, wrong_app }` |
| Request sheet | `lookup_movies(term)` / `lookup_series(term)` (call for 2+ chars, debounce) | `Vec<Movie>` / `Vec<Series>`; `id.is_some()` = already added |
| | `quality_profiles()`, `root_folders()` | |
| | `add_movie(&movie, &AddMovieOptions)`, `add_series(&series, &AddSeriesOptions)` | the added item |
| Queue | `queue()` | `Queue { items, total }` (first 100) |
| | `remove_from_queue(id, remove_from_client, blocklist)` | |
| Missing | `missing()` | `Missing { items, total, truncated }` |
| Calendar | `upcoming(local_midnight_utc)` (-7..+30 days) or `calendar(start, end)` (`chrono`) | `Vec<CalendarEntry>` sorted by time |
| Search buttons | `command(&Command::…)` | `CommandResult` |
| Interactive search | `releases(ReleaseTarget::…)` (up to 90 s), `grab(&release)` | |
| | `episodes(series_id)` for the episode picker | |
| Manage (library item page) | `find_movie(tmdb, imdb)`, `find_series(tvdb, imdb, tmdb)` | `Option<…>` |
| | `set_movie_monitored`, `set_series_monitored`, `set_season_monitored`, `delete_media(id, delete_files)` | updated item |
| Artwork | `image_source(&images, "poster")`, `fetch_image(&source)` | URL / bytes |

Calling a movie method on a Sonarr client (or the reverse) returns `ErrorKind::Config`.

## What the UI shows

**Queue**: primary line `item.title` (the series or movie name, never the episode), secondary
`item.episode_label`: `S01E03 · Episode title`, `S01E01-E03` (one release, several episodes) or
`Season 2` (pack without episode data). Sonarr sends one row per episode of a season pack; rows share
`download_id`, and `remove_from_queue` on one removes that download. Poll every `QUEUE_PAGE_POLL` (5 s)
while visible, `QUEUE_BADGE_POLL` (30 s) for a badge, not in the background.

**Missing**: one `MissingEntry` per series (`subtitle` = `12 missing · Seasons 1-2`, `episodes` for the
expandable list). Sonarr pages per episode, so pages are merged: at most `MISSING_MAX_PAGES` (8) ×
`MISSING_PAGE_SIZE` (250) = 2000 episodes; when `truncated`, show `total` with `+`. "Search all" on a
section is `Command::MissingEpisodeSearch` / `MissingMoviesSearch`; on a series row,
`Command::EpisodeSearch(ids of entry.episodes)`.

**Request sheet defaults** (remember the last choice per service; the option structs are serde):
monitored on, minimum availability `released`, monitor `All`, series type the lookup's or `standard`,
season folders on, search on add on. Profile and root folder come from the two list calls.

**Interactive search**: `releases::visible(&list, &filters, sort)`, `resolutions_in`, `protocols_in`;
show "grab anyway?" with `warning_reasons` when `needs_confirm`.

**Double taps**: guard Search / Download buttons with `ActionLock`.

**Destructive actions** (`delete_media`, `remove_from_queue`): the UI must confirm; default
"delete files" to off.

**Artwork**: when `source.authenticated`, a plain image loader gets 401; use `fetch_image`.

**Formatting**: `format::bytes`, `format::time_left`, `format::age`.

## Errors

`ArrError { service, kind, status, message, details }`; `kind` is `Config`, `Network`, `Tls`,
`Timeout` (10 s; grab 30 s; release search 90 s), `Auth`, `NotFound`, `Http`, `BadResponse`, `Exists`.
Show `explain()` (`title`, `detail`, `fixes`), `explain_search()` for interactive search, and
`explain_grab()` (one sentence) for a failed download.

Replies without the embedded `series` object are resolved from `/series` (cached 60 s per client).
