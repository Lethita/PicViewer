// Duplicate detection within the active gallery, compare view and file disposition.

import { confirmAction, directoryMap, elements, imageCache, objectUrlFor, objectUrls, rememberObjectUrl, state, t, toast } from './state.js';
import { dbGet, dbPut, getThumbnail, loadSources, pruneFingerprints, putThumbnail, writeCachedIndex } from './db.js';
import { buildImages, dhashOfBlob, dhashOfFile, fileFor, fullHashOfFile, makeThumbnail, quickHashOfFile, removeFileByHandle } from './media.js';
import { collectImages, readIndexedImages, refreshSources, renderShell, scanDirectory, setImages } from './gallery.js';
import { formatBytes, groupExactDuplicates, groupSimilarImages, hammingDistanceHex, maxHammingDistance, sameImageSet, similarityLevelForDistance, sizeCollisions, thumbKeyFor } from './shared.js';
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
};

/** cacheKey -> { quick?, full?, dhash?, width?, height?, flat? } */
export const fingerprintCache = new Map();

/** How many duplicate groups are appended per render chunk. */
export const DUPLICATE_GROUP_CHUNK = 30;

/** How many groups the dialog currently shows; kept across action re-renders. */
let duplicatesRenderedGroups = 0;

let duplicatesMoreObserver = null;

let duplicateThumbObserver = null;

/** Row image -> { image, glyph } for the lazy duplicate-row thumbnail loader. */
const duplicateRowTargets = new WeakMap();

/** Groups currently shown by the similarity-level filter. */
let duplicatesFilteredGroups = [];

/** Group array -> { level, distance } (invalidated naturally by pruning copies). */
const similarityInfoCache = new WeakMap();

function similarityLevelLabel(level) {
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

function similarityInfoForGroup(group) {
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

export async function loadFingerprint(image) {
  const cached = fingerprintCache.get(image.cacheKey);
  if (cached) return cached;
  const stored = await dbGet('fingerprints', image.cacheKey).catch(() => null);
  if (stored) fingerprintCache.set(image.cacheKey, stored);
  return stored || null;
}

export function rememberFingerprint(image, patch) {
  const next = { ...(fingerprintCache.get(image.cacheKey) || {}), ...patch };
  fingerprintCache.set(image.cacheKey, next);
  dbPut('fingerprints', next, image.cacheKey).catch(() => {});
  return next;
}

/** Runs `worker` over `items` with bounded concurrency; stops when cancelled. */
export async function mapLimit(items, limit, worker) {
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
export const QUICK_HASH_BATCH = 128;

/** Paths per native `hash_files` IPC call: full mode reads whole files. */
export const FULL_HASH_BATCH = 24;

/** Paths per native `dhash_files` IPC call after the thumbnail cache misses. */
export const DHASH_BATCH = 24;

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

export async function computeQuickHashes(images, onProgress) {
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

export async function computeFullHashes(images, onProgress) {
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

export async function computePerceptualHashes(images, onProgress) {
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
let lastCollectedDirectoryIds = [];

/** Images from the active gallery only; other galleries never enter the scan. */
export async function collectLibraryImages(onProgress) {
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

export function toggleHidden(image) {
  setHidden([image], !state.hidden.has(image.key));
  renderDuplicatesDialog();
  if (elements.compareDialog.open) renderCompare();
}

/** Keeps one member of a duplicate group and hides the rest. */
export function keepOnly(image, group) {
  setHidden(
    group.filter((other) => other.key !== image.key),
    true,
  );
  // Keeping an image should leave it visible even if it was hidden before.
  setHidden([image], false);
  duplicatesState.selected.clear();
  renderDuplicatesDialog();
  if (elements.compareDialog.open) renderCompare();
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

function disposalKind(image) {
  if (image.absolutePath && native.available()) return 'trash';
  const source = directoryMap.get(image.directoryId);
  return source?.handle || image.handle ? 'delete' : null;
}

function disposalPlan(images) {
  const targets = images.filter((image) => disposalKind(image));
  let trash = 0;
  let remove = 0;
  for (const image of targets) {
    if (disposalKind(image) === 'trash') trash += 1;
    else remove += 1;
  }
  return { targets, trash, remove };
}

function confirmDisposal({ trash, remove }) {
  if (remove > 0 && trash > 0) return confirmAction(t('confirmMixedDelete')(trash, remove));
  if (remove > 0) return confirmAction(t('confirmPermanentDelete')(remove));
  return confirmAction(t('confirmTrash')(trash));
}

async function disposeImages(targets) {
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

function toastDisposal({ succeeded, trashFailed, deleteFailed }) {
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
  renderDuplicatesDialog();
  if (elements.compareDialog.open) renderCompare();
}

export function restoreHidden() {
  if (!state.hidden.size) return;
  state.hidden.clear();
  localStorage.removeItem('hiddenKeys');
  const active = state.directories.filter((directory) => directory.enabled !== false);
  setImages(collectImages(active));
  renderShell();
  renderDuplicatesDialog();
}

/**
 * Drops fingerprint rows (IndexedDB and memory) that no longer match a file in
 * the collected library. Only the directories that were actually read are
 * considered, so disabled or unrelated folders keep their cache.
 */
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
  duplicatesFilteredGroups = [];
  duplicatesRenderedGroups = 0;
  renderDuplicatesDialog();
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
    renderDuplicatesDialog();
  }
}

/** Thumbnail for a duplicate row: memory -> cached 320 -> generate on demand. */
export async function rowThumbnailUrl(image) {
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

function ensureDuplicateThumbObserver() {
  if (duplicateThumbObserver) return duplicateThumbObserver;
  duplicateThumbObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const img = entry.target;
        if (!img.isConnected) {
          duplicateThumbObserver.unobserve(img);
          continue;
        }
        if (entry.isIntersecting) loadDuplicateThumb(img);
        else releaseDuplicateThumb(img);
      }
    },
    { root: elements.duplicatesList, rootMargin: '320px 0px' },
  );
  return duplicateThumbObserver;
}

function loadDuplicateThumb(img) {
  const target = duplicateRowTargets.get(img);
  if (!target) return;
  const state = img.dataset.thumbState;
  if (state === 'loading' || state === 'loaded' || state === 'empty') return;
  img.dataset.thumbState = 'loading';
  rowThumbnailUrl(target.image)
    .then((url) => {
      if (!img.isConnected || img.dataset.thumbState !== 'loading') return;
      if (!url) {
        img.dataset.thumbState = 'empty';
        target.glyph.hidden = false;
        return;
      }
      img.dataset.thumbState = 'loaded';
      img.src = url;
    })
    .catch(() => {
      if (img.dataset.thumbState !== 'loading') return;
      img.dataset.thumbState = 'empty';
      target.glyph.hidden = false;
    });
}

function releaseDuplicateThumb(img) {
  if (!duplicateRowTargets.has(img)) return;
  const state = img.dataset.thumbState;
  if (state === 'released') return;
  if (state === 'loading') {
    // Invalidate the in-flight load so it cannot paint after the row left view.
    img.dataset.thumbState = 'released';
    return;
  }
  if (state !== 'loaded') return;
  img.removeAttribute('src');
  img.dataset.thumbState = 'released';
  const target = duplicateRowTargets.get(img);
  if (target) target.glyph.hidden = false;
}

export function createDuplicateRow(image, group) {
  const hidden = state.hidden.has(image.key);
  const suggestedKey = suggestedKeepKey(group);
  const row = document.createElement('div');
  row.className = `duplicate-row${hidden ? ' is-hidden' : ''}`;
  row.onclick = (event) => {
    if (event.target instanceof Element && event.target.closest('input,button')) return;
    openCompare(group, image.key);
  };

  const check = document.createElement('input');
  check.type = 'checkbox';
  check.className = 'duplicate-check';
  check.checked = duplicatesState.selected.has(image.key);
  check.dataset.imageKey = image.key;
  check.setAttribute('aria-label', image.name);
  check.onchange = () => {
    if (check.checked) duplicatesState.selected.add(image.key);
    else duplicatesState.selected.delete(image.key);
    syncDuplicateSelectionDom();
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
  img.decoding = 'async';
  img.addEventListener('load', () => {
    glyph.hidden = true;
  });
  img.addEventListener('error', () => {
    img.dataset.thumbState = 'empty';
    img.removeAttribute('src');
    glyph.hidden = false;
  });
  thumb.append(img, glyph);
  if (image.kind === 'video') {
    img.dataset.thumbState = 'empty';
  } else {
    img.dataset.thumbState = 'idle';
    duplicateRowTargets.set(img, { image, glyph });
    ensureDuplicateThumbObserver().observe(img);
  }

  const info = document.createElement('div');
  info.className = 'duplicate-info';
  const titleRow = document.createElement('div');
  titleRow.className = 'duplicate-title-row';
  const name = document.createElement('div');
  name.className = 'duplicate-name';
  name.textContent = image.name;
  titleRow.appendChild(name);
  if (image.key === suggestedKey) {
    const badge = document.createElement('span');
    badge.className = 'duplicate-badge is-suggested';
    badge.textContent = t('compareSuggestedKeep');
    badge.title = t('compareSuggestedKeepHint');
    titleRow.appendChild(badge);
  }
  if (hidden) {
    const badge = document.createElement('span');
    badge.className = 'duplicate-badge is-hidden';
    badge.textContent = t('duplicatesHidden');
    titleRow.appendChild(badge);
  }
  const detail = document.createElement('div');
  detail.className = 'duplicate-detail';
  const record = fingerprintCache.get(image.cacheKey) || {};
  const dimensions = record.width > 0 && record.height > 0 ? `${record.width}×${record.height} · ` : '';
  detail.textContent = `${image.path} · ${dimensions}${formatBytes(image.size || 0)}`;
  info.append(titleRow, detail);

  row.append(check, thumb, info);
  return row;
}

/** Updates the footer buttons without rebuilding the list (keeps scroll). */
export function renderDuplicatesActions() {
  if (!elements.duplicatesList) return;
  const selected = selectedImages();
  elements.duplicatesCompareButton.hidden = duplicatesState.running || selected.length < 2;
  elements.duplicatesCompareButton.disabled = selected.length < 2;
  elements.duplicatesCompareButton.textContent = t('duplicatesCompareSelected')(selected.length);
  elements.duplicatesHideSelectedButton.hidden = duplicatesState.running || selected.length === 0;
  elements.duplicatesHideSelectedButton.textContent = t('duplicatesHideSelected')(selected.length);
  const disposable = selected.filter((image) => disposalKind(image));
  const permanent = disposable.some((image) => disposalKind(image) === 'delete');
  elements.duplicatesTrashButton.hidden = duplicatesState.running || disposable.length === 0;
  elements.duplicatesTrashButton.textContent = permanent
    ? t('duplicatesDeleteSelected')(disposable.length)
    : t('duplicatesTrashSelected')(disposable.length);
  renderDuplicatesBatchControls();
}

function renderDuplicatesBatchControls() {
  const selectAll = elements.duplicatesSelectAllButton;
  const keepBest = elements.duplicatesKeepBestButton;
  const keepBestTrash = elements.duplicatesKeepBestTrashButton;
  if (!selectAll || !keepBest) return;
  const available =
    duplicatesState.scanned && !duplicatesState.running && duplicatesFilteredGroups.length > 0;
  selectAll.hidden = !available;
  keepBest.hidden = !available;
  if (keepBestTrash) keepBestTrash.hidden = !available;
  if (!available) return;
  const selectable = duplicatesFilteredGroups.flat();
  const allSelected =
    selectable.length > 0 && selectable.every((image) => duplicatesState.selected.has(image.key));
  selectAll.textContent = allSelected ? t('duplicatesClearSelection') : t('duplicatesSelectAll');
  selectAll.dataset.mode = allSelected ? 'clear' : 'all';
  const hideable = duplicatesFilteredGroups.reduce(
    (total, group) => total + Math.max(0, group.length - 1),
    0,
  );
  keepBest.textContent = t('duplicatesKeepBestAll')(duplicatesFilteredGroups.length);
  keepBest.disabled = hideable === 0;
  keepBest.dataset.hideable = String(hideable);
  if (keepBestTrash) {
    let canDispose = false;
    let permanent = false;
    for (const group of duplicatesFilteredGroups) {
      const bestKey = keeperKeyForGroup(group);
      for (const image of group) {
        if (image.key === bestKey) continue;
        const kind = disposalKind(image);
        if (!kind) continue;
        canDispose = true;
        if (kind === 'delete') permanent = true;
      }
    }
    keepBestTrash.hidden = !canDispose;
    keepBestTrash.disabled = !canDispose || hideable === 0;
    keepBestTrash.textContent = permanent
      ? t('duplicatesKeepBestDeleteAll')(duplicatesFilteredGroups.length)
      : t('duplicatesKeepBestTrashAll')(duplicatesFilteredGroups.length);
  }
}

function syncDuplicateSelectionDom() {
  const list = elements.duplicatesList;
  if (list) {
    for (const section of list.querySelectorAll('.duplicate-group')) {
      const checks = [...section.querySelectorAll('.duplicate-check')];
      let selectedCount = 0;
      for (const check of checks) {
        const selected = duplicatesState.selected.has(check.dataset.imageKey);
        check.checked = selected;
        if (selected) selectedCount += 1;
      }
      const groupCheck = section.querySelector('.duplicate-group-check');
      if (groupCheck) {
        groupCheck.checked = checks.length > 0 && selectedCount === checks.length;
        groupCheck.indeterminate = selectedCount > 0 && selectedCount < checks.length;
      }
    }
  }
  renderDuplicatesActions();
}

function keeperKeyForGroup(group) {
  return suggestedKeepKey(group) || group[0]?.key || null;
}

function offerHiddenUndo(snapshot, message) {
  toast(message, {
    label: t('undo'),
    onClick: () => {
      state.hidden = new Set(snapshot);
      persistHiddenState();
      renderDuplicatesDialog();
    },
  });
}

async function keepOnePerFilteredGroup() {
  const groups = duplicatesFilteredGroups.filter((group) => group.length > 1);
  if (!groups.length) return;
  const hideCount = groups.reduce((total, group) => total + group.length - 1, 0);
  const confirmed = await confirmAction(t('confirmKeepBestBatch')(hideCount));
  if (!confirmed) return;
  const snapshot = new Set(state.hidden);
  let changed = false;
  let hidden = 0;
  for (const group of groups) {
    const bestKey = keeperKeyForGroup(group);
    for (const image of group) {
      if (image.key === bestKey) {
        if (state.hidden.has(image.key)) {
          state.hidden.delete(image.key);
          changed = true;
        }
        continue;
      }
      if (!state.hidden.has(image.key)) {
        state.hidden.add(image.key);
        changed = true;
        hidden += 1;
      }
    }
  }
  duplicatesState.selected.clear();
  if (changed) persistHiddenState();
  renderDuplicatesDialog();
  if (hidden) offerHiddenUndo(snapshot, t('duplicatesKeptOne')(hidden));
}

async function keepOnePerFilteredGroupAndTrash() {
  const groups = duplicatesFilteredGroups.filter((group) => group.length > 1);
  if (!groups.length) return;
  const targets = [];
  const fallbackHides = [];
  const keepers = [];
  for (const group of groups) {
    const bestKey = keeperKeyForGroup(group);
    if (!bestKey) continue;
    keepers.push(bestKey);
    for (const image of group) {
      if (image.key === bestKey) continue;
      if (disposalKind(image)) targets.push(image);
      else fallbackHides.push(image);
    }
  }
  if (!targets.length) {
    if (fallbackHides.length) keepOnePerFilteredGroup();
    return;
  }
  const plan = disposalPlan(targets);
  const confirmed = await confirmDisposal(plan);
  if (!confirmed) return;
  const result = await disposeImages(plan.targets);
  const succeeded = result.succeeded;
  let changed = false;
  for (const key of keepers) {
    if (state.hidden.delete(key)) changed = true;
  }
  for (const image of succeeded) {
    if (state.hidden.delete(image.key)) changed = true;
  }
  for (const image of fallbackHides) {
    if (!state.hidden.has(image.key)) {
      state.hidden.add(image.key);
      changed = true;
    }
  }
  duplicatesState.selected.clear();
  if (succeeded.length) {
    if (changed) persistHiddenState();
    pruneDuplicates(new Set(succeeded.map((image) => image.key)));
    await refreshSources([...new Set(succeeded.map((image) => image.directoryId))]);
  } else if (changed) {
    persistHiddenState();
  }
  toastDisposal(result);
  renderDuplicatesDialog();
  if (elements.compareDialog.open) renderCompare();
}

function renderScanningPlaceholder() {
  const wrapper = document.createElement('div');
  wrapper.className = 'duplicates-scanning';
  wrapper.setAttribute('aria-hidden', 'true');
  const orb = document.createElement('div');
  orb.className = 'scan-orb';
  orb.appendChild(document.createElement('span'));
  const caption = document.createElement('p');
  caption.className = 'scan-caption';
  caption.textContent = t('duplicatesScanningHint');
  const skeleton = document.createElement('div');
  skeleton.className = 'scan-skeleton';
  for (let index = 0; index < 4; index += 1) {
    const row = document.createElement('div');
    row.className = 'scan-skeleton-row';
    row.style.setProperty('--s', String(index));
    const thumb = document.createElement('span');
    thumb.className = 'scan-skeleton-thumb';
    const lines = document.createElement('span');
    lines.className = 'scan-skeleton-lines';
    lines.append(document.createElement('i'), document.createElement('i'));
    row.append(thumb, lines);
    skeleton.appendChild(row);
  }
  wrapper.append(orb, caption, skeleton);
  elements.duplicatesList.appendChild(wrapper);
}

function resetDuplicatesForGalleryChange() {
  duplicatesState.scanned = false;
  duplicatesState.cancelled = false;
  duplicatesState.exactGroups = [];
  duplicatesState.similarGroups = [];
  duplicatesState.selected.clear();
  duplicatesState.compare = null;
  duplicatesState.levelFilter = 'all';
  duplicatesState.status = '';
  duplicatesState.galleryId = state.activeGallery;
  duplicatesFilteredGroups = [];
  duplicatesRenderedGroups = 0;
  if (elements.compareDialog.open) elements.compareDialog.close();
}

export function renderDuplicatesDialog() {
  if (!elements.duplicatesList) return;
  if (!duplicatesState.running && duplicatesState.galleryId && duplicatesState.galleryId !== state.activeGallery) {
    resetDuplicatesForGalleryChange();
  }
  elements.duplicatesScanButton.disabled = duplicatesState.running;
  elements.duplicatesScanButton.hidden = duplicatesState.running;
  elements.duplicatesScanButton.textContent = duplicatesState.scanned ? t('duplicatesRescan') : t('duplicatesScan');
  elements.duplicatesCancelButton.hidden = !duplicatesState.running;
  elements.duplicatesRestoreButton.hidden = state.hidden.size === 0;
  elements.duplicatesRestoreButton.textContent = t('duplicatesRestore')(state.hidden.size);

  const previousScroll = elements.duplicatesDialog.open ? elements.duplicatesList.scrollTop : 0;
  if (duplicateThumbObserver) duplicateThumbObserver.disconnect();
  if (duplicatesMoreObserver) {
    duplicatesMoreObserver.disconnect();
    duplicatesMoreObserver = null;
  }
  if (duplicatesState.running) {
    for (const button of [
      elements.duplicatesCompareButton,
      elements.duplicatesHideSelectedButton,
      elements.duplicatesTrashButton,
    ]) {
      button.hidden = true;
    }
    duplicatesRenderedGroups = 0;
    duplicatesFilteredGroups = [];
    if (elements.duplicatesLevels) elements.duplicatesLevels.replaceChildren();
    elements.duplicatesList.replaceChildren();
    renderScanningPlaceholder();
    renderDuplicatesBatchControls();
    return;
  }

  elements.duplicatesList.replaceChildren();
  if (!duplicatesState.scanned) {
    duplicatesRenderedGroups = 0;
    duplicatesFilteredGroups = [];
    if (elements.duplicatesLevels) elements.duplicatesLevels.replaceChildren();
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

  const similarInfo = similarGroups.map((group) => ({ group, info: similarityInfoForGroup(group) }));
  const levelCounts = {
    all: exactGroups.length + similarGroups.length,
    exact: exactGroups.length,
    high: 0,
    medium: 0,
    low: 0,
  };
  for (const item of similarInfo) levelCounts[item.info.level] += 1;
  if (duplicatesState.levelFilter !== 'all' && levelCounts[duplicatesState.levelFilter] === 0) {
    duplicatesState.levelFilter = 'all';
  }
  const filter = duplicatesState.levelFilter;
  if (elements.duplicatesLevels) {
    elements.duplicatesLevels.replaceChildren();
    for (const [id, label, count] of [
      ['all', t('similarityLevelAll'), levelCounts.all],
      ['exact', t('similarityLevelExact'), levelCounts.exact],
      ['high', t('similarityLevelHigh'), levelCounts.high],
      ['medium', t('similarityLevelMedium'), levelCounts.medium],
      ['low', t('similarityLevelLow'), levelCounts.low],
    ]) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `chip-button duplicates-level-chip${id === filter ? ' active' : ''}`;
      chip.textContent = `${label} ${count}`;
      chip.setAttribute('aria-pressed', String(id === filter));
      chip.disabled = id !== 'all' && count === 0;
      chip.onclick = () => {
        if (duplicatesState.levelFilter === id) return;
        duplicatesState.levelFilter = id;
        duplicatesRenderedGroups = 0;
        renderDuplicatesDialog();
      };
      elements.duplicatesLevels.appendChild(chip);
    }
  }

  let appendSequence = 0;
  const appendGroup = (heading, items, level) => {
    const section = document.createElement('div');
    section.className = 'duplicate-group';
    section.dataset.level = level || 'exact';
    section.style.setProperty('--enter-delay', `${Math.min(appendSequence, 12) * 18}ms`);
    appendSequence += 1;
    const head = document.createElement('div');
    head.className = 'duplicate-group-head';
    const title = document.createElement('span');
    title.className = 'duplicate-group-title';
    const select = document.createElement('input');
    select.type = 'checkbox';
    select.className = 'duplicate-group-check';
    select.setAttribute('aria-label', t('duplicatesSelectGroup'));
    const selectedCount = items.filter((image) => duplicatesState.selected.has(image.key)).length;
    select.checked = selectedCount === items.length;
    select.indeterminate = selectedCount > 0 && selectedCount < items.length;
    select.onchange = () => {
      for (const image of items) {
        if (select.checked) duplicatesState.selected.add(image.key);
        else duplicatesState.selected.delete(image.key);
      }
      syncDuplicateSelectionDom();
    };
    const label = document.createElement('span');
    label.className = 'duplicate-group-label';
    label.textContent = heading;
    title.append(select, label);
    const visibleCount = items.filter((image) => !state.hidden.has(image.key)).length;
    if (items.length > 1 && visibleCount === 1) {
      const handled = document.createElement('span');
      handled.className = 'duplicate-group-state';
      handled.textContent = t('duplicatesGroupHandled');
      title.appendChild(handled);
    }
    const compare = document.createElement('button');
    compare.type = 'button';
    compare.className = 'text-button duplicate-group-compare';
    compare.textContent = t('duplicatesCompare');
    compare.onclick = () => openCompare(items, suggestedKeepKey(items) || items[0]?.key || null);
    head.append(title, compare);
    section.appendChild(head);
    items.forEach((image) => section.appendChild(createDuplicateRow(image, items)));
    elements.duplicatesList.appendChild(section);
  };

  const levelOrder = { high: 0, medium: 1, low: 2 };
  const distanceRank = (info) => (Number.isFinite(info.distance) ? info.distance : 99);
  const visibleExact = filter === 'all' || filter === 'exact' ? exactGroups : [];
  const visibleSimilar =
    filter === 'all' ? similarInfo : filter === 'exact' ? [] : similarInfo.filter((item) => item.info.level === filter);
  visibleSimilar.sort(
    (left, right) =>
      levelOrder[left.info.level] - levelOrder[right.info.level] ||
      distanceRank(left.info) - distanceRank(right.info) ||
      right.group.length - left.group.length,
  );
  const entries = [
    ...visibleExact.map((items) => {
      const wasted = items.slice(1).reduce((total, image) => total + (image.size || 0), 0);
      return { heading: t('exactGroup')(items.length, formatBytes(wasted)), items, level: 'exact' };
    }),
    ...visibleSimilar.map(({ group: items, info }) => ({
      heading: `${t('similarGroup')(items.length)} · ${similarityLevelLabel(info.level)}（${t('similarityDistance')(
        Number.isFinite(info.distance) ? info.distance : '?',
      )}）`,
      items,
      level: info.level,
    })),
  ];
  duplicatesFilteredGroups = entries.map((entry) => entry.items);

  // Thousands of duplicate groups must not build thousands of rows (and their
  // thumbnails) in one synchronous pass. Append a chunk and let the scroll
  // container pull in the next one when its sentinel approaches.
  const renderMoreButton = () => {
    if (duplicatesMoreObserver) {
      duplicatesMoreObserver.disconnect();
      duplicatesMoreObserver = null;
    }
    if (duplicatesRenderedGroups >= entries.length) return;
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'text-button duplicates-more';
    more.textContent = t('duplicatesLoadMore')(duplicatesRenderedGroups, entries.length);
    const observer = new IntersectionObserver(
      (observed) => {
        if (observed.some((entry) => entry.isIntersecting)) activate();
      },
      { root: elements.duplicatesList, rootMargin: '400px 0px' },
    );
    const activate = () => {
      observer.disconnect();
      if (duplicatesMoreObserver === observer) duplicatesMoreObserver = null;
      more.remove();
      loadMore();
    };
    more.onclick = activate;
    duplicatesMoreObserver = observer;
    elements.duplicatesList.appendChild(more);
    observer.observe(more);
  };

  const loadMore = () => {
    const next = Math.min(entries.length, duplicatesRenderedGroups + DUPLICATE_GROUP_CHUNK);
    for (let index = duplicatesRenderedGroups; index < next; index += 1) {
      appendGroup(entries[index].heading, entries[index].items, entries[index].level);
    }
    duplicatesRenderedGroups = next;
    renderMoreButton();
  };

  const initial = Math.min(entries.length, Math.max(DUPLICATE_GROUP_CHUNK, duplicatesRenderedGroups));
  for (let index = 0; index < initial; index += 1) {
    appendGroup(entries[index].heading, entries[index].items, entries[index].level);
  }
  duplicatesRenderedGroups = initial;
  renderMoreButton();
  renderDuplicatesActions();
  if (previousScroll > 0) elements.duplicatesList.scrollTop = previousScroll;
}

export const compareUrls = new Set();

/** Shared zoom/pan state for every compare pane. 1 means fit the pane. */
export const COMPARE_ZOOM_MIN = 1;
export const COMPARE_ZOOM_MAX = 8;
const COMPARE_ZOOM_STEP = 0.5;

export let compareZoom = 1;
export let comparePanX = 0;
export let comparePanY = 0;

let compareDrag = null;
let compareViewKey = '';
let compareGroupIndex = -1;
let compareOverlayChoice = null;
let compareSplit = 0.5;
let compareOverlayDrag = null;

const compareZoomOutButton = document.getElementById('compareZoomOut');
const compareZoomInButton = document.getElementById('compareZoomIn');
const compareFitButton = document.getElementById('compareFit');
const compareActualButton = document.getElementById('compareActual');
const compareExpandButton = document.getElementById('compareExpand');
const compareOverlayButton = document.getElementById('compareOverlay');
const compareZoomLabel = document.getElementById('compareZoomLevel');

function clampCompare(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function roundCompareZoom(value) {
  return Math.round(value * 100) / 100;
}

function comparePercent() {
  return Math.round(compareZoom * 100);
}

function compareKeyFor(group) {
  return group.map((image) => image.key).join('\u0001');
}

/** Syncs the shared transform, the zoom readouts and the toolbar buttons. */
export function applyCompareView() {
  compareZoom = clampCompare(compareZoom, COMPARE_ZOOM_MIN, COMPARE_ZOOM_MAX);
  const dialog = elements.compareDialog;
  const body = elements.compareBody;
  if (!dialog || !body) return;

  if (compareZoom <= COMPARE_ZOOM_MIN) {
    comparePanX = 0;
    comparePanY = 0;
  } else {
    // One shared pan offset, so clamp to the smallest overflow every pane can
    // cover: otherwise a narrower image would expose blank space in its box.
    let maxX = Infinity;
    let maxY = Infinity;
    for (const img of body.querySelectorAll('.compare-media img')) {
      const box = img.parentElement;
      if (!box || !img.offsetWidth || !img.offsetHeight) continue;
      maxX = Math.min(maxX, Math.max(0, (img.offsetWidth * compareZoom - box.clientWidth) / 2));
      maxY = Math.min(maxY, Math.max(0, (img.offsetHeight * compareZoom - box.clientHeight) / 2));
    }
    if (!Number.isFinite(maxX)) maxX = 0;
    if (!Number.isFinite(maxY)) maxY = 0;
    comparePanX = clampCompare(comparePanX, -maxX, maxX);
    comparePanY = clampCompare(comparePanY, -maxY, maxY);
  }

  dialog.style.setProperty('--zoom', String(compareZoom));
  dialog.style.setProperty('--pan-x', `${comparePanX}px`);
  dialog.style.setProperty('--pan-y', `${comparePanY}px`);
  dialog.classList.toggle('is-zoomed', compareZoom > COMPARE_ZOOM_MIN);
  dialog.classList.toggle('is-panning', Boolean(compareDrag));

  const percent = comparePercent();
  if (compareZoomLabel) {
    const description = t('compareZoomPercent')(percent);
    compareZoomLabel.textContent = `${percent}%`;
    compareZoomLabel.title = description;
    compareZoomLabel.setAttribute('aria-label', description);
  }
  for (const meta of body.querySelectorAll('.compare-meta[data-compare-info]')) {
    meta.textContent = `${meta.dataset.compareInfo} · ${t('compareZoomPercent')(percent)}`;
  }

  if (compareZoomOutButton) compareZoomOutButton.disabled = compareZoom <= COMPARE_ZOOM_MIN;
  if (compareZoomInButton) compareZoomInButton.disabled = compareZoom >= COMPARE_ZOOM_MAX;
  if (compareFitButton) compareFitButton.disabled = compareZoom <= COMPARE_ZOOM_MIN;
}

export function setCompareZoom(value) {
  if (!Number.isFinite(value)) return;
  compareZoom = roundCompareZoom(clampCompare(value, COMPARE_ZOOM_MIN, COMPARE_ZOOM_MAX));
  if (compareZoom <= COMPARE_ZOOM_MIN) {
    comparePanX = 0;
    comparePanY = 0;
  }
  applyCompareView();
}

export function zoomCompareBy(delta) {
  setCompareZoom(compareZoom + delta);
}

/** Zoom that renders the image at its natural pixel size (clamped to 1–8). */
function actualCompareZoom(img) {
  if (!img || !img.naturalWidth || !img.offsetWidth) return null;
  return roundCompareZoom(clampCompare(img.naturalWidth / img.offsetWidth, COMPARE_ZOOM_MIN, COMPARE_ZOOM_MAX));
}

function toggleCompareActual(img) {
  if (compareZoom > COMPARE_ZOOM_MIN) {
    setCompareZoom(1);
    return;
  }
  const actual = actualCompareZoom(img);
  if (actual && actual > COMPARE_ZOOM_MIN) setCompareZoom(actual);
}

function resetCompareView() {
  compareDrag = null;
  compareZoom = 1;
  comparePanX = 0;
  comparePanY = 0;
  applyCompareView();
}

/**
 * Best candidate to keep in a compare group: highest resolution (pixel count
 * from the fingerprint) first, then the largest file. Ties never get a badge,
 * so byte-identical copies of the same size are all treated equally.
 */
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

export function compareVerdict(images) {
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
    if (Number.isFinite(worst)) {
      return t('compareSimilar')(similarityLevelLabel(similarityLevelForDistance(worst)), worst);
    }
  }
  return t('compareDifferent');
}

export async function mediaSourceUrl(image) {
  if (image.absolutePath) return native.fileUrl(image.absolutePath);
  const file = await fileFor(image).catch(() => null);
  if (!file) return null;
  const url = URL.createObjectURL(file);
  compareUrls.add(url);
  return url;
}

/** Loads the original into a pane, releasing a URL whose pane is already gone. */
function loadCompareOriginal(img, image) {
  mediaSourceUrl(image)
    .then((url) => {
      if (!url) return;
      if (!img.isConnected) {
        if (compareUrls.delete(url)) URL.revokeObjectURL(url);
        return;
      }
      img.src = url;
    })
    .catch(() => {});
}

/** Small cached placeholder while the original decodes; URLs stay in compareUrls. */
function loadCompareThumbnail(img, image) {
  if (image.kind === 'video') return;
  getThumbnail(thumbKeyFor(image.cacheKey, 320))
    .then((cached) => {
      if (!cached?.blob || !img.isConnected || img.getAttribute('src')) return;
      const url = URL.createObjectURL(cached.blob);
      compareUrls.add(url);
      img.src = url;
    })
    .catch(() => {});
}

export function openCompare(group, primaryKey) {
  compareGroupIndex = duplicatesFilteredGroups.indexOf(group);
  compareOverlayChoice = null;
  compareSplit = 0.5;
  compareOverlayDrag = null;
  const keepKeys = new Set();
  const preferred =
    primaryKey && group.some((image) => image.key === primaryKey)
      ? primaryKey
      : suggestedKeepKey(group) || group[0]?.key || null;
  if (preferred) keepKeys.add(preferred);
  duplicatesState.compare = { group, keepKeys };
  compareViewKey = compareKeyFor(group);
  resetCompareView();
  if (!elements.compareDialog.open) elements.compareDialog.showModal();
  renderCompare();
}

export function clearCompareUrls() {
  for (const url of compareUrls) URL.revokeObjectURL(url);
  compareUrls.clear();
}

function isCompareOverlayActive(compareState = duplicatesState.compare) {
  if (!compareState || compareState.group.length !== 2) return false;
  if (compareOverlayChoice === null) return elements.compareDialog.classList.contains('is-expanded');
  return compareOverlayChoice;
}

function compareBaseMeta(image) {
  const record = fingerprintCache.get(image.cacheKey) || {};
  const dimensions = record.width > 0 && record.height > 0 ? `${record.width}×${record.height} · ` : '';
  return `${image.path}\n${dimensions}${formatBytes(image.size || 0)}`;
}

function createCompareMedia(image) {
  const media = document.createElement('div');
  media.className = 'compare-media';
  const img = document.createElement('img');
  img.alt = image.name;
  img.loading = 'lazy';
  img.decoding = 'async';
  img.draggable = false;
  media.appendChild(img);
  img.addEventListener('load', () => {
    if (elements.compareDialog.open) applyCompareView();
  });
  loadCompareThumbnail(img, image);
  loadCompareOriginal(img, image);
  return media;
}

function createComparePick(image, keepKeys) {
  const pick = document.createElement('label');
  pick.className = 'compare-pick';
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.className = 'compare-picker';
  box.checked = keepKeys.has(image.key);
  box.setAttribute('aria-label', t('comparePickKeeper'));
  box.addEventListener('change', () => setCompareKeep(image.key, box.checked));
  const pickText = document.createElement('span');
  pickText.textContent = t('comparePickKeeper');
  pick.append(box, pickText);
  return pick;
}

function createCompareMeta(image) {
  const baseMeta = compareBaseMeta(image);
  const meta = document.createElement('div');
  meta.className = 'compare-meta';
  meta.dataset.compareInfo = baseMeta;
  meta.textContent = `${baseMeta} · ${t('compareZoomPercent')(comparePercent())}`;
  return meta;
}

function buildCompareOverlay(group, keepKeys, suggestedKey) {
  const [imageA, imageB] = group;
  const wrap = document.createElement('div');
  wrap.className = 'compare-overlay';
  const stage = document.createElement('div');
  stage.className = 'compare-overlay-stage';
  stage.style.setProperty('--split', `${compareSplit * 100}%`);

  const layerB = createCompareMedia(imageB);
  layerB.classList.add('compare-overlay-layer', 'compare-overlay-layer-b');
  const layerA = createCompareMedia(imageA);
  layerA.classList.add('compare-overlay-layer', 'compare-overlay-layer-a');

  const tagFor = (letter, image, className) => {
    const tag = document.createElement('span');
    tag.className = `compare-overlay-tag ${className}${keepKeys.has(image.key) ? ' is-keeper' : ''}`;
    tag.dataset.compareKey = image.key;
    tag.textContent = `${letter} · ${image.name}`;
    tag.title = image.name;
    return tag;
  };
  const tagA = tagFor('A', imageA, 'compare-overlay-tag-a');
  const tagB = tagFor('B', imageB, 'compare-overlay-tag-b');

  const divider = document.createElement('div');
  divider.className = 'compare-overlay-divider';
  divider.tabIndex = 0;
  divider.setAttribute('role', 'slider');
  divider.setAttribute('aria-label', t('compareOverlayHint'));
  divider.setAttribute('aria-valuemin', '0');
  divider.setAttribute('aria-valuemax', '100');
  divider.setAttribute('aria-valuenow', String(Math.round(compareSplit * 100)));
  const knob = document.createElement('span');
  knob.textContent = '\u2194';
  knob.setAttribute('aria-hidden', 'true');
  divider.appendChild(knob);

  const tip = document.createElement('span');
  tip.className = 'compare-overlay-tip';
  tip.textContent = t('compareOverlayTip');

  stage.append(layerB, layerA, tagA, tagB, divider, tip);

  const applySplit = (clientX) => {
    const rect = stage.getBoundingClientRect();
    if (!rect.width) return;
    compareSplit = clampCompare((clientX - rect.left) / rect.width, 0.02, 0.98);
    stage.style.setProperty('--split', `${compareSplit * 100}%`);
    divider.setAttribute('aria-valuenow', String(Math.round(compareSplit * 100)));
  };
  stage.addEventListener('pointerdown', (event) => {
    if (!(event.target instanceof Element) || !event.target.closest('.compare-overlay-divider')) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    compareOverlayDrag = { id: event.pointerId, stage };
    try {
      stage.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is best-effort; dragging still tracks inside the stage.
    }
    applySplit(event.clientX);
  });
  stage.addEventListener('pointermove', (event) => {
    if (!compareOverlayDrag || event.pointerId !== compareOverlayDrag.id) return;
    applySplit(event.clientX);
  });
  const endDrag = (event) => {
    if (!compareOverlayDrag || event.pointerId !== compareOverlayDrag.id) return;
    const draggedStage = compareOverlayDrag.stage;
    compareOverlayDrag = null;
    try {
      if (draggedStage.hasPointerCapture?.(event.pointerId)) draggedStage.releasePointerCapture(event.pointerId);
    } catch {
      // The browser may already have released the pointer.
    }
  };
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    stage.addEventListener(type, endDrag);
  }
  divider.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    event.stopPropagation();
    compareSplit = clampCompare(compareSplit + (event.key === 'ArrowRight' ? 0.05 : -0.05), 0.02, 0.98);
    stage.style.setProperty('--split', `${compareSplit * 100}%`);
    divider.setAttribute('aria-valuenow', String(Math.round(compareSplit * 100)));
  });

  wrap.appendChild(stage);

  const dock = document.createElement('div');
  dock.className = 'compare-overlay-dock';
  for (const [letter, image] of [['A', imageA], ['B', imageB]]) {
    const item = document.createElement('div');
    item.className = `compare-overlay-item${keepKeys.has(image.key) ? ' is-keeper' : ''}`;
    item.dataset.compareKey = image.key;
    const letterEl = document.createElement('span');
    letterEl.className = 'compare-overlay-letter';
    letterEl.textContent = letter;
    letterEl.setAttribute('aria-hidden', 'true');
    const name = document.createElement('span');
    name.className = 'compare-name';
    name.textContent = image.name;
    name.title = image.name;
    item.append(letterEl, name);
    if (image.key === suggestedKey) {
      const badge = document.createElement('span');
      badge.className = 'compare-badge';
      badge.textContent = t('compareSuggestedKeep');
      badge.title = t('compareSuggestedKeepHint');
      item.appendChild(badge);
    }
    if (state.hidden.has(image.key)) {
      const badge = document.createElement('span');
      badge.className = 'compare-badge is-hidden';
      badge.textContent = t('duplicatesHidden');
      item.appendChild(badge);
    }
    const pick = createComparePick(image, keepKeys);
    pick.classList.add('compare-overlay-pick');
    item.appendChild(pick);
    if (image.absolutePath && native.available()) {
      const reveal = document.createElement('button');
      reveal.type = 'button';
      reveal.className = 'compare-reveal';
      reveal.textContent = '\u2197';
      reveal.title = t('duplicatesReveal');
      reveal.setAttribute('aria-label', t('duplicatesReveal'));
      reveal.onclick = (event) => {
        event.stopPropagation();
        native.revealInFolder(image.absolutePath).catch(() => {});
      };
      item.appendChild(reveal);
    }
    item.appendChild(createCompareMeta(image));
    dock.appendChild(item);
  }
  wrap.appendChild(dock);
  return wrap;
}

export async function renderCompare() {
  const body = elements.compareBody;
  if (!body) return;
  const compareState = duplicatesState.compare;
  if (!compareState) {
    body.replaceChildren();
    return;
  }
  const group = compareState.group;
  const keepKeys = compareState.keepKeys || (compareState.keepKeys = new Set());

  // A pruned/replaced group invalidates the previous zoom, pan and drag.
  const viewKey = compareKeyFor(group);
  if (viewKey !== compareViewKey) {
    compareViewKey = viewKey;
    resetCompareView();
  } else {
    compareDrag = null;
  }

  elements.compareVerdict.textContent = compareVerdict(group);
  clearCompareUrls();
  body.replaceChildren();
  compareOverlayDrag = null;

  const overlayActive = isCompareOverlayActive(compareState);
  body.classList.toggle('is-overlay', overlayActive);
  body.dataset.panes = String(group.length);
  if (compareOverlayButton) {
    compareOverlayButton.hidden = group.length !== 2;
    compareOverlayButton.setAttribute('aria-pressed', String(overlayActive));
  }

  const suggestedKey = suggestedKeepKey(group);

  if (overlayActive) {
    body.appendChild(buildCompareOverlay(group, keepKeys, suggestedKey));
  } else {
  for (const image of group) {
    const isHidden = state.hidden.has(image.key);
    const isKept = keepKeys.has(image.key);
    const pane = document.createElement('div');
    pane.className = `compare-pane${isHidden ? ' is-hidden' : ''}${isKept ? ' is-keeper' : ''}`;
    pane.dataset.imageKey = image.key;
    pane.dataset.compareKey = image.key;

    const media = document.createElement('div');
    media.className = 'compare-media';
    const img = document.createElement('img');
    img.alt = image.name;
    img.loading = 'lazy';
    img.decoding = 'async';
    img.draggable = false;
    media.appendChild(img);
    img.addEventListener('load', () => {
      if (elements.compareDialog.open) applyCompareView();
    });
    loadCompareThumbnail(img, image);
    loadCompareOriginal(img, image);

    const heading = document.createElement('div');
    heading.className = 'compare-heading';
    const name = document.createElement('div');
    name.className = 'compare-name';
    name.textContent = image.name;
    heading.appendChild(name);
    if (image.key === suggestedKey) {
      const badge = document.createElement('span');
      badge.className = 'compare-badge';
      badge.textContent = t('compareSuggestedKeep');
      badge.title = t('compareSuggestedKeepHint');
      heading.appendChild(badge);
    }
    if (isHidden) {
      const badge = document.createElement('span');
      badge.className = 'compare-badge is-hidden';
      badge.textContent = t('duplicatesHidden');
      heading.appendChild(badge);
    }
    const pick = document.createElement('label');
    pick.className = 'compare-pick';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.className = 'compare-picker';
    box.checked = isKept;
    box.setAttribute('aria-label', t('comparePickKeeper'));
    box.addEventListener('change', () => {
      setCompareKeep(image.key, box.checked);
    });
    const pickText = document.createElement('span');
    pickText.textContent = t('comparePickKeeper');
    pick.append(box, pickText);
    heading.appendChild(pick);
    if (image.absolutePath && native.available()) {
      const reveal = document.createElement('button');
      reveal.type = 'button';
      reveal.className = 'compare-reveal';
      reveal.textContent = '\u2197';
      reveal.title = t('duplicatesReveal');
      reveal.setAttribute('aria-label', t('duplicatesReveal'));
      reveal.onclick = (event) => {
        event.stopPropagation();
        native.revealInFolder(image.absolutePath).catch(() => {});
      };
      heading.appendChild(reveal);
    }

    const record = fingerprintCache.get(image.cacheKey) || {};
    const dimensions = record.width > 0 && record.height > 0 ? `${record.width}×${record.height} · ` : '';
    const baseMeta = `${image.path}\n${dimensions}${formatBytes(image.size || 0)}`;
    const meta = document.createElement('div');
    meta.className = 'compare-meta';
    meta.dataset.compareInfo = baseMeta;
    meta.textContent = `${baseMeta} · ${t('compareZoomPercent')(comparePercent())}`;

    pane.append(media, heading, meta);
    body.appendChild(pane);
  }
  }
  applyCompareView();
  updateCompareReviewControls();
}

function compareKeepImages(compareState = duplicatesState.compare) {
  if (!compareState || !compareState.keepKeys) return [];
  return compareState.group.filter((image) => compareState.keepKeys.has(image.key));
}

function compareOtherImages(compareState = duplicatesState.compare) {
  if (!compareState) return [];
  const keepKeys = compareState.keepKeys;
  return compareState.group.filter((image) => !keepKeys || !keepKeys.has(image.key));
}

function setCompareKeep(imageKey, keep) {
  const compareState = duplicatesState.compare;
  if (!compareState) return;
  if (!compareState.keepKeys) compareState.keepKeys = new Set();
  if (keep) compareState.keepKeys.add(imageKey);
  else compareState.keepKeys.delete(imageKey);
  for (const holder of elements.compareBody.querySelectorAll('.compare-pane, .compare-overlay-item')) {
    const selected = compareState.keepKeys.has(holder.dataset.compareKey);
    holder.classList.toggle('is-keeper', selected);
    const box = holder.querySelector('.compare-picker');
    if (box) box.checked = selected;
  }
  for (const tag of elements.compareBody.querySelectorAll('.compare-overlay-tag')) {
    tag.classList.toggle('is-keeper', compareState.keepKeys.has(tag.dataset.compareKey));
  }
  updateCompareReviewControls();
}

function updateCompareReviewControls() {
  const compareState = duplicatesState.compare;
  if (!compareState) return;
  const keepers = compareKeepImages(compareState);
  const others = compareOtherImages(compareState);
  const keepCount = keepers.length;
  if (elements.compareKeeperHint) {
    elements.compareKeeperHint.textContent =
      keepCount > 0
        ? t('compareKeepSummary')(keepCount, compareState.group.length)
        : t('comparePickAtLeastOne');
  }
  const groups = duplicatesFilteredGroups;
  if (compareGroupIndex < 0 || groups[compareGroupIndex] !== compareState.group) {
    const found = groups.indexOf(compareState.group);
    if (found >= 0) compareGroupIndex = found;
  }
  const trackable =
    compareGroupIndex >= 0 &&
    compareGroupIndex < groups.length &&
    groups[compareGroupIndex] === compareState.group;
  if (elements.compareNav) elements.compareNav.hidden = !trackable;
  if (trackable) {
    if (elements.compareGroupPosition) {
      elements.compareGroupPosition.textContent = t('compareGroupPosition')(compareGroupIndex + 1, groups.length);
    }
    if (elements.comparePrevGroup) elements.comparePrevGroup.disabled = compareGroupIndex <= 0;
    if (elements.compareNextGroup) elements.compareNextGroup.disabled = compareGroupIndex >= groups.length - 1;
  }
  if (elements.compareKeepNext) {
    elements.compareKeepNext.disabled = keepCount === 0;
    elements.compareKeepNext.textContent =
      others.length > 0 ? t('compareHideRestNext')(others.length) : t('compareNextGroup');
  }
  const disposable = others.filter((image) => disposalKind(image));
  const permanent = disposable.some((image) => disposalKind(image) === 'delete');
  if (elements.compareTrashRest) {
    const canDispose = keepCount > 0 && disposable.length > 0;
    elements.compareTrashRest.hidden = !canDispose;
    elements.compareTrashRest.disabled = !canDispose;
    elements.compareTrashRest.textContent = canDispose
      ? permanent
        ? t('compareDeleteRest')(disposable.length)
        : t('compareTrashRest')(disposable.length)
      : '';
  }
}

function moveCompareGroup(delta) {
  if (compareGroupIndex < 0) return;
  const groups = duplicatesFilteredGroups;
  const nextIndex = compareGroupIndex + delta;
  if (nextIndex < 0 || nextIndex >= groups.length) return;
  const nextGroup = groups[nextIndex];
  openCompare(nextGroup, suggestedKeepKey(nextGroup) || nextGroup[0]?.key || null);
}

function advanceCompareAfter(handledGroup, oldIndex, removed) {
  if (oldIndex < 0) {
    if (elements.compareDialog.open) elements.compareDialog.close();
    return;
  }
  const groups = duplicatesFilteredGroups;
  const currentIndex = groups.indexOf(handledGroup);
  let nextIndex;
  if (currentIndex >= 0) nextIndex = currentIndex + 1;
  else if (removed) nextIndex = oldIndex;
  else nextIndex = oldIndex + 1;
  if (nextIndex < 0 || nextIndex >= groups.length) {
    if (elements.compareDialog.open) elements.compareDialog.close();
    toast(t('compareFinished'));
    return;
  }
  const nextGroup = groups[nextIndex];
  openCompare(nextGroup, suggestedKeepKey(nextGroup) || nextGroup[0]?.key || null);
}

function keepCompareSelectionAndAdvance() {
  const compareState = duplicatesState.compare;
  if (!compareState) return;
  const keepers = compareKeepImages(compareState);
  if (!keepers.length) return;
  const keepSet = new Set(keepers.map((image) => image.key));
  const handledGroup = compareState.group;
  const oldIndex = compareGroupIndex;
  let changed = false;
  for (const image of compareState.group) {
    if (keepSet.has(image.key)) {
      if (state.hidden.delete(image.key)) changed = true;
    } else if (!state.hidden.has(image.key)) {
      state.hidden.add(image.key);
      changed = true;
    }
  }
  duplicatesState.selected.clear();
  if (changed) persistHiddenState();
  renderDuplicatesDialog();
  advanceCompareAfter(handledGroup, oldIndex, false);
}

async function trashCompareRest() {
  const compareState = duplicatesState.compare;
  if (!compareState) return;
  const keepers = compareKeepImages(compareState);
  if (!keepers.length) return;
  const keepSet = new Set(keepers.map((image) => image.key));
  const group = compareState.group;
  const others = group.filter((image) => !keepSet.has(image.key));
  const targets = others.filter((image) => disposalKind(image));
  const fallbackHides = others.filter((image) => !disposalKind(image));
  if (!targets.length) {
    if (fallbackHides.length) keepCompareSelectionAndAdvance();
    return;
  }
  const plan = disposalPlan(targets);
  const confirmed = await confirmDisposal(plan);
  if (!confirmed) return;
  const result = await disposeImages(plan.targets);
  const succeeded = result.succeeded;
  let changed = false;
  for (const image of keepers) {
    if (state.hidden.delete(image.key)) changed = true;
  }
  for (const image of succeeded) {
    if (state.hidden.delete(image.key)) changed = true;
  }
  for (const image of fallbackHides) {
    if (!state.hidden.has(image.key)) {
      state.hidden.add(image.key);
      changed = true;
    }
  }
  duplicatesState.selected.clear();
  const oldIndex = compareGroupIndex;
  if (succeeded.length) {
    if (changed) persistHiddenState();
    pruneDuplicates(new Set(succeeded.map((image) => image.key)));
    await refreshSources([...new Set(succeeded.map((image) => image.directoryId))]);
  } else if (changed) {
    persistHiddenState();
  }
  toastDisposal(result);
  renderDuplicatesDialog();
  if (succeeded.length) advanceCompareAfter(group, oldIndex, true);
  else if (elements.compareDialog.open) renderCompare();
}

function closeCompare() {
  duplicatesState.compare = null;
  compareViewKey = '';
  compareDrag = null;
  compareGroupIndex = -1;
  compareOverlayChoice = null;
  compareSplit = 0.5;
  compareOverlayDrag = null;
  compareZoom = 1;
  comparePanX = 0;
  comparePanY = 0;
  if (compareExpandButton) {
    compareExpandButton.setAttribute('aria-pressed', 'false');
    elements.compareDialog.classList.remove('is-expanded');
  }
  clearCompareUrls();
  elements.compareBody.replaceChildren();
  elements.compareBody.classList.remove('is-overlay');
  applyCompareView();
  if (elements.compareNav) elements.compareNav.hidden = true;
  if (elements.compareKeeperHint) elements.compareKeeperHint.textContent = '';
}

/* -------------------------------------------------- compare interactions -- */

if (compareZoomOutButton) compareZoomOutButton.onclick = () => zoomCompareBy(-COMPARE_ZOOM_STEP);
if (compareZoomInButton) compareZoomInButton.onclick = () => zoomCompareBy(COMPARE_ZOOM_STEP);
if (compareFitButton) compareFitButton.onclick = () => setCompareZoom(1);
if (compareActualButton) {
  compareActualButton.onclick = () => {
    const actual = actualCompareZoom(elements.compareBody?.querySelector('.compare-media img'));
    if (actual) setCompareZoom(actual);
  };
}
if (elements.compareKeepNext) elements.compareKeepNext.onclick = keepCompareSelectionAndAdvance;
if (elements.compareTrashRest) elements.compareTrashRest.onclick = trashCompareRest;
if (elements.comparePrevGroup) elements.comparePrevGroup.onclick = () => moveCompareGroup(-1);
if (elements.compareNextGroup) elements.compareNextGroup.onclick = () => moveCompareGroup(1);
if (compareOverlayButton) {
  compareOverlayButton.onclick = () => {
    compareOverlayChoice = !isCompareOverlayActive();
    renderCompare();
  };
}
if (compareExpandButton) {
  compareExpandButton.onclick = () => {
    const expanded = elements.compareDialog.classList.toggle('is-expanded');
    compareExpandButton.setAttribute('aria-pressed', String(expanded));
    // Expanding a pair switches to the full-width overlay (wipe) layout; the
    // toolbar button can still switch back to side-by-side inside it.
    compareOverlayChoice = null;
    renderCompare();
    // The media boxes changed size, so the pan limits must be recalculated.
    applyCompareView();
  };
}

elements.compareBody.addEventListener(
  'wheel',
  (event) => {
    if (!elements.compareDialog.open || !event.deltaY) return;
    if (!(event.target instanceof Element) || !event.target.closest('.compare-media')) return;
    event.preventDefault();
    setCompareZoom(compareZoom * (event.deltaY < 0 ? 1.2 : 1 / 1.2));
  },
  { passive: false },
);

elements.compareBody.addEventListener('pointerdown', (event) => {
  if (compareZoom <= COMPARE_ZOOM_MIN) return;
  if (compareDrag) return;
  if (event.pointerType === 'mouse' && event.button !== 0) return;
  const media = event.target instanceof Element ? event.target.closest('.compare-media') : null;
  if (!media) return;
  compareDrag = { id: event.pointerId, x: event.clientX, y: event.clientY, panX: comparePanX, panY: comparePanY };
  try {
    elements.compareBody.setPointerCapture(event.pointerId);
  } catch {
    // Pointer capture is best-effort; dragging still tracks inside the body.
  }
  applyCompareView();
});

elements.compareBody.addEventListener('pointermove', (event) => {
  if (!compareDrag || event.pointerId !== compareDrag.id) return;
  comparePanX = compareDrag.panX + (event.clientX - compareDrag.x);
  comparePanY = compareDrag.panY + (event.clientY - compareDrag.y);
  applyCompareView();
});

// Pointer capture may retarget the click to the body, so resolve the media
// under the pointer when the event target itself is no longer the image.
elements.compareBody.addEventListener('dblclick', (event) => {
  const target = event.target instanceof Element ? event.target : null;
  let media = target?.closest('.compare-media') || null;
  if (!media && typeof document.elementsFromPoint === 'function') {
    for (const node of document.elementsFromPoint(event.clientX, event.clientY)) {
      const match = node instanceof Element ? node.closest('.compare-media') : null;
      if (match) {
        media = match;
        break;
      }
    }
  }
  if (!media) return;
  const img = media.querySelector('img');
  if (img) toggleCompareActual(img);
});

function endCompareDrag(event) {
  if (!compareDrag) return;
  if (event && event.pointerId !== compareDrag.id) return;
  const pointerId = compareDrag.id;
  compareDrag = null;
  if (elements.compareBody.hasPointerCapture?.(pointerId)) {
    try {
      elements.compareBody.releasePointerCapture(pointerId);
    } catch {
      // The browser may already have released the pointer.
    }
  }
  applyCompareView();
}

for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  elements.compareBody.addEventListener(type, endCompareDrag);
}

document.addEventListener('keydown', (event) => {
  if (!elements.compareDialog.open) return;
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  const target = event.target;
  if (
    target instanceof Element &&
    (target.closest('input, textarea, select, [contenteditable]') || target.isContentEditable)
  ) {
    return;
  }
  if (event.key === '+' || event.key === '=') {
    event.preventDefault();
    zoomCompareBy(COMPARE_ZOOM_STEP);
  } else if (event.key === '-' || event.key === '_') {
    event.preventDefault();
    zoomCompareBy(-COMPARE_ZOOM_STEP);
  } else if (event.key === '0') {
    event.preventDefault();
    setCompareZoom(1);
  }
});

window.addEventListener('resize', () => {
  if (elements.compareDialog.open) applyCompareView();
});

elements.duplicatesButton.onclick = () => {
  elements.duplicatesDialog.showModal();
  renderDuplicatesDialog();
};
elements.duplicatesScanButton.onclick = () => scanDuplicates();
elements.duplicatesCancelButton.onclick = () => {
  duplicatesState.cancelled = true;
  setDuplicatesStatus(t('duplicatesCancelled'));
};
elements.duplicatesSelectAllButton.onclick = () => {
  const selectable = duplicatesFilteredGroups.flat();
  if (!selectable.length) return;
  const allSelected = selectable.every((image) => duplicatesState.selected.has(image.key));
  if (allSelected) duplicatesState.selected.clear();
  else for (const image of selectable) duplicatesState.selected.add(image.key);
  syncDuplicateSelectionDom();
};
elements.duplicatesKeepBestButton.onclick = () => {
  keepOnePerFilteredGroup();
};
elements.duplicatesKeepBestTrashButton.onclick = () => {
  keepOnePerFilteredGroupAndTrash();
};
elements.duplicatesRestoreButton.onclick = () => restoreHidden();
elements.duplicatesCompareButton.onclick = () => {
  const selected = selectedImages();
  if (selected.length >= 2) openCompare(selected, selected[0].key);
};
elements.duplicatesHideSelectedButton.onclick = () => {
  const selected = selectedImages();
  if (!selected.length) return;
  const snapshot = new Set(state.hidden);
  const newlyHidden = selected.filter((image) => !state.hidden.has(image.key)).length;
  if (!setHidden(selected, true)) return;
  duplicatesState.selected.clear();
  renderDuplicatesDialog();
  if (newlyHidden) offerHiddenUndo(snapshot, t('duplicatesHiddenCount')(newlyHidden));
};
elements.duplicatesTrashButton.onclick = async () => {
  const targets = selectedImages().filter((image) => disposalKind(image));
  if (!targets.length) return;
  await trashImages(targets);
  renderDuplicatesDialog();
};
elements.compareDialog.addEventListener('close', closeCompare);
elements.duplicatesDialog.addEventListener('close', () => {
  // The groups live in duplicatesState; releasing the row DOM frees the
  // decoded thumbnails while the dialog is closed.
  if (duplicateThumbObserver) duplicateThumbObserver.disconnect();
  if (duplicatesMoreObserver) {
    duplicatesMoreObserver.disconnect();
    duplicatesMoreObserver = null;
  }
  duplicatesRenderedGroups = 0;
  duplicatesFilteredGroups = [];
  duplicatesState.levelFilter = 'all';
  if (elements.duplicatesLevels) elements.duplicatesLevels.replaceChildren();
  elements.duplicatesList.replaceChildren();
  renderDuplicatesBatchControls();
});
