// OWNER: music/offline agent. Tiny promise wrapper around IndexedDB (no dependency).
// Stores: `downloads` (DownloadRecord metadata, keyPath itemId), `images` (artwork blobs, keyPath itemId), `segments`
// (byte ranges of the downloaded file) and, since v3, `tracks` (SIDECAR files of a download: extra audio tracks and text
// subtitles, see ./sidecars.ts; key [itemId, trackKey, part]).

const DB_NAME = 'jellyglass-offline';
const DB_VERSION = 3;

export type StoreName = 'downloads' | 'images' | 'segments' | 'tracks';

/** One stored byte range of a downloaded file (v2 format). Key: [itemId, index]. */
export interface SegmentRow {
  itemId: string;
  index: number;
  blob: Blob;
}

export interface ImageRow {
  itemId: string;
  blob: Blob;
}

let dbPromise: Promise<IDBDatabase> | null = null;

export function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is not available'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('downloads')) db.createObjectStore('downloads', { keyPath: 'itemId' });
      if (!db.objectStoreNames.contains('images')) db.createObjectStore('images', { keyPath: 'itemId' });
      if (!db.objectStoreNames.contains('segments')) db.createObjectStore('segments', { keyPath: ['itemId', 'index'] });
      // v3: sidecar tracks. Adding a store keeps every existing download as it is.
      if (!db.objectStoreNames.contains('tracks')) db.createObjectStore('tracks', { keyPath: ['itemId', 'key', 'part'] });
    };
    req.onsuccess = () => {
      const db = req.result;
      // Another tab upgrading / browser closing the connection: drop our cached handle.
      db.onclose = () => {
        dbPromise = null;
      };
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => reject(req.error ?? new Error('Failed to open IndexedDB'));
    req.onblocked = () => reject(new Error('IndexedDB open was blocked'));
  }).catch((err) => {
    dbPromise = null; // allow retry
    throw err;
  });
  return dbPromise;
}

function wrap<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

async function run<T>(store: StoreName, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  const tx = db.transaction(store, mode);
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
  const result = await wrap(fn(tx.objectStore(store)));
  if (mode === 'readwrite') await done;
  else done.catch(() => undefined);
  return result;
}

export function dbGet<T>(store: StoreName, key: string): Promise<T | undefined> {
  return run<T | undefined>(store, 'readonly', (s) => s.get(key) as IDBRequest<T | undefined>);
}

export function dbGetAll<T>(store: StoreName): Promise<T[]> {
  return run<T[]>(store, 'readonly', (s) => s.getAll() as IDBRequest<T[]>);
}

export async function dbPut<T>(store: StoreName, value: T): Promise<void> {
  await run(store, 'readwrite', (s) => s.put(value));
}

export async function dbDelete(store: StoreName, key: string): Promise<void> {
  await run(store, 'readwrite', (s) => s.delete(key));
}

export async function dbClear(store: StoreName): Promise<void> {
  await run(store, 'readwrite', (s) => s.clear());
}

/* ------------------------------------------------------------------ segments (downloaded file parts) */

// Complete segments use keys [itemId, index] with index >= 0. A PARTIAL segment (the bytes of segment i received before a
// pause / suspension) is stored under [itemId, -(i + 1)], so every query over `segRange` (indices >= 0) ignores partials
// and the store layout / DB version stay unchanged.
const segRange = (itemId: string) => IDBKeyRange.bound([itemId, 0], [itemId, Number.MAX_SAFE_INTEGER]);
const partialRange = (itemId: string) => IDBKeyRange.bound([itemId, -Number.MAX_SAFE_INTEGER], [itemId, -1]);
const allRange = (itemId: string) => IDBKeyRange.bound([itemId, -Number.MAX_SAFE_INTEGER], [itemId, Number.MAX_SAFE_INTEGER]);

export async function dbPutSegment(itemId: string, index: number, blob: Blob): Promise<void> {
  await run('segments', 'readwrite', (s) => s.put({ itemId, index, blob } satisfies SegmentRow));
}

/**
 * Write several complete segments in ONE readwrite transaction and drop their partial rows. Resolves when the
 * transaction has committed (the data is on disk as far as IndexedDB promises).
 */
export async function dbPutSegments(itemId: string, rows: Array<{ index: number; blob: Blob }>): Promise<void> {
  if (!rows.length) return;
  const db = await openDb();
  const tx = db.transaction('segments', 'readwrite');
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
  const store = tx.objectStore('segments');
  for (const r of rows) {
    store.put({ itemId, index: r.index, blob: r.blob } satisfies SegmentRow);
    store.delete([itemId, -(r.index + 1)]);
  }
  await done;
}

/** Store the first bytes of segment `index` (a pause / suspension interrupted it). */
export async function dbPutPartial(itemId: string, index: number, blob: Blob): Promise<void> {
  await run('segments', 'readwrite', (s) => s.put({ itemId, index: -(index + 1), blob } satisfies SegmentRow));
}

/** Partial segments of an item: segment index -> the bytes received so far (disk-backed Blob handles). */
export async function dbGetPartials(itemId: string): Promise<Map<number, Blob>> {
  const rows = await run<SegmentRow[]>('segments', 'readonly', (s) => s.getAll(partialRange(itemId)) as IDBRequest<SegmentRow[]>);
  return new Map(rows.map((r) => [-r.index - 1, r.blob]));
}

/** Indices of the COMPLETE segments stored for an item (keys only: no blob data is read). */
export async function dbSegmentIndices(itemId: string): Promise<number[]> {
  const keys = await run<IDBValidKey[]>('segments', 'readonly', (s) => s.getAllKeys(segRange(itemId)));
  return keys.map((k) => (k as [string, number])[1]);
}

/** All distinct item ids that have stored segments (complete or partial). */
export async function dbSegmentItemIds(): Promise<string[]> {
  const keys = await run<IDBValidKey[]>('segments', 'readonly', (s) => s.getAllKeys());
  return [...new Set(keys.map((k) => (k as [string, number])[0]))];
}

/** Complete segment blobs in index order (IndexedDB hands back disk-backed Blob handles; nothing is copied into JS memory). */
export async function dbGetSegmentBlobs(itemId: string): Promise<Blob[]> {
  const rows = await run<SegmentRow[]>('segments', 'readonly', (s) => s.getAll(segRange(itemId)) as IDBRequest<SegmentRow[]>);
  return rows.sort((a, b) => a.index - b.index).map((r) => r.blob);
}

/** Complete segment rows (index + disk-backed Blob handle) in index order, for verification. */
export async function dbGetSegmentRows(itemId: string): Promise<SegmentRow[]> {
  const rows = await run<SegmentRow[]>('segments', 'readonly', (s) => s.getAll(segRange(itemId)) as IDBRequest<SegmentRow[]>);
  return rows.sort((a, b) => a.index - b.index);
}

/** Delete one complete segment (verification found it damaged: a resume fetches it again). */
export async function dbDeleteSegment(itemId: string, index: number): Promise<void> {
  await run('segments', 'readwrite', (s) => s.delete([itemId, index]));
}

/** Delete every segment of an item, complete and partial. */
export async function dbDeleteSegments(itemId: string): Promise<void> {
  await run('segments', 'readwrite', (s) => s.delete(allRange(itemId)));
}

/** Delete only the partial segments of an item (after it completed). */
export async function dbDeletePartials(itemId: string): Promise<void> {
  await run('segments', 'readwrite', (s) => s.delete(partialRange(itemId)));
}

/* ------------------------------------------------------------------ tracks (sidecar files of a download) */

/** One stored part of a sidecar track (extra audio track / subtitle) of a download. Key: [itemId, key, part]. */
export interface TrackPartRow {
  itemId: string;
  /** 'a{streamIndex}' (audio) or 's{streamIndex}' (subtitle). */
  key: string;
  part: number;
  blob: Blob;
}

const trackRange = (itemId: string, key: string) => IDBKeyRange.bound([itemId, key, 0], [itemId, key, Number.MAX_SAFE_INTEGER]);
const itemTrackRange = (itemId: string) => IDBKeyRange.bound([itemId, ''], [itemId, '\uffff']);

export async function dbPutTrackPart(itemId: string, key: string, part: number, blob: Blob): Promise<void> {
  await run('tracks', 'readwrite', (s) => s.put({ itemId, key, part, blob } satisfies TrackPartRow));
}

/** Parts of one sidecar in order (disk-backed Blob handles, nothing is copied). */
export async function dbGetTrackParts(itemId: string, key: string): Promise<Blob[]> {
  const rows = await run<TrackPartRow[]>('tracks', 'readonly', (s) => s.getAll(trackRange(itemId, key)) as IDBRequest<TrackPartRow[]>);
  return rows.sort((a, b) => a.part - b.part).map((r) => r.blob);
}

export async function dbDeleteTrack(itemId: string, key: string): Promise<void> {
  await run('tracks', 'readwrite', (s) => s.delete(trackRange(itemId, key)));
}

/** Delete every sidecar of a download. */
export async function dbDeleteTracks(itemId: string): Promise<void> {
  await run('tracks', 'readwrite', (s) => s.delete(itemTrackRange(itemId)));
}

/** [itemId, key] of every stored sidecar part (keys only, no blob data is read). */
export async function dbTrackKeys(): Promise<Array<[string, string, number]>> {
  const keys = await run<IDBValidKey[]>('tracks', 'readonly', (s) => s.getAllKeys());
  return keys as Array<[string, string, number]>;
}
