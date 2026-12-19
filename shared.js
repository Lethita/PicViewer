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
const THUMBNAIL_TIERS = Object.freeze([320, 480, 720]);

/** Smallest tier that still covers `cssWidth * devicePixelRatio`, capped at the largest tier. */
export function thumbnailWidthFor(cssWidth, devicePixelRatio = 1, tiers = THUMBNAIL_TIERS) {
  const needed = Math.max(1, Number(cssWidth) || 1) * Math.max(1, Number(devicePixelRatio) || 1);
  return tiers.find((tier) => tier >= needed) ?? tiers[tiers.length - 1];
}

export function thumbKeyFor(cacheKey, width) {
  return `${cacheKey}@${width}`;
}

/**
 * Comparison used to decide whether a rescan changed the gallery. A file edited
 * in place keeps its key but gets a new cacheKey (size / lastModified), so both
 * have to match. Missing cacheKeys fall back to the key.
 */
export function sameImageSet(left, right) {
  if (left.length !== right.length) return false;
  const identity = (image) => JSON.stringify([image.key, image.cacheKey ?? image.key]);
  const identities = new Set(left.map(identity));
  return right.every((image) => identities.has(identity(image)));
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

/* -------------------------------------------------------------------------- */
/* duplicates                                                                 */
/* -------------------------------------------------------------------------- */

/** `1234567` -> `1.2 MB` (binary units, like file managers). */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const rounded = value >= 10 || unit === 0 ? Math.round(value) : Number(value.toFixed(1));
  return `${rounded} ${units[unit]}`;
}

/**
 * Files with a unique size cannot be byte-identical, so only size collisions
 * are worth hashing. Returns the candidate list in original order.
 */
export function sizeCollisions(media) {
  const bySize = new Map();
  for (const item of media) {
    if (!item.size) continue;
    const bucket = bySize.get(item.size);
    if (bucket) bucket.push(item);
    else bySize.set(item.size, [item]);
  }
  const candidates = [];
  for (const bucket of bySize.values()) {
    if (bucket.length > 1) candidates.push(...bucket);
  }
  return candidates;
}

/** Groups items by a confirmed full-content hash. */
export function groupExactDuplicates(items) {
  const groups = new Map();
  for (const item of items) {
    if (!item.full) continue;
    const bucket = groups.get(item.full);
    if (bucket) bucket.push(item);
    else groups.set(item.full, [item]);
  }
  return [...groups.values()].filter((group) => group.length > 1);
}

const NIBBLE_POPCOUNT = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4];

/** Hamming distance between two equal-length hex strings (dHash = 16 chars). */
export function hammingDistanceHex(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || left.length !== right.length || left.length === 0) {
    return Infinity;
  }
  let distance = 0;
  for (let index = 0; index < left.length; index += 1) {
    const a = parseInt(left[index], 16);
    const b = parseInt(right[index], 16);
    if (Number.isNaN(a) || Number.isNaN(b)) return Infinity;
    distance += NIBBLE_POPCOUNT[(a ^ b) & 0xf];
  }
  return distance;
}

/**
 * Worst pairwise dHash distance inside one group. Similar groups are built by
 * transitive closure, so members can be farther apart than the scan threshold.
 * @param {string[]} hashes
 */
export function maxHammingDistance(hashes) {
  if (!Array.isArray(hashes) || hashes.length < 2) return Infinity;
  let worst = 0;
  for (let left = 0; left < hashes.length; left += 1) {
    for (let right = left + 1; right < hashes.length; right += 1) {
      const distance = hammingDistanceHex(hashes[left], hashes[right]);
      if (!Number.isFinite(distance)) return Infinity;
      if (distance > worst) worst = distance;
    }
  }
  return worst;
}

/** Buckets a group's worst dHash distance: <=2 high, <=4 medium, otherwise low. */
export function similarityLevelForDistance(distance) {
  if (!Number.isFinite(distance) || distance > 4) return 'low';
  return distance <= 2 ? 'high' : 'medium';
}

/**
 * Difference hash from a 9x8 grayscale grid (row-major, 72 values): each of
 * the 64 bits says whether a pixel is brighter than its right neighbour.
 * @param {number[]} grid
 * @returns {string} 16 hex characters
 */
export function dhashFromGrid(grid) {
  let hex = '';
  let nibble = 0;
  let bits = 0;
  for (let row = 0; row < 8; row += 1) {
    for (let column = 0; column < 8; column += 1) {
      const bit = grid[row * 9 + column] > grid[row * 9 + column + 1] ? 1 : 0;
      nibble = (nibble << 1) | bit;
      bits += 1;
      if (bits === 4) {
        hex += nibble.toString(16);
        nibble = 0;
        bits = 0;
      }
    }
  }
  return hex;
}

/** Flat images (solid colour, tiny gradients) hash to near-zero and would all match. */
export function isFlatGrid(grid, spreadThreshold = 6) {
  if (!grid.length) return true;
  return Math.max(...grid) - Math.min(...grid) <= spreadThreshold;
}

/**
 * Clusters perceptually similar images using dHash.
 *
 * Each hash is indexed in sixteen 4-bit nibble bands: two hashes within
 * `maxDistance` (< 16 bits) can differ in at most `maxDistance` nibbles, so at
 * least one of the 16 nibbles must be identical (pigeonhole principle). Only
 * bucket neighbours are compared instead of all pairs. At `maxDistance >= 16`
 * no nibble is guaranteed to match, so everything shares one bucket and all
 * pairs are compared.
 * @param {Array<{key:string,dhash:string,width:number,height:number,size:number,flat?:boolean}>} items
 */
export function groupSimilarImages(items, { maxDistance = 6, maxAspectDelta = 0.06, maxSizeRatio = 4 } = {}) {
  const usable = items.filter((item) => item.dhash && !item.flat && item.width > 0 && item.height > 0 && item.size > 0);
  const buckets = new Map();
  usable.forEach((item, index) => {
    if (maxDistance >= 16) {
      const list = buckets.get('all');
      if (list) list.push(index);
      else buckets.set('all', [index]);
      return;
    }
    for (let band = 0; band < 16; band += 1) {
      const key = `${band}:${item.dhash[band] ?? ''}`;
      const list = buckets.get(key);
      if (list) list.push(index);
      else buckets.set(key, [index]);
    }
  });

  const parent = usable.map((_, index) => index);
  const find = (index) => {
    let current = index;
    while (parent[current] !== current) current = parent[current];
    return current;
  };
  const union = (left, right) => {
    parent[find(left)] = find(right);
  };

  const compatible = (a, b) => {
    const aspectA = a.width / a.height;
    const aspectB = b.width / b.height;
    if (Math.abs(aspectA - aspectB) / Math.max(aspectA, aspectB) > maxAspectDelta) return false;
    if (Math.max(a.size, b.size) / Math.min(a.size, b.size) > maxSizeRatio) return false;
    return hammingDistanceHex(a.dhash, b.dhash) <= maxDistance;
  };

  for (const list of buckets.values()) {
    if (list.length < 2) continue;
    for (let left = 0; left < list.length; left += 1) {
      for (let right = left + 1; right < list.length; right += 1) {
        const a = list[left];
        const b = list[right];
        if (find(a) === find(b)) continue;
        if (compatible(usable[a], usable[b])) union(a, b);
      }
    }
  }

  const clustered = new Map();
  usable.forEach((item, index) => {
    const root = find(index);
    const group = clustered.get(root);
    if (group) group.push(item);
    else clustered.set(root, [item]);
  });

  const groups = [];
  for (const group of clustered.values()) {
    if (group.length > 1) groups.push(group);
  }
  return groups;
}

/* -------------------------------------------------------------------------- */
/* gallery view (filters + sorting)                                           */
/* -------------------------------------------------------------------------- */

/**
 * Filters gallery images for the toolbar state.
 * @param {Array<{key:string,name:string,relativePath?:string,searchText?:string,kind?:string,directoryId?:string}>} images
 * @param {{query?:string,kind?:string,directoryId?:string,favoritesOnly?:boolean,unseenOnly?:boolean}} view
 * @param {{favorites?:Set<string>,seen?:Set<string>}} sets
 */
export function filterImages(images, view, { favorites, seen } = {}) {
  const needle = (view.query || '').trim().toLowerCase();
  return images.filter((image) => {
    if (view.kind && view.kind !== 'all' && (image.kind || 'image') !== view.kind) return false;
    if (view.directoryId && view.directoryId !== 'all' && image.directoryId !== view.directoryId) return false;
    if (view.favoritesOnly && !(favorites && favorites.has(image.key))) return false;
    if (view.unseenOnly && seen && seen.has(image.key)) return false;
    if (needle) {
      // media.js precomputes the lowercase search string; older images fall back
      // to building it on demand.
      const haystack = image.searchText ?? `${image.name}\n${image.relativePath || ''}`.toLowerCase();
      if (!haystack.includes(needle)) return false;
    }
    return true;
  });
}

const collators = new Map();

/** Caches one Intl.Collator per locale so sorts do not rebuild it per comparison. */
function collatorFor(locale) {
  let collator = collators.get(locale);
  if (!collator) {
    collator = new Intl.Collator(locale);
    collators.set(locale, collator);
  }
  return collator;
}

/** Orders a filtered list for the selected mode (`random` is the default). */
export function sortImages(images, mode, { random = Math.random, locale = 'en', favoritesOrder } = {}) {
  const list = [...images];
  switch (mode) {
    case 'newest':
      return list.sort((left, right) => (right.lastModified || 0) - (left.lastModified || 0));
    case 'name': {
      const compare = collatorFor(locale).compare;
      return list.sort((left, right) => compare(left.name, right.name));
    }
    case 'favorited': {
      const order = favoritesOrder || new Map();
      const compare = collatorFor(locale).compare;
      return list.sort(
        (left, right) =>
          (order.get(right.key) || 0) - (order.get(left.key) || 0) || compare(left.name, right.name),
      );
    }
    default:
      return shuffle(list, random);
  }
}
