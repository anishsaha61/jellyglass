# Jellyglass

A glassy, installable web client (PWA) for [Jellyfin](https://jellyfin.org).

## Development

```bash
npm install
npm run dev        # http://localhost:5173
npm run typecheck
npm run build      # outputs dist/
npm run preview
```

See [ARCHITECTURE.md](./ARCHITECTURE.md) for structure, ownership and conventions.

## Connecting to your Jellyfin server

Jellyglass talks to Jellyfin directly from the browser, and your server is (almost always) a
different origin from where Jellyglass is hosted. Two things must be true:

### 1. CORS must allow Jellyglass

Jellyfin's API generally answers cross-origin requests, but if you run Jellyfin behind a reverse proxy
(nginx, Caddy, Traefik, Cloudflare...) make sure the proxy does not strip or block CORS. The browser needs:

- `Access-Control-Allow-Origin`: your Jellyglass origin (or `*`)
- `Access-Control-Allow-Headers`: at least `Authorization, X-Emby-Authorization, Content-Type, Accept`
- `Access-Control-Allow-Methods`: `GET, POST, DELETE, OPTIONS`
- `OPTIONS` preflight requests answered with 2xx

If sign-in says "Could not reach Jellyfin ... CORS", open the browser devtools console: a CORS error there
means the server/proxy headers need adjusting.

### 2. HTTPS app needs an HTTPS server (mixed content)

Browsers block an HTTPS page from calling an HTTP API. If Jellyglass is served over HTTPS (required for
installing it as a PWA), your Jellyfin server must also be HTTPS. During local development
(`http://localhost:5173`) an HTTP Jellyfin address such as `http://192.168.1.10:8096` works fine.

You can type the server address with or without a scheme, and pasting the Jellyfin web URL
(`.../web/index.html#/home`) also works.
