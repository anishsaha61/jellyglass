/* Offline media byte-range route, imported into the generated service worker (workbox importScripts).
 * GET /__jellyglass_offline__/play/<itemId> answers with the stored download, honouring `Range` with real 206 responses
 * (Content-Range, Content-Length, Accept-Ranges) sliced from the segment Blobs in IndexedDB (`jellyglass-offline`,
 * stores `downloads` + `segments`), or from the legacy Cache API entry. Nothing is copied: the response body is a Blob
 * made of slices of the disk-backed segment blobs, so the worker can stop right after answering.
 * Used by the player as a fallback when a Blob URL fails, and by Diagnostics > Offline playback test. */
(() => {
  const PREFIX = '/__jellyglass_offline__/play/';
  const LEGACY_PREFIX = '/__jellyglass_offline__/media/';
  /** itemId -> { at, parts, offsets, total, type }: a seek burst reuses the segment list for a few seconds. */
  const memo = new Map();

  self.addEventListener('fetch', (event) => {
    const url = new URL(event.request.url);
    if (url.origin !== self.location.origin || !url.pathname.startsWith(PREFIX) || event.request.method !== 'GET') return;
    const id = decodeURIComponent(url.pathname.slice(PREFIX.length));
    event.respondWith(serve(event.request, id));
  });

  function openDb() {
    return new Promise((resolve, reject) => {
      const q = indexedDB.open('jellyglass-offline');
      q.onsuccess = () => resolve(q.result);
      q.onerror = () => reject(q.error);
      q.onupgradeneeded = () => {
        // The page creates the stores; a worker opening a missing DB must not create an empty one.
        q.transaction.abort();
        reject(new Error('offline database does not exist'));
      };
    });
  }
  const req = (r) => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });

  async function load(id) {
    const hit = memo.get(id);
    if (hit && Date.now() - hit.at < 15000) return hit;
    const db = await openDb();
    try {
      const rec = await req(db.transaction('downloads').objectStore('downloads').get(id));
      if (!rec || rec.status !== 'done') return null;
      let parts;
      if (rec.storage === 'idb') {
        const rows = await req(db.transaction('segments').objectStore('segments').getAll(IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER])));
        rows.sort((a, b) => a.index - b.index);
        parts = rows.map((r) => r.blob);
      } else {
        const cache = await caches.open('jellyglass-media-v1');
        const res = await cache.match(new URL(LEGACY_PREFIX + encodeURIComponent(id), self.location.origin).href);
        parts = res ? [await res.blob()] : [];
      }
      const offsets = [];
      let total = 0;
      for (const p of parts) { offsets.push(total); total += p.size; }
      const entry = { at: Date.now(), parts, offsets, total, type: rec.mimeType || 'application/octet-stream', expected: rec.totalBytes || rec.size || 0 };
      memo.set(id, entry);
      return entry;
    } finally {
      db.close();
    }
  }

  function slice(entry, start, end) {
    const out = [];
    for (let i = 0; i < entry.parts.length; i++) {
      const a = entry.offsets[i];
      const b = a + entry.parts[i].size; // exclusive
      if (b <= start || a > end) continue;
      out.push(entry.parts[i].slice(Math.max(0, start - a), Math.min(entry.parts[i].size, end + 1 - a)));
    }
    return new Blob(out, { type: entry.type });
  }

  async function serve(request, id) {
    try {
      const entry = await load(id);
      if (!entry || !entry.parts.length) return new Response('Not downloaded on this device', { status: 404, headers: { 'Content-Type': 'text/plain' } });
      if (entry.expected && entry.total !== entry.expected) {
        return new Response(`Stored file is incomplete: ${entry.total} of ${entry.expected} bytes`, { status: 409, headers: { 'Content-Type': 'text/plain' } });
      }
      const total = entry.total;
      const base = { 'Content-Type': entry.type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
      const range = request.headers.get('range');
      const m = range && /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (!m || (!m[1] && !m[2])) {
        return new Response(slice(entry, 0, total - 1), { status: 200, headers: { ...base, 'Content-Length': String(total) } });
      }
      let start, end;
      if (!m[1]) { start = Math.max(0, total - Number(m[2])); end = total - 1; } // suffix range: last N bytes
      else { start = Number(m[1]); end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1; }
      if (start >= total || end < start) {
        return new Response('', { status: 416, headers: { ...base, 'Content-Range': `bytes */${total}` } });
      }
      return new Response(slice(entry, start, end), {
        status: 206,
        headers: { ...base, 'Content-Range': `bytes ${start}-${end}/${total}`, 'Content-Length': String(end - start + 1) },
      });
    } catch (e) {
      return new Response(`Offline media error: ${e && e.message ? e.message : e}`, { status: 500, headers: { 'Content-Type': 'text/plain' } });
    }
  }
})();
