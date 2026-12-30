/* Diagnostics only, imported into the generated service worker (workbox importScripts).
 * The app's worker does NOT route Jellyfin requests (see vite.config.ts). This handler lets Settings > Diagnostics ask the
 * worker to fetch one image itself, to show whether requests made by a worker reach the server from this device.
 * Page -> worker: postMessage({ type: 'jg-diag-fetch', url, credentials }, [port]); the answer is sent to the port. */
self.addEventListener('message', (event) => {
  const d = event.data;
  const port = event.ports && event.ports[0];
  if (!d || d.type !== 'jg-diag-fetch' || !port) return;
  event.waitUntil(
    (async () => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      try {
        const res = await fetch(d.url, { mode: 'no-cors', credentials: d.credentials, cache: 'no-store', signal: ctrl.signal });
        port.postMessage({ ok: true, type: res.type });
      } catch (e) {
        port.postMessage({ ok: false, error: `${e && e.name}: ${e && e.message}` });
      } finally {
        clearTimeout(timer);
      }
    })(),
  );
});
