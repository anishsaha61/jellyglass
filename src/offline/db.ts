// OWNER: music/offline agent. Tiny promise wrapper around IndexedDB (no dependency).
// Stores: `downloads` (DownloadRecord metadata, keyPath itemId) and `images` (artwork blobs, keyPath itemId).

const DB_NAME = 'jellyglass-offline';
const DB_VERSION = 2;

export type StoreName = 'downloads' | 'images' | 'segments';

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

const segRange = (itemId: string) => IDBKeyRange.bound([itemId, 0], [itemId, Number.MAX_SAFE_INTEGER]);

export async function dbPutSegment(itemId: string, index: number, blob: Blob): Promise<void> {
  await run('segments', 'readwrite', (s) => s.put({ itemId, index, blob } satisfies SegmentRow));
}

/** Indices of the segments stored for an item (keys only: no blob data is read). */
export async function dbSegmentIndices(itemId: string): Promise<number[]> {
  const keys = await run<IDBValidKey[]>('segments', 'readonly', (s) => s.getAllKeys(segRange(itemId)));
  return keys.map((k) => (k as [string, number])[1]);
}

/** All distinct item ids that have stored segments. */
export async function dbSegmentItemIds(): Promise<string[]> {
  const keys = await run<IDBValidKey[]>('segments', 'readonly', (s) => s.getAllKeys());
  return [...new Set(keys.map((k) => (k as [string, number])[0]))];
}

/** Segment blobs in index order (IndexedDB hands back disk-backed Blob handles; nothing is copied into JS memory). */
export async function dbGetSegmentBlobs(itemId: string): Promise<Blob[]> {
  const rows = await run<SegmentRow[]>('segments', 'readonly', (s) => s.getAll(segRange(itemId)) as IDBRequest<SegmentRow[]>);
  return rows.sort((a, b) => a.index - b.index).map((r) => r.blob);
}

export async function dbDeleteSegments(itemId: string): Promise<void> {
  await run('segments', 'readwrite', (s) => s.delete(segRange(itemId)));
}
