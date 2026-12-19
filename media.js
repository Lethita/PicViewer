// File access, thumbnail/poster generation and content hashing.

import { directoryMap, subdirectoryHandles } from './state.js';
import { cacheKeyFor, dhashFromGrid, isFlatGrid } from './shared.js';
import * as native from './native.js';

export const workerJobs = new Map();

export let workerSeq = 0;

export const supportsBitmap = typeof createImageBitmap === 'function';

export const thumbnailWorker = (() => {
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

export async function resolveFileHandle(directoryId, rootHandle, relativePath) {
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

const handleWritePermissions = new WeakMap();

/** Asks once for read-write access on a browser folder handle. */
export function ensureHandleWritable(handle) {
  if (!handle || typeof handle.requestPermission !== 'function') return Promise.resolve(true);
  let pending = handleWritePermissions.get(handle);
  if (!pending) {
    pending = handle
      .requestPermission({ mode: 'readwrite' })
      .then((permission) => {
        const granted = permission === 'granted';
        if (!granted) handleWritePermissions.delete(handle);
        return granted;
      })
      .catch(() => {
        handleWritePermissions.delete(handle);
        return false;
      });
    handleWritePermissions.set(handle, pending);
  }
  return pending;
}

/**
 * Permanently removes a file from a browser folder handle. The File System
 * Access API has no recycle bin, so callers must warn before calling this.
 */
export async function removeFileByHandle(directory, relativePath) {
  const root = directory?.handle;
  if (!root) throw new Error('missing directory handle');
  if (!(await ensureHandleWritable(root))) throw new Error('write permission denied');
  const parts = relativePath.split('/').filter(Boolean);
  const name = parts.pop();
  if (!name) throw new Error('invalid relative path');
  let folder = root;
  for (const part of parts) folder = await folder.getDirectoryHandle(part);
  const fileHandle = await folder.getFileHandle(name);
  if (typeof fileHandle.remove === 'function') {
    await fileHandle.remove();
    return;
  }
  if (typeof folder.removeEntry !== 'function') throw new Error('delete unsupported');
  await folder.removeEntry(name);
}

export async function fileFor(image) {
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

export function workerThumbnail(file, width) {
  return new Promise((resolve, reject) => {
    const id = ++workerSeq;
    workerJobs.set(id, { resolve, reject });
    thumbnailWorker.postMessage({ id, file, width });
  });
}

export async function makeThumbnail(file, width) {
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

/**
 * Rebuilds the absolute path of a native entry restored from the sharded
 * index. `writeCachedIndex` only persists the relative path (it stays valid
 * when the folder is moved), so the root comes from the source record.
 * Browser (handle) sources have no absolute path.
 */
function nativeEntryPath(directory, relativePath) {
  if (directory?.kind !== 'path' || !directory.path || !relativePath) return undefined;
  const windows = directory.path.includes('\\') || /^[A-Za-z]:/.test(directory.path);
  const separator = windows ? '\\' : '/';
  const base = directory.path.replace(/[\\/]+$/, '');
  return `${base}${separator}${relativePath.split('/').filter(Boolean).join(separator)}`;
}

export function buildImages(directory, entries) {
  return entries.map((entry) => {
    const image = {
      key: `${directory.id}:${entry.relativePath}`,
      name: entry.name,
      // Precomputed so gallery filtering never rebuilds/lowercases the haystack.
      searchText: `${entry.name}\n${entry.relativePath || ''}`.toLowerCase(),
      kind: entry.kind || 'image',
      relativePath: entry.relativePath,
      path: `${directory.name}/${entry.relativePath}`,
      size: entry.size || 0,
      lastModified: entry.lastModified || 0,
      directoryId: directory.id,
      // Entries restored from the index carry no absolute path; rebuild it
      // from the source root so native thumbnails/hashing keep working.
      absolutePath: entry.absolutePath || nativeEntryPath(directory, entry.relativePath),
      handle: entry.handle,
      file: entry.file,
    };
    image.cacheKey = cacheKeyFor(image);
    return image;
  });
}

/** Draws a poster frame from a File (browser build: blob URLs are same-origin). */
export async function videoPosterFromFile(file, width) {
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

export let videoPosterUnavailable = false;

export const coverUrls = new Map();

export const COVER_URL_LIMIT = 200;

export async function requestVideoPoster(path, width) {
  if (videoPosterUnavailable) return null;
  try {
    return await native.videoPoster(path, width);
  } catch (error) {
    if (String(error).includes('ffmpeg unavailable')) videoPosterUnavailable = true;
    return null;
  }
}

/** Persistent URL for an inline <video> cover (browser build creates a blob URL). */
export async function coverUrlFor(image) {
  if (image.absolutePath) return `${native.fileUrl(image.absolutePath)}#t=0.1`;
  if (coverUrls.has(image.cacheKey)) {
    // Touch the entry so the LRU cap below evicts the oldest videos first.
    const existing = coverUrls.get(image.cacheKey);
    coverUrls.delete(image.cacheKey);
    coverUrls.set(image.cacheKey, existing);
    return `${existing}#t=0.1`;
  }
  const file = await fileFor(image).catch(() => null);
  if (!file) return null;
  const url = URL.createObjectURL(file);
  coverUrls.set(image.cacheKey, url);
  while (coverUrls.size > COVER_URL_LIMIT) {
    const [oldestKey, oldestUrl] = coverUrls.entries().next().value;
    coverUrls.delete(oldestKey);
    URL.revokeObjectURL(oldestUrl);
  }
  return `${url}#t=0.1`;
}

export async function digestHex(buffer) {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Mirrors `quick_hash` in library.rs: [size u64][first 64KB][last 64KB]. */
export async function quickHashOfFile(file) {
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

export const fullHashOfFile = async (file) => digestHex(await file.arrayBuffer());

/**
 * Computes a 9x8 difference hash from an encoded image blob (a cached
 * thumbnail or a File). Returns the encoded dimensions so callers can fall
 * back to them when the natural size is unknown.
 * @param {Blob} blob
 * @returns {Promise<{dhash: string, width: number, height: number, flat: boolean}>}
 */
export async function dhashOfBlob(blob) {
  if (!supportsBitmap) throw new Error('createImageBitmap unavailable');
  const bitmap = await createImageBitmap(blob);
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

export async function dhashOfFile(file) {
  return dhashOfBlob(file);
}

/** Revokes the blob URLs kept for inline <video> covers. */
export function releaseCoverUrls() {
  for (const url of coverUrls.values()) URL.revokeObjectURL(url);
  coverUrls.clear();
}
