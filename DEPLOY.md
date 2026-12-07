# Deploying Jellyglass

Jellyglass is a static single-page app (Vite build served by nginx). It talks directly from the
browser to your own Jellyfin server, so there is no backend to run.

## 1. Deploy on Coolify

1. In Coolify: **New Resource -> Public/Private Repository** (or your Git source) and select this repo.
2. Build Pack: **Dockerfile** (it uses `./Dockerfile`; base directory `/`).
   Alternative: Build Pack **Docker Compose** using `docker-compose.yml`.
3. Ports Exposes: **80**.
4. Domain: set e.g. `https://jellyglass.example.com`. Coolify issues the Let's Encrypt certificate automatically.
   HTTPS is required for the service worker, install prompt and offline features.
5. Deploy. Health check endpoint: `GET /healthz` returns `ok`.

Local test: `docker compose up --build` after uncommenting the `ports` line, then open http://localhost:8080
(localhost counts as a secure context, so the PWA features work).

No environment variables are needed; the Jellyfin server URL is entered on the login screen.

## 2. Caching behaviour (so updates actually arrive)

| Path | Cache-Control |
|---|---|
| `/assets/*` (hashed) | `public, max-age=31536000, immutable` |
| `/index.html`, SPA fallback routes | `no-cache` |
| `/sw.js`, `/manifest.webmanifest`, `/workbox-*.js` | `no-cache` |
| icons | 1 day |

When a new version is deployed, installed clients show an "Update available" toast; tapping **Reload** activates it.
If you put a CDN in front, do not override the `no-cache` rules for `sw.js` and `index.html`.

## 3. Jellyfin server requirements

**Jellyfin 12 compatible.** Jellyfin 12 disabled legacy authorization by default, so the lowercase `api_key` query
parameter is rejected and image requests need auth. Jellyglass puts the token in image/stream/audio/subtitle/trickplay
URLs as `ApiKey` (servers older than 10.9 still get `api_key`); API calls use the Authorization header.

Jellyglass runs on one origin (e.g. `https://jellyglass.example.com`) and calls Jellyfin on another
(e.g. `https://jellyfin.example.com`). That is a cross-origin request, so:

### Mixed content
A PWA served over HTTPS **cannot** call an `http://` Jellyfin server: browsers block it (mixed content).
Put Jellyfin behind HTTPS (Coolify/Caddy/Traefik/nginx reverse proxy with a certificate). The only exception is
`http://localhost` and `http://127.0.0.1`, which browsers treat as secure.
Conversely, if you open Jellyglass over plain HTTP on a LAN, an HTTP Jellyfin works but service workers and
installation will not.

### CORS
Jellyfin sends CORS headers itself. In **Dashboard -> Networking**:
- **Known proxies**: add your reverse proxy IP if Jellyfin sits behind one, so client IPs and schemes are detected correctly.
- **Allowed CORS origins** (older versions: "CORS hosts"; Jellyfin 10.9+ default is `*`): leave it as `*`, or add
  `https://jellyglass.example.com`.
- If you proxy Jellyfin through nginx/Traefik/Caddy, do not strip or duplicate `Access-Control-Allow-*` headers, and make
  sure the proxy forwards `OPTIONS` preflight requests (the `Authorization` / `X-Emby-Authorization` headers trigger a preflight).
  If you must add CORS at the proxy, allow headers `Authorization, X-Emby-Authorization, Content-Type, Range` and expose
  `Content-Range, Accept-Ranges, Content-Length`.
- WebSockets are not used by Jellyglass, but Range requests (seeking) must pass through the proxy.

### Content-Security-Policy
`nginx.conf` ships a CSP that allows `connect-src`, `img-src` and `media-src` to any `http:`/`https:`/`blob:`/`data:`
origin, because your Jellyfin address is typed by the user at runtime and cannot be known at build time. Scripts are
restricted to the app's own origin (`script-src 'self'`). If you only use a single server, replace `https: http:` in those three
directives with your exact Jellyfin origin in `nginx.conf`.

### What the service worker caches
- Precached: the app shell (JS/CSS/HTML/icons).
- Runtime: Jellyfin **image** requests (path contains `/Items/` and `/Images/`) are cached CacheFirst in
  `jellyfin-images-v2` (max 500 entries, 30 days). Only status-200 responses are cached; opaque (no-CORS `<img>`) responses
  are not, so they come from the network / HTTP cache. The legacy `jellyfin-images-v1` cache is deleted on app start. Image URLs carry `ApiKey=<token>`; the SW strips it from the cache key, so tokens are never
  stored and cached images survive re-login. The cache is deleted on logout.
- Never cached by the SW: API calls, `/Videos/`, `/Audio/`, `/Sessions/`, HLS (`.m3u8`, `.ts`, `.m4s`), and the offline downloads cache `jellyglass-media-v1` (managed by the app itself).

### Radarr / Sonarr (optional)
Settings > Integrations connects Jellyglass straight from the browser to Radarr and Sonarr (`/api/v3`, `X-Api-Key` header).
The same two browser rules apply as for Jellyfin: **mixed content** (https app -> http Radarr/Sonarr) and **CORS** (the
`X-Api-Key` header triggers an `OPTIONS` preflight that the server must answer with `Access-Control-Allow-*`).
If Settings > Integrations > Test connection reports *Blocked by CORS*, run a small CORS proxy in front of them and use
its address instead (full guide, nginx and Docker Compose versions, and security notes: [INTEGRATIONS.md](INTEGRATIONS.md)).
Replace the origin with the address you open Jellyglass at:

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

Not verified against a real Caddy here (see INTEGRATIONS.md, "Verification status"). The API keys are stored in the browser's
localStorage on each device that uses the integration.

## 4. Installing the app

- **Android (Chrome/Edge/Samsung Internet)**: open the site, tap the in-app **Install** banner, or browser menu -> *Install app*.
- **Desktop (Chrome/Edge)**: click the install icon in the address bar, or the in-app **Install** banner.
  Safari 17+ on macOS: *File -> Add to Dock*.
- **iPhone/iPad (Safari only)**: tap **Share -> Add to Home Screen -> Add**. iOS has no install prompt; Jellyglass shows a hint
  in Safari. Other iOS browsers cannot install web apps the same way (they can on iOS 16.4+ via their own share menu,
  but Safari is the reliable path).

## 5. Troubleshooting
- No install option: check you are on HTTPS and that `/manifest.webmanifest` and `/sw.js` load (DevTools -> Application).
- Login says network error: usually CORS or mixed content (see section 3). Check the browser console.
- Old version stuck: DevTools -> Application -> Service Workers -> Unregister, or confirm `sw.js` is served with `no-cache`.

### If you get a 503 ("This site is not available at the moment")
Traefik returns this when it has no healthy container behind the domain. Check, in order:
1. **Coolify deployment logs**: did the build finish? A failed `npm ci` / `npm run build` leaves no container to route to.
2. **Container logs** (resource -> Logs): look for an nginx error at startup (e.g. `[emerg]`, bind or config errors). If the container keeps restarting or exits, that message is the cause.
3. **Ports Exposes = 80**: the container listens on 80; any other value makes Traefik route to a closed port.
4. **Healthcheck status**: the container must report healthy (`wget -q --spider http://127.0.0.1/healthz`). In a terminal on the container, run `wget -qO- http://127.0.0.1/healthz` (should print `ok`) and `nginx -t`. Traefik will not route to an unhealthy container.
5. **Domain matches the URL you open**: if the domain in Coolify is `https://example.com`, then `https://www.example.com` will 503 (add both, comma-separated), and `http://` vs `https://` and the DNS record must point to the Coolify server.
