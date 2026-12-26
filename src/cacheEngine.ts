// ============================================================================
// DUAL-LAYER LRU MEMORY + INDEXEDDB PERSISTENT CACHE ENGINE
// Caches decoded thumbnails (MHW .tex, CAD snapshots) & heavy parse results
// (DWG/DXF CadDocument, XLSX sheets, CSV rows, archive entry trees) across reloads.
// ============================================================================

const DB_NAME = 'qingxia_perf_cache_v1';
const DB_VERSION = 1;
const STORE_THUMBS = 'thumbs';
const STORE_PARSED = 'parsed';

const MAX_MEM_PARSED = 12;
const MAX_MEM_PARSED_BYTES = 48 * 1024 * 1024;
const MAX_IDB_PAYLOAD_BYTES = 14 * 1024 * 1024;
const MAX_MEM_THUMBS = 320;
const MAX_IDB_THUMBS = 500;
const MAX_IDB_PARSED = 48;

export interface CachedThumbRecord {
  key: string;
  blob: Blob;
  width?: number;
  height?: number;
  meta?: Record<string, unknown>;
  ts: number;
}

export interface CachedParseRecord {
  key: string;
  payload: unknown;
  byteEstimate: number;
  ts: number;
}

export function buildFileCacheKey(file: File, namespace = 'v1'): string {
  return `${namespace}:${file.name}:${file.size}:${file.lastModified || 0}`;
}

// ============================================================================
// L1: BOUNDED IN-MEMORY LRU CACHE
// ============================================================================
class LruCache<V> {
  private map = new Map<string, V>();
  private maxSize: number;
  private onEvict?: (key: string, value: V) => void;

  constructor(maxSize: number, onEvict?: (key: string, value: V) => void) {
    this.maxSize = maxSize;
    this.onEvict = onEvict;
  }

  get(key: string): V | undefined {
    const val = this.map.get(key);
    if (val === undefined) return undefined;
    // Refresh recency
    this.map.delete(key);
    this.map.set(key, val);
    return val;
  }

  set(key: string, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    }
    this.map.set(key, value);
    while (this.map.size > this.maxSize) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      const oldVal = this.map.get(oldest)!;
      this.map.delete(oldest);
      if (this.onEvict) {
        try {
          this.onEvict(oldest, oldVal);
        } catch {
          // ignore eviction hook errors
        }
      }
    }
  }

  get size(): number {
    return this.map.size;
  }

  clear(): void {
    this.map.clear();
  }
}

class ByteLruCache<V> {
  private map = new Map<string, { value: V; bytes: number }>();
  private maxItems: number;
  private maxBytes: number;
  private totalBytes = 0;

  constructor(maxItems: number, maxBytes: number) {
    this.maxItems = maxItems;
    this.maxBytes = maxBytes;
  }

  get(key: string): V | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  set(key: string, value: V, bytes = 0): void {
    const safeBytes = Math.max(0, bytes);
    const existing = this.map.get(key);
    if (existing) {
      this.totalBytes -= existing.bytes;
      this.map.delete(key);
    }
    // Never pin a single gigantic object (> 64 MB) in L1 RAM across file switches
    if (safeBytes > 64 * 1024 * 1024) {
      this.clear();
      return;
    }
    this.map.set(key, { value, bytes: safeBytes });
    this.totalBytes += safeBytes;

    while (this.map.size > this.maxItems || (this.map.size > 1 && this.totalBytes > this.maxBytes)) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      const oldEntry = this.map.get(oldest)!;
      this.totalBytes -= oldEntry.bytes;
      this.map.delete(oldest);
    }
  }

  clear(): void {
    this.map.clear();
    this.totalBytes = 0;
  }
}

const memThumbCache = new LruCache<{ url: string; meta?: Record<string, unknown> }>(MAX_MEM_THUMBS);
const memParseCache = new ByteLruCache<unknown>(MAX_MEM_PARSED, MAX_MEM_PARSED_BYTES);

// ============================================================================
// L2: INDEXEDDB PERSISTENT CACHE (WITH GRACEFUL FALLBACK)
// ============================================================================
let dbPromise: Promise<IDBDatabase | null> | null = null;

function openCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (!dbPromise) {
    dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_THUMBS)) {
            const st = db.createObjectStore(STORE_THUMBS, { keyPath: 'key' });
            st.createIndex('by_ts', 'ts');
          }
          if (!db.objectStoreNames.contains(STORE_PARSED)) {
            const st = db.createObjectStore(STORE_PARSED, { keyPath: 'key' });
            st.createIndex('by_ts', 'ts');
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }
  return dbPromise;
}

async function pruneStoreByLru(db: IDBDatabase, storeName: string, maxItems: number): Promise<void> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      const countReq = store.count();
      countReq.onsuccess = () => {
        const excess = countReq.result - maxItems;
        if (excess <= 0) {
          resolve();
          return;
        }
        const idx = store.index('by_ts');
        let deleted = 0;
        const curReq = idx.openCursor();
        curReq.onsuccess = () => {
          const cursor = curReq.result;
          if (!cursor || deleted >= excess) {
            resolve();
            return;
          }
          cursor.delete();
          deleted += 1;
          cursor.continue();
        };
        curReq.onerror = () => resolve();
      };
      countReq.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

// --- THUMBNAIL CACHE API ---
export async function getCachedThumbnail(
  key: string
): Promise<{ url: string; meta?: Record<string, unknown> } | null> {
  const mem = memThumbCache.get(key);
  if (mem) return mem;

  const db = await openCacheDb();
  if (!db) return null;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_THUMBS, 'readonly');
      const req = tx.objectStore(STORE_THUMBS).get(key);
      req.onsuccess = () => {
        const rec = req.result as CachedThumbRecord | undefined;
        if (!rec || !rec.blob) {
          resolve(null);
          return;
        }
        const url = URL.createObjectURL(rec.blob);
        const val = { url, meta: rec.meta };
        memThumbCache.set(key, val);
        resolve(val);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function putCachedThumbnail(
  key: string,
  blobOrDataUrl: Blob | string,
  meta?: Record<string, unknown>
): Promise<void> {
  let blob: Blob;
  if (typeof blobOrDataUrl === 'string') {
    try {
      const res = await fetch(blobOrDataUrl);
      blob = await res.blob();
    } catch {
      return;
    }
  } else {
    blob = blobOrDataUrl;
  }

  const url = typeof blobOrDataUrl === 'string' && blobOrDataUrl.startsWith('blob:')
    ? blobOrDataUrl
    : URL.createObjectURL(blob);
  memThumbCache.set(key, { url, meta });

  const db = await openCacheDb();
  if (!db) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_THUMBS, 'readwrite');
      tx.objectStore(STORE_THUMBS).put({
        key,
        blob,
        meta,
        ts: Date.now(),
      } as CachedThumbRecord);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });

  // Periodically prune old entries
  if (Math.random() < 0.12) {
    void pruneStoreByLru(db, STORE_THUMBS, MAX_IDB_THUMBS);
  }
}

// --- PARSED PREVIEW CACHE API ---
export async function getCachedParsedPayload<T>(key: string): Promise<T | null> {
  const mem = memParseCache.get(key);
  if (mem !== undefined) return mem as T;

  const db = await openCacheDb();
  if (!db) return null;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_PARSED, 'readonly');
      const req = tx.objectStore(STORE_PARSED).get(key);
      req.onsuccess = () => {
        const rec = req.result as CachedParseRecord | undefined;
        if (!rec || rec.payload === undefined) {
          resolve(null);
          return;
        }
        memParseCache.set(key, rec.payload, rec.byteEstimate || 0);
        resolve(rec.payload as T);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function putCachedParsedPayload(
  key: string,
  payload: unknown,
  byteEstimate = 0
): Promise<void> {
  memParseCache.set(key, payload, byteEstimate);

  // Skip persisting massive >14MB structured objects to IndexedDB to prevent main-thread clone spikes/OOM
  if (byteEstimate > MAX_IDB_PAYLOAD_BYTES) return;

  const db = await openCacheDb();
  if (!db) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_PARSED, 'readwrite');
      tx.objectStore(STORE_PARSED).put({
        key,
        payload,
        byteEstimate,
        ts: Date.now(),
      } as CachedParseRecord);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });

  if (Math.random() < 0.15) {
    void pruneStoreByLru(db, STORE_PARSED, MAX_IDB_PARSED);
  }
}

export async function clearPersistentCache(): Promise<void> {
  memThumbCache.clear();
  memParseCache.clear();
  const db = await openCacheDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction([STORE_THUMBS, STORE_PARSED], 'readwrite');
      tx.objectStore(STORE_THUMBS).clear();
      tx.objectStore(STORE_PARSED).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}
