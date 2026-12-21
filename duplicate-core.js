// Duplicate model for the active gallery: fingerprints, hashing, hidden/disposal actions and the scan.

import { confirmAction, directoryMap, elements, imageCache, state, t, toast } from './state.js';
import { dbGet, dbPut, getThumbnail, loadSources, pruneFingerprints, writeCachedIndex } from './db.js';
import { buildImages, dhashOfBlob, dhashOfFile, fileFor, fullHashOfFile, quickHashOfFile, removeFileByHandle } from './media.js';
import { collectImages, readIndexedImages, refreshSources, renderShell, scanDirectory, setImages } from './gallery.js';
import { groupExactDuplicates, groupSimilarImages, maxHammingDistance, sameImageSet, similarityLevelForDistance, sizeCollisions, thumbKeyFor } from './shared.js';
import * as native from './native.js';

export const duplicatesState = {
  running: false,
  cancelled: false,
  scanned: false,
  galleryId: null,
  exactGroups: [],
  similarGroups: [],
  selected: new Set(),
  compare: null,
  levelFilter: 'all',
  /** Groups currently shown by the similarity-level filter. */
  filteredGroups: [],
  /** How many groups the dialog currently renders (chunked list). */
  renderedGroups: 0,
};

/** cacheKey -> { quick?, full?, dhash?, width?, height?, flat? } */

/** cacheKey -> { quick?, full?, dhash?, width?, height?, flat? } */
export const fingerprintCache = new Map();

/** How many duplicate groups are appended per render chunk. */

/** Group array -> { level, distance } (invalidated naturally by pruning copies). */
const similarityInfoCache = new WeakMap();

export function similarityLevelLabel(level) {
  switch (level) {
    case 'high':
      return t('similarityLevelHigh');
    case 'medium':
      return t('similarityLevelMedium');
    case 'low':
      return t('similarityLevelLow');
    default:
      return t('similarityLevelExact');
  }
}

export function similarityInfoForGroup(group) {
  const cached = similarityInfoCache.get(group);
  if (cached) return cached;
  const hashes = [];
  for (const image of group) {
    const dhash = fingerprintCache.get(image.cacheKey)?.dhash;
    if (dhash) hashes.push(dhash);
  }
  const distance = maxHammingDistance(hashes);
  const info = { level: similarityLevelForDistance(distance), distance };
  similarityInfoCache.set(group, info);
  return info;
}

export function setDuplicatesStatus(text) {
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

/** Paths per native `hash_files` IPC call: quick mode only reads the edges. */

/** Paths per native `hash_files` IPC call: quick mode only reads the edges. */
const QUICK_HASH_BATCH = 128;

/** Paths per native `hash_files` IPC call: full mode reads whole files. */

/** Paths per native `hash_files` IPC call: full mode reads whole files. */
const FULL_HASH_BATCH = 24;

/** Paths per native `dhash_files` IPC call after the thumbnail cache misses. */

/** Paths per native `dhash_files` IPC call after the thumbnail cache misses. */
const DHASH_BATCH = 24;

/** Cached 320px thumbnails decoded in parallel on the JS side. */

/** Cached 320px thumbnails decoded in parallel on the JS side. */
const THUMBNAIL_HASH_CONCURRENCY = 4;

function positiveDimension(value) {
  return Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Dimensions to remember for a fingerprint: the natural size already known
 * for the image wins, otherwise the cached 320px record (which stores the
 * natural size reported by the thumbnail generator), then the decoder's own.
 */

function fingerprintDimensions(image, fallback) {
  const width = positiveDimension(image.width);
  const height = positiveDimension(image.height);
  if (width && height) return { width, height };
  return { width: fallback?.width, height: fallback?.height };
}

/**
 * Tries to derive the perceptual fingerprint from the cached 320px thumbnail
 * so the original never has to be decoded again. Returns false when there is
 * no usable cache entry and the caller should fall back to decoding the file.
 */

async function perceptualFromCachedThumb(image) {
  const cached = await getThumbnail(thumbKeyFor(image.cacheKey, 320)).catch(() => null);
  if (!cached?.blob) return false;
  const result = await dhashOfBlob(cached.blob).catch(() => null);
  if (!result) return false;
  const hasStoredSize = positiveDimension(cached.width) && positiveDimension(cached.height);
  rememberFingerprint(image, {
    dhash: result.dhash,
    ...fingerprintDimensions(image, hasStoredSize ? cached : result),
    flat: result.flat,
  });
  return true;
}

async function computeQuickHashes(images, onProgress) {
  const total = images.length;
  let done = 0;
  if (!total || duplicatesState.cancelled) return;
  const nativeImages = images.filter((image) => image.absolutePath);
  const fileImages = images.filter((image) => !image.absolutePath);
  // Native hashing is batched so a huge library never blocks one giant IPC
  // call and cancellation is observed between batches.
  for (let start = 0; start < nativeImages.length; start += QUICK_HASH_BATCH) {
    if (duplicatesState.cancelled) return;
    const chunk = nativeImages.slice(start, start + QUICK_HASH_BATCH);
    const hashes = await native.hashFiles(chunk.map((image) => image.absolutePath), false).catch(() => []);
    chunk.forEach((image, index) => {
      if (hashes[index]) rememberFingerprint(image, { quick: hashes[index] });
    });
    done += chunk.length;
    onProgress?.(done, total);
  }
  await mapLimit(fileImages, 4, async (image) => {
    if (duplicatesState.cancelled) return;
    const file = await fileFor(image).catch(() => null);
    if (file) {
      const quick = await quickHashOfFile(file).catch(() => null);
      if (quick) rememberFingerprint(image, { quick });
    }
    done += 1;
    onProgress?.(done, total);
  });
}

async function computeFullHashes(images, onProgress) {
  const total = images.length;
  let done = 0;
  if (!total || duplicatesState.cancelled) return;
  const nativeImages = images.filter((image) => image.absolutePath);
  const fileImages = images.filter((image) => !image.absolutePath);
  for (let start = 0; start < nativeImages.length; start += FULL_HASH_BATCH) {
    if (duplicatesState.cancelled) return;
    const chunk = nativeImages.slice(start, start + FULL_HASH_BATCH);
    const hashes = await native.hashFiles(chunk.map((image) => image.absolutePath), true).catch(() => []);
    chunk.forEach((image, index) => {
      if (hashes[index]) rememberFingerprint(image, { full: hashes[index] });
    });
    done += chunk.length;
    onProgress?.(done, total);
  }
  await mapLimit(fileImages, 2, async (image) => {
    if (duplicatesState.cancelled) return;
    const file = await fileFor(image).catch(() => null);
    if (file) {
      const full = await fullHashOfFile(file).catch(() => null);
      if (full) rememberFingerprint(image, { full });
    }
    done += 1;
    onProgress?.(done, total);
  });
}

async function computePerceptualHashes(images, onProgress) {
  const total = images.length;
  let done = 0;
  if (!total || duplicatesState.cancelled) return;
  const nativeImages = images.filter((image) => image.absolutePath);
  const fileImages = images.filter((image) => !image.absolutePath);

  // Native images: reuse the cached 320px thumbnail whenever possible; only
  // the misses need `native.dhashFiles` (batched, 12-24 paths per call).
  const misses = [];
  await mapLimit(
    nativeImages.map((image, index) => ({ image, index })),
    THUMBNAIL_HASH_CONCURRENCY,
    async ({ image, index }) => {
      if (duplicatesState.cancelled) return;
      if (await perceptualFromCachedThumb(image)) {
        done += 1;
        onProgress?.(done);
        return;
      }
      misses.push({ image, index });
    },
  );
  if (duplicatesState.cancelled) return;

  // Keep the original order for the Rust calls (and the progress footer).
  misses.sort((left, right) => left.index - right.index);
  for (let start = 0; start < misses.length; start += DHASH_BATCH) {
    if (duplicatesState.cancelled) return;
    const chunk = misses.slice(start, start + DHASH_BATCH);
    const results = await native.dhashFiles(chunk.map((item) => item.image.absolutePath)).catch(() => []);
    results.forEach((result, index) => {
      if (!result?.hash) return;
      const { image } = chunk[index];
      rememberFingerprint(image, {
        dhash: result.hash,
        ...fingerprintDimensions(image, result),
        flat: result.flat,
      });
    });
    done += chunk.length;
    onProgress?.(done);
  }

  // Browser (File System Access) images: same cache-first strategy, falling
  // back to decoding the original file with `dhashOfFile`.
  await mapLimit(fileImages, 2, async (image) => {
    if (duplicatesState.cancelled) return;
    if (!(await perceptualFromCachedThumb(image))) {
      const file = await fileFor(image).catch(() => null);
      if (file) {
        const result = await dhashOfFile(file).catch(() => null);
        if (result) {
          rememberFingerprint(image, {
            dhash: result.dhash,
            ...fingerprintDimensions(image, result),
            flat: result.flat,
          });
        }
      }
    }
    done += 1;
    onProgress?.(done);
  });
}

/**
 * Canonical key for a native path (folder or file). Windows paths are
 * case-insensitive and accept either separator; POSIX paths only fold
 * duplicate separators and trailing slashes. Only equal keys mean the same
 * path — a shared prefix (e.g. `C:\Photos` vs `C:\Photos2`) never does.
 */

function nativePathKey(path) {
  if (typeof path !== 'string') return '';
  let value = path.trim();
  if (!value) return '';
  // Drive paths (`C:\...` / `C:/...`) and UNC paths (`\\server\share` or
  // `//server/share`) are the Windows spellings.
  const windows = /^[A-Za-z]:[\\/]/.test(value) || /^[\\/]{2}/.test(value);
  if (!windows) {
    value = value.replace(/\/+/g, '/');
    return value.length > 1 ? value.replace(/\/+$/, '') : value;
  }
  // `\\?\C:\...` / `\\?\UNC\server\share` are the extended-length spellings
  // of the same paths; drop the prefix before collapsing separators (the
  // prefix itself contains a doubled separator).
  if (/^[\\/]{2}\?[\\/]/.test(value)) {
    const rest = value.slice(4);
    value = /^unc[\\/]/i.test(rest) ? `\\\\${rest.slice(4)}` : rest;
  }
  value = value.replace(/[\\/]+/g, '\\').replace(/\\+$/, '');
  if (/^[A-Za-z]:$/.test(value)) value += '\\';
  return value.toLowerCase();
}

/** Directory ids whose images were read by the latest `collectLibraryImages`. */

/** Directory ids whose images were read by the latest `collectLibraryImages`. */
let lastCollectedDirectoryIds = [];

/** Images from the active gallery only; other galleries never enter the scan. */

/** Images from the active gallery only; other galleries never enter the scan. */
async function collectLibraryImages(onProgress) {
  lastCollectedDirectoryIds = [];
  let sources = [];
  try {
    sources = (await loadSources()).filter(
      (source) => source.enabled !== false && source.galleryId === state.activeGallery,
    );
  } catch {
    sources = [];
  }
  const collected = [];
  const seen = new Set();
  const collectedDirectoryIds = [];
  const seenNativePaths = new Set();
  const seenHandles = [];
  const seenAbsolutePaths = new Set();
  let processed = 0;
  let reportedImages = 0;
  const reportProgress = (images = collected.length) => {
    reportedImages = Math.max(reportedImages, images);
    onProgress?.(processed, sources.length, reportedImages);
  };

  for (const source of sources) {
    if (duplicatesState.cancelled) break;
    reportProgress();

    // The same folder can be linked twice inside one gallery; the duplicate
    // source is skipped so one physical file is not reported as its own
    // duplicate.
    const nativeKey = source.kind === 'path' && source.path ? nativePathKey(source.path) : '';
    if (nativeKey) {
      if (seenNativePaths.has(nativeKey)) {
        processed += 1;
        reportProgress();
        continue;
      }
      seenNativePaths.add(nativeKey);
    } else if (source.handle) {
      let duplicateHandle = false;
      for (const previous of seenHandles) {
        try {
          if (typeof previous?.isSameEntry === 'function' && (await previous.isSameEntry(source.handle))) {
            duplicateHandle = true;
            break;
          }
        } catch {
          /* a stale handle cannot be compared: keep the new source */
        }
      }
      if (duplicateHandle) {
        processed += 1;
        reportProgress();
        continue;
      }
      seenHandles.push(source.handle);
    }

    let images = imageCache.get(source.id);
    if (!images) {
      images = await readIndexedImages(source);
      if (!images) {
        try {
          const entries = await scanDirectory(source, (found) => reportProgress(collected.length + found));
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
    collectedDirectoryIds.push(source.id);
    for (const image of images) {
      if (seen.has(image.key)) continue;
      // Nested native sources (e.g. `C:\Photos` and `C:\Photos\Sub`) give the
      // same file different keys; its absolute path still identifies it.
      const absoluteKey = image.absolutePath ? nativePathKey(image.absolutePath) : '';
      if (absoluteKey) {
        if (seenAbsolutePaths.has(absoluteKey)) continue;
        seenAbsolutePaths.add(absoluteKey);
      }
      seen.add(image.key);
      collected.push({
        ...image,
        galleryId: source.galleryId,
      });
    }
    processed += 1;
    reportProgress();
  }
  lastCollectedDirectoryIds = collectedDirectoryIds;
  return collected;
}

export function persistHiddenState() {
  localStorage.setItem('hiddenKeys', JSON.stringify([...state.hidden]));
  const active = state.directories.filter((directory) => directory.enabled !== false);
  const next = collectImages(active);
  if (!sameImageSet(next, state.images)) setImages(next);
  renderShell();
}

/** Hides (or unhides) a list of images; returns true when something changed. */

/** Hides (or unhides) a list of images; returns true when something changed. */
export function setHidden(images, hidden) {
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

export function selectedImages() {
  const wanted = duplicatesState.selected;
  const found = [];
  const seen = new Set();
  for (const group of [...duplicatesState.exactGroups, ...duplicatesState.similarGroups]) {
    for (const image of group) {
      if (!wanted.has(image.key) || seen.has(image.key)) continue;
      // A representative of an exact group can also appear in a similar group;
      // one image must still only count once in the selection actions.
      seen.add(image.key);
      found.push(image);
    }
  }
  return found;
}

/** Drops removed images from the duplicate groups and the compare view. */

/** Drops removed images from the duplicate groups and the compare view. */
export function pruneDuplicates(removedKeys) {
  const prune = (groups) =>
    groups.map((group) => group.filter((image) => !removedKeys.has(image.key))).filter((group) => group.length > 1);
  duplicatesState.exactGroups = prune(duplicatesState.exactGroups);
  duplicatesState.similarGroups = prune(duplicatesState.similarGroups);
  for (const key of removedKeys) duplicatesState.selected.delete(key);
  if (duplicatesState.compare) {
    const previous = duplicatesState.compare;
    const group = previous.group.filter((image) => !removedKeys.has(image.key));
    if (group.length > 1) {
      const keepKeys = new Set(
        [...(previous.keepKeys || [])].filter((key) => group.some((image) => image.key === key)),
      );
      if (!keepKeys.size) keepKeys.add(suggestedKeepKey(group) || group[0].key);
      duplicatesState.compare = { group, keepKeys };
    } else {
      duplicatesState.compare = null;
      if (elements.compareDialog.open) elements.compareDialog.close();
    }
  }
}

export function disposalKind(image) {
  if (image.absolutePath && native.available()) return 'trash';
  const source = directoryMap.get(image.directoryId);
  return source?.handle || image.handle ? 'delete' : null;
}

export function disposalPlan(images) {
  const targets = images.filter((image) => disposalKind(image));
  let trash = 0;
  let remove = 0;
  for (const image of targets) {
    if (disposalKind(image) === 'trash') trash += 1;
    else remove += 1;
  }
  return { targets, trash, remove };
}

export function confirmDisposal({ trash, remove }) {
  if (remove > 0 && trash > 0) return confirmAction(t('confirmMixedDelete')(trash, remove));
  if (remove > 0) return confirmAction(t('confirmPermanentDelete')(remove));
  return confirmAction(t('confirmTrash')(trash));
}

export async function disposeImages(targets) {
  const trash = targets.filter((image) => disposalKind(image) === 'trash');
  const remove = targets.filter((image) => disposalKind(image) === 'delete');
  const succeeded = [];
  let trashFailed = 0;
  let deleteFailed = 0;
  if (trash.length) {
    const results = await native.trashFiles(trash.map((image) => image.absolutePath)).catch(() => null);
    if (!results) {
      trashFailed += trash.length;
    } else {
      trash.forEach((image, index) => {
        if (results[index]) trashFailed += 1;
        else succeeded.push(image);
      });
    }
  }
  for (const image of remove) {
    const source = directoryMap.get(image.directoryId);
    try {
      await removeFileByHandle(source, image.relativePath);
      succeeded.push(image);
    } catch {
      deleteFailed += 1;
    }
  }
  return { succeeded, trashFailed, deleteFailed };
}

export function toastDisposal({ succeeded, trashFailed, deleteFailed }) {
  const trashed = succeeded.filter((image) => disposalKind(image) === 'trash').length;
  const deleted = succeeded.filter((image) => disposalKind(image) === 'delete').length;
  if (trashed && deleted) toast(t('duplicatesTrashedAndDeleted')(trashed, deleted));
  else if (deleted) toast(t('duplicatesDeleted')(deleted));
  else if (trashed) toast(t('duplicatesTrashed')(trashed));
  if (deleteFailed) toast(t('duplicatesDeleteFailed')(deleteFailed));
  else if (trashFailed) toast(t('duplicatesTrashFailed')(trashFailed));
}

export async function trashImages(images) {
  const plan = disposalPlan(images);
  if (!plan.targets.length) return;
  const confirmed = await confirmDisposal(plan);
  if (!confirmed) return;
  const result = await disposeImages(plan.targets);
  if (result.succeeded.length) {
    const removedKeys = new Set(result.succeeded.map((image) => image.key));
    for (const image of result.succeeded) state.hidden.delete(image.key);
    persistHiddenState();
    pruneDuplicates(removedKeys);
    await refreshSources([...new Set(result.succeeded.map((image) => image.directoryId))]);
  }
  toastDisposal(result);
  notifyDuplicatesChanged();
}

async function pruneLibraryFingerprints(library, directoryIds) {
  const validKeys = new Set(library.map((image) => image.cacheKey));
  const ids = [...new Set(directoryIds?.length ? directoryIds : library.map((image) => image.directoryId))];
  if (!ids.length) return 0;
  const removed = await pruneFingerprints(ids, validKeys);
  const prefixes = ids.map((id) => `${id}:`);
  for (const cacheKey of [...fingerprintCache.keys()]) {
    if (validKeys.has(cacheKey)) continue;
    if (prefixes.some((prefix) => cacheKey.startsWith(prefix))) fingerprintCache.delete(cacheKey);
  }
  return removed;
}


/** Thumbnail for a duplicate row: memory -> cached 320 -> generate on demand. */

export function suggestedKeepKey(images) {
  if (images.length < 2) return null;
  const scored = images.map((image) => {
    const record = fingerprintCache.get(image.cacheKey) || {};
    const width = Number(record.width) || 0;
    const height = Number(record.height) || 0;
    return {
      key: image.key,
      pixels: width > 0 && height > 0 ? width * height : 0,
      size: Number(image.size) || 0,
    };
  });

  const uniqueLargest = (pool, field) => {
    let best = null;
    let bestValue = 0;
    let tied = false;
    for (const item of pool) {
      const value = item[field];
      if (value <= 0) continue;
      if (value > bestValue) {
        best = item;
        bestValue = value;
        tied = false;
      } else if (value === bestValue) {
        tied = true;
      }
    }
    return best && !tied ? best.key : null;
  };

  const maxPixels = Math.max(...scored.map((item) => item.pixels));
  if (maxPixels > 0) {
    const sharpest = scored.filter((item) => item.pixels === maxPixels);
    if (sharpest.length === 1) return sharpest[0].key;
    // Same resolution (identical copies or a re-encode): fall back to file
    // size and only badge a unique largest file.
    return uniqueLargest(sharpest, 'size');
  }
  // No usable resolution in the fingerprints: file size is all we can compare.
  return uniqueLargest(scored, 'size');
}

export async function scanDuplicates() {
  if (duplicatesState.running) return;
  const scanGalleryId = state.activeGallery;
  duplicatesState.galleryId = scanGalleryId;
  duplicatesState.running = true;
  duplicatesState.cancelled = false;
  duplicatesState.scanned = false;
  duplicatesState.exactGroups = [];
  duplicatesState.similarGroups = [];
  duplicatesState.levelFilter = 'all';
  duplicatesState.filteredGroups = [];
  duplicatesState.renderedGroups = 0;
  notifyDuplicatesChanged();
  setDuplicatesStatus(t('duplicatesScanning'));

  try {
    duplicatesState.selected.clear();
    const library = await collectLibraryImages((done, total, images) => {
      setDuplicatesStatus(t('duplicatesPreparing')(done, total, images));
    });
    if (duplicatesState.cancelled || state.activeGallery !== scanGalleryId) return;

    // Fingerprints of edited or deleted files can never be hit again: drop the
    // stale rows for the folders that were just read (storage + memory).
    await pruneLibraryFingerprints(library, lastCollectedDirectoryIds);
    if (duplicatesState.cancelled || state.activeGallery !== scanGalleryId) return;

    const images = library.filter((image) => !state.hidden.has(image.key));

    // --- byte-identical: only files sharing a size can be identical --------
    const candidates = sizeCollisions(images);
    const missingQuick = [];
    for (const image of candidates) {
      if (duplicatesState.cancelled) return;
      const record = await loadFingerprint(image);
      if (!record?.quick) missingQuick.push(image);
    }
    if (missingQuick.length) {
      setDuplicatesStatus(t('duplicatesHashing')(0, missingQuick.length));
      await computeQuickHashes(missingQuick, (done, total) => {
        setDuplicatesStatus(t('duplicatesHashing')(done, total));
      });
      if (duplicatesState.cancelled) return;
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
      if (duplicatesState.cancelled) return;
      const record = await loadFingerprint(image);
      if (!record?.full) missingFull.push(image);
    }
    if (missingFull.length) {
      setDuplicatesStatus(t('duplicatesHashing')(0, missingFull.length));
      await computeFullHashes(missingFull, (done, total) => {
        setDuplicatesStatus(t('duplicatesHashing')(done, total));
      });
      if (duplicatesState.cancelled) return;
    }

    const exactItems = quickCollisions
      .map((image) => ({ image, full: fingerprintCache.get(image.cacheKey)?.full }))
      .filter((item) => item.full);
    const exactGroups = groupExactDuplicates(exactItems).map((group) => group.map((item) => item.image));

    // --- perceptual (visual) similarity ------------------------------------
    const imageOnly = images.filter((image) => image.kind !== 'video');
    const missingDhash = [];
    for (const image of imageOnly) {
      if (duplicatesState.cancelled) return;
      const record = await loadFingerprint(image);
      if (!record?.dhash) missingDhash.push(image);
    }
    if (missingDhash.length) {
      setDuplicatesStatus(t('duplicatesHashing')(0, missingDhash.length));
      await computePerceptualHashes(missingDhash, (done) => {
        setDuplicatesStatus(t('duplicatesHashing')(done, missingDhash.length));
      });
      if (duplicatesState.cancelled) return;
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
    if (duplicatesState.cancelled || state.activeGallery !== scanGalleryId) return;
    duplicatesState.exactGroups = exactGroups;
    duplicatesState.similarGroups = similarGroups;
    duplicatesState.scanned = true;
  } catch {
    setDuplicatesStatus(t('duplicatesFailed'));
  } finally {
    duplicatesState.running = false;
    notifyDuplicatesChanged();
  }
}

/* -------------------------------------------------------------------------- */
/* cross-module hooks                                                         */
/* -------------------------------------------------------------------------- */

let workspaceRenderer = null;
let compareRefresher = null;

/** Registered by the workspace module so model actions can refresh its list. */
export function setWorkspaceRenderer(renderer) {
  workspaceRenderer = renderer;
}

/** Registered by the compare module so it refreshes when duplicates change. */
export function setCompareRefresher(refresher) {
  compareRefresher = refresher;
}

/** Re-renders the workspace and refreshes the compare dialog when it is open. */
export function notifyDuplicatesChanged() {
  workspaceRenderer?.();
  compareRefresher?.();
}
