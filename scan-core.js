// Directory traversal shared by the scan worker and the main-thread fallback.
// Runs off the main thread in `scan-worker.js` so large folders no longer jank
// the UI, and is imported directly when module workers are unavailable.

import { mediaKindFor } from './shared.js';

const DIRECTORY_BATCH = 6;
const METADATA_CHUNK = 32;

/**
 * Recursively collects image entries below `handle`.
 * @returns {Promise<Array<{name:string,relativePath:string,size:number,lastModified:number,handle:FileSystemFileHandle,file?:File}>>}
 */
export async function scanHandle(handle, { onProgress } = {}) {
  const entries = [];
  const queue = [{ handle, relativePath: '' }];

  while (queue.length) {
    const batch = queue.splice(0, DIRECTORY_BATCH);
    const children = await Promise.all(
      batch.map(async (node) => {
        const subdirectories = [];
        try {
          for await (const [name, entry] of node.handle.entries()) {
            if (entry.kind === 'directory') {
              subdirectories.push({ handle: entry, relativePath: `${node.relativePath}${name}/` });
              continue;
            }
            const kind = mediaKindFor(name);
            if (!kind) continue;
            entries.push({ name, relativePath: `${node.relativePath}${name}`, handle: entry, kind });
            if (onProgress && entries.length % 50 === 0) onProgress(entries.length);
          }
        } catch {
          /* an unreadable subfolder must not abort the rest of the scan */
        }
        return subdirectories;
      }),
    );
    children.forEach((subdirectories) => queue.push(...subdirectories));
  }

  await attachFileMetadata(entries);
  if (onProgress) onProgress(entries.length);
  return entries;
}

/** Reads size/mtime (metadata only) so cache keys can match file content. */
async function attachFileMetadata(entries) {
  for (let start = 0; start < entries.length; start += METADATA_CHUNK) {
    await Promise.all(
      entries.slice(start, start + METADATA_CHUNK).map(async (entry) => {
        try {
          const file = await entry.handle.getFile();
          entry.size = file.size;
          entry.lastModified = file.lastModified;
          entry.file = file;
        } catch {
          entry.size = 0;
          entry.lastModified = 0;
        }
      }),
    );
  }
}
