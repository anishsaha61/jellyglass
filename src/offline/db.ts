// OWNER: music/offline agent. Tiny promise wrapper around IndexedDB (no dependency).
// Stores: `downloads` (DownloadRecord metadata, keyPath itemId) and `images` (artwork blobs, keyPath itemId).

const DB_NAME = 'jellyglass-offline';
const DB_VERSION = 1;

export type StoreName = 'downloads' | 'images';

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
