// Folder scanning, gallery loading, masonry rendering and the gallery toolbar.

import { directoryMap, elements, galleryName, imageCache, isLive, isLoadedThumb, newId, objectUrlFor, rememberObjectUrl, scrollKey, state, subdirectoryHandles, t, toast } from './state.js';
import { clearSeen, getThumbnail, loadFavoritesFor, pruneFavorites, putThumbnail, readCachedIndex, removeCachedIndex, removeGalleryRecord, removeSource, saveGallery, saveSource, sourcesFor, writeCachedIndex } from './db.js';
import { buildImages, coverUrlFor, fileFor, makeThumbnail, requestVideoPoster, supportsBitmap, videoPosterFromFile } from './media.js';
import { openLightbox } from './lightbox.js';
import { columnCountFor, filterImages, formatDuration, sameImageSet, shortestColumn, sortImages, thumbKeyFor, thumbnailWidthFor } from './shared.js';
import { scanHandle } from './scan-core.js';
import * as native from './native.js';

export const BATCH_SIZE = 20;

export const THUMBNAIL_CONCURRENCY = 3;

/** How many folders loadGallery scans at the same time. */
export const SCAN_CONCURRENCY = 3;

export const DEFAULT_CARD_HEIGHT = 160;

export const INDEX_STALE_AFTER = 6 * 60 * 60 * 1000;

export let pendingDeleteGallery = null;

export let loadToken = 0;

export let scanWorker = null;

export let scanWorkerBroken = false;

export let scanSeq = 0;

export const scanJobs = new Map();

export function scanWorkerInstance() {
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

export function workerScan(handle, onProgress) {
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
export async function scanDirectory(directory, onProgress) {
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

export const collectImages = (directories) =>
  directories.flatMap((directory) => imageCache.get(directory.id) || []).filter((image) => !state.hidden.has(image.key));

export async function permissionFor(directory) {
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

export async function requestPermissionFor(directory) {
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

/** folder path -> OS watcher is active */
export const watchedPaths = new Set();

export const pendingRescans = new Map();

export let nativeSubscriptions = [];

/** Keeps the set of watched folders in sync with the active gallery. */
export async function syncWatchers() {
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
export async function rescanFolder(path) {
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

export function scheduleRescan(path) {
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

export function setImages(images) {
  state.images = images;
  applyView();
}

/** Applies the toolbar filters and sort order, then re-renders the masonry. */
export function applyView() {
  const filtered = filterImages(state.images, state.view, { favorites: state.favorites, seen: state.seen });
  state.shuffled = sortImages(filtered, state.view.sort, {
    locale: state.locale === 'zh' ? 'zh-CN' : 'en',
    favoritesOrder: state.favoriteOrder,
  });
  state.visible = 0;
  state.renderVersion += 1;
  state.renderPending = false;
  state.previewQueue.length = 0;
  // Old cards are about to leave the DOM; stop observing them so the observer
  // never keeps detached nodes (and their image data) alive.
  cardObserver.disconnect();
  elements.gallery.replaceChildren();
  elements.loading.hidden = state.shuffled.length === 0;
  syncViewControls();
  renderShell();
  renderMore();
}

export function showLoading(visible) {
  elements.loading.hidden = !visible;
}

/**
 * Renders the gallery in two phases: cached index first (instant), then a
 * scan for folders that are new, stale or explicitly refreshed.
 */
export async function loadGallery({ rescan = false } = {}) {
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
    const cached = rescan ? null : imageCache.get(directory.id) || (await readIndexedImages(directory));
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
    // Most of a folder scan is spent waiting on disk or the worker, so scan a
    // few folders concurrently instead of one after another. A shared cursor
    // hands out work; JS is single-threaded so the index update is atomic.
    const queue = [...toScan];
    let nextIndex = 0;
    const progress = new Map();
    const reportProgress = (directory, found) => {
      if (token !== loadToken) return;
      // Each scan restarts its count at zero, and concurrent folders finish at
      // different times, so keep each folder's high-water mark and show their
      // sum: the displayed total can only move forward, never jump backwards.
      const previous = progress.get(directory.id) || 0;
      progress.set(directory.id, Math.max(previous, found || 0));
      let total = 0;
      for (const value of progress.values()) total += value;
      elements.imageCount.textContent = t('indexing')(total);
    };
    const runScanWorker = async () => {
      while (nextIndex < queue.length) {
        if (token !== loadToken) return;
        const directory = queue[nextIndex++];
        let entries;
        try {
          entries = await scanDirectory(directory, (found) => reportProgress(directory, found));
        } catch {
          // A deleted folder, an unmounted drive or a locked directory must only
          // affect that folder, never the whole gallery. A stale load must not
          // mark anything at all.
          if (token !== loadToken) return;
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
    };
    const workerCount = Math.min(SCAN_CONCURRENCY, queue.length);
    await Promise.all(Array.from({ length: workerCount }, runScanWorker));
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

export async function switchGallery(id) {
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

/** Rebuilds the folder filter so it only lists the active gallery's folders. */
export function updateDirectoryFilterOptions() {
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
export function syncViewControls() {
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

export function renderShell() {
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

export function renderGalleryPicker() {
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

export function closeGalleryMenu() {
  elements.galleryMenu.hidden = true;
  elements.galleryMenuButton.setAttribute('aria-expanded', 'false');
  if (pendingDeleteGallery) {
    pendingDeleteGallery = null;
    renderGalleryPicker();
  }
}

export async function createGallery(name) {
  const gallery = { id: newId(), name: name.slice(0, 40), createdAt: Date.now() };
  await saveGallery(gallery);
  state.galleries.push(gallery);
  await switchGallery(gallery.id);
  toast(t('galleryCreated')(gallery.name));
}

export async function deleteGallery(id) {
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

export function renderDirectories() {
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

/**
 * Cards far outside the viewport keep their DOM slot (so the masonry layout
 * and scroll height stay intact) but drop their decoded thumbnail. Chromium
 * keeps the decoded bitmap alive for every <img> that still has a source; a
 * long session over a large library would otherwise accumulate gigabytes of
 * decoded images even though the blob URL cache is bounded. The observer
 * reloads a card through the preview queue when it scrolls back near view.
 */
export const CARD_RELEASE_MARGIN = 1200;

export function releaseRenderedCard(card) {
  if (!card?.isConnected || card.dataset.previewState !== 'loaded') return false;
  const img = card.querySelector('img');
  if (img) img.removeAttribute('src');
  for (const cover of card.querySelectorAll('video.video-cover')) {
    try {
      cover.pause();
    } catch {
      /* a cover that was never playing */
    }
    cover.removeAttribute('src');
    cover.load?.();
    cover.remove();
  }
  card.classList.remove('is-loaded', 'has-cover');
  card.dataset.previewState = 'released';
  return true;
}

/** Releases a card whose preview task just finished while it was off-screen. */
export function maybeReleaseOffscreenCard(card) {
  if (!card?.isConnected || card.dataset.previewState !== 'loaded') return;
  const rect = card.getBoundingClientRect();
  if (rect.bottom < -CARD_RELEASE_MARGIN || rect.top > window.innerHeight + CARD_RELEASE_MARGIN) {
    releaseRenderedCard(card);
  }
}

export function queueCardPreview(card) {
  if (!card?.isConnected || card.dataset.previewState !== 'released') return;
  const image = state.shuffled[Number(card.dataset.index)];
  if (!image) return;
  card.dataset.previewState = 'queued';
  queuePreview({ image, card, version: state.renderVersion, width: thumbnailWidth() });
}

const cardObserver = new IntersectionObserver(
  (entries) => {
    for (const entry of entries) {
      const card = entry.target;
      if (!card.isConnected) {
        cardObserver.unobserve(card);
        continue;
      }
      if (entry.isIntersecting) queueCardPreview(card);
      else releaseRenderedCard(card);
    }
  },
  { rootMargin: `${CARD_RELEASE_MARGIN}px 0px` },
);

export function createCard(image, index) {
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
    state.lastFocusedCard = card;
    openLightbox(index);
  });
  cardObserver.observe(card);
  return card;
}

export function applyAspect(image, card, width = image.width, height = image.height) {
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

export function ensureColumns() {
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

export function shouldLoadMore() {
  if (state.loading || state.renderPending || state.visible >= state.shuffled.length) return false;
  const columns = [...elements.gallery.querySelectorAll('.gallery-column')];
  if (!columns.length) return true;
  return Math.min(...columns.map((column) => column.getBoundingClientRect().bottom)) < window.innerHeight + 1400;
}

export let cardWidthCache = 0;

/** CSS pixel width of one masonry card, measured from the live layout. */
export function cardWidth() {
  if (cardWidthCache) return cardWidthCache;
  const columns = columnCountFor(window.innerWidth);
  const available = elements.gallery.clientWidth || window.innerWidth;
  const gap = parseFloat(getComputedStyle(elements.gallery).columnGap) || 0;
  cardWidthCache = Math.max(64, (available - gap * (columns - 1)) / columns);
  return cardWidthCache;
}

export function thumbnailWidth() {
  return thumbnailWidthFor(cardWidth(), window.devicePixelRatio || 1);
}

export function renderMore() {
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
      card.dataset.previewState = 'queued';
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

export function restoreScroll(target) {
  if (!target) return;
  state.pendingScroll = target;
  requestAnimationFrame(() => {
    window.scrollTo(0, target);
    if (!shouldLoadMore()) state.pendingScroll = null;
  });
}

export function reshuffle({ scroll = true } = {}) {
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

export function queuePreview(task) {
  state.previewQueue.push(task);
  pumpPreviewQueue();
}

export function pumpPreviewQueue() {
  while (state.previewWorkers < THUMBNAIL_CONCURRENCY && state.previewQueue.length) {
    const task = state.previewQueue.shift();
    if (task.card?.isConnected) task.card.dataset.previewState = 'loading';
    state.previewWorkers += 1;
    loadPreview(task)
      .catch(() => {})
      .finally(() => {
        const card = task.card;
        if (card?.dataset.previewState === 'loading') card.dataset.previewState = 'loaded';
        maybeReleaseOffscreenCard(card);
        state.previewWorkers -= 1;
        pumpPreviewQueue();
      });
  }
}

export function paintCard(image, card, version, url) {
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
  img.addEventListener(
    'error',
    () => {
      cardObserver.unobserve(card);
      card.remove();
    },
    { once: true },
  );
  img.src = url;
}

/** Placeholder aspect ratio used until a poster frame exists. */
export const VIDEO_PLACEHOLDER_ASPECT = [16, 9];

export function setDurationBadge(card, seconds) {
  const badge = card.querySelector('.video-duration');
  if (badge) badge.textContent = formatDuration(seconds);
}

/** URL for a video source: asset protocol on desktop, blob URL in the browser. */
export async function videoSourceFor(image) {
  if (image.absolutePath) return { url: native.fileUrl(image.absolutePath), cleanup: () => {} };
  const file = await fileFor(image).catch(() => null);
  if (!file) return null;
  const url = URL.createObjectURL(file);
  return { url, cleanup: () => URL.revokeObjectURL(url) };
}

/** Reads the duration from metadata only (no decoding of the whole clip). */
export async function readVideoDuration(image) {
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

export function queueVideoDuration(image, card) {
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

/**
 * Fallback cover when no poster image can be produced (no ffmpeg, or a codec
 * the canvas grab cannot decode): let the webview render the video's own frame
 * with `preload="metadata"` + a `#t=` fragment. No CORS/canvas involved.
 */
export async function showVideoCover(image, card, version) {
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

export async function loadVideoPreview({ image, card, version, width, thumbKey }) {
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

export async function loadPreview({ image, card, version, width }) {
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

export function addSourceToGallery(handle) {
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
export async function linkFolder(folder) {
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
export async function linkDirectory(handle) {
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

export async function pickDirectory() {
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
    const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
    if (await linkDirectory(handle)) await loadGallery();
  } catch (error) {
    if (error.name !== 'AbortError') toast(t('dirReadFailed'));
  }
}

export async function reconnectDirectories() {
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

/** Re-scans the given folders after files were removed from disk. */
export async function refreshSources(directoryIds) {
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

elements.addButton.onclick = pickDirectory;
elements.dialogAddButton.onclick = pickDirectory;
elements.galleryAddButton.onclick = () => (state.directories.length ? reconnectDirectories() : pickDirectory());
elements.manageButton.onclick = () => elements.directoryDialog.showModal();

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

document.addEventListener('click', (event) => {
  if (!event.target.closest('.gallery-switcher')) closeGalleryMenu();
  if (!event.target.closest('.gallery-menu') && pendingDeleteGallery) {
    pendingDeleteGallery = null;
    renderGalleryPicker();
  }
});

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

/** Reads the sharded index and turns it into image objects (sets scannedAt). */
export async function readIndexedImages(directory) {
  const cached = await readCachedIndex(directory.id);
  if (!cached) return null;
  directory.scannedAt = cached.scannedAt;
  return buildImages(directory, cached.entries);
}

/** Subscribes to native folder watcher + scan progress events. */
export function startNativeWatchers() {
  if (!native.available()) return;
  nativeSubscriptions = [
    native.onFolderChanged(scheduleRescan),
    native.onScanProgress(({ found }) => {
      if (state.loading) elements.imageCount.textContent = t('indexing')(found);
    }),
  ];
}

export function stopNativeWatchers() {
  nativeSubscriptions.forEach((unsubscribe) => unsubscribe());
  nativeSubscriptions = [];
}

export async function resetSeen() {
  await clearSeen();
  if (elements.resetSeenButton) elements.resetSeenButton.hidden = true;
  applyView();
  toast(t('seenReset'));
}
