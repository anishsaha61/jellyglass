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
        // Worker-side test fetch for Settings > Diagnostics: public/diag-sw.js
        // Offline media byte-range route for downloads (player fallback + Diagnostics): public/offline-media-sw.js
        importScripts: ['bgfetch-sw.js', 'offline-media-sw.js', 'diag-sw.js'],
        clientsClaim: true, // skipWaiting is NOT set: updates activate when the user accepts the prompt
        navigateFallback: '/index.html',
        navigateFallbackDenylist: [/^\/sw\.js$/, /^\/workbox-.*\.js$/, /^\/manifest\.webmanifest$/],
        // NO runtimeCaching on purpose: Jellyfin requests must not go through the worker. Chrome refuses worker-made
        // requests to a server whose certificate was only accepted by tapping through the warning (Caddy's own CA not
        // installed on the phone), and a worker can never show the Local Network Access prompt. The same requests made
        // by the page work. An earlier CacheFirst image route broke every poster that way, and never cached any: <img>
        // responses are opaque and only 200s were stored. Browser HTTP cache + src/lib/jellyImage.ts do the caching.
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
