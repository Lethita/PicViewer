import {
  cacheKeyFor,
  clamp,
  columnCountFor,
  dhashFromGrid,
  filterImages,
  formatBytes,
  formatDuration,
  groupExactDuplicates,
  groupSimilarImages,
  hammingDistanceHex,
  isFlatGrid,
  planThumbnailEvictions,
  sameImageSet,
  shortestColumn,
  shuffle,
  sizeCollisions,
  sortImages,
  thumbKeyFor,
  thumbnailWidthFor,
} from './shared.js';
import { scanHandle } from './scan-core.js';
import { messages } from './i18n.js';
import * as native from './native.js';

const BATCH_SIZE = 20;
const THUMBNAIL_CONCURRENCY = 3;
const THUMBNAIL_BYTES_LIMIT = 200 * 1024 * 1024;
const THUMBNAIL_COUNT_LIMIT = 20000;
const OBJECT_URL_LIMIT = 600;
const DEFAULT_CARD_HEIGHT = 160;
const INDEX_STALE_AFTER = 6 * 60 * 60 * 1000;
const DB_NAME = 'shiguang-db';
const DB_VERSION = 7;

/* -------------------------------------------------------------------------- */
/* i18n                                                                       */
/* -------------------------------------------------------------------------- */

/* -------------------------------------------------------------------------- */
/* state                                                                      */
/* -------------------------------------------------------------------------- */

const state = {
  locale: localStorage.getItem('locale') || 'zh',
  galleries: [],
  activeGallery: localStorage.getItem('activeGallery') || 'default',
  directories: [],
  images: [],
  shuffled: [],
  visible: 0,
  activeIndex: 0,
  loading: false,
  renderPending: false,
  renderVersion: 0,
  previewQueue: [],
  previewWorkers: 0,
  pendingScroll: null,
  lightboxUrl: null,
  zoom: 1,
  panX: 0,
  panY: 0,
  favorites: new Set(),
  favoriteOrder: new Map(),
  seen: new Set(),
  hidden: new Set(JSON.parse(localStorage.getItem('hiddenKeys') || '[]')),
  view: { query: '', kind: 'all', directoryId: 'all', favoritesOnly: false, unseenOnly: false, sort: 'random' },
  slideshow: false,
};

/** directoryId -> images[] (in-memory scan cache, avoids rescanning on gallery switch) */
const imageCache = new Map();
/** directoryId -> source record */
const directoryMap = new Map();
const workerJobs = new Map();
let workerSeq = 0;
let lightboxToken = 0;
let thumbnailTrimRunning = false;
let pendingDeleteGallery = null;
let loadToken = 0;
let lastFocusedCard = null;

const t = (key) => messages[state.locale][key];
const scrollKey = (galleryId) => `galleryScroll:${galleryId}`;

function newId() {
  return crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/* -------------------------------------------------------------------------- */
/* DOM                                                                        */
/* -------------------------------------------------------------------------- */

const $ = (selector) => document.querySelector(selector);

const elements = {
  addButton: $('#addButton'),
  dialogAddButton: $('#dialogAddButton'),
  galleryAddButton: $('#galleryAddButton'),
  manageButton: $('#manageButton'),
  refreshButton: $('#refreshButton'),
  languageButton: $('#languageButton'),
  galleryMenuButton: $('#galleryMenuButton'),
  galleryMenu: $('#galleryMenu'),
  galleryOptions: $('#galleryOptions'),
  newGalleryButton: $('#newGalleryButton'),
  currentGalleryName: $('#currentGalleryName'),
  imageCount: $('#imageCount'),
  favoriteFilter: $('#favoriteFilter'),
  shuffleButton: $('#shuffleButton'),
  galleryEmpty: $('#galleryEmpty'),
  galleryEmptyText: $('#galleryEmptyText'),
  gallery: $('#gallery'),
  loading: $('#loading'),
  directoryDialog: $('#directoryDialog'),
  directoryList: $('#directoryList'),
  lightbox: $('#lightbox'),
  lightboxImage: $('#lightboxImage'),
  lightboxVideo: $('#lightboxVideo'),
  lightboxCaption: $('#lightboxCaption'),
  previousImage: $('#previousImage'),
  nextImage: $('#nextImage'),
  zoomIn: $('#zoomIn'),
  zoomOut: $('#zoomOut'),
  fullscreenImage: $('#fullscreenImage'),
  favoriteImage: $('#favoriteImage'),
  toast: $('#toast'),
  galleryDialog: $('#galleryDialog'),
  duplicatesButton: $('#duplicatesButton'),
  duplicatesDialog: $('#duplicatesDialog'),
  duplicatesStatus: $('#duplicatesStatus'),
  duplicatesList: $('#duplicatesList'),
  duplicatesScanButton: $('#duplicatesScanButton'),
  duplicatesCancelButton: $('#duplicatesCancelButton'),
  duplicatesRestoreButton: $('#duplicatesRestoreButton'),
  duplicatesCompareButton: $('#duplicatesCompareButton'),
  duplicatesHideSelectedButton: $('#duplicatesHideSelectedButton'),
  duplicatesTrashButton: $('#duplicatesTrashButton'),
  compareDialog: $('#compareDialog'),
  compareVerdict: $('#compareVerdict'),
  compareBody: $('#compareBody'),
  confirmDialog: $('#confirmDialog'),
  confirmText: $('#confirmText'),
  confirmOk: $('#confirmOk'),
  confirmCancel: $('#confirmCancel'),
  galleryForm: $('#galleryForm'),
  galleryNameInput: $('#galleryNameInput'),
  searchInput: $('#searchInput'),
  kindFilter: $('#kindFilter'),
  directoryFilter: $('#directoryFilter'),
  sortSelect: $('#sortSelect'),
  unseenFilter: $('#unseenFilter'),
  resetSeenButton: $('#resetSeenButton'),
  shortcutsButton: $('#shortcutsButton'),
  shortcutsDialog: $('#shortcutsDialog'),
  slideshowButton: $('#slideshowButton'),
};

const supportsBitmap = typeof createImageBitmap === 'function';
const thumbnailWorker = (() => {
  if (!('Worker' in window) || !('OffscreenCanvas' in window)) return null;
  try {
    return new Worker('./thumbnail-worker.js');
  } catch {
    return null;
  }
})();

if (thumbnailWorker) {
  thumbnailWorker.onmessage = ({ data }) => {
    const job = workerJobs.get(data.id);
    if (!job) return;
    workerJobs.delete(data.id);
    if (data.error) job.reject(new Error(data.error));
    else job.resolve(data);
  };
}

/* -------------------------------------------------------------------------- */
/* IndexedDB                                                                  */
/* -------------------------------------------------------------------------- */

let dbPromise = null;

function openDb() {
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

async function dbRun(storeName, mode, action) {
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

const dbGet = (store, key) => dbRun(store, 'readonly', (objectStore) => objectStore.get(key));
const dbGetRange = (store, range) => dbRun(store, 'readonly', (objectStore) => objectStore.getAll(range));
const dbPut = (store, value, key) =>
  key === undefined
    ? dbRun(store, 'readwrite', (objectStore) => objectStore.put(value))
    : dbRun(store, 'readwrite', (objectStore) => objectStore.put(value, key));
const dbDelete = (store, key) => dbRun(store, 'readwrite', (objectStore) => objectStore.delete(key));
const dbAll = (store) => dbRun(store, 'readonly', (objectStore) => objectStore.getAll());

async function loadGalleries() {
  let galleries = await dbAll('galleries');
  if (!galleries.length) {
    galleries = [{ id: 'default', name: '默认图库', createdAt: Date.now() }];
    await dbPut('galleries', galleries[0]);
  }
  return galleries.sort((left, right) => (left.createdAt || 0) - (right.createdAt || 0));
}

const saveGallery = (gallery) => dbPut('galleries', gallery);
const removeGalleryRecord = (id) => dbDelete('galleries', id);

/**
 * Reads stored sources and migrates older records: the v1 `directories` store,
 * missing galleryId fields, and the schema before native folders existed.
 * Errors are surfaced instead of silently emptying the app.
 */
async function loadSources() {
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

async function sourcesFor(galleryId) {
  const sources = await loadSources();
  return sources.filter((source) => source.galleryId === galleryId);
}

const saveSource = (source) => dbPut('sources', source);
const removeSource = (id) => dbDelete('sources', id);

/** Favorites are stored per gallery so each gallery has its own set. */
const favoriteRecordKey = (galleryId, imageKey) => `${galleryId}\u0000${imageKey}`;

async function loadFavoritesFor(galleryId) {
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

async function persistFavorite(image, added) {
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
async function migrateLocalFavorites() {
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
async function pruneFavorites(directoryIds) {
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

/* ---- seen (already-viewed) tracking -------------------------------------- */

const pendingSeen = new Set();
let seenFlushTimer = null;

function markSeen(image) {
  if (!image || state.seen.has(image.key)) return;
  state.seen.add(image.key);
  pendingSeen.add(image.key);
  if (elements.resetSeenButton) elements.resetSeenButton.hidden = false;
  clearTimeout(seenFlushTimer);
  seenFlushTimer = setTimeout(flushSeen, 400);
}

async function flushSeen() {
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

async function loadSeen() {
  try {
    const keys = await dbRun('seen', 'readonly', (store) => store.getAllKeys());
    state.seen = new Set(keys || []);
  } catch {
    state.seen = new Set();
  }
}

async function resetSeen() {
  state.seen.clear();
  pendingSeen.clear();
  await dbRun('seen', 'readwrite', (store) => store.clear()).catch(() => {});
  if (elements.resetSeenButton) elements.resetSeenButton.hidden = true;
  applyView();
  toast(t('seenReset'));
}

/* ---- thumbnails ---------------------------------------------------------- */

/** In-memory estimate of the thumbnail cache, refreshed by every trim pass. */
const thumbnailStats = { bytes: 0, count: 0 };

function getThumbnail(thumbKey) {
  return dbGet('thumbnails', thumbKey).catch(() => null);
}

async function putThumbnail(thumbKey, thumbnail, width) {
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
async function trimThumbnailCache() {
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

/* ---- scan index ---------------------------------------------------------- */

// The index is sharded so a 20k image folder never becomes one multi-megabyte
// IndexedDB value that has to be cloned in a single hit on startup.
const INDEX_VERSION = 3;
const INDEX_CHUNK_SIZE = 1000;

const indexChunkKey = (directoryId, chunk) => `${directoryId}#${String(chunk).padStart(4, '0')}`;
const indexMetaKey = (directoryId) => `${directoryId}#meta`;
const indexRange = (directoryId) => IDBKeyRange.bound(`${directoryId}#0000`, `${directoryId}#9999`);

async function readCachedIndex(directory) {
  try {
    const [meta, chunkRecords] = await Promise.all([
      dbGet('index', indexMetaKey(directory.id)),
      dbGetRange('index', indexRange(directory.id)),
    ]);
    if (!meta || meta.version !== INDEX_VERSION || !Array.isArray(chunkRecords) || !chunkRecords.length) {
      // Drop a v1 monolithic record left behind by older builds.
      dbDelete('index', directory.id).catch(() => {});
      return null;
    }
    const entries = chunkRecords.flatMap((record) => record?.entries || []);
    // A chunk lost to an interrupted write must never show a partial gallery.
    if (typeof meta.total === 'number' && entries.length !== meta.total) return null;
    directory.scannedAt = meta.scannedAt || 0;
    return buildImages(directory, entries);
  } catch {
    return null;
  }
}

async function writeCachedIndex(directory, entries) {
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

async function removeCachedIndex(directoryId) {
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
/* -------------------------------------------------------------------------- */

const objectUrls = new Map();

function objectUrlFor(cacheKey) {
  const url = objectUrls.get(cacheKey);
  if (!url) return null;
  objectUrls.delete(cacheKey);
  objectUrls.set(cacheKey, url);
  return url;
}

function rememberObjectUrl(cacheKey, url) {
  const existing = objectUrls.get(cacheKey);
  if (existing) {
    URL.revokeObjectURL(url);
    return existing;
  }
  objectUrls.set(cacheKey, url);
  while (objectUrls.size > OBJECT_URL_LIMIT) {
    const [oldestKey, oldestUrl] = objectUrls.entries().next().value;
    objectUrls.delete(oldestKey);
    URL.revokeObjectURL(oldestUrl);
  }
  return url;
}

function revokeObjectUrls() {
  objectUrls.forEach((url) => URL.revokeObjectURL(url));
  objectUrls.clear();
}

/** Revokes the decoded thumbnails belonging to one directory. */
function dropObjectUrlsFor(directoryId) {
  const prefix = `${directoryId}:`;
  for (const [key, url] of [...objectUrls]) {
    if (!key.startsWith(prefix)) continue;
    objectUrls.delete(key);
    URL.revokeObjectURL(url);
  }
}

/* -------------------------------------------------------------------------- */
/* files & thumbnails                                                         */
/* -------------------------------------------------------------------------- */

/** Caches resolved subdirectory handles for worker scans (no handles there). */
const subdirectoryHandles = new Map();

async function resolveFileHandle(directoryId, rootHandle, relativePath) {
  const parts = relativePath.split('/').filter(Boolean);
  const fileName = parts.pop();
  let directory = rootHandle;
  let prefix = '';
  for (const part of parts) {
    prefix += `${part}/`;
    const cacheKey = `${directoryId}:${prefix}`;
    const cached = subdirectoryHandles.get(cacheKey);
    if (cached) {
      directory = cached;
      continue;
    }
    directory = await directory.getDirectoryHandle(part);
    subdirectoryHandles.set(cacheKey, directory);
  }
  return directory.getFileHandle(fileName);
}

async function fileFor(image) {
  if (image.file) return image.file;
  if (!image.handle) {
    const directory = directoryMap.get(image.directoryId);
    if (!directory?.handle) throw new Error('missing directory handle');
    image.handle = await resolveFileHandle(image.directoryId, directory.handle, image.relativePath);
  }
  const file = await image.handle.getFile();
  image.file = file;
  if (image.size && (file.size !== image.size || file.lastModified !== image.lastModified)) {
    image.size = file.size;
    image.lastModified = file.lastModified;
    image.cacheKey = cacheKeyFor(image);
  }
  return file;
}

function workerThumbnail(file, width) {
  return new Promise((resolve, reject) => {
    const id = ++workerSeq;
    workerJobs.set(id, { resolve, reject });
    thumbnailWorker.postMessage({ id, file, width });
  });
}

async function makeThumbnail(file, width) {
  if (thumbnailWorker) {
    const result = await workerThumbnail(file, width);
    return { blob: result.blob, width: result.width, height: result.height };
  }
  if (!supportsBitmap) return null;
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  const widthScale = Math.min(1, width / bitmap.width);
  const outputWidth = Math.max(1, Math.round(bitmap.width * widthScale));
  const outputHeight = Math.max(1, Math.round(bitmap.height * widthScale));
  const natural = { width: bitmap.width, height: bitmap.height };
  const canvas = document.createElement('canvas');
  canvas.width = outputWidth;
  canvas.height = outputHeight;
  const context = canvas.getContext('2d');
  context.imageSmoothingQuality = 'high';
  context.drawImage(bitmap, 0, 0, outputWidth, outputHeight);
  bitmap.close();
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/webp', 0.82));
  canvas.width = 1;
  canvas.height = 1;
  return blob ? { blob, ...natural } : null;
}

/* -------------------------------------------------------------------------- */
/* scanning                                                                   */
/* -------------------------------------------------------------------------- */

let scanWorker = null;
let scanWorkerBroken = false;
let scanSeq = 0;
const scanJobs = new Map();

function scanWorkerInstance() {
  if (scanWorkerBroken || !('Worker' in window)) return null;
  if (scanWorker) return scanWorker;
  try {
    scanWorker = new Worker('./scan-worker.js', { type: 'module' });
  } catch {
    scanWorkerBroken = true;
    return null;
  }

  scanWorker.onmessage = ({ data }) => {
    const job = scanJobs.get(data.id);
    if (!job) return;
    if (data.type === 'progress') {
      job.onProgress?.(data.found);
      return;
    }
    scanJobs.delete(data.id);
    if (data.type === 'error') job.reject(new Error(data.message));
    else job.resolve(data.entries);
  };

  scanWorker.onerror = () => {
    // Module workers are not guaranteed on every webview / custom protocol.
    scanWorkerBroken = true;
    subdirectoryHandles.clear();
    try {
      scanWorker?.terminate();
    } catch {
      /* already gone */
    }
    scanWorker = null;
    const jobs = [...scanJobs.values()];
    scanJobs.clear();
    jobs.forEach((job) => job.reject(new Error('scan worker failed')));
  };

  return scanWorker;
}

function workerScan(handle, onProgress) {
  return new Promise((resolve, reject) => {
    const id = ++scanSeq;
    scanJobs.set(id, { resolve, reject, onProgress });
    try {
      scanWorker.postMessage({ id, handle });
    } catch (error) {
      scanJobs.delete(id);
      reject(error);
    }
  });
}

/**
 * Scans in a worker when possible (the UI stays responsive on huge folders) and
 * falls back to the same traversal on the main thread.
 */
async function scanDirectory(directory, onProgress) {
  if (directory.kind === 'path') {
    const result = await native.scanFolder(directory.path);
    onProgress?.(result.entries.length);
    return result.entries;
  }
  const worker = scanWorkerInstance();
  if (worker) {
    try {
      return await workerScan(directory.handle, onProgress);
    } catch {
      /* fall through to the in-thread scanner */
    }
  }
  return scanHandle(directory.handle, { onProgress });
}
function buildImages(directory, entries) {
  return entries.map((entry) => {
    const image = {
      key: `${directory.id}:${entry.relativePath}`,
      name: entry.name,
      kind: entry.kind || 'image',
      relativePath: entry.relativePath,
      path: `${directory.name}/${entry.relativePath}`,
      size: entry.size || 0,
      lastModified: entry.lastModified || 0,
      directoryId: directory.id,
      absolutePath: entry.absolutePath,
      handle: entry.handle,
      file: entry.file,
    };
    image.cacheKey = cacheKeyFor(image);
    return image;
  });
}

const collectImages = (directories) =>
  directories.flatMap((directory) => imageCache.get(directory.id) || []).filter((image) => !state.hidden.has(image.key));

async function permissionFor(directory) {
  // Native (path) folders need no per-launch permission.
  if (directory.kind === 'path') return true;
  if (!directory.handle) return false;
  if (typeof directory.handle.queryPermission !== 'function') return true;
  try {
    return (await directory.handle.queryPermission({ mode: 'read' })) === 'granted';
  } catch {
    return false;
  }
}

async function requestPermissionFor(directory) {
  if (await permissionFor(directory)) return true;
  if (typeof directory.handle?.requestPermission !== 'function') return false;
  try {
    return (await directory.handle.requestPermission({ mode: 'read' })) === 'granted';
  } catch {
    return false;
  }
}

/* -------------------------------------------------------------------------- */
/* native folder watching                                                     */
/* -------------------------------------------------------------------------- */

/** folder path -> OS watcher is active */
const watchedPaths = new Set();
const pendingRescans = new Map();
let nativeSubscriptions = [];

/** Keeps the set of watched folders in sync with the active gallery. */
async function syncWatchers() {
  if (!native.available()) return;
  const wanted = new Set(
    state.directories
      .filter((directory) => directory.kind === 'path' && directory.enabled !== false)
      .map((directory) => directory.path),
  );

  for (const path of [...watchedPaths]) {
    if (wanted.has(path)) continue;
    watchedPaths.delete(path);
    await native.unwatchFolder(path).catch(() => {});
  }
  for (const path of wanted) {
    if (watchedPaths.has(path)) continue;
    watchedPaths.add(path);
    await native.watchFolder(path).catch(() => watchedPaths.delete(path));
  }
}

/** Rescans one native folder after the OS reported a change. */
async function rescanFolder(path) {
  const directory = state.directories.find((entry) => entry.kind === 'path' && entry.path === path);
  if (!directory || directory.enabled === false) return;
  const scroll = window.scrollY;
  try {
    const entries = await scanDirectory(directory);
    imageCache.set(directory.id, buildImages(directory, entries));
    directory.count = imageCache.get(directory.id).length;
    directory.scannedAt = Date.now();
    writeCachedIndex(directory, entries);
  } catch {
    // The folder may be gone or locked; keep the current gallery.
    return;
  }
  const next = collectImages(state.directories.filter((entry) => entry.enabled !== false));
  if (!sameImageSet(next, state.images)) {
    setImages(next);
    restoreScroll(scroll);
  }
  renderShell();
  renderDirectories();
}

function scheduleRescan(path) {
  clearTimeout(pendingRescans.get(path));
  pendingRescans.set(
    path,
    setTimeout(() => {
      pendingRescans.delete(path);
      rescanFolder(path);
    }, 400),
  );
}

/* -------------------------------------------------------------------------- */
/* gallery loading                                                            */
/* -------------------------------------------------------------------------- */

function setImages(images) {
  state.images = images;
  applyView();
}

/** Applies the toolbar filters and sort order, then re-renders the masonry. */
function applyView() {
  const filtered = filterImages(state.images, state.view, { favorites: state.favorites, seen: state.seen });
  state.shuffled = sortImages(filtered, state.view.sort, {
    locale: state.locale === 'zh' ? 'zh-CN' : 'en',
    favoritesOrder: state.favoriteOrder,
  });
  state.visible = 0;
  state.renderVersion += 1;
  state.renderPending = false;
  state.previewQueue.length = 0;
  elements.gallery.replaceChildren();
  elements.loading.hidden = state.shuffled.length === 0;
  syncViewControls();
  renderShell();
  renderMore();
}

function showLoading(visible) {
  elements.loading.hidden = !visible;
}

/**
 * Renders the gallery in two phases: cached index first (instant), then a
 * scan for folders that are new, stale or explicitly refreshed.
 */
async function loadGallery({ rescan = false } = {}) {
  const token = (loadToken += 1);
  const activeDirectories = state.directories.filter((directory) => directory.enabled !== false);
  state.loading = true;
  showLoading(activeDirectories.length > 0);
  renderShell();

  const cachedImages = [];
  const toScan = [];

  for (const directory of activeDirectories) {
    const permitted = await permissionFor(directory);
    directory.permitted = permitted;
    if (!permitted) {
      directory.count = null;
      continue;
    }
    // The asset protocol scope lives in memory, so folders stored in a previous
    // session must be allowed again or originals/thumbnails 403 after a restart.
    if (directory.kind === 'path') native.allowFolder(directory.path).catch(() => {});
    const cached = rescan ? null : imageCache.get(directory.id) || (await readCachedIndex(directory));
    if (cached) {
      imageCache.set(directory.id, cached);
      directory.count = cached.length;
      cachedImages.push(...cached);
    }
    const stale = Date.now() - (directory.scannedAt || 0) > INDEX_STALE_AFTER;
    if (!cached || rescan || stale) toScan.push(directory);
  }

  if (!sameImageSet(cachedImages, state.images)) setImages(cachedImages);
  renderShell();
  renderDirectories();

  if (toScan.length) {
    showLoading(true);
    for (const directory of toScan) {
      let entries;
      try {
        entries = await scanDirectory(directory, (found) => {
          if (token === loadToken) elements.imageCount.textContent = t('indexing')(found);
        });
      } catch {
        // A deleted folder, an unmounted drive or a locked directory must only
        // affect that folder, never the whole gallery.
        directory.unavailable = true;
        directory.count = null;
        continue;
      }
      if (token !== loadToken) return;
      directory.unavailable = false;
      imageCache.set(directory.id, buildImages(directory, entries));
      directory.count = imageCache.get(directory.id).length;
      directory.scannedAt = Date.now();
      writeCachedIndex(directory, entries);
    }
    if (token !== loadToken) return;
    const next = collectImages(activeDirectories);
    if (!sameImageSet(next, state.images)) setImages(next);
  }

  state.loading = false;
  elements.loading.hidden = state.visible >= state.shuffled.length;
  renderShell();
  renderDirectories();
  renderMore();
  syncWatchers();
}

async function switchGallery(id) {
  if (id === state.activeGallery && state.images.length) {
    renderGalleryPicker();
    return;
  }
  sessionStorage.setItem(scrollKey(state.activeGallery), String(window.scrollY));
  state.activeGallery = id;
  localStorage.setItem('activeGallery', id);
  state.view.query = '';
  state.view.directoryId = 'all';
  state.view.favoritesOnly = false;
  state.directories = await sourcesFor(id);
  await loadFavoritesFor(id);
  state.directories.forEach((directory) => directoryMap.set(directory.id, directory));
  subdirectoryHandles.clear();
  setImages([]);
  renderGalleryPicker();
  renderDirectories();
  await loadGallery();
  restoreScroll(Number(sessionStorage.getItem(scrollKey(id)) || 0));
}

/* -------------------------------------------------------------------------- */
/* shell, directories, gallery menu                                           */
/* -------------------------------------------------------------------------- */

function toast(message) {
  elements.toast.textContent = message;
  elements.toast.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => elements.toast.classList.remove('show'), 2400);
}

/** Rebuilds the folder filter so it only lists the active gallery's folders. */
function updateDirectoryFilterOptions() {
  if (!elements.directoryFilter) return;
  const select = elements.directoryFilter;
  const current = state.view.directoryId;
  select.replaceChildren();
  const all = document.createElement('option');
  all.value = 'all';
  all.textContent = t('directoryAll');
  select.appendChild(all);
  for (const directory of state.directories) {
    const option = document.createElement('option');
    option.value = directory.id;
    option.textContent = directory.name;
    select.appendChild(option);
  }
  if (current !== 'all' && !state.directories.some((directory) => directory.id === current)) {
    state.view.directoryId = 'all';
  }
  select.value = state.view.directoryId;
}

/** Mirrors the view state onto the toolbar controls. */
function syncViewControls() {
  if (!elements.searchInput) return;
  elements.searchInput.value = state.view.query;
  elements.kindFilter.value = state.view.kind;
  elements.sortSelect.value = state.view.sort;
  updateDirectoryFilterOptions();
  elements.unseenFilter.classList.toggle('active', state.view.unseenOnly);
  elements.unseenFilter.setAttribute('aria-pressed', String(state.view.unseenOnly));
  elements.favoriteFilter.classList.toggle('active', state.view.favoritesOnly);
  elements.resetSeenButton.hidden = state.seen.size === 0;
}

function renderShell() {
  const hasDirectories = state.directories.length > 0;
  const enabled = state.directories.filter((directory) => directory.enabled !== false);
  const enabledDirectories = enabled.length;
  const hasImages = state.images.length > 0;
  const visible = state.shuffled;
  const needsPermission = enabled.some((directory) => directory.permitted === false);
  const unavailable = enabled.some((directory) => directory.unavailable);
  elements.galleryEmpty.hidden = state.loading || visible.length > 0;
  const filteredOut = hasImages && visible.length === 0;
  elements.galleryEmptyText.textContent = filteredOut
    ? t('noMatches')
    : needsPermission
      ? t('reconnect')
      : unavailable
        ? t('folderUnavailable')
        : hasDirectories
          ? t('emptyFolder')
          : t('empty');
  elements.galleryAddButton.textContent = needsPermission ? t('reconnectButton') : t('select');
  elements.galleryAddButton.hidden = hasImages;
  elements.shuffleButton.disabled = !hasImages;
  elements.favoriteFilter.disabled = !hasImages;
  const videoCount = visible.reduce((total, image) => total + (image.kind === 'video' ? 1 : 0), 0);
  elements.imageCount.textContent = hasImages
    ? t('imageCount')(enabledDirectories, visible.length - videoCount, videoCount)
    : hasDirectories
      ? t('needReconnect')
      : t('none');
}

function galleryName(gallery) {
  return gallery.id === 'default' ? t('defaultGallery') : gallery.name;
}

function renderGalleryPicker() {
  const active = state.galleries.find((gallery) => gallery.id === state.activeGallery);
  elements.currentGalleryName.textContent = active ? galleryName(active) : t('defaultGallery');
  elements.galleryOptions.replaceChildren();

  state.galleries.forEach((gallery) => {
    const row = document.createElement('div');
    row.className = 'gallery-option-row';

    const button = document.createElement('button');
    button.type = 'button';
    button.className = `gallery-option${gallery.id === state.activeGallery ? ' active' : ''}`;
    button.dataset.galleryId = gallery.id;
    button.setAttribute('role', 'menuitem');
    const label = document.createElement('span');
    label.textContent = galleryName(gallery);
    button.appendChild(label);
    if (gallery.id === state.activeGallery) {
      const check = document.createElement('span');
      check.className = 'check';
      check.textContent = '✓';
      button.appendChild(check);
    }
    button.onclick = () => {
      closeGalleryMenu();
      switchGallery(gallery.id);
    };

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = `gallery-remove${pendingDeleteGallery === gallery.id ? ' confirming' : ''}`;
    remove.title = t('deleteGallery');
    remove.textContent = pendingDeleteGallery === gallery.id ? t('confirmDelete') : '×';
    remove.onclick = async (event) => {
      event.stopPropagation();
      if (pendingDeleteGallery !== gallery.id) {
        pendingDeleteGallery = gallery.id;
        renderGalleryPicker();
        return;
      }
      pendingDeleteGallery = null;
      await deleteGallery(gallery.id);
    };

    row.append(button, remove);
    elements.galleryOptions.appendChild(row);
  });
}

function closeGalleryMenu() {
  elements.galleryMenu.hidden = true;
  elements.galleryMenuButton.setAttribute('aria-expanded', 'false');
  if (pendingDeleteGallery) {
    pendingDeleteGallery = null;
    renderGalleryPicker();
  }
}

async function createGallery(name) {
  const gallery = { id: newId(), name: name.slice(0, 40), createdAt: Date.now() };
  await saveGallery(gallery);
  state.galleries.push(gallery);
  await switchGallery(gallery.id);
  toast(t('galleryCreated')(gallery.name));
}

async function deleteGallery(id) {
  if (state.galleries.length <= 1) {
    toast(t('keepOneGallery'));
    return;
  }
  const sources = await sourcesFor(id);
  for (const source of sources) {
    imageCache.delete(source.id);
    directoryMap.delete(source.id);
    await removeSource(source.id);
    await removeCachedIndex(source.id);
  }
  await pruneFavorites(sources.map((source) => source.id));
  await removeGalleryRecord(id);
  state.galleries = state.galleries.filter((gallery) => gallery.id !== id);
  if (state.activeGallery === id) {
    await switchGallery(state.galleries[0].id);
  } else {
    renderGalleryPicker();
    renderShell();
  }
  toast(t('galleryDeleted'));
}

function renderDirectories() {
  elements.directoryList.replaceChildren();
  if (!state.directories.length) {
    const empty = document.createElement('p');
    empty.className = 'directory-detail';
    empty.textContent = t('emptyDirectories');
    elements.directoryList.appendChild(empty);
    return;
  }

  state.directories.forEach((directory) => {
    const row = document.createElement('div');
    row.className = 'directory-row';

    const icon = document.createElement('span');
    icon.className = 'folder-icon';
    icon.textContent = '▰';
    icon.setAttribute('aria-hidden', 'true');

    const info = document.createElement('div');
    const name = document.createElement('div');
    name.className = 'directory-name';
    name.textContent = directory.name;
    const detail = document.createElement('div');
    detail.className = 'directory-detail';
    detail.textContent = directory.unavailable
      ? t('folderUnavailable')
      : directory.count === null || directory.permitted === false
        ? t('permission')
        : t('photoCount')(directory.count ?? 0);
    info.append(name, detail);

    row.append(icon, info);

    if (directory.unavailable) {
      // Nothing to reconnect: the folder is gone or the drive is missing.
    } else if (directory.count === null || directory.permitted === false) {
      const reconnect = document.createElement('button');
      reconnect.type = 'button';
      reconnect.className = 'reconnect-button';
      reconnect.textContent = t('reconnectShort');
      reconnect.onclick = async () => {
        if (await requestPermissionFor(directory)) {
          await loadGallery();
        } else {
          toast(t('permissionDenied'));
        }
      };
      row.appendChild(reconnect);
    } else {
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = `toggle-button${directory.enabled === false ? ' off' : ''}`;
      toggle.textContent = '●';
      toggle.setAttribute('aria-label', `${t('toggleDirectory')} ${directory.name}`);
      toggle.onclick = async () => {
        directory.enabled = directory.enabled === false;
        await saveSource(directory);
        await loadGallery();
      };
      row.appendChild(toggle);
    }

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'remove-button';
    remove.textContent = '×';
    remove.setAttribute('aria-label', `${t('removeDirectory')} ${directory.name}`);
    remove.onclick = async () => {
      imageCache.delete(directory.id);
      directoryMap.delete(directory.id);
      await removeSource(directory.id);
      await removeCachedIndex(directory.id);
      await pruneFavorites([directory.id]);
      state.directories = state.directories.filter((entry) => entry.id !== directory.id);
      await loadGallery();
    };
    row.appendChild(remove);

    elements.directoryList.appendChild(row);
  });
  updateDirectoryFilterOptions();
}

/* -------------------------------------------------------------------------- */
/* masonry gallery                                                            */
/* -------------------------------------------------------------------------- */

function createCard(image, index) {
  const isVideo = image.kind === 'video';
  const card = document.createElement('button');
  card.type = 'button';
  card.className = `photo-card${isVideo ? ' is-video' : ''}`;
  card.dataset.index = String(index);
  card.dataset.estimatedHeight = String(DEFAULT_CARD_HEIGHT);
  card.setAttribute('aria-label', image.name);

  const shell = document.createElement('span');
  shell.className = 'image-shell';

  const img = document.createElement('img');
  img.alt = image.name;
  img.decoding = 'async';
  img.draggable = false;

  const mark = document.createElement('span');
  mark.className = 'load-mark';
  mark.setAttribute('aria-hidden', 'true');

  shell.append(img, mark);

  if (isVideo) {
    const play = document.createElement('span');
    play.className = 'video-play';
    play.setAttribute('aria-hidden', 'true');
    play.textContent = '\u25B6';
    const duration = document.createElement('span');
    duration.className = 'video-duration';
    shell.append(play, duration);
    if (image.duration) duration.textContent = formatDuration(image.duration);
  }

  const meta = document.createElement('span');
  meta.className = 'photo-meta';
  meta.textContent = image.name;

  card.append(shell, meta);
  card.addEventListener('click', () => {
    lastFocusedCard = card;
    openLightbox(index);
  });
  return card;
}

function applyAspect(image, card, width = image.width, height = image.height) {
  if (!width || !height) return;
  const shell = card.querySelector('.image-shell');
  if (shell) shell.style.aspectRatio = `${width} / ${height}`;
  const column = card.parentElement;
  if (!column || !column.classList.contains('gallery-column')) return;
  const estimated = Math.max(80, ((card.clientWidth || width || 320) * height) / width);
  column.dataset.height = String(
    Number(column.dataset.height || 0) - Number(card.dataset.estimatedHeight || DEFAULT_CARD_HEIGHT) + estimated,
  );
  card.dataset.estimatedHeight = String(estimated);
}

function ensureColumns() {
  const count = columnCountFor(window.innerWidth);
  let columns = [...elements.gallery.querySelectorAll('.gallery-column')];
  if (columns.length === count) return columns;

  const cards = [...elements.gallery.querySelectorAll('.photo-card')];
  elements.gallery.replaceChildren();
  columns = [];
  for (let index = 0; index < count; index += 1) {
    const column = document.createElement('div');
    column.className = 'gallery-column';
    column.dataset.height = '0';
    elements.gallery.appendChild(column);
    columns.push(column);
  }
  // Re-flow into the shortest column (keeps the masonry balanced on resize).
  cards.forEach((card) => {
    const column = shortestColumn(columns);
    column.appendChild(card);
    column.dataset.height = String(Number(column.dataset.height || 0) + Number(card.dataset.estimatedHeight || DEFAULT_CARD_HEIGHT));
  });
  return columns;
}

function shouldLoadMore() {
  if (state.loading || state.renderPending || state.visible >= state.shuffled.length) return false;
  const columns = [...elements.gallery.querySelectorAll('.gallery-column')];
  if (!columns.length) return true;
  return Math.min(...columns.map((column) => column.getBoundingClientRect().bottom)) < window.innerHeight + 1400;
}

function isLive(version, card) {
  return version === state.renderVersion && card.isConnected;
}

let cardWidthCache = 0;

/** CSS pixel width of one masonry card, measured from the live layout. */
function cardWidth() {
  if (cardWidthCache) return cardWidthCache;
  const columns = columnCountFor(window.innerWidth);
  const available = elements.gallery.clientWidth || window.innerWidth;
  const gap = parseFloat(getComputedStyle(elements.gallery).columnGap) || 0;
  cardWidthCache = Math.max(64, (available - gap * (columns - 1)) / columns);
  return cardWidthCache;
}

function thumbnailWidth() {
  return thumbnailWidthFor(cardWidth(), window.devicePixelRatio || 1);
}

function renderMore() {
  if (state.loading || state.renderPending || state.visible >= state.shuffled.length) {
    if (!state.loading) elements.loading.hidden = true;
    return;
  }

  state.renderPending = true;
  const version = state.renderVersion;

  const run = () => {
    if (version !== state.renderVersion) {
      state.renderPending = false;
      return;
    }
    const columns = ensureColumns();
    const width = thumbnailWidth();
    const end = Math.min(state.visible + BATCH_SIZE, state.shuffled.length);
    for (let index = state.visible; index < end; index += 1) {
      const image = state.shuffled[index];
      const card = createCard(image, index);
      const column = shortestColumn(columns);
      column.appendChild(card);
      column.dataset.height = String(Number(column.dataset.height || 0) + DEFAULT_CARD_HEIGHT);
      queuePreview({ image, card, version, width });
    }
    state.visible = end;
    state.renderPending = false;
  };

  const finish = () => {
    run();
    if (version !== state.renderVersion) return;
    elements.loading.hidden = state.visible >= state.shuffled.length;
    if (state.pendingScroll !== null) {
      window.scrollTo(0, state.pendingScroll);
      if (!shouldLoadMore()) state.pendingScroll = null;
    }
    requestAnimationFrame(() => {
      if (shouldLoadMore()) renderMore();
    });
  };

  if ('requestIdleCallback' in window) requestIdleCallback(finish, { timeout: 250 });
  else requestAnimationFrame(finish);
}

function restoreScroll(target) {
  if (!target) return;
  state.pendingScroll = target;
  requestAnimationFrame(() => {
    window.scrollTo(0, target);
    if (!shouldLoadMore()) state.pendingScroll = null;
  });
}

function reshuffle({ scroll = true } = {}) {
  if (state.view.favoritesOnly && !state.images.some((image) => state.favorites.has(image.key))) {
    toast(t('noFavorites'));
  }
  applyView();
  if (scroll) {
    window.scrollTo({ top: 0, behavior: 'smooth' });
    toast(t('reshuffled'));
  }
}

/* -------------------------------------------------------------------------- */
/* thumbnail preview queue                                                    */
/* -------------------------------------------------------------------------- */

function queuePreview(task) {
  state.previewQueue.push(task);
  pumpPreviewQueue();
}

function pumpPreviewQueue() {
  while (state.previewWorkers < THUMBNAIL_CONCURRENCY && state.previewQueue.length) {
    const task = state.previewQueue.shift();
    state.previewWorkers += 1;
    loadPreview(task)
      .catch(() => {})
      .finally(() => {
        state.previewWorkers -= 1;
        pumpPreviewQueue();
      });
  }
}

function paintCard(image, card, version, url) {
  if (!isLive(version, card)) return;
  const img = card.querySelector('img');
  if (!img) return;
  img.addEventListener(
    'load',
    () => {
      card.classList.add('is-loaded');
      if (!image.width) {
        image.width = img.naturalWidth;
        image.height = img.naturalHeight;
        applyAspect(image, card);
      }
    },
    { once: true },
  );
  img.addEventListener('error', () => card.remove(), { once: true });
  img.src = url;
}

function isLoadedThumb(image) {
  return Boolean(image.thumb && objectUrls.has(image.thumb.key));
}

/** Placeholder aspect ratio used until a poster frame exists. */
const VIDEO_PLACEHOLDER_ASPECT = [16, 9];

function setDurationBadge(card, seconds) {
  const badge = card.querySelector('.video-duration');
  if (badge) badge.textContent = formatDuration(seconds);
}

/** URL for a video source: asset protocol on desktop, blob URL in the browser. */
async function videoSourceFor(image) {
  if (image.absolutePath) return { url: native.fileUrl(image.absolutePath), cleanup: () => {} };
  const file = await fileFor(image).catch(() => null);
  if (!file) return null;
  const url = URL.createObjectURL(file);
  return { url, cleanup: () => URL.revokeObjectURL(url) };
}

/** Reads the duration from metadata only (no decoding of the whole clip). */
async function readVideoDuration(image) {
  const source = await videoSourceFor(image);
  if (!source) return null;
  const video = document.createElement('video');
  video.preload = 'metadata';
  video.muted = true;
  try {
    return await new Promise((resolve) => {
      const finish = (value) => {
        video.removeAttribute('src');
        video.load();
        resolve(value);
      };
      video.addEventListener('loadedmetadata', () => finish(video.duration), { once: true });
      video.addEventListener('error', () => finish(null), { once: true });
      video.src = source.url;
    });
  } finally {
    source.cleanup();
  }
}

function queueVideoDuration(image, card) {
  if (Number.isFinite(image.duration) && image.duration > 0) {
    setDurationBadge(card, image.duration);
    return;
  }
  if (image.durationLoading) return;
  image.durationLoading = true;
  readVideoDuration(image)
    .then((duration) => {
      image.durationLoading = false;
      if (!Number.isFinite(duration) || duration <= 0) return;
      image.duration = duration;
      // A later render reads image.duration when it builds the card.
      if (card.isConnected) setDurationBadge(card, duration);
    })
    .catch(() => {
      image.durationLoading = false;
    });
}

/** Draws a poster frame from a File (browser build: blob URLs are same-origin). */
async function videoPosterFromFile(file, width) {
  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.preload = 'auto';
  video.muted = true;
  video.playsInline = true;
  try {
    await new Promise((resolve, reject) => {
      video.addEventListener('loadeddata', resolve, { once: true });
      video.addEventListener('error', () => reject(new Error('video decode failed')), { once: true });
      video.src = url;
    });
    if (video.videoWidth === 0) return null;
    if (Number.isFinite(video.duration) && video.duration > 0.5) {
      await new Promise((resolve) => {
        video.addEventListener('seeked', resolve, { once: true });
        video.currentTime = Math.min(0.5, video.duration / 2);
      });
    }
    const scale = Math.min(1, width / video.videoWidth);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.82));
    canvas.width = 1;
    canvas.height = 1;
    if (!blob) return null;
    return { blob, width: video.videoWidth, height: video.videoHeight };
  } finally {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
  }
}

let videoPosterUnavailable = false;
const coverUrls = new Map();

async function requestVideoPoster(path, width) {
  if (videoPosterUnavailable) return null;
  try {
    return await native.videoPoster(path, width);
  } catch (error) {
    if (String(error).includes('ffmpeg unavailable')) videoPosterUnavailable = true;
    return null;
  }
}

/** Persistent URL for an inline <video> cover (browser build creates a blob URL). */
async function coverUrlFor(image) {
  if (image.absolutePath) return `${native.fileUrl(image.absolutePath)}#t=0.1`;
  if (coverUrls.has(image.cacheKey)) return `${coverUrls.get(image.cacheKey)}#t=0.1`;
  const file = await fileFor(image).catch(() => null);
  if (!file) return null;
  const url = URL.createObjectURL(file);
  coverUrls.set(image.cacheKey, url);
  return `${url}#t=0.1`;
}

/**
 * Fallback cover when no poster image can be produced (no ffmpeg, or a codec
 * the canvas grab cannot decode): let the webview render the video's own frame
 * with `preload="metadata"` + a `#t=` fragment. No CORS/canvas involved.
 */
async function showVideoCover(image, card, version) {
  const url = await coverUrlFor(image);
  if (!url || !isLive(version, card)) return false;

  const video = document.createElement('video');
  video.className = 'video-cover';
  video.muted = true;
  video.playsInline = true;
  video.preload = 'metadata';
  video.tabIndex = -1;
  video.setAttribute('aria-hidden', 'true');

  const ready = await new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), 4000);
    video.addEventListener('loadeddata', () => finish(true), { once: true });
    video.addEventListener('error', () => finish(false), { once: true });
    video.src = url;
  });

  if (!ready || !isLive(version, card)) {
    video.removeAttribute('src');
    video.load();
    return false;
  }

  const shell = card.querySelector('.image-shell');
  if (!shell) return false;
  shell.appendChild(video);
  if (video.videoWidth && video.videoHeight) {
    image.width = video.videoWidth;
    image.height = video.videoHeight;
    applyAspect(image, card);
  }
  card.classList.add('is-loaded', 'has-cover');
  if (Number.isFinite(video.duration) && video.duration > 0) {
    image.duration = video.duration;
    setDurationBadge(card, video.duration);
  }
  return true;
}

async function loadVideoPreview({ image, card, version, width, thumbKey }) {
  const reuse = objectUrlFor(thumbKey) ?? (isLoadedThumb(image) ? objectUrlFor(image.thumb.key) : null);
  if (reuse) {
    image.thumb = { key: thumbKey, url: reuse };
    applyAspect(image, card);
    paintCard(image, card, version, reuse);
    queueVideoDuration(image, card);
    return;
  }

  const cached = await getThumbnail(thumbKey);
  if (!isLive(version, card)) return;
  if (cached?.blob) {
    image.width = cached.width;
    image.height = cached.height;
    applyAspect(image, card);
    const url = rememberObjectUrl(thumbKey, URL.createObjectURL(cached.blob));
    image.thumb = { key: thumbKey, url };
    paintCard(image, card, version, url);
    queueVideoDuration(image, card);
    return;
  }

  let poster = null;
  if (image.absolutePath) poster = await requestVideoPoster(image.absolutePath, width);
  else {
    const file = await fileFor(image).catch(() => null);
    if (file) poster = await videoPosterFromFile(file, width).catch(() => null);
  }
  if (!isLive(version, card)) return;

  if (poster) {
    image.width = poster.width;
    image.height = poster.height;
    applyAspect(image, card);
    const url = rememberObjectUrl(thumbKey, URL.createObjectURL(poster.blob));
    image.thumb = { key: thumbKey, url };
    paintCard(image, card, version, url);
    putThumbnail(thumbKey, poster, width);
  } else if (await showVideoCover(image, card, version)) {
    // The webview rendered a frame itself (see showVideoCover).
  } else {
    // Last resort: placeholder card. The clip still plays in the lightbox.
    applyAspect(image, card, VIDEO_PLACEHOLDER_ASPECT[0], VIDEO_PLACEHOLDER_ASPECT[1]);
    card.classList.add('is-loaded', 'is-placeholder');
  }
  queueVideoDuration(image, card);
}

async function loadPreview({ image, card, version, width }) {
  if (!isLive(version, card)) return;
  const thumbKey = thumbKeyFor(image.cacheKey, width);

  if (image.kind === 'video') {
    await loadVideoPreview({ image, card, version, width, thumbKey });
    return;
  }

  // 1. already decoded this exact size
  const existing = objectUrlFor(thumbKey);
  if (existing) {
    image.thumb = { key: thumbKey, url: existing };
    applyAspect(image, card);
    paintCard(image, card, version, existing);
    return;
  }

  // 2. a cheaper tier we already decoded still looks fine (e.g. after resize)
  if (isLoadedThumb(image)) {
    const url = objectUrlFor(image.thumb.key);
    if (url) {
      applyAspect(image, card);
      paintCard(image, card, version, url);
      return;
    }
  }

  // 3. cached on disk for this tier
  const cached = await getThumbnail(thumbKey);
  if (!isLive(version, card)) return;
  if (cached?.blob) {
    image.width = cached.width;
    image.height = cached.height;
    applyAspect(image, card);
    const url = rememberObjectUrl(thumbKey, URL.createObjectURL(cached.blob));
    image.thumb = { key: thumbKey, url };
    paintCard(image, card, version, url);
    return;
  }

  // 4. native folders render thumbnails in Rust
  if (image.absolutePath) {
    const extension = image.name.split('.').pop().toLowerCase();
    const animated = extension === 'gif' || extension === 'svg';
    const thumbnail = animated ? null : await native.thumbnail(image.absolutePath, width).catch(() => null);
    if (!isLive(version, card)) return;
    if (thumbnail) {
      image.width = thumbnail.width;
      image.height = thumbnail.height;
      applyAspect(image, card);
      const url = rememberObjectUrl(thumbKey, URL.createObjectURL(thumbnail.blob));
      image.thumb = { key: thumbKey, url };
      paintCard(image, card, version, url);
      putThumbnail(thumbKey, thumbnail, width);
      return;
    }
    // Animated GIF / SVG / unsupported formats keep the original so the
    // webview can render (and animate) them itself.
    const fallbackUrl = native.fileUrl(image.absolutePath);
    image.thumb = { key: thumbKey, url: fallbackUrl };
    paintCard(image, card, version, fallbackUrl);
    return;
  }

  const file = await fileFor(image).catch(() => null);
  if (!isLive(version, card)) return;
  if (!file) {
    card.classList.add('is-missing');
    return;
  }

  const extension = image.name.split('.').pop().toLowerCase();
  const animatable = extension === 'gif' || extension === 'svg';
  if (!animatable && supportsBitmap) {
    const thumbnail = await makeThumbnail(file, width).catch(() => null);
    if (!isLive(version, card)) return;
    if (thumbnail) {
      image.width = thumbnail.width;
      image.height = thumbnail.height;
      applyAspect(image, card);
      const url = rememberObjectUrl(thumbKey, URL.createObjectURL(thumbnail.blob));
      image.thumb = { key: thumbKey, url };
      paintCard(image, card, version, url);
      putThumbnail(thumbKey, thumbnail, width);
      return;
    }
  }

  const url = rememberObjectUrl(thumbKey, URL.createObjectURL(file));
  image.thumb = { key: thumbKey, url };
  paintCard(image, card, version, url);
}

/* -------------------------------------------------------------------------- */
/* lightbox                                                                   */
/* -------------------------------------------------------------------------- */

function formatCaption(image) {
  if (!image.size) return image.path;
  const kilobytes = Math.max(1, Math.round(image.size / 1024));
  const date = new Date(image.lastModified).toLocaleDateString(state.locale === 'zh' ? 'zh-CN' : 'en-US');
  return `${image.path} · ${kilobytes} KB · ${date}`;
}

function applyZoom() {
  const img = elements.lightboxImage;
  const maxX = Math.max(0, ((state.zoom - 1) * img.offsetWidth) / 2);
  const maxY = Math.max(0, ((state.zoom - 1) * img.offsetHeight) / 2);
  state.panX = clamp(state.panX, -maxX, maxX);
  state.panY = clamp(state.panY, -maxY, maxY);
  img.style.setProperty('--zoom', String(state.zoom));
  img.style.setProperty('--pan-x', `${state.panX}px`);
  img.style.setProperty('--pan-y', `${state.panY}px`);
  elements.lightbox.classList.toggle('is-zoomed', state.zoom > 1);
}

function zoomBy(delta) {
  if (elements.lightboxVideo && !elements.lightboxVideo.hidden) return;
  state.zoom = clamp(Number((state.zoom + delta).toFixed(2)), 0.5, 4);
  if (state.zoom <= 1) {
    state.panX = 0;
    state.panY = 0;
  }
  applyZoom();
}

function updateFavoriteButton(image) {
  elements.favoriteImage.classList.toggle('active', Boolean(image && state.favorites.has(image.key)));
}

async function openLightbox(index) {
  const image = state.shuffled[index];
  if (!image) return;
  const token = (lightboxToken += 1);
  markSeen(image);

  state.activeIndex = index;
  state.zoom = 1;
  state.panX = 0;
  state.panY = 0;
  if (state.lightboxUrl) URL.revokeObjectURL(state.lightboxUrl);
  state.lightboxUrl = null;
  stopLightboxVideo();

  const isVideo = image.kind === 'video';
  elements.lightboxImage.hidden = isVideo;
  elements.lightboxVideo.hidden = !isVideo;
  elements.zoomIn.disabled = isVideo;
  elements.zoomOut.disabled = isVideo;

  elements.lightboxCaption.textContent = formatCaption(image);
  updateFavoriteButton(image);
  applyZoom();

  if (isVideo) {
    if (!elements.lightbox.open) elements.lightbox.showModal();
    if (image.absolutePath) {
      elements.lightboxVideo.src = native.fileUrl(image.absolutePath);
    } else {
      const file = await fileFor(image).catch(() => null);
      if (token !== lightboxToken) return;
      if (!file) {
        toast(t('imageUnreadable'));
        return;
      }
      state.lightboxUrl = URL.createObjectURL(file);
      elements.lightboxVideo.src = state.lightboxUrl;
    }
    elements.lightboxVideo.play().catch(() => {});
    scheduleSlideshow();
    return;
  }

  // Show the already-decoded thumbnail first so navigation feels instant.
  const previewUrl = isLoadedThumb(image) ? objectUrlFor(image.thumb.key) : null;
  elements.lightboxImage.removeAttribute('src');
  if (previewUrl) elements.lightboxImage.src = previewUrl;
  if (!elements.lightbox.open) elements.lightbox.showModal();

  if (image.absolutePath) {
    // Native folder: the webview streams the original from disk, so there is
    // no second in-memory copy of a potentially huge photo.
    elements.lightboxImage.src = native.fileUrl(image.absolutePath);
    applyZoom();
    return;
  }

  const file = await fileFor(image).catch(() => null);
  if (token !== lightboxToken) return;
  if (!file) {
    toast(t('imageUnreadable'));
    return;
  }

  elements.lightboxCaption.textContent = formatCaption(image);
  state.lightboxUrl = URL.createObjectURL(file);
  elements.lightboxImage.src = state.lightboxUrl;
  applyZoom();
  scheduleSlideshow();
}

function moveLightbox(step) {
  if (!state.shuffled.length) return;
  openLightbox((state.activeIndex + step + state.shuffled.length) % state.shuffled.length);
}

const SLIDESHOW_DELAY = 3000;
let slideshowTimer = null;

function updateSlideshowButton() {
  if (!elements.slideshowButton) return;
  elements.slideshowButton.classList.toggle('active', state.slideshow);
  elements.slideshowButton.setAttribute('aria-pressed', String(state.slideshow));
  elements.slideshowButton.textContent = state.slideshow ? '\u2016' : '\u25B7';
}

function clearSlideshowTimer() {
  clearTimeout(slideshowTimer);
  slideshowTimer = null;
}

/** Queues the next slide; videos advance when they finish instead of on a timer. */
function scheduleSlideshow() {
  clearSlideshowTimer();
  if (!state.slideshow || !elements.lightbox.open) return;
  if (elements.lightboxVideo && !elements.lightboxVideo.hidden) return;
  slideshowTimer = setTimeout(() => {
    if (state.slideshow && elements.lightbox.open) moveLightbox(1);
  }, SLIDESHOW_DELAY);
}

async function setSlideshow(enabled) {
  state.slideshow = enabled;
  updateSlideshowButton();
  clearSlideshowTimer();
  if (enabled && elements.lightbox.open) {
    if (!isFullscreenActive()) {
      const entered = await enterFullscreen();
      if (entered) slideshowOwnsFullscreen = true;
    }
    if (state.slideshow) scheduleSlideshow();
    toast(t('slideshow'));
    return;
  }
  if (!enabled && slideshowOwnsFullscreen) {
    slideshowOwnsFullscreen = false;
    await exitFullscreen();
  }
}

function stopLightboxVideo() {
  const video = elements.lightboxVideo;
  if (!video) return;
  video.pause();
  video.removeAttribute('src');
  video.load();
}

function closeLightbox() {
  lightboxToken += 1;
  slideshowOwnsFullscreen = false;
  exitFullscreen();
  clearSlideshowTimer();
  state.slideshow = false;
  updateSlideshowButton();
  stopLightboxVideo();
  elements.lightboxVideo.hidden = true;
  elements.lightboxImage.hidden = false;
  if (state.lightboxUrl) URL.revokeObjectURL(state.lightboxUrl);
  state.lightboxUrl = null;
  elements.lightboxImage.removeAttribute('src');
  if (lastFocusedCard?.isConnected) lastFocusedCard.focus({ preventScroll: true });
}

/* -------------------------------------------------------------------------- */
/* adding folders                                                             */
/* -------------------------------------------------------------------------- */

function addSourceToGallery(handle) {
  return {
    id: newId(),
    galleryId: state.activeGallery,
    kind: 'handle',
    name: handle.name,
    handle,
    enabled: true,
  };
}

/** Links an absolute folder path (native builds). */
async function linkFolder(folder) {
  if (state.directories.some((directory) => directory.kind === 'path' && directory.path === folder.path)) {
    toast(t('directoryExists'));
    return false;
  }
  const source = {
    id: newId(),
    galleryId: state.activeGallery,
    kind: 'path',
    name: folder.name,
    path: folder.path,
    enabled: true,
  };
  await saveSource(source);
  state.directories.push(source);
  directoryMap.set(source.id, source);
  // Always granted, so originals can be streamed through the asset protocol.
  await native.allowFolder(folder.path).catch(() => {});
  return true;
}

/** Adds a folder to the active gallery unless it is already linked there. */
async function linkDirectory(handle) {
  for (const directory of state.directories) {
    if (typeof directory.handle?.isSameEntry !== 'function') continue;
    try {
      if (await directory.handle.isSameEntry(handle)) {
        toast(t('directoryExists'));
        return false;
      }
    } catch {
      /* a stale handle cannot be compared, keep the new one */
    }
  }
  const source = addSourceToGallery(handle);
  await saveSource(source);
  state.directories.push(source);
  directoryMap.set(source.id, source);
  return true;
}

async function pickDirectory() {
  if (native.available()) {
    try {
      const folder = await native.pickFolder();
      if (folder && (await linkFolder(folder))) await loadGallery();
    } catch {
      toast(t('dirReadFailed'));
    }
    return;
  }
  if (!window.showDirectoryPicker) {
    toast(t('dirUnsupported'));
    return;
  }
  try {
    const handle = await window.showDirectoryPicker({ mode: 'read' });
    if (await linkDirectory(handle)) await loadGallery();
  } catch (error) {
    if (error.name !== 'AbortError') toast(t('dirReadFailed'));
  }
}

async function reconnectDirectories() {
  const pending = state.directories.filter((directory) => directory.enabled !== false && directory.kind !== 'path');
  if (!pending.length) {
    await loadGallery();
    return;
  }
  let granted = 0;
  for (const directory of pending) {
    if (await requestPermissionFor(directory)) {
      granted += 1;
      continue;
    }
    // Every permission prompt needs a fresh user gesture, so stop here and let
    // the user click again (or use the per-folder button) for the next folder.
    break;
  }
  if (granted) await loadGallery();
  else toast(t('permissionDenied'));
}

/* -------------------------------------------------------------------------- */
/* duplicate detection                                                        */
/* -------------------------------------------------------------------------- */

const duplicatesState = {
  running: false,
  cancelled: false,
  scanned: false,
  exactGroups: [],
  similarGroups: [],
  selected: new Set(),
  compare: null,
};

/** cacheKey -> { quick?, full?, dhash?, width?, height?, flat? } */
const fingerprintCache = new Map();

function setDuplicatesStatus(text) {
  duplicatesState.status = text;
  if (elements.duplicatesStatus) elements.duplicatesStatus.textContent = text;
}

async function loadFingerprint(image) {
  const cached = fingerprintCache.get(image.cacheKey);
  if (cached) return cached;
  const stored = await dbGet('fingerprints', image.cacheKey).catch(() => null);
  if (stored) fingerprintCache.set(image.cacheKey, stored);
  return stored || null;
}

function rememberFingerprint(image, patch) {
  const next = { ...(fingerprintCache.get(image.cacheKey) || {}), ...patch };
  fingerprintCache.set(image.cacheKey, next);
  dbPut('fingerprints', next, image.cacheKey).catch(() => {});
  return next;
}

/** Runs `worker` over `items` with bounded concurrency; stops when cancelled. */
async function mapLimit(items, limit, worker) {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length && !duplicatesState.cancelled) {
      const item = items[cursor];
      cursor += 1;
      await worker(item);
    }
  });
  await Promise.all(runners);
}

async function digestHex(buffer) {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Mirrors `quick_hash` in library.rs: [size u64][first 64KB][last 64KB]. */
async function quickHashOfFile(file) {
  const windowSize = 64 * 1024;
  const head = new Uint8Array(await file.slice(0, windowSize).arrayBuffer());
  const tail =
    file.size > windowSize
      ? new Uint8Array(await file.slice(Math.max(0, file.size - windowSize)).arrayBuffer())
      : new Uint8Array();
  const data = new Uint8Array(8 + head.byteLength + tail.byteLength);
  new DataView(data.buffer).setBigUint64(0, BigInt(file.size), true);
  data.set(head, 8);
  data.set(tail, 8 + head.byteLength);
  return digestHex(data);
}

const fullHashOfFile = async (file) => digestHex(await file.arrayBuffer());

async function dhashOfFile(file) {
  const bitmap = await createImageBitmap(file);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 9;
    canvas.height = 8;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    context.drawImage(bitmap, 0, 0, 9, 8);
    const { data } = context.getImageData(0, 0, 9, 8);
    const grid = [];
    for (let index = 0; index < 72; index += 1) {
      const offset = index * 4;
      grid.push(Math.round(0.299 * data[offset] + 0.587 * data[offset + 1] + 0.114 * data[offset + 2]));
    }
    return { dhash: dhashFromGrid(grid), width: bitmap.width, height: bitmap.height, flat: isFlatGrid(grid) };
  } finally {
    bitmap.close();
  }
}

async function computeQuickHashes(images) {
  const nativeImages = images.filter((image) => image.absolutePath);
  const fileImages = images.filter((image) => !image.absolutePath);
  if (nativeImages.length) {
    const hashes = await native.hashFiles(nativeImages.map((image) => image.absolutePath), false).catch(() => []);
    nativeImages.forEach((image, index) => {
      if (hashes[index]) rememberFingerprint(image, { quick: hashes[index] });
    });
  }
  await mapLimit(fileImages, 4, async (image) => {
    const file = await fileFor(image).catch(() => null);
    if (!file) return;
    const quick = await quickHashOfFile(file).catch(() => null);
    if (quick) rememberFingerprint(image, { quick });
  });
}

async function computeFullHashes(images) {
  const nativeImages = images.filter((image) => image.absolutePath);
  const fileImages = images.filter((image) => !image.absolutePath);
  if (nativeImages.length) {
    const hashes = await native.hashFiles(nativeImages.map((image) => image.absolutePath), true).catch(() => []);
    nativeImages.forEach((image, index) => {
      if (hashes[index]) rememberFingerprint(image, { full: hashes[index] });
    });
  }
  await mapLimit(fileImages, 2, async (image) => {
    const file = await fileFor(image).catch(() => null);
    if (!file) return;
    const full = await fullHashOfFile(file).catch(() => null);
    if (full) rememberFingerprint(image, { full });
  });
}

async function computePerceptualHashes(images, onProgress) {
  const nativeImages = images.filter((image) => image.absolutePath);
  const fileImages = images.filter((image) => !image.absolutePath);
  let done = 0;
  const chunkSize = 24;

  for (let start = 0; start < nativeImages.length; start += chunkSize) {
    if (duplicatesState.cancelled) return;
    const chunk = nativeImages.slice(start, start + chunkSize);
    const results = await native.dhashFiles(chunk.map((image) => image.absolutePath)).catch(() => []);
    results.forEach((result, index) => {
      if (result?.hash) {
        rememberFingerprint(chunk[index], {
          dhash: result.hash,
          width: result.width,
          height: result.height,
          flat: result.flat,
        });
      }
    });
    done += chunk.length;
    onProgress?.(done);
  }

  await mapLimit(fileImages, 2, async (image) => {
    const file = await fileFor(image).catch(() => null);
    if (file) {
      const result = await dhashOfFile(file).catch(() => null);
      if (result) rememberFingerprint(image, result);
    }
    done += 1;
    onProgress?.(done);
  });
}

/**
 * Images from every gallery: duplicate detection is library-wide, so a copy in
 * gallery A is still found when the same picture lives in gallery B.
 */
async function collectLibraryImages(onProgress) {
  let sources = [];
  try {
    sources = (await loadSources()).filter((source) => source.enabled !== false);
  } catch {
    sources = [];
  }
  const galleryNames = new Map(state.galleries.map((gallery) => [gallery.id, galleryName(gallery)]));
  const collected = [];
  const seen = new Set();
  let processed = 0;

  for (const source of sources) {
    onProgress?.(processed, sources.length);
    let images = imageCache.get(source.id);
    if (!images) {
      images = await readCachedIndex(source);
      if (!images) {
        try {
          const entries = await scanDirectory(source);
          images = buildImages(source, entries);
          source.count = entries.length;
          source.scannedAt = Date.now();
          writeCachedIndex(source, entries);
        } catch {
          images = [];
        }
      }
      imageCache.set(source.id, images);
    }
    directoryMap.set(source.id, source);
    for (const image of images) {
      if (seen.has(image.key)) continue;
      seen.add(image.key);
      collected.push({
        ...image,
        galleryId: source.galleryId,
        galleryName: galleryNames.get(source.galleryId) || source.galleryId,
      });
    }
    processed += 1;
    onProgress?.(processed, sources.length);
  }
  return collected;
}

function persistHiddenState() {
  localStorage.setItem('hiddenKeys', JSON.stringify([...state.hidden]));
  const active = state.directories.filter((directory) => directory.enabled !== false);
  const next = collectImages(active);
  if (!sameImageSet(next, state.images)) setImages(next);
  renderShell();
}

/** Hides (or unhides) a list of images; returns true when something changed. */
function setHidden(images, hidden) {
  let changed = false;
  for (const image of images) {
    if (hidden && !state.hidden.has(image.key)) {
      state.hidden.add(image.key);
      changed = true;
    } else if (!hidden && state.hidden.has(image.key)) {
      state.hidden.delete(image.key);
      changed = true;
    }
  }
  if (changed) persistHiddenState();
  return changed;
}

function toggleHidden(image) {
  setHidden([image], !state.hidden.has(image.key));
  renderDuplicatesDialog();
  if (elements.compareDialog.open) renderCompare();
}

/** Keeps one member of a duplicate group and hides the rest. */
function keepOnly(image, group) {
  setHidden(
    group.filter((other) => other.key !== image.key),
    true,
  );
  duplicatesState.selected.clear();
  renderDuplicatesDialog();
  if (elements.compareDialog.open) renderCompare();
}

function selectedImages() {
  const wanted = duplicatesState.selected;
  const found = [];
  for (const group of [...duplicatesState.exactGroups, ...duplicatesState.similarGroups]) {
    for (const image of group) if (wanted.has(image.key)) found.push(image);
  }
  return found;
}

/** Drops removed images from the duplicate groups and the compare view. */
function pruneDuplicates(removedKeys) {
  const prune = (groups) =>
    groups.map((group) => group.filter((image) => !removedKeys.has(image.key))).filter((group) => group.length > 1);
  duplicatesState.exactGroups = prune(duplicatesState.exactGroups);
  duplicatesState.similarGroups = prune(duplicatesState.similarGroups);
  for (const key of removedKeys) duplicatesState.selected.delete(key);
  if (duplicatesState.compare) {
    const group = duplicatesState.compare.group.filter((image) => !removedKeys.has(image.key));
    if (group.length > 1) {
      duplicatesState.compare = { group, primaryKey: group[0].key };
    } else {
      duplicatesState.compare = null;
      if (elements.compareDialog.open) elements.compareDialog.close();
    }
  }
}

/** Re-scans the given folders after files were removed from disk. */
async function refreshSources(directoryIds) {
  for (const id of directoryIds) {
    const source = directoryMap.get(id) || state.directories.find((directory) => directory.id === id);
    if (!source) continue;
    imageCache.delete(id);
    try {
      const entries = await scanDirectory(source);
      imageCache.set(id, buildImages(source, entries));
      source.count = entries.length;
      source.scannedAt = Date.now();
      writeCachedIndex(source, entries);
    } catch {
      imageCache.set(id, []);
    }
  }
  const active = state.directories.filter((directory) => directory.enabled !== false);
  const next = collectImages(active);
  if (!sameImageSet(next, state.images)) setImages(next);
  renderShell();
  renderDirectories();
}

async function trashImages(images) {
  const targets = images.filter((image) => image.absolutePath);
  if (!targets.length) return;
  const confirmed = await confirmAction(t('confirmTrash')(targets.length));
  if (!confirmed) return;

  const results = await native.trashFiles(targets.map((image) => image.absolutePath)).catch(() => null);
  const succeeded = [];
  let failed = 0;
  if (!results) {
    failed = targets.length;
  } else {
    targets.forEach((image, index) => {
      if (results[index]) failed += 1;
      else succeeded.push(image);
    });
  }

  if (succeeded.length) {
    const removedKeys = new Set(succeeded.map((image) => image.key));
    for (const image of succeeded) state.hidden.delete(image.key);
    persistHiddenState();
    pruneDuplicates(removedKeys);
    await refreshSources([...new Set(succeeded.map((image) => image.directoryId))]);
    toast(t('duplicatesTrashed')(succeeded.length));
  }
  if (failed) toast(t('duplicatesTrashFailed')(failed));
  renderDuplicatesDialog();
  if (elements.compareDialog.open) renderCompare();
}

/** Small confirmation dialog; resolves true when the user accepts. */
function confirmAction(message) {
  return new Promise((resolve) => {
    elements.confirmText.textContent = message;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      elements.confirmOk.onclick = null;
      elements.confirmCancel.onclick = null;
      elements.confirmDialog.onclose = null;
      if (elements.confirmDialog.open) elements.confirmDialog.close();
      resolve(value);
    };
    elements.confirmOk.onclick = () => finish(true);
    elements.confirmCancel.onclick = () => finish(false);
    elements.confirmDialog.onclose = () => finish(false);
    elements.confirmDialog.showModal();
  });
}

function restoreHidden() {
  if (!state.hidden.size) return;
  state.hidden.clear();
  localStorage.removeItem('hiddenKeys');
  const active = state.directories.filter((directory) => directory.enabled !== false);
  setImages(collectImages(active));
  renderShell();
  renderDuplicatesDialog();
}

async function scanDuplicates() {
  if (duplicatesState.running) return;
  duplicatesState.running = true;
  duplicatesState.cancelled = false;
  duplicatesState.scanned = false;
  duplicatesState.exactGroups = [];
  duplicatesState.similarGroups = [];
  renderDuplicatesDialog();
  setDuplicatesStatus(t('duplicatesScanning'));

  try {
    duplicatesState.selected.clear();
    const library = await collectLibraryImages((done, total) => {
      setDuplicatesStatus(t('duplicatesPreparing')(done, total));
    });
    const images = library.filter((image) => !state.hidden.has(image.key));

    // --- byte-identical: only files sharing a size can be identical --------
    const candidates = sizeCollisions(images);
    const missingQuick = [];
    for (const image of candidates) {
      const record = await loadFingerprint(image);
      if (!record?.quick) missingQuick.push(image);
    }
    if (missingQuick.length) {
      setDuplicatesStatus(t('duplicatesHashing')(0, missingQuick.length));
      await computeQuickHashes(missingQuick);
    }

    const byQuick = new Map();
    for (const image of candidates) {
      const quick = fingerprintCache.get(image.cacheKey)?.quick;
      if (!quick) continue;
      const bucket = byQuick.get(quick);
      if (bucket) bucket.push(image);
      else byQuick.set(quick, [image]);
    }
    const quickCollisions = [...byQuick.values()].filter((group) => group.length > 1).flat();

    const missingFull = [];
    for (const image of quickCollisions) {
      const record = await loadFingerprint(image);
      if (!record?.full) missingFull.push(image);
    }
    if (missingFull.length) {
      setDuplicatesStatus(t('duplicatesHashing')(0, missingFull.length));
      await computeFullHashes(missingFull);
    }

    const exactItems = quickCollisions
      .map((image) => ({ image, full: fingerprintCache.get(image.cacheKey)?.full }))
      .filter((item) => item.full);
    const exactGroups = groupExactDuplicates(exactItems).map((group) => group.map((item) => item.image));

    // --- perceptual (visual) similarity ------------------------------------
    const imageOnly = images.filter((image) => image.kind !== 'video');
    const missingDhash = [];
    for (const image of imageOnly) {
      const record = await loadFingerprint(image);
      if (!record?.dhash) missingDhash.push(image);
    }
    if (missingDhash.length) {
      setDuplicatesStatus(t('duplicatesHashing')(0, missingDhash.length));
      await computePerceptualHashes(missingDhash, (done) => {
        setDuplicatesStatus(t('duplicatesHashing')(done, missingDhash.length));
      });
    }

    const exactKeys = new Set(exactGroups.flat().map((image) => image.key));
    const exactRepresentative = new Map();
    exactGroups.forEach((group) => group.forEach((image) => exactRepresentative.set(image.key, group[0].key)));

    // Exact copies are compared too: a re-encoded copy must be able to match
    // them. Groups that add nothing over the exact groups are dropped, and at
    // most one member per exact group is shown.
    const similarityItems = imageOnly.map((image) => {
      const record = fingerprintCache.get(image.cacheKey) || {};
      return {
        key: image.key,
        image,
        dhash: record.dhash,
        width: record.width,
        height: record.height,
        flat: record.flat,
        size: image.size,
      };
    });
    const similarGroups = groupSimilarImages(similarityItems)
      .map((group) => group.map((item) => item.image))
      .filter((group) => group.some((image) => !exactKeys.has(image.key)))
      .map((group) => {
        const seen = new Set();
        return group.filter((image) => {
          const bucket = exactRepresentative.get(image.key) || image.key;
          if (seen.has(bucket)) return false;
          seen.add(bucket);
          return true;
        });
      });

    if (duplicatesState.cancelled) return;
    duplicatesState.exactGroups = exactGroups;
    duplicatesState.similarGroups = similarGroups;
    duplicatesState.scanned = true;
  } catch {
    setDuplicatesStatus(t('duplicatesFailed'));
  } finally {
    duplicatesState.running = false;
    renderDuplicatesDialog();
  }
}

/** Thumbnail for a duplicate row: memory -> cached 320 -> generate on demand. */
async function rowThumbnailUrl(image) {
  if (image.kind === 'video') return null;
  if (image.thumb && objectUrls.has(image.thumb.key)) return objectUrlFor(image.thumb.key);
  const cachedKey = thumbKeyFor(image.cacheKey, 320);
  const cached = await getThumbnail(cachedKey).catch(() => null);
  if (cached?.blob) return rememberObjectUrl(cachedKey, URL.createObjectURL(cached.blob));
  let poster = null;
  if (image.absolutePath) poster = await native.thumbnail(image.absolutePath, 320).catch(() => null);
  else {
    const file = await fileFor(image).catch(() => null);
    if (file) poster = await makeThumbnail(file, 320).catch(() => null);
  }
  if (!poster) return null;
  putThumbnail(cachedKey, poster, 320);
  return rememberObjectUrl(cachedKey, URL.createObjectURL(poster.blob));
}

function createDuplicateRow(image, group) {
  const hidden = state.hidden.has(image.key);
  const row = document.createElement('div');
  row.className = `duplicate-row${hidden ? ' is-hidden' : ''}`;

  const check = document.createElement('input');
  check.type = 'checkbox';
  check.className = 'duplicate-check';
  check.checked = duplicatesState.selected.has(image.key);
  check.setAttribute('aria-label', image.name);
  check.onchange = () => {
    if (check.checked) duplicatesState.selected.add(image.key);
    else duplicatesState.selected.delete(image.key);
    renderDuplicatesActions();
  };

  const thumb = document.createElement('button');
  thumb.type = 'button';
  thumb.className = 'duplicate-thumb';
  thumb.title = t('duplicatesCompare');
  thumb.onclick = () => openCompare(group, image.key);
  const glyph = document.createElement('span');
  glyph.textContent = image.kind === 'video' ? '\u25B6' : '\u25A1';
  const img = document.createElement('img');
  img.alt = '';
  img.addEventListener('load', () => {
    glyph.hidden = true;
  });
  thumb.append(img, glyph);
  rowThumbnailUrl(image)
    .then((url) => {
      if (url && img.isConnected) img.src = url;
    })
    .catch(() => {});

  const info = document.createElement('div');
  info.className = 'duplicate-info';
  const name = document.createElement('div');
  name.className = 'duplicate-name';
  name.textContent = image.name;
  const detail = document.createElement('div');
  detail.className = 'duplicate-detail';
  const galleryLabel = image.galleryName ? `${image.galleryName} · ` : '';
  detail.textContent = `${galleryLabel}${image.path} · ${formatBytes(image.size || 0)}`;
  info.append(name, detail);

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'text-button duplicate-toggle';
  toggle.textContent = hidden ? t('duplicatesUnhide') : t('duplicatesHide');
  toggle.onclick = () => toggleHidden(image);

  row.append(check, thumb, info, toggle);
  return row;
}

/** Updates the footer buttons without rebuilding the list (keeps scroll). */
function renderDuplicatesActions() {
  if (!elements.duplicatesList) return;
  const selected = selectedImages();
  elements.duplicatesCompareButton.hidden = duplicatesState.running || selected.length < 2;
  elements.duplicatesCompareButton.disabled = selected.length < 2;
  elements.duplicatesCompareButton.textContent = t('duplicatesCompareSelected')(selected.length);
  elements.duplicatesHideSelectedButton.hidden = duplicatesState.running || selected.length === 0;
  elements.duplicatesHideSelectedButton.textContent = t('duplicatesHideSelected')(selected.length);
  const trashable = selected.filter((image) => image.absolutePath);
  elements.duplicatesTrashButton.hidden = duplicatesState.running || trashable.length === 0;
  elements.duplicatesTrashButton.textContent = t('duplicatesTrashSelected')(trashable.length);
}

function renderDuplicatesDialog() {
  if (!elements.duplicatesList) return;
  elements.duplicatesScanButton.disabled = duplicatesState.running;
  elements.duplicatesScanButton.textContent = duplicatesState.scanned ? t('duplicatesRescan') : t('duplicatesScan');
  elements.duplicatesCancelButton.hidden = !duplicatesState.running;
  elements.duplicatesRestoreButton.hidden = state.hidden.size === 0;
  elements.duplicatesRestoreButton.textContent = t('duplicatesRestore')(state.hidden.size);

  if (duplicatesState.running) {
    for (const button of [
      elements.duplicatesCompareButton,
      elements.duplicatesHideSelectedButton,
      elements.duplicatesTrashButton,
    ]) {
      button.hidden = true;
    }
    return;
  }

  elements.duplicatesList.replaceChildren();
  if (!duplicatesState.scanned) {
    if (!duplicatesState.status) setDuplicatesStatus(t('duplicatesHint'));
    renderDuplicatesActions();
    return;
  }

  const { exactGroups, similarGroups } = duplicatesState;
  // Selection may point at images that disappeared after a rescan.
  const known = new Set([...exactGroups, ...similarGroups].flat().map((image) => image.key));
  for (const key of [...duplicatesState.selected]) if (!known.has(key)) duplicatesState.selected.delete(key);

  setDuplicatesStatus(
    exactGroups.length || similarGroups.length
      ? t('duplicatesFound')(exactGroups.length, similarGroups.length)
      : t('duplicatesNone'),
  );

  const appendGroup = (heading, items) => {
    const section = document.createElement('div');
    section.className = 'duplicate-group';
    const head = document.createElement('div');
    head.className = 'duplicate-group-head';
    const label = document.createElement('span');
    label.textContent = heading;
    const compare = document.createElement('button');
    compare.type = 'button';
    compare.className = 'text-button duplicate-group-compare';
    compare.textContent = t('duplicatesCompare');
    compare.onclick = () => openCompare(items, items[0]?.key);
    head.append(label, compare);
    section.appendChild(head);
    items.forEach((image) => section.appendChild(createDuplicateRow(image, items)));
    elements.duplicatesList.appendChild(section);
  };

  for (const group of exactGroups) {
    const wasted = group.slice(1).reduce((total, image) => total + (image.size || 0), 0);
    appendGroup(t('exactGroup')(group.length, formatBytes(wasted)), group);
  }
  for (const group of similarGroups) {
    appendGroup(t('similarGroup')(group.length), group);
  }
  renderDuplicatesActions();
}

/* ---- compare dialog ------------------------------------------------------ */

const compareUrls = new Set();

function compareVerdict(images) {
  const records = images.map((image) => fingerprintCache.get(image.cacheKey) || {});
  const fulls = records.map((record) => record.full).filter(Boolean);
  if (fulls.length === images.length && new Set(fulls).size === 1) return t('compareExact');
  const hashes = records.map((record) => record.dhash).filter(Boolean);
  if (hashes.length >= 2) {
    let worst = 0;
    for (let left = 0; left < hashes.length; left += 1) {
      for (let right = left + 1; right < hashes.length; right += 1) {
        worst = Math.max(worst, hammingDistanceHex(hashes[left], hashes[right]));
      }
    }
    if (Number.isFinite(worst)) return t('compareSimilar')(worst);
  }
  return t('compareDifferent');
}

async function mediaSourceUrl(image) {
  if (image.absolutePath) return native.fileUrl(image.absolutePath);
  const file = await fileFor(image).catch(() => null);
  if (!file) return null;
  const url = URL.createObjectURL(file);
  compareUrls.add(url);
  return url;
}

function openCompare(group, primaryKey) {
  duplicatesState.compare = { group, primaryKey: primaryKey || group[0]?.key || null };
  if (!elements.compareDialog.open) elements.compareDialog.showModal();
  renderCompare();
}

function clearCompareUrls() {
  for (const url of compareUrls) URL.revokeObjectURL(url);
  compareUrls.clear();
}

async function renderCompare() {
  const body = elements.compareBody;
  if (!body) return;
  const compareState = duplicatesState.compare;
  if (!compareState) {
    body.replaceChildren();
    return;
  }
  const group = compareState.group;
  const ordered = [...group].sort((left, right) => {
    if (left.key === compareState.primaryKey) return -1;
    if (right.key === compareState.primaryKey) return 1;
    return 0;
  });

  elements.compareVerdict.textContent = compareVerdict(ordered);
  clearCompareUrls();
  body.replaceChildren();

  for (const image of ordered) {
    const pane = document.createElement('div');
    pane.className = `compare-pane${state.hidden.has(image.key) ? ' is-hidden' : ''}`;

    const media = document.createElement('div');
    media.className = 'compare-media';
    const img = document.createElement('img');
    img.alt = image.name;
    media.appendChild(img);
    mediaSourceUrl(image)
      .then((url) => {
        if (url && img.isConnected) img.src = url;
      })
      .catch(() => {});

    const name = document.createElement('div');
    name.className = 'compare-name';
    name.textContent = image.name;

    const record = fingerprintCache.get(image.cacheKey) || {};
    const dimensions = record.width && record.height ? `${record.width}×${record.height} · ` : '';
    const meta = document.createElement('div');
    meta.className = 'compare-meta';
    meta.textContent = `${image.galleryName ? `${image.galleryName} · ` : ''}${image.path}\n${dimensions}${formatBytes(
      image.size || 0,
    )}`;
    meta.style.whiteSpace = 'pre-line';

    const actions = document.createElement('div');
    actions.className = 'compare-actions';

    const keep = document.createElement('button');
    keep.type = 'button';
    keep.className = 'text-button';
    keep.textContent = t('duplicatesKeepOnly');
    keep.onclick = () => keepOnly(image, group);
    actions.appendChild(keep);

    const hide = document.createElement('button');
    hide.type = 'button';
    hide.className = 'text-button';
    hide.textContent = state.hidden.has(image.key) ? t('duplicatesUnhide') : t('duplicatesHide');
    hide.onclick = () => toggleHidden(image);
    actions.appendChild(hide);

    if (image.absolutePath && native.available()) {
      const reveal = document.createElement('button');
      reveal.type = 'button';
      reveal.className = 'text-button';
      reveal.textContent = t('duplicatesReveal');
      reveal.onclick = () => native.revealInFolder(image.absolutePath).catch(() => {});
      actions.appendChild(reveal);

      const trash = document.createElement('button');
      trash.type = 'button';
      trash.className = 'text-button danger';
      trash.textContent = t('duplicatesTrash');
      trash.onclick = () => trashImages([image]);
      actions.appendChild(trash);
    }

    pane.append(media, name, meta, actions);
    body.appendChild(pane);
  }
}

function closeCompare() {
  duplicatesState.compare = null;
  clearCompareUrls();
  elements.compareBody.replaceChildren();
}

/* -------------------------------------------------------------------------- */
/* locale                                                                     */
/* -------------------------------------------------------------------------- */

function applyLocale() {
  document.documentElement.lang = state.locale === 'zh' ? 'zh-CN' : 'en';
  document.title = t('title');
  document.querySelectorAll('[data-i18n]').forEach((node) => {
    node.textContent = t(node.dataset.i18n);
  });
  document.querySelectorAll('[data-i18n-placeholder]').forEach((node) => {
    node.placeholder = t(node.dataset.i18nPlaceholder);
  });
  document.querySelectorAll('[data-i18n-aria]').forEach((node) => {
    node.setAttribute('aria-label', t(node.dataset.i18nAria));
  });
  document.querySelectorAll('[data-i18n-title]').forEach((node) => {
    node.title = t(node.dataset.i18nTitle);
  });
  elements.languageButton.textContent = state.locale === 'zh' ? 'EN' : '中';
  elements.languageButton.setAttribute('aria-label', t('switchLanguage'));
  renderGalleryPicker();
  syncViewControls();
  renderShell();
  renderDirectories();
  renderDuplicatesDialog();
}

/* -------------------------------------------------------------------------- */
/* events                                                                     */
/* -------------------------------------------------------------------------- */

elements.addButton.onclick = pickDirectory;
elements.dialogAddButton.onclick = pickDirectory;
elements.galleryAddButton.onclick = () => (state.directories.length ? reconnectDirectories() : pickDirectory());
elements.manageButton.onclick = () => elements.directoryDialog.showModal();
elements.duplicatesButton.onclick = () => {
  elements.duplicatesDialog.showModal();
  renderDuplicatesDialog();
};
elements.duplicatesScanButton.onclick = () => scanDuplicates();
elements.duplicatesCancelButton.onclick = () => {
  duplicatesState.cancelled = true;
  setDuplicatesStatus(t('duplicatesCancelled'));
};
elements.duplicatesRestoreButton.onclick = () => restoreHidden();
elements.duplicatesCompareButton.onclick = () => {
  const selected = selectedImages();
  if (selected.length >= 2) openCompare(selected, selected[0].key);
};
elements.duplicatesHideSelectedButton.onclick = () => {
  if (!setHidden(selectedImages(), true)) return;
  duplicatesState.selected.clear();
  renderDuplicatesDialog();
};
elements.duplicatesTrashButton.onclick = async () => {
  const targets = selectedImages().filter((image) => image.absolutePath);
  if (!targets.length) return;
  await trashImages(targets);
  renderDuplicatesDialog();
};
elements.compareDialog.addEventListener('close', closeCompare);
elements.refreshButton.onclick = async () => {
  state.directories.forEach((directory) => {
    directory.scannedAt = 0;
  });
  imageCache.clear();
  subdirectoryHandles.clear();
  await loadGallery({ rescan: true });
  toast(t('indexRefreshed'));
};
elements.shuffleButton.onclick = () => reshuffle();
elements.favoriteFilter.onclick = () => {
  state.view.favoritesOnly = !state.view.favoritesOnly;
  // Favorites get a stable order (newest first); restore shuffle when leaving.
  if (state.view.favoritesOnly && state.view.sort === 'random') state.view.sort = 'favorited';
  if (!state.view.favoritesOnly && state.view.sort === 'favorited') state.view.sort = 'random';
  reshuffle();
};

/* ---- gallery toolbar ----------------------------------------------------- */

let searchTimer = null;

elements.searchInput.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.view.query = elements.searchInput.value;
    applyView();
  }, 160);
});
elements.kindFilter.onchange = () => {
  state.view.kind = elements.kindFilter.value;
  applyView();
};
elements.directoryFilter.onchange = () => {
  state.view.directoryId = elements.directoryFilter.value;
  applyView();
};
elements.sortSelect.onchange = () => {
  state.view.sort = elements.sortSelect.value;
  applyView();
};
elements.unseenFilter.onclick = () => {
  state.view.unseenOnly = !state.view.unseenOnly;
  applyView();
};
elements.resetSeenButton.onclick = () => resetSeen();

elements.shortcutsButton.onclick = () => elements.shortcutsDialog.showModal();
elements.slideshowButton.onclick = () => setSlideshow(!state.slideshow);
elements.lightboxVideo.addEventListener('ended', () => {
  if (state.slideshow && elements.lightbox.open) moveLightbox(1);
});
elements.languageButton.onclick = () => {
  state.locale = state.locale === 'zh' ? 'en' : 'zh';
  localStorage.setItem('locale', state.locale);
  applyLocale();
};

elements.galleryMenuButton.onclick = (event) => {
  event.stopPropagation();
  const open = elements.galleryMenu.hidden;
  elements.galleryMenu.hidden = !open;
  elements.galleryMenuButton.setAttribute('aria-expanded', String(open));
};
elements.newGalleryButton.onclick = () => {
  closeGalleryMenu();
  elements.galleryNameInput.value = '';
  elements.galleryDialog.showModal();
  elements.galleryNameInput.focus();
};
elements.galleryForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const name = elements.galleryNameInput.value.trim();
  if (!name) return;
  elements.galleryDialog.close();
  await createGallery(name);
});

document.addEventListener('click', (event) => {
  if (!event.target.closest('.gallery-switcher')) closeGalleryMenu();
  if (!event.target.closest('.gallery-menu') && pendingDeleteGallery) {
    pendingDeleteGallery = null;
    renderGalleryPicker();
  }
});

document.querySelectorAll('[data-close]').forEach((button) => {
  button.onclick = () => document.getElementById(button.dataset.close).close();
});

elements.lightbox.addEventListener('click', (event) => {
  if (event.target === elements.lightbox || event.target === elements.lightbox.querySelector('figure')) {
    elements.lightbox.close();
  }
});
elements.directoryDialog.addEventListener('click', (event) => {
  if (event.target === elements.directoryDialog) elements.directoryDialog.close();
});
elements.galleryDialog.addEventListener('click', (event) => {
  if (event.target === elements.galleryDialog) elements.galleryDialog.close();
});
elements.duplicatesDialog.addEventListener('click', (event) => {
  if (event.target === elements.duplicatesDialog) elements.duplicatesDialog.close();
});
elements.shortcutsDialog.addEventListener('click', (event) => {
  if (event.target === elements.shortcutsDialog) elements.shortcutsDialog.close();
});

/* ---- lightbox controls --------------------------------------------------- */

function toggleFavorite(image = state.shuffled[state.activeIndex]) {
  if (!image) return;
  const added = !state.favorites.has(image.key);
  if (added) {
    state.favorites.add(image.key);
    state.favoriteOrder.set(image.key, Date.now());
  } else {
    state.favorites.delete(image.key);
    state.favoriteOrder.delete(image.key);
  }
  persistFavorite(image, added);
  updateFavoriteButton(image);
}

elements.favoriteImage.onclick = () => toggleFavorite();

elements.zoomIn.onclick = () => zoomBy(0.25);
elements.zoomOut.onclick = () => zoomBy(-0.25);
let nativeWindowFullscreen = false;
let slideshowOwnsFullscreen = false;

function isFullscreenActive() {
  return Boolean(document.fullscreenElement) || nativeWindowFullscreen;
}

function updateFullscreenButton() {
  const active = isFullscreenActive();
  elements.fullscreenImage.classList.toggle('active', active);
  elements.fullscreenImage.setAttribute('aria-pressed', String(active));
}

/** Desktop builds fullscreen the native window first; browsers use the Fullscreen API. */
async function enterFullscreen() {
  if (isFullscreenActive()) return true;
  if (native.available() && (await native.setWindowFullscreen(true).catch(() => false))) {
    nativeWindowFullscreen = true;
    updateFullscreenButton();
    return true;
  }
  // A <dialog> cannot be fullscreened (the spec rejects it with
  // "Dialog elements are invalid"), so the document root goes fullscreen and
  // the modal lightbox in the top layer keeps covering the whole screen.
  const target = document.documentElement;
  const request = target.requestFullscreen || target.webkitRequestFullscreen;
  if (!request) return false;
  try {
    const result = request.call(target);
    if (result && typeof result.then === 'function') await result;
    return true;
  } catch {
    return false;
  }
}

async function exitFullscreen() {
  if (nativeWindowFullscreen) {
    nativeWindowFullscreen = false;
    await native.setWindowFullscreen(false).catch(() => false);
    updateFullscreenButton();
  }
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
}

async function toggleFullscreen() {
  if (isFullscreenActive()) {
    await exitFullscreen();
    return;
  }
  if (!(await enterFullscreen())) toast(t('fullscreenFailed'));
}

elements.fullscreenImage.onclick = () => toggleFullscreen();

document.addEventListener('fullscreenchange', () => {
  updateFullscreenButton();
  // Leaving fullscreen (Esc) while the slideshow owns it stops the slideshow too.
  if (!document.fullscreenElement && slideshowOwnsFullscreen) {
    slideshowOwnsFullscreen = false;
    if (state.slideshow) setSlideshow(false);
  }
});
elements.previousImage.onclick = () => moveLightbox(-1);
elements.nextImage.onclick = () => moveLightbox(1);

elements.lightboxImage.addEventListener('dblclick', () => {
  if (state.zoom === 1) {
    state.zoom = 2;
    applyZoom();
  } else {
    state.zoom = 1;
    state.panX = 0;
    state.panY = 0;
    applyZoom();
  }
});

elements.lightbox.addEventListener(
  'wheel',
  (event) => {
    event.preventDefault();
    zoomBy(event.deltaY < 0 ? 0.15 : -0.15);
  },
  { passive: false },
);

let panDrag = null;

elements.lightboxImage.addEventListener('pointerdown', (event) => {
  if (state.zoom <= 1) return;
  panDrag = { id: event.pointerId, x: event.clientX, y: event.clientY, panX: state.panX, panY: state.panY };
  elements.lightboxImage.setPointerCapture?.(event.pointerId);
  elements.lightboxImage.classList.add('is-panning');
});

elements.lightboxImage.addEventListener('pointermove', (event) => {
  if (!panDrag || event.pointerId !== panDrag.id) return;
  state.panX = panDrag.panX + (event.clientX - panDrag.x);
  state.panY = panDrag.panY + (event.clientY - panDrag.y);
  applyZoom();
});

['pointerup', 'pointercancel'].forEach((type) => {
  elements.lightboxImage.addEventListener(type, () => {
    if (!panDrag) return;
    panDrag = null;
    elements.lightboxImage.classList.remove('is-panning');
  });
});

elements.lightbox.addEventListener('close', closeLightbox);

function isTypingTarget(target) {
  if (!target || !target.tagName) return false;
  const tag = target.tagName.toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || target.isContentEditable;
}

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    closeGalleryMenu();
    return;
  }
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (isTypingTarget(event.target)) return;

  if (event.key === '?' || (event.key === '/' && event.shiftKey)) {
    event.preventDefault();
    if (elements.shortcutsDialog.open) elements.shortcutsDialog.close();
    else elements.shortcutsDialog.showModal();
    return;
  }
  if (event.key === '/' && !event.shiftKey && !elements.lightbox.open) {
    event.preventDefault();
    elements.searchInput.focus();
    elements.searchInput.select();
    return;
  }

  if (!elements.lightbox.open) return;
  const key = event.key.toLowerCase();
  if (event.key === 'ArrowLeft' || key === 'k') moveLightbox(-1);
  else if (event.key === 'ArrowRight' || key === 'j') moveLightbox(1);
  else if (event.key === ' ' && !elements.lightboxVideo.hidden) {
    event.preventDefault();
    if (elements.lightboxVideo.paused) elements.lightboxVideo.play().catch(() => {});
    else elements.lightboxVideo.pause();
  } else if (key === 'f') toggleFavorite();
  else if (key === 's') setSlideshow(!state.slideshow);
  else if (event.key === '+' || event.key === '=') zoomBy(0.25);
  else if (event.key === '-') zoomBy(-0.25);
  else if (event.key === '0') {
    state.zoom = 1;
    state.panX = 0;
    state.panY = 0;
    applyZoom();
  }
});

/* ---- infinite scroll & resize ------------------------------------------- */

const loadObserver = new IntersectionObserver(
  (entries) => {
    if (entries[0].isIntersecting) renderMore();
  },
  { rootMargin: '1200px 0px' },
);
loadObserver.observe(elements.loading);

let scrollTimer = null;
let loadFrame = 0;

window.addEventListener(
  'scroll',
  () => {
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => {
      if (state.pendingScroll !== null) return;
      sessionStorage.setItem(scrollKey(state.activeGallery), String(window.scrollY));
    }, 150);
    if (!loadFrame) {
      loadFrame = requestAnimationFrame(() => {
        loadFrame = 0;
        if (shouldLoadMore()) renderMore();
      });
    }
  },
  { passive: true },
);

let resizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    cardWidthCache = 0;
    ensureColumns();
    if (shouldLoadMore()) renderMore();
  }, 160);
});

window.addEventListener('beforeunload', () => {
  for (const url of coverUrls.values()) URL.revokeObjectURL(url);
  coverUrls.clear();
  nativeSubscriptions.forEach((unsubscribe) => unsubscribe());
  nativeSubscriptions = [];
  revokeObjectUrls();
  if (state.lightboxUrl) URL.revokeObjectURL(state.lightboxUrl);
});

/* ---- drag & drop -------------------------------------------------------- */

let dragDepth = 0;

window.addEventListener('dragenter', (event) => {
  event.preventDefault();
  dragDepth += 1;
  document.body.classList.add('dragging');
});
window.addEventListener('dragover', (event) => event.preventDefault());
window.addEventListener('dragleave', () => {
  dragDepth -= 1;
  if (dragDepth <= 0) {
    dragDepth = 0;
    document.body.classList.remove('dragging');
  }
});
window.addEventListener('drop', async (event) => {
  event.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dragging');
  const handles = await Promise.all(
    [...event.dataTransfer.items].map((item) => item.getAsFileSystemHandle?.()).filter(Boolean),
  );
  const directories = handles.filter((handle) => handle?.kind === 'directory');
  if (!directories.length) {
    toast(t('dropDirectory'));
    return;
  }
  let linked = false;
  for (const handle of directories) {
    if (await linkDirectory(handle)) linked = true;
  }
  if (linked) await loadGallery();
});

/* -------------------------------------------------------------------------- */
/* boot                                                                       */
/* -------------------------------------------------------------------------- */

async function init() {
  // Ask once so the browser does not evict folder handles and thumbnails.
  navigator.storage?.persist?.().catch(() => {});

  if (native.available()) {
    nativeSubscriptions = [
      native.onFolderChanged(scheduleRescan),
      native.onScanProgress(({ found }) => {
        if (state.loading) elements.imageCount.textContent = t('indexing')(found);
      }),
    ];
  }

  try {
    state.galleries = await loadGalleries();
  } catch {
    state.galleries = [{ id: 'default', name: '默认图库', createdAt: Date.now() }];
  }
  if (!state.galleries.some((gallery) => gallery.id === state.activeGallery)) {
    state.activeGallery = state.galleries[0].id;
    localStorage.setItem('activeGallery', state.activeGallery);
  }

  try {
    state.directories = await sourcesFor(state.activeGallery);
  } catch {
    state.directories = [];
  }
  state.directories.forEach((directory) => directoryMap.set(directory.id, directory));

  await loadSeen();
  await loadFavoritesFor(state.activeGallery);
  await migrateLocalFavorites();

  applyLocale();
  restoreScroll(Number(sessionStorage.getItem(scrollKey(state.activeGallery)) || 0));

  // The in-memory byte estimate starts at zero every session, so audit the
  // stored cache once (and enforce the budget) instead of only after writes.
  const auditThumbnails = () => trimThumbnailCache();
  if ('requestIdleCallback' in window) requestIdleCallback(auditThumbnails, { timeout: 4000 });
  else setTimeout(auditThumbnails, 2000);

  if (state.directories.length) await loadGallery();
}

init();
