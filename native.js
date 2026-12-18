// Native bridge (Tauri).
//
// The project has no bundler, so the Tauri APIs come from the global
// `window.__TAURI__` object injected by `app.withGlobalTauri`. In a plain
// browser every export here throws or reports "unavailable", and app.js keeps
// using the File System Access API instead.

const tauri = typeof window === 'undefined' ? undefined : window.__TAURI__;
const invoke = (command, args) => tauri.core.invoke(command, args);

/** 8 byte header shared with `make_thumbnail` in src-tauri/src/library.rs. */
const THUMBNAIL_HEADER_BYTES = 8;

export function available() {
  return Boolean(tauri?.core?.invoke);
}

/** Accepts ArrayBuffer, typed arrays or plain byte arrays and normalises them. */
function toArrayBuffer(payload) {
  if (payload instanceof ArrayBuffer) return payload;
  if (ArrayBuffer.isView(payload)) {
    return payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength);
  }
  if (Array.isArray(payload)) return new Uint8Array(payload).buffer;
  // Some transports wrap the bytes in an object.
  if (payload?.buffer instanceof ArrayBuffer) return payload.buffer;
  throw new Error('unexpected thumbnail payload');
}

function folderName(path) {
  return path.split(/[\\/]/).filter(Boolean).pop() || path;
}

/** Opens the OS folder picker. Resolves to `{ path, name }` or null. */
export async function pickFolder() {
  const path = await invoke('pick_folder');
  if (!path) return null;
  return { path, name: folderName(path) };
}

/** Recursively lists images below an absolute path. */
export async function scanFolder(path) {
  const result = await invoke('scan_folder', { path });
  return {
    name: result.name || folderName(path),
    entries: (result.entries || []).map((entry) => ({
      name: entry.name,
      kind: entry.kind || 'image',
      relativePath: entry.relative,
      absolutePath: entry.path,
      size: entry.size,
      lastModified: entry.modified,
    })),
  };
}

/** Parses the `[width][height][jpeg]` payload shared with library.rs. */
function decodeThumbnailPayload(payload) {
  const buffer = toArrayBuffer(payload);
  const header = new DataView(buffer);
  return {
    blob: new Blob([new Uint8Array(buffer, THUMBNAIL_HEADER_BYTES)], { type: 'image/jpeg' }),
    width: header.getUint32(0, true),
    height: header.getUint32(4, true),
  };
}

/** Renders an image thumbnail in Rust; resolves to `{ blob, width, height }`. */
export async function thumbnail(path, width) {
  return decodeThumbnailPayload(await invoke('make_thumbnail', { path, width }));
}

/** Renders a video poster frame (needs ffmpeg on PATH); rejects otherwise. */
export async function videoPoster(path, width) {
  return decodeThumbnailPayload(await invoke('video_poster', { path, width }));
}

/** Content hashes (SHA-256 hex) for duplicate detection; `full = false` hashes the edges only. */
export function hashFiles(paths, full) {
  return invoke('hash_files', { paths, full });
}

/** Perceptual (difference) hashes; entries are `{ hash, width, height, flat }` or null. */
export function dhashFiles(paths) {
  return invoke('dhash_files', { paths });
}

/** Moves files to the OS trash; one entry per path (null = moved, string = error). */
export function trashFiles(paths) {
  return invoke('trash_files', { paths });
}

/** Reveals a file in Finder / Explorer / the desktop file manager. */
export function revealInFolder(path) {
  return invoke('reveal_in_folder', { path });
}

/**
 * Native window fullscreen (desktop). Resolves false when the window API is not
 * available so the caller can fall back to the Fullscreen API.
 */
export async function setWindowFullscreen(fullscreen) {
  const win = tauri?.window?.getCurrentWindow?.();
  if (!win?.setFullscreen) return false;
  try {
    await win.setFullscreen(fullscreen);
    return true;
  } catch {
    return false;
  }
}

/** `asset:` URL for an original file (scoped through `allow_folder`). */
export function fileUrl(path) {
  return tauri.core.convertFileSrc(path);
}

export const allowFolder = (path) => invoke('allow_folder', { path });
export const watchFolder = (path) => invoke('watch_folder', { path });
export const unwatchFolder = (path) => invoke('unwatch_folder', { path });

function listen(event, handler) {
  const pending = tauri.event.listen(event, (message) => handler(message.payload));
  return () => {
    pending.then((unlisten) => unlisten()).catch(() => {});
  };
}

/** Debounced "this folder changed on disk" notifications. */
export function onFolderChanged(handler) {
  return listen('library://changed', handler);
}

export function onScanProgress(handler) {
  return listen('library://scan-progress', handler);
}
