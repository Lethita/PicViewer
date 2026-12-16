// Module worker: scans a directory handle without blocking the UI thread.
// FileSystemDirectoryHandle is structured-cloneable, so the main thread only
// needs to transfer the root handle; entries come back as plain metadata.

import { scanHandle } from './scan-core.js';

self.onmessage = async ({ data }) => {
  const { id, handle } = data;
  try {
    const entries = await scanHandle(handle, {
      onProgress: (found) => self.postMessage({ id, type: 'progress', found }),
    });
    self.postMessage({
      id,
      type: 'done',
      entries: entries.map(({ name, relativePath, size, lastModified, kind }) => ({ name, relativePath, size, lastModified, kind })),
    });
  } catch (error) {
    self.postMessage({ id, type: 'error', message: error?.message || String(error) });
  }
};
