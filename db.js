// IndexedDB persistence: galleries, sources, favorites, seen history, thumbnails, scan index.

import { dropObjectUrlsFor, elements, newId, state } from './state.js';
import { planThumbnailEvictions } from './shared.js';

export const THUMBNAIL_BYTES_LIMIT = 200 * 1024 * 1024;

export const THUMBNAIL_COUNT_LIMIT = 20000;

export const DB_NAME = 'shiguang-db';

export const DB_VERSION = 7;

/* -------------------------------------------------------------------------- */
/* state                                                                      */

export let thumbnailTrimRunning = false;

export let dbPromise = null;

export function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = (event) => {
        const db = request.result;
        if (!db.objectStoreNames.contains('sources')) db.createObjectStore('sources', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('galleries')) db.createObjectStore('galleries', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('index')) db.createObjectStore('index');
        if (!db.objectStoreNames.contains('fingerprints')) db.createObjectStore('fingerprints');
        if (!db.objectStoreNames.contains('favorites')) db.createObjectStore('favorites');
        if (!db.objectStoreNames.contains('seen')) db.createObjectStore('seen');
        const hasThumbnails = db.objectStoreNames.contains('thumbnails');
        const thumbnails = hasThumbnails ? request.transaction.objectStore('thumbnails') : db.createObjectStore('thumbnails');
        if (!thumbnails.indexNames.contains('usedAt')) thumbnails.createIndex('usedAt', 'usedAt');
        // v5 buckets thumbnails by pixel width; v4 entries would never be hit again.
        if (hasThumbnails && event.oldVersion < 5) thumbnails.clear();
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('IndexedDB upgrade blocked by another tab'));
    }).catch((error) => {
      dbPromise = null;
      throw error;
    });
  }
  return dbPromise;
}

export async function dbRun(storeName, mode, action) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    let request;
    try {
      request = action(tx.objectStore(storeName));
    } catch (error) {
      reject(error);
      return;
    }
    if (request) {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

export const dbGet = (store, key) => dbRun(store, 'readonly', (objectStore) => objectStore.get(key));

export const dbGetRange = (store, range) => dbRun(store, 'readonly', (objectStore) => objectStore.getAll(range));

export const dbPut = (store, value, key) =>
  key === undefined
    ? dbRun(store, 'readwrite', (objectStore) => objectStore.put(value))
    : dbRun(store, 'readwrite', (objectStore) => objectStore.put(value, key));

export const dbDelete = (store, key) => dbRun(store, 'readwrite', (objectStore) => objectStore.delete(key));

export const dbAll = (store) => dbRun(store, 'readonly', (objectStore) => objectStore.getAll());

export async function loadGalleries() {
  let galleries = await dbAll('galleries');
  if (!galleries.length) {
    galleries = [{ id: 'default', name: '默认图库', createdAt: Date.now() }];
    await dbPut('galleries', galleries[0]);
  }
  return galleries.sort((left, right) => (left.createdAt || 0) - (right.createdAt || 0));
}

export const saveGallery = (gallery) => dbPut('galleries', gallery);

export const removeGalleryRecord = (id) => dbDelete('galleries', id);

/**
 * Reads stored sources and migrates older records: the v1 `directories` store,
 * missing galleryId fields, and the schema before native folders existed.
 * Errors are surfaced instead of silently emptying the app.
 */
export async function loadSources() {
  let sources = await dbAll('sources');
  if (!sources.length) {
    const db = await openDb();
    if (db.objectStoreNames.contains('directories')) {
      const legacy = await dbAll('directories');
      if (legacy.length) {
        sources = legacy.map((item) => ({
          id: newId(),
          galleryId: 'default',
          kind: 'handle',
          name: item.name,
          handle: item.handle,
          enabled: true,
        }));
        await Promise.all(sources.map((source) => dbPut('sources', source)));
      }
    }
  }

  // Older builds stored only a handle; native builds store an absolute path.
  const outdated = sources.filter((source) => !source.galleryId || !source.kind);
  if (outdated.length) {
    sources = sources.map((source) => {
      if (source.galleryId && source.kind) return source;
      return {
        ...source,
        galleryId: source.galleryId || 'default',
        kind: source.kind || (source.path ? 'path' : 'handle'),
      };
    });
    await Promise.all(
      outdated.map((source) => dbPut('sources', sources.find((entry) => entry.id === source.id))),
    );
  }

  return sources;
}

export async function sourcesFor(galleryId) {
  const sources = await loadSources();
  return sources.filter((source) => source.galleryId === galleryId);
}

export const saveSource = (source) => dbPut('sources', source);

export const removeSource = (id) => dbDelete('sources', id);

/** Favorites are stored per gallery so each gallery has its own set. */
export const favoriteRecordKey = (galleryId, imageKey) => `${galleryId}\u0000${imageKey}`;

export async function loadFavoritesFor(galleryId) {
  state.favorites = new Set();
  state.favoriteOrder = new Map();
  try {
    const range = IDBKeyRange.bound(`${galleryId}\u0000`, `${galleryId}\u0000\uffff`);
    const records = await dbGetRange('favorites', range);
    for (const record of records || []) {
      if (!record?.imageKey) continue;
      state.favorites.add(record.imageKey);
      state.favoriteOrder.set(record.imageKey, record.addedAt || 0);
    }
  } catch {
    /* favorites are best effort */
  }
}

export async function persistFavorite(image, added) {
  const recordKey = favoriteRecordKey(state.activeGallery, image.key);
  if (added) {
    await dbPut(
      'favorites',
      { galleryId: state.activeGallery, imageKey: image.key, addedAt: state.favoriteOrder.get(image.key) || Date.now() },
      recordKey,
    ).catch(() => {});
  } else {
    await dbDelete('favorites', recordKey).catch(() => {});
  }
}

/** Moves favorites written by older builds (a single global localStorage set). */
export async function migrateLocalFavorites() {
  let legacy = [];
  try {
    legacy = JSON.parse(localStorage.getItem('favorites') || '[]');
  } catch {
    legacy = [];
  }
  if (!legacy.length) return;
  localStorage.removeItem('favorites');
  if (state.favorites.size) return;
  const base = Date.now();
  for (const [index, imageKey] of legacy.entries()) {
    await dbPut(
      'favorites',
      { galleryId: state.activeGallery, imageKey, addedAt: base + index },
      favoriteRecordKey(state.activeGallery, imageKey),
    ).catch(() => {});
  }
  await loadFavoritesFor(state.activeGallery);
}

/** Drops favorites that point at folders which no longer exist (any gallery). */
export async function pruneFavorites(directoryIds) {
  if (!directoryIds.length) return;
  const prefixes = directoryIds.map((id) => `${id}:`);
  const matches = (imageKey) => prefixes.some((prefix) => imageKey.startsWith(prefix));
  for (const key of [...state.favorites]) {
    if (matches(key)) {
      state.favorites.delete(key);
      state.favoriteOrder.delete(key);
    }
  }
  try {
    const keys = await dbRun('favorites', 'readonly', (store) => store.getAllKeys());
    const doomed = (keys || []).filter((key) => {
      const separator = key.indexOf('\u0000');
      return separator >= 0 && matches(key.slice(separator + 1));
    });
    if (!doomed.length) return;
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction('favorites', 'readwrite');
      const store = tx.objectStore('favorites');
      doomed.forEach((key) => store.delete(key));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    /* best effort */
  }
}

export const pendingSeen = new Set();

export let seenFlushTimer = null;

export function markSeen(image) {
  if (!image || state.seen.has(image.key)) return;
  state.seen.add(image.key);
  pendingSeen.add(image.key);
  if (elements.resetSeenButton) elements.resetSeenButton.hidden = false;
  clearTimeout(seenFlushTimer);
  seenFlushTimer = setTimeout(flushSeen, 400);
}

export async function flushSeen() {
  if (!pendingSeen.size) return;
  const keys = [...pendingSeen];
  pendingSeen.clear();
  try {
    const db = await openDb();
    const tx = db.transaction('seen', 'readwrite');
    const store = tx.objectStore('seen');
    for (const key of keys) store.put({ at: Date.now() }, key);
  } catch {
    /* seen history is best effort */
  }
}

export async function loadSeen() {
  try {
    const keys = await dbRun('seen', 'readonly', (store) => store.getAllKeys());
    state.seen = new Set(keys || []);
  } catch {
    state.seen = new Set();
  }
}

/** Clears the stored "already seen" history; the caller re-renders. */
export async function clearSeen() {
  state.seen.clear();
  pendingSeen.clear();
  await dbRun('seen', 'readwrite', (store) => store.clear()).catch(() => {});
}

/** In-memory estimate of the thumbnail cache, refreshed by every trim pass. */
export const thumbnailStats = { bytes: 0, count: 0 };

export function getThumbnail(thumbKey) {
  return dbGet('thumbnails', thumbKey).catch(() => null);
}

export async function putThumbnail(thumbKey, thumbnail, width) {
  try {
    const bytes = thumbnail.blob.size;
    await dbPut(
      'thumbnails',
      { blob: thumbnail.blob, width: thumbnail.width, height: thumbnail.height, tier: width, bytes, usedAt: Date.now() },
      thumbKey,
    );
    thumbnailStats.bytes += bytes;
    thumbnailStats.count += 1;
    if (thumbnailStats.bytes > THUMBNAIL_BYTES_LIMIT || thumbnailStats.count > THUMBNAIL_COUNT_LIMIT) {
      trimThumbnailCache();
    }
  } catch {
    /* cache writes are best effort */
  }
}

/**
 * Evicts least-recently-used thumbnails until the cache fits both a byte and a
 * record budget. A byte budget keeps the cache useful for mixed galleries
 * (a few hundred 720px photos already cost tens of megabytes).
 */
export async function trimThumbnailCache() {
  if (thumbnailTrimRunning) return;
  thumbnailTrimRunning = true;
  try {
    const db = await openDb();
    const records = await new Promise((resolve, reject) => {
      const tx = db.transaction('thumbnails', 'readonly');
      const found = [];
      const request = tx.objectStore('thumbnails').index('usedAt').openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        found.push({ key: cursor.primaryKey, bytes: cursor.value?.bytes ?? cursor.value?.blob?.size ?? 0 });
        cursor.continue();
      };
      tx.oncomplete = () => resolve(found);
      tx.onerror = () => reject(tx.error);
    });

    let bytes = 0;
    for (const record of records) bytes += record.bytes;
    const { doomed, bytes: keptBytes, count: keptCount } = planThumbnailEvictions(records, {
      bytesLimit: THUMBNAIL_BYTES_LIMIT,
      countLimit: THUMBNAIL_COUNT_LIMIT,
    });

    if (doomed.length) {
      await new Promise((resolve, reject) => {
        const tx = db.transaction('thumbnails', 'readwrite');
        const store = tx.objectStore('thumbnails');
        doomed.forEach((key) => store.delete(key));
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    }

    thumbnailStats.bytes = keptBytes;
    thumbnailStats.count = keptCount;
  } catch {
    /* trimming is best effort */
  } finally {
    thumbnailTrimRunning = false;
  }
}

// The index is sharded so a 20k image folder never becomes one multi-megabyte
// IndexedDB value that has to be cloned in a single hit on startup.
export const INDEX_VERSION = 3;

export const INDEX_CHUNK_SIZE = 1000;

export const indexChunkKey = (directoryId, chunk) => `${directoryId}#${String(chunk).padStart(4, '0')}`;

export const indexMetaKey = (directoryId) => `${directoryId}#meta`;

export const indexRange = (directoryId) => IDBKeyRange.bound(`${directoryId}#0000`, `${directoryId}#9999`);

export async function readCachedIndex(directoryId) {
  try {
    const [meta, chunkRecords] = await Promise.all([
      dbGet('index', indexMetaKey(directoryId)),
      dbGetRange('index', indexRange(directoryId)),
    ]);
    if (!meta || meta.version !== INDEX_VERSION || !Array.isArray(chunkRecords) || !chunkRecords.length) {
      // Drop a v1 monolithic record left behind by older builds.
      dbDelete('index', directoryId).catch(() => {});
      return null;
    }
    const entries = chunkRecords.flatMap((record) => record?.entries || []);
    // A chunk lost to an interrupted write must never show a partial gallery.
    if (typeof meta.total === 'number' && entries.length !== meta.total) return null;
    return { entries, scannedAt: meta.scannedAt || 0 };
  } catch {
    return null;
  }
}

export async function writeCachedIndex(directory, entries) {
  const records = entries.map(({ name, relativePath, size, lastModified, kind }) => ({
    name,
    relativePath,
    size,
    lastModified,
    kind: kind || 'image',
  }));
  const chunks = [];
  for (let start = 0; start < records.length; start += INDEX_CHUNK_SIZE) {
    chunks.push(records.slice(start, start + INDEX_CHUNK_SIZE));
  }
  const scannedAt = Date.now();

  try {
    const db = await openDb();
    // Read the previous chunk keys first: deleting them from a live cursor
    // while writing would also remove the chunks written below, because the
    // cursor keeps iterating keys that were just added.
    const previousKeys = await new Promise((resolve, reject) => {
      const tx = db.transaction('index', 'readonly');
      const request = tx.objectStore('index').getAllKeys(indexRange(directory.id));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });

    await new Promise((resolve, reject) => {
      const tx = db.transaction('index', 'readwrite');
      const store = tx.objectStore('index');
      previousKeys.forEach((key) => store.delete(key));
      chunks.forEach((chunk, index) => {
        store.put({ scannedAt, directoryId: directory.id, version: INDEX_VERSION, entries: chunk }, indexChunkKey(directory.id, index));
      });
      store.put(
        { scannedAt, directoryId: directory.id, version: INDEX_VERSION, chunkCount: chunks.length, total: records.length },
        indexMetaKey(directory.id),
      );
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    /* the index is a cache: a failed write only costs a rescan next time */
  }
}

export async function removeCachedIndex(directoryId) {
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['index', 'thumbnails'], 'readwrite');
      const index = tx.objectStore('index');
      index.delete(indexRange(directoryId));
      index.delete(indexMetaKey(directoryId));
      index.delete(directoryId);
      // Thumbnail keys are `${directoryId}:<path>:<size>:<mtime>@<tier>` and a
      // directory id never contains ":", so a prefix range is exact.
      tx.objectStore('thumbnails').delete(IDBKeyRange.bound(`${directoryId}:`, `${directoryId};`));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    /* best effort */
  }
  dropObjectUrlsFor(directoryId);
  // The byte estimate is now too high; the next trim pass recomputes it.
}

/* -------------------------------------------------------------------------- */
/* object URLs (LRU, bounded)                                                 */
