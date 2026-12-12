import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath, URL } from 'node:url';
import { VitePWA } from 'vite-plugin-pwa';
import { execSync } from 'node:child_process';

// Build identifier shown in Settings > About and Diagnostics. Falls back to the build timestamp when git is
// unavailable (e.g. inside Docker, where .git is excluded by .dockerignore).
const BUILD_TIME = new Date().toISOString();
function buildId(): string {
  try {
    const sha = execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    if (sha) return sha;
  } catch {
    /* no git */
  }
  return BUILD_TIME.replace(/[-:T]/g, '').slice(0, 12);
}

// =============================================================================
// PWA: OWNER = PWA/deploy agent.
// Add `vite-plugin-pwa` (VitePWA({...})) to the `plugins` array below.
// The foundation intentionally does NOT configure a service worker/manifest.
// Do not let the SW cache Jellyfin API/stream responses by default (cross-origin).
// =============================================================================

export default defineConfig({
  define: {
    __BUILD_ID__: JSON.stringify(buildId()),
    __BUILD_TIME__: JSON.stringify(BUILD_TIME),
  },
  // Module workers (src/offline/audioExtract.worker.ts lazy-loads the AC3 decoder with a dynamic import).
  worker: { format: 'es' },
  plugins: [
    react(),
    VitePWA({
      registerType: 'prompt',
      injectRegister: false, // registration is done by src/pwa/register.ts (virtual:pwa-register)
      includeAssets: ['favicon.svg', 'favicon-32x32.png', 'apple-touch-icon.png'],
      manifest: {
        name: 'Jellyglass',
        short_name: 'Jellyglass',
        description: 'A glassy Jellyfin client',
        id: '/',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        display_override: ['standalone', 'minimal-ui'],
        orientation: 'any',
        theme_color: '#05060b',
        background_color: '#05060b',
        categories: ['entertainment', 'video'],
        icons: [
          { src: '/pwa-192x192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: '/pwa-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: '/pwa-maskable-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
        shortcuts: [
          { name: 'Home', url: '/', icons: [{ src: '/pwa-192x192.png', sizes: '192x192', type: 'image/png' }] },
          { name: 'Search', url: '/search', icons: [{ src: '/pwa-192x192.png', sizes: '192x192', type: 'image/png' }] },
          { name: 'Music', url: '/music', icons: [{ src: '/pwa-192x192.png', sizes: '192x192', type: 'image/png' }] },
          { name: 'Downloads', url: '/downloads', icons: [{ src: '/pwa-192x192.png', sizes: '192x192', type: 'image/png' }] },
        ],
      },
      workbox: {
        // Precache the app shell (hashed JS/CSS chunks, html, icons).
        globPatterns: ['**/*.{js,css,html,svg,png,ico,webmanifest,woff2}'],
        cleanupOutdatedCaches: true,
        // Background Fetch handlers (optional feature, feature-detected in the page): public/bgfetch-sw.js
        // Offline media byte-range route for downloads (player fallback + Diagnostics): public/offline-media-sw.js
        importScripts: ['bgfetch-sw.js', 'offline-media-sw.js'],
        clientsClaim: true, // skipWaiting is NOT set: updates activate when the user accepts the prompt
        navigateFallback: '/index.html',
        navigateFallbackDenylist: [/^\/sw\.js$/, /^\/workbox-.*\.js$/, /^\/manifest\.webmanifest$/],
        // Only Jellyfin IMAGE requests from an https origin are runtime-cached. Plain-http (cross-origin) image
        // requests bypass the worker entirely: a worker (https context) fetching http:// is mixed content and
        // fails, so those are loaded and persisted by the page instead (src/lib/jellyImage.ts, same cache name).
        // Only Jellyfin IMAGE requests are runtime-cached. Everything else (API, /Videos/, /Audio/,
        // /Sessions/, HLS playlists/segments, the `jellyglass-media-v1` offline cache)
        // matches no route, so the browser handles it natively (Range requests stay intact).
        runtimeCaching: [
          {
            urlPattern: ({ request, url, sameOrigin }) => {
              if (sameOrigin) return false;
              if (url.protocol !== 'https:') return false; // http cross-origin: let the page handle it (mixed content)
              if (request.method !== 'GET' || request.headers.has('range')) return false;
              const p = url.pathname;
              if (!p.includes('/Items/') || !p.includes('/Images/')) return false;
              if (/\/(Videos|Audio|Sessions)\//i.test(p) || /\.(m3u8|ts|m4s)$/i.test(p)) return false;
              return true;
            },
            handler: 'CacheFirst',
            options: {
              cacheName: 'jellyfin-images-v2',
              // Jellyfin 12 requires auth on image requests, so <img> URLs carry `ApiKey=<token>` (legacy `api_key` on
              // old servers). Strip it from the cache key: the token is never stored and cached images survive re-login.
              plugins: [
                {
                  cacheKeyWillBeUsed: async ({ request }: { request: Request }) => {
                    const u = new URL(request.url);
                    for (const k of [...u.searchParams.keys()]) {
                      if (k.toLowerCase() === 'apikey' || k.toLowerCase() === 'api_key') u.searchParams.delete(k);
                    }
                    return u.href;
                  },
                },
              ],
              expiration: { maxEntries: 500, maxAgeSeconds: 60 * 60 * 24 * 30, purgeOnQuotaError: true },
              // Only cache real 200s. Opaque (status 0) responses can hide a 401/404 and, CacheFirst + token-stripped key,
              // would then be served forever. Opaque <img> responses simply fall through to network / HTTP cache.
              cacheableResponse: { statuses: [200] },
            },
          },
        ],
      },
      devOptions: { enabled: false },
    }),
  ],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  server: { host: true, port: 5173 },
  preview: { host: true, port: 4173 },
});
