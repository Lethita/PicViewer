// Duplicate detection across galleries, compare view and file disposition.

import { confirmAction, directoryMap, elements, galleryName, imageCache, objectUrlFor, objectUrls, rememberObjectUrl, state, t, toast } from './state.js';
import { dbGet, dbPut, getThumbnail, loadSources, putThumbnail, writeCachedIndex } from './db.js';
import { buildImages, dhashOfFile, fileFor, fullHashOfFile, makeThumbnail, quickHashOfFile } from './media.js';
import { collectImages, readIndexedImages, refreshSources, renderShell, scanDirectory, setImages } from './gallery.js';
import { formatBytes, groupExactDuplicates, groupSimilarImages, hammingDistanceHex, sameImageSet, sizeCollisions, thumbKeyFor } from './shared.js';
import * as native from './native.js';

export const duplicatesState = {
  running: false,
  cancelled: false,
  scanned: false,
  exactGroups: [],
  similarGroups: [],
  selected: new Set(),
  compare: null,
};

/** cacheKey -> { quick?, full?, dhash?, width?, height?, flat? } */
export const fingerprintCache = new Map();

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

export async function computeQuickHashes(images) {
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

export async function computeFullHashes(images) {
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

export async function computePerceptualHashes(images, onProgress) {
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
export async function collectLibraryImages(onProgress) {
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
      images = await readIndexedImages(source);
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
  duplicatesState.selected.clear();
  renderDuplicatesDialog();
  if (elements.compareDialog.open) renderCompare();
}

export function selectedImages() {
  const wanted = duplicatesState.selected;
  const found = [];
  for (const group of [...duplicatesState.exactGroups, ...duplicatesState.similarGroups]) {
    for (const image of group) if (wanted.has(image.key)) found.push(image);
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
    const group = duplicatesState.compare.group.filter((image) => !removedKeys.has(image.key));
    if (group.length > 1) {
      duplicatesState.compare = { group, primaryKey: group[0].key };
    } else {
      duplicatesState.compare = null;
      if (elements.compareDialog.open) elements.compareDialog.close();
    }
  }
}

export async function trashImages(images) {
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

export function restoreHidden() {
  if (!state.hidden.size) return;
  state.hidden.clear();
  localStorage.removeItem('hiddenKeys');
  const active = state.directories.filter((directory) => directory.enabled !== false);
  setImages(collectImages(active));
  renderShell();
  renderDuplicatesDialog();
}

export async function scanDuplicates() {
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

export function createDuplicateRow(image, group) {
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
export function renderDuplicatesActions() {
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

export function renderDuplicatesDialog() {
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

export const compareUrls = new Set();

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
    if (Number.isFinite(worst)) return t('compareSimilar')(worst);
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

export function openCompare(group, primaryKey) {
  duplicatesState.compare = { group, primaryKey: primaryKey || group[0]?.key || null };
  if (!elements.compareDialog.open) elements.compareDialog.showModal();
  renderCompare();
}

export function clearCompareUrls() {
  for (const url of compareUrls) URL.revokeObjectURL(url);
  compareUrls.clear();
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
