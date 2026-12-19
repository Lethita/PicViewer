// Seeds a real gallery inside the browser without a user gesture.
//
// `showDirectoryPicker` needs a human click, so the tests write JPEGs into the
// Origin Private File System instead: OPFS returns a genuine
// FileSystemDirectoryHandle, which is exactly what the app stores and scans.
// The seeded folder is linked through the same IndexedDB record the picker
// would create.

/** @param {import('playwright').Page} page */
export async function seedGallery(page, options = {}) {
  const { folders = 1, perFolder = 10, width, height, folderName = 'travel', id = 'seed-dir' } = options;

  await page.evaluate(
    async ({ folders, perFolder, width, height, folderName, id }) => {
      const openDb = () =>
        new Promise((resolve, reject) => {
          const request = indexedDB.open('shiguang-db');
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });

      const paint = async (hue, canvasWidth, canvasHeight, label) => {
        const canvas = document.createElement('canvas');
        canvas.width = canvasWidth;
        canvas.height = canvasHeight;
        const context = canvas.getContext('2d');
        const gradient = context.createLinearGradient(0, 0, canvasWidth, canvasHeight);
        gradient.addColorStop(0, `hsl(${hue}, 65%, 32%)`);
        gradient.addColorStop(1, `hsl(${hue + 45}, 75%, 68%)`);
        context.fillStyle = gradient;
        context.fillRect(0, 0, canvasWidth, canvasHeight);
        if (label) {
          context.fillStyle = 'rgba(255,255,255,.9)';
          context.font = 'bold 72px sans-serif';
          context.fillText(label, 36, 110);
        }
        return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.72));
      };

      const write = async (handle, blob) => {
        const writable = await handle.createWritable();
        await writable.write(blob);
        await writable.close();
      };

      const root = await navigator.storage.getDirectory();
      const folder = await root.getDirectoryHandle(folderName, { create: true });
      const shapes = [
        [900, 600], [620, 940], [1200, 520], [720, 720], [1000, 1400],
        [1600, 900], [800, 1100], [640, 480], [1100, 760], [700, 1000],
      ];

      let counter = 0;
      for (let folderIndex = 0; folderIndex < folders; folderIndex += 1) {
        const directory =
          folderIndex === 0 ? folder : await folder.getDirectoryHandle(`set-${folderIndex}`, { create: true });
        for (let fileIndex = 0; fileIndex < perFolder; fileIndex += 1) {
          counter += 1;
          const [shapeWidth, shapeHeight] = width && height ? [width, height] : shapes[counter % shapes.length];
          const blob = await paint(counter * 33, shapeWidth, shapeHeight, width && height ? `P${counter}` : null);
          await write(await directory.getFileHandle(`photo-${counter}.jpg`, { create: true }), blob);
        }
      }

      // A nested folder (recursion) and a non-image file (filtering).
      const nested = await folder.getDirectoryHandle('nested', { create: true });
      await write(await nested.getFileHandle('deep.jpg', { create: true }), await paint(210, 1000, 700, 'NESTED'));
      await write(await folder.getFileHandle('notes.txt', { create: true }), 'ignore me');

      const db = await openDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction('sources', 'readwrite');
        tx.objectStore('sources').put({ id, galleryId: 'default', name: folderName, handle: folder, enabled: true });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    },
    { folders, perFolder, width, height, folderName, id },
  );
}

/**
 * Records a tiny WebM into an OPFS folder using MediaRecorder (no binary
 * fixture in the repo; Chrome can encode VP8 in headless mode).
 */
export async function addTestVideo(page, { folderName = 'travel', name = 'clip.webm', milliseconds = 700 } = {}) {
  await page.evaluate(
    async ({ folderName, name, milliseconds }) => {
      const canvas = document.createElement('canvas');
      canvas.width = 320;
      canvas.height = 180;
      const context = canvas.getContext('2d');
      let tick = 0;
      // captureStream(0) + requestFrame keeps the generated WebM deterministic:
      // a timer-driven captureStream(30) occasionally recorded an empty header.
      const stream = canvas.captureStream(0);
      const track = stream.getVideoTracks()[0];
      const paint = () => {
        tick += 24;
        context.fillStyle = `hsl(${tick % 360}, 70%, 50%)`;
        context.fillRect(0, 0, canvas.width, canvas.height);
        if (typeof track?.requestFrame === 'function') track.requestFrame();
      };
      paint();

      const mimeType = ['video/webm;codecs=vp8', 'video/webm'].find((type) => MediaRecorder.isTypeSupported(type));
      const recorder = new MediaRecorder(stream, { mimeType });
      const chunks = [];
      recorder.ondataavailable = (event) => event.data.size && chunks.push(event.data);
      recorder.start();
      const timer = setInterval(paint, 33);
      await new Promise((resolve) => setTimeout(resolve, milliseconds));
      clearInterval(timer);
      paint();
      await new Promise((resolve) => setTimeout(resolve, 100));
      await new Promise((resolve) => {
        recorder.onstop = resolve;
        recorder.stop();
      });
      track?.stop?.();

      const root = await navigator.storage.getDirectory();
      const folder = await root.getDirectoryHandle(folderName, { create: true });
      const handle = await folder.getFileHandle(name, { create: true });
      const writable = await handle.createWritable();
      await writable.write(new Blob(chunks, { type: mimeType }));
      await writable.close();
    },
    { folderName, name, milliseconds },
  );
}

/** Writes a byte-identical pair and a re-encoded copy of the same picture. */
export async function addDuplicateImages(page, { folderName = 'travel' } = {}) {
  await page.evaluate(async (folder) => {
    const paint = async (width, height, quality) => {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      const gradient = context.createLinearGradient(0, 0, width, height);
      gradient.addColorStop(0, '#101010');
      gradient.addColorStop(1, '#f0f0f0');
      context.fillStyle = gradient;
      context.fillRect(0, 0, width, height);
      return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
    };
    const root = await navigator.storage.getDirectory();
    const directory = await root.getDirectoryHandle(folder, { create: true });
    const write = async (name, blob) => {
      const handle = await directory.getFileHandle(name, { create: true });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
    };
    const original = await paint(320, 240, 0.8);
    await write('dup-a.jpg', original);
    await write('dup-b.jpg', original);
    await write('similar.jpg', await paint(320, 240, 0.35));
  }, folderName);
}

/**
 * Writes `pairs` unique byte-identical pairs into one folder, enough to make
 * the duplicate dialog span several render chunks.
 */
export async function addDuplicatePairs(page, { pairs = 40, folderName = 'dupchunk', id = 'dupchunk-dir' } = {}) {
  await page.evaluate(
    async ({ pairs, folderName, id }) => {
      const root = await navigator.storage.getDirectory();
      const folder = await root.getDirectoryHandle(folderName, { create: true });
      let seed = 12345;
      const rand = () => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return seed / 0x7fffffff;
      };
      const paint = async (index) => {
        const canvas = document.createElement('canvas');
        canvas.width = 160;
        canvas.height = 120;
        const context = canvas.getContext('2d');
        context.fillStyle = `hsl(${(index * 37) % 360}, 60%, 25%)`;
        context.fillRect(0, 0, 160, 120);
        for (let n = 0; n < 8; n += 1) {
          context.fillStyle = `hsl(${Math.floor(rand() * 360)}, 70%, ${20 + Math.floor(rand() * 60)}%)`;
          context.fillRect(
            Math.floor(rand() * 160),
            Math.floor(rand() * 120),
            10 + Math.floor(rand() * 50),
            10 + Math.floor(rand() * 40),
          );
        }
        return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.7));
      };
      const write = async (name, blob) => {
        const handle = await folder.getFileHandle(name, { create: true });
        const writable = await handle.createWritable();
        await writable.write(blob);
        await writable.close();
      };
      for (let index = 0; index < pairs; index += 1) {
        const blob = await paint(index);
        await write(`pair-${index}-a.jpg`, blob);
        await write(`pair-${index}-b.jpg`, blob);
      }
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('shiguang-db');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('sources', 'readwrite');
        tx.objectStore('sources').put({ id, galleryId: 'default', name: folderName, handle: folder, enabled: true });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    },
    { pairs, folderName, id },
  );
}

/** Thumbnail cache facts: tiers, byte budget bookkeeping and stored dimensions. */
export function thumbnailCacheInfo(page) {
  return page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('shiguang-db');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const store = () => db.transaction('thumbnails', 'readonly').objectStore('thumbnails');
    const keys = await new Promise((resolve, reject) => {
      const request = store().getAllKeys();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const values = await new Promise((resolve, reject) => {
      const request = store().getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const tiers = {};
    const naturalSizes = {};
    keys.forEach((key, index) => {
      const tier = key.split('@').pop();
      tiers[tier] = (tiers[tier] || 0) + 1;
      const value = values[index];
      const shape = `${value.width}x${value.height}`;
      naturalSizes[shape] = (naturalSizes[shape] || 0) + 1;
    });
    return {
      count: keys.length,
      tiers,
      naturalSizes,
      totalBytes: values.reduce((sum, value) => sum + (value.bytes ?? value.blob.size), 0),
      hasBytesField: values.every((value) => typeof value.bytes === 'number'),
    };
  });
}

/** Adds a second gallery whose source points at an already seeded OPFS folder. */
export async function addCrossGallerySource(
  page,
  { galleryId = 'other-gallery', name = 'Other', folderName = 'travel', sourceId = 'other-dir' } = {},
) {
  await page.evaluate(
    async ({ galleryId, name, folderName, sourceId }) => {
      const root = await navigator.storage.getDirectory();
      const folder = await root.getDirectoryHandle(folderName);
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('shiguang-db');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction(['sources', 'galleries'], 'readwrite');
        tx.objectStore('galleries').put({ id: galleryId, name, createdAt: Date.now() });
        tx.objectStore('sources').put({
          id: sourceId,
          galleryId,
          kind: 'handle',
          name: folderName,
          handle: folder,
          enabled: true,
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    },
    { galleryId, name, folderName, sourceId },
  );
}

/** Favorites records from IndexedDB (one per gallery + image). */
export function favoriteRecords(page) {
  return page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('shiguang-db');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return new Promise((resolve, reject) => {
      const request = db.transaction('favorites', 'readonly').objectStore('favorites').getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  });
}

/** Number of entries in the "already seen" store. */
export function seenCount(page) {
  return page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('shiguang-db');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return new Promise((resolve, reject) => {
      const request = db.transaction('seen', 'readonly').objectStore('seen').count();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  });
}

/** Index store keys, to prove the scan index is sharded. */
export function indexKeys(page) {
  return page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('shiguang-db');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return new Promise((resolve, reject) => {
      const request = db.transaction('index', 'readonly').objectStore('index').getAllKeys();
      request.onsuccess = () => resolve(request.result.sort());
      request.onerror = () => reject(request.error);
    });
  });
}
