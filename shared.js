// Pure helpers shared by the browser app and Node tests.
// Keep this file free of DOM / IndexedDB access.

export const IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'avif', 'svg']);
export const VIDEO_EXTENSIONS = new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi']);

/**
 * Classifies a file name. Keep these tables in sync with `src-tauri/src/library.rs`
 * (a unit test checks the two lists match).
 * @returns {'image' | 'video' | null}
 */
export function mediaKindFor(name) {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return null;
  const extension = name.slice(dot + 1).toLowerCase();
  if (IMAGE_EXTENSIONS.has(extension)) return 'image';
  if (VIDEO_EXTENSIONS.has(extension)) return 'video';
  return null;
}

/** @param {string} name */
export function isImageName(name) {
  return mediaKindFor(name) === 'image';
}

/** @param {string} name */
export function isMediaName(name) {
  return mediaKindFor(name) !== null;
}

/** `90` -> `1:30`, `3600` -> `1:00:00`, invalid input -> `''`. */
export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.max(1, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (value) => String(value).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(secs)}` : `${minutes}:${pad(secs)}`;
}

/** Fisher–Yates. Returns a new array, never mutates the input. */
export function shuffle(items, random = Math.random) {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    [copy[index], copy[swap]] = [copy[swap], copy[index]];
  }
  return copy;
}

export function columnCountFor(width) {
  if (width <= 680) return 2;
  if (width <= 980) return 3;
  if (width <= 1300) return 4;
  return 5;
}

/** Picks the column with the smallest accumulated height. */
export function shortestColumn(columns) {
  return columns.reduce(
    (best, column) => (Number(column.dataset.height || 0) < Number(best.dataset.height || 0) ? column : best),
    columns[0],
  );
}

/** Stable cache key for a thumbnail. Changes when the file content changes. */
export function cacheKeyFor({ directoryId, relativePath, size, lastModified }) {
  return `${directoryId}:${relativePath}:${size}:${lastModified}`;
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/**
 * Thumbnail widths are bucketed so a 5 column 1x desktop does not decode and
 * store 720px images for 250px cards. The tiers cover 1x/2x for 2-5 columns.
 */
export const THUMBNAIL_TIERS = Object.freeze([320, 480, 720]);

/** Smallest tier that still covers `cssWidth * devicePixelRatio`, capped at the largest tier. */
export function thumbnailWidthFor(cssWidth, devicePixelRatio = 1, tiers = THUMBNAIL_TIERS) {
  const needed = Math.max(1, Number(cssWidth) || 1) * Math.max(1, Number(devicePixelRatio) || 1);
  return tiers.find((tier) => tier >= needed) ?? tiers[tiers.length - 1];
}

export function thumbKeyFor(cacheKey, width) {
  return `${cacheKey}@${width}`;
}

/** Comparison used to decide whether a rescan changed the gallery. */
export function sameImageSet(left, right) {
  if (left.length !== right.length) return false;
  const keys = new Set(left.map((image) => image.key));
  return right.every((image) => keys.has(image.key));
}

/**
 * Decides which cached thumbnails to drop. `records` must be ordered from the
 * least recently used to the most recently used entry.
 */
export function planThumbnailEvictions(records, { bytesLimit, countLimit }) {
  let bytes = 0;
  for (const record of records) bytes += record.bytes;
  let count = records.length;
  const doomed = [];
  for (const record of records) {
    if (bytes <= bytesLimit && count <= countLimit) break;
    doomed.push(record.key);
    bytes -= record.bytes;
    count -= 1;
  }
  return { doomed, bytes: Math.max(0, bytes), count: Math.max(0, count) };
}
