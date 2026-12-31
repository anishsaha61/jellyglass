# Jellyglass

A glassy, installable web client (PWA) for [Jellyfin](https://jellyfin.org).

## Development

```bash
npm install
npm run dev        # http://localhost:5173
npm run typecheck
npm test           # unit tests (intent builder), Node >= 22.18
npm run build      # outputs dist/
npm run preview
```

See [ARCHITECTURE.md](./ARCHITECTURE.md) for structure, ownership and conventions, [CONTRIBUTING.md](./CONTRIBUTING.md) for
branches, commits and releases, and [android/](./android/README.md) for the native Android app.

## Swipe between tabs

On a phone you can swipe left or right on Home, Search, Music and Downloads to move to the next tab, like WhatsApp: the page
follows your finger, the next tab slides in, and the tab bar bubble follows along. Let go past about a third of the screen (or
flick) to switch, anything shorter springs back. Library (Movies | Collections) and Requests (Queue | Missing | Calendar) switch
sections the same way, and every segmented control can be dragged along to pick an option.

- Swipes that start within 24 px of the screen edge are left to Android's back gesture.
- Rows of posters, the Home slider and chip rows scroll first; once a row is at its end, a further swipe changes tab.
- Each tab keeps its scroll position and state (search term, Music section) while you move between tabs.
- Turn it off in **Settings > Gestures > Swipe between tabs** (on by default). The tab bar always works.
- With "reduce motion" enabled in the system, a swipe switches instantly with a short fade.
- Troubleshooting: Settings > Diagnostics > Gestures shows the last swipes (direction decision, distance, speed, outcome);
  Copy report includes them.

## External player and Save to phone

For files the in-app player cannot handle (HEVC, AC3, DTS, MKV with several audio tracks), movie and episode pages have **Open in external player**
(VLC, MX Player, mpv or the system chooser; Settings > External player) and **Save to phone** (a normal Chrome download into your Downloads
folder). Android only. The links contain your login token, watch progress is not sent back to Jellyfin, and nothing was tested on a real phone
yet. See [EXTERNAL-PLAYER.md](./EXTERNAL-PLAYER.md).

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

A LAN-only setup with Caddy and its own certificate authority works too. See "Jellyfin over https on the LAN" in DEPLOY.md;
the CA's root certificate has to be installed on every device. If the address changes later, use Settings > Change server
address: you stay signed in and keep your downloads.

You can type the server address with or without a scheme, and pasting the Jellyfin web URL
(`.../web/index.html#/home`) also works.
