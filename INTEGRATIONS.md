# Radarr & Sonarr integration

Jellyglass can talk to **Radarr** (movies) and **Sonarr** (shows) directly from the browser:

- **Request**: the Search page also queries Radarr `/api/v3/movie/lookup` and Sonarr `/api/v3/series/lookup` and shows a
  "Not in your library? Request" section. Tapping a result opens a sheet (quality profile, root folder, monitored, minimum
  availability / monitor mode, series type, season folders, search on add) that POSTs `/api/v3/movie` or `/api/v3/series`.
  The last profile / folder / options are remembered per service.
- **Requests page** (`/requests`, Home chip "Requests" with the queue count): *Queue* (`/api/v3/queue`, refreshes every
  5 s while the screen is visible, remove with or without blocklist), *Missing* (Sonarr `/api/v3/wanted/missing`, Radarr
  `/api/v3/wanted/missing` on v5+ or the monitored-without-file movie list on v3/v4, with "Search" / "Search all"
  commands), *Calendar* (`/api/v3/calendar`, next 30 days grouped by day + the past week).
- **Manage** on a Jellyfin movie / series page: matched by provider id (TMDB for movies, TVDB for series, IMDb as a
  fallback). Monitored toggle, per-season monitoring, missing episode count, file quality and size, "Search", and
  "Delete from Radarr/Sonarr" (optionally with files, typed confirmation). Nothing is shown when there is no match.

- **Interactive search**: the manual counterpart of "Search". It lists the releases your indexers actually return for a
  movie, an episode or a whole season (`GET /api/v3/release?movieId=` / `?episodeId=` / `?seriesId=&seasonNumber=`) and
  lets you pick one. Open it from the **Manage** group (movie: "Interactive search"; series: the button or the magnifier on
  a season row, then choose *Season pack* or an episode) or from the magnifier button on a row in **Requests > Missing**.

Everything is hidden while the device is offline.

## Interactive search

- **You always pick.** Jellyglass never grabs a release by itself: a release is only sent to your download client
  (`POST /api/v3/release` with exactly `{guid, indexerId}`) when you tap its **Download** button. Releases Radarr/Sonarr
  *rejected* (quality profile, size, existing file, blocklist, ...) are hidden by default ("Hide rejected", with the count),
  show their reasons when tapped, and ask "This release was rejected: ... Grab anyway?" before sending. A release the
  server could not match to the movie/episode (`downloadAllowed: false`) is treated the same way.
- **List tools**: sort (best match as returned, seeders, size, newest, quality), filter chips (torrent / usenet, resolutions
  found in the results), title filter, tap a card to see the full name, all custom formats and the rejection reasons.
- **Timeouts**: the server asks every indexer live, which can take up to a minute. The search waits up to **90 s**
  (then explains that an indexer is probably slow) and shows a progress state with **Cancel search**. Cancelling, closing
  the sheet or leaving the page aborts the HTTP request. A grab waits up to 30 s.
- **Cache**: results are kept per movie / episode / season for 2 minutes (and in memory for 10), so reopening is instant;
  **Refresh** asks the indexers again.
- **After a grab** the card shows *Sent*, a toast confirms, and the queue refreshes. Failures show the server's own message
  (Radarr/Sonarr answer `[{errorMessage}]`), e.g. "Download client qBittorrent is not available".
- Back / Escape closes the sheet (Back is handled with one history entry, like the player's option sheets).

## Setup

Settings > **Integrations** > Radarr / Sonarr:

| Field | Example |
|---|---|
| Address | `http://192.168.1.10:7878` (Radarr) / `http://192.168.1.10:8989` (Sonarr). `http://` is added when missing; a trailing `/` or a pasted `/api/v3` is removed. Include the URL base if you set one: `http://host:7878/radarr`. |
| API key | Radarr/Sonarr > Settings > General > Security > API Key |

**Test connection** calls `GET /api/v3/system/status` and explains failures:

| Result | Meaning | Fix |
|---|---|---|
| Blocked by CORS | The server answered, but without CORS headers that allow the Jellyglass origin. Detected by repeating the request with `mode: 'no-cors'`: an opaque success while the normal request failed means CORS. | Put the CORS proxy below in front of Radarr/Sonarr, or serve them on the same origin as Jellyglass. |
| Can't reach | No answer: wrong host/port, server down, other network, or (https page + http server) blocked as mixed content. | Check address/port. For mixed content: give Radarr/Sonarr an https address, or allow insecure content for the Jellyglass site in the browser. |
| Invalid API key | HTTP 401/403. | Copy the key again. |
| Wrong address or API version | HTTP 404 under `/api/v3`. | Add the URL base; Radarr/Sonarr must be v3 or newer. |
| Doesn't look like Radarr/Sonarr | HTML instead of JSON (another web app or a login page). | Point at the app itself. |

## Security notes (read this)

- The API key is stored in this browser's **localStorage** (`jellyglass.arr`). Anyone who can run JavaScript on the
  Jellyglass origin, or who has access to this browser profile, can read it. The key gives **full control** of
  Radarr/Sonarr (including deleting files). Only use this on your own devices.
- The settings are kept when you sign out of Jellyfin (they belong to the device). Settings > Integrations > *Remove ... from
  this device* deletes them.
- API calls send the key in the `X-Api-Key` header, never in the URL. Only the server's own artwork (`/MediaCover/...`) is
  fetched with the header and shown as a `blob:` URL; CDN artwork (TMDB / TheTVDB) is loaded without any key.
- Keys are never written to the Diagnostics report (redacted) or to the console.
- If Jellyglass is served over **https** and Radarr/Sonarr are plain **http**, browsers treat the calls as mixed content.
  They work only where the Jellyfin http server already works for you (e.g. insecure content allowed for the site);
  otherwise put Radarr/Sonarr (or the proxy below) behind https.

## CORS: why and how to fix it

The browser only lets Jellyglass read a reply from another origin when that server sends
`Access-Control-Allow-Origin` (and, because of the `X-Api-Key` header, answers the `OPTIONS` preflight).
Current Radarr/Sonarr source registers an allow-any-origin CORS policy on their `/api/v3` controllers, so it may simply
work; reports exist of preflights being rejected (e.g. for invalid routes or behind other proxies). If **Test connection**
says *Blocked by CORS*, run a tiny reverse proxy that adds the headers and point Jellyglass at it instead.
The app's **Fix CORS** sheet shows these snippets pre-filled with your app origin and addresses.

Replace `https://jellyglass.example.com` with the address you open Jellyglass at (scheme + host + port, no path).
The proxy listens on 17878 (Radarr) and 18989 (Sonarr); then use `http://<server-ip>:17878` / `:18989` in Jellyglass.

> Verification status: the header/preflight behaviour these configs implement was tested end to end against a Node
> stand-in proxy (same headers, `OPTIONS` -> 204, upstream `Access-Control-*` stripped) in front of a mock Radarr/Sonarr
> that sends no CORS headers. The Caddy, nginx and Docker files themselves have **not** been run (no Caddy/nginx/Docker in
> the build sandbox). Test with `curl -i -X OPTIONS http://<server-ip>:17878/api/v3/system/status -H "Origin: https://jellyglass.example.com" -H "Access-Control-Request-Method: GET" -H "Access-Control-Request-Headers: x-api-key"`
> (expect `204` with the three `Access-Control-Allow-*` headers) before relying on it.

### Caddy (`Caddyfile`)

```caddyfile
# Caddyfile: CORS front for Radarr and Sonarr (plain http on the LAN)
{
	auto_https off
}

:17878 {
	# Answer the CORS preflight ourselves (Radarr/Sonarr never see OPTIONS)
	@preflight method OPTIONS
	header {
		defer
		Access-Control-Allow-Origin "https://jellyglass.example.com"
		Access-Control-Allow-Headers "X-Api-Key, Content-Type"
		Access-Control-Allow-Methods "GET, POST, PUT, DELETE, OPTIONS"
		Access-Control-Max-Age "600"
		Vary "Origin"
	}
	respond @preflight 204
	reverse_proxy 192.168.1.10:7878 {
		# drop any CORS headers from upstream so the browser sees exactly one set
		header_down -Access-Control-Allow-Origin
		header_down -Access-Control-Allow-Headers
		header_down -Access-Control-Allow-Methods
	}
}

:18989 {
	# Answer the CORS preflight ourselves (Radarr/Sonarr never see OPTIONS)
	@preflight method OPTIONS
	header {
		defer
		Access-Control-Allow-Origin "https://jellyglass.example.com"
		Access-Control-Allow-Headers "X-Api-Key, Content-Type"
		Access-Control-Allow-Methods "GET, POST, PUT, DELETE, OPTIONS"
		Access-Control-Max-Age "600"
		Vary "Origin"
	}
	respond @preflight 204
	reverse_proxy 192.168.1.10:8989 {
		# drop any CORS headers from upstream so the browser sees exactly one set
		header_down -Access-Control-Allow-Origin
		header_down -Access-Control-Allow-Headers
		header_down -Access-Control-Allow-Methods
	}
}
```

### nginx

```nginx
# nginx (http {} context, e.g. /etc/nginx/conf.d/arr-cors.conf)
server {
    listen 17878;
    location / {
        if ($request_method = OPTIONS) {
            add_header Access-Control-Allow-Origin "https://jellyglass.example.com" always;
            add_header Access-Control-Allow-Headers "X-Api-Key, Content-Type" always;
            add_header Access-Control-Allow-Methods "GET, POST, PUT, DELETE, OPTIONS" always;
            add_header Access-Control-Max-Age 600 always;
            add_header Vary Origin always;
            return 204;
        }
        proxy_hide_header Access-Control-Allow-Origin;
        proxy_hide_header Access-Control-Allow-Headers;
        proxy_hide_header Access-Control-Allow-Methods;
        add_header Access-Control-Allow-Origin "https://jellyglass.example.com" always;
        add_header Access-Control-Allow-Headers "X-Api-Key, Content-Type" always;
        add_header Access-Control-Allow-Methods "GET, POST, PUT, DELETE, OPTIONS" always;
        add_header Vary Origin always;
        proxy_set_header Host $host;
        proxy_pass http://192.168.1.10:7878;
    }
}

server {
    listen 18989;
    location / {
        if ($request_method = OPTIONS) {
            add_header Access-Control-Allow-Origin "https://jellyglass.example.com" always;
            add_header Access-Control-Allow-Headers "X-Api-Key, Content-Type" always;
            add_header Access-Control-Allow-Methods "GET, POST, PUT, DELETE, OPTIONS" always;
            add_header Access-Control-Max-Age 600 always;
            add_header Vary Origin always;
            return 204;
        }
        proxy_hide_header Access-Control-Allow-Origin;
        proxy_hide_header Access-Control-Allow-Headers;
        proxy_hide_header Access-Control-Allow-Methods;
        add_header Access-Control-Allow-Origin "https://jellyglass.example.com" always;
        add_header Access-Control-Allow-Headers "X-Api-Key, Content-Type" always;
        add_header Access-Control-Allow-Methods "GET, POST, PUT, DELETE, OPTIONS" always;
        add_header Vary Origin always;
        proxy_set_header Host $host;
        proxy_pass http://192.168.1.10:8989;
    }
}
```

### Docker Compose (Caddy next to the containers)

```yaml
# docker-compose.yml: add next to radarr/sonarr (same network), then
# create ./arr-cors/Caddyfile with the Caddy snippet (upstreams radarr:7878 / sonarr:8989).
services:
  arr-cors:
    image: caddy:2-alpine
    restart: unless-stopped
    ports:
      - "17878:17878"
      - "18989:18989"
    volumes:
      - ./arr-cors/Caddyfile:/etc/caddy/Caddyfile:ro
    depends_on:
      - radarr
      - sonarr
```

`./arr-cors/Caddyfile`:

```caddyfile
# Caddyfile: CORS front for Radarr and Sonarr (plain http on the LAN)
{
	auto_https off
}

:17878 {
	# Answer the CORS preflight ourselves (Radarr/Sonarr never see OPTIONS)
	@preflight method OPTIONS
	header {
		defer
		Access-Control-Allow-Origin "https://jellyglass.example.com"
		Access-Control-Allow-Headers "X-Api-Key, Content-Type"
		Access-Control-Allow-Methods "GET, POST, PUT, DELETE, OPTIONS"
		Access-Control-Max-Age "600"
		Vary "Origin"
	}
	respond @preflight 204
	reverse_proxy radarr:7878 {
		# drop any CORS headers from upstream so the browser sees exactly one set
		header_down -Access-Control-Allow-Origin
		header_down -Access-Control-Allow-Headers
		header_down -Access-Control-Allow-Methods
	}
}

:18989 {
	# Answer the CORS preflight ourselves (Radarr/Sonarr never see OPTIONS)
	@preflight method OPTIONS
	header {
		defer
		Access-Control-Allow-Origin "https://jellyglass.example.com"
		Access-Control-Allow-Headers "X-Api-Key, Content-Type"
		Access-Control-Allow-Methods "GET, POST, PUT, DELETE, OPTIONS"
		Access-Control-Max-Age "600"
		Vary "Origin"
	}
	respond @preflight 204
	reverse_proxy sonarr:8989 {
		# drop any CORS headers from upstream so the browser sees exactly one set
		header_down -Access-Control-Allow-Origin
		header_down -Access-Control-Allow-Headers
		header_down -Access-Control-Allow-Methods
	}
}
```

Only expose these ports on your LAN / VPN: anyone who can reach them still needs the API key, but the proxy adds no
authentication of its own.

## Compatibility

Written against the Radarr / Sonarr **v3 API** (`/api/v3`), which Radarr v3-v5 and Sonarr v3-v4 serve. Parsing is
defensive (paged or bare-array queue, nested quality names, optional statistics, releases without seeders / languages /
custom formats). It was tested against a mock server (`mock-arr/server.mjs` and, for interactive search,
`server-isearch.mjs` in the development sandbox) that imitates Radarr 4.7 and Sonarr 4.0 responses, **not** against a
real Radarr/Sonarr instance yet.
