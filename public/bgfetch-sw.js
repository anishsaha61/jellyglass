/* Background Fetch handlers, imported into the generated service worker (workbox importScripts).
 * Only registrations whose id starts with `jg-` are touched. Chrome (Android) keeps running these fetches with a
 * system notification while the page is frozen or closed. */
self.addEventListener('backgroundfetchsuccess', (event) => {
  const bgf = event.registration;
  if (!bgf.id.startsWith('jg-')) return;
  event.waitUntil(
    (async () => {
      try {
        if (bgf.id.startsWith('jg-dl:')) await storeDownloadSegments(bgf);
      } catch (e) {
        await event.updateUI({ title: 'Download failed to save' });
        return;
      }
      await event.updateUI({ title: 'Download complete' });
    })(),
  );
});

self.addEventListener('backgroundfetchfail', (event) => {
  if (event.registration.id.startsWith('jg-')) event.updateUI({ title: 'Download failed' });
});

self.addEventListener('backgroundfetchabort', () => undefined);

self.addEventListener('backgroundfetchclick', (event) => {
  if (!event.registration.id.startsWith('jg-')) return;
  event.waitUntil(
    (async () => {
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const w of wins) {
        if ('focus' in w) return w.focus();
      }
      return self.clients.openWindow('/downloads');
    })(),
  );
});

/* id format: jg-dl:<itemId>:<segSize>. Each record's Range header says which segment it is. */
async function storeDownloadSegments(bgf) {
  const [, itemId, segSizeStr] = bgf.id.split(':');
  const segSize = Number(segSizeStr);
  const db = await new Promise((resolve, reject) => {
    const q = indexedDB.open('jellyglass-offline');
    q.onsuccess = () => resolve(q.result);
    q.onerror = () => reject(q.error);
  });
  const records = await bgf.matchAll();
  for (const rec of records) {
    const res = await rec.responseReady;
    const m = /bytes=(\d+)-/.exec(rec.request.headers.get('range') || '');
    const index = m ? Math.floor(Number(m[1]) / segSize) : 0;
    const blob = await res.blob();
    await new Promise((resolve, reject) => {
      const tx = db.transaction('segments', 'readwrite');
      tx.objectStore('segments').put({ itemId, index, blob });
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
  }
  db.close();
}
