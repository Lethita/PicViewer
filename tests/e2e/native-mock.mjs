// Contract test for the native (Tauri) bridge.
//
// We cannot run the Rust side in a browser test, so `window.__TAURI__` is
// mocked on top of the Origin Private File System: the mock obeys the exact
// command names, arguments and payload shapes that src-tauri implements
// (including the 8 byte thumbnail header). This catches bridge mistakes in the
// web layer — wrong argument names, wrong response parsing, stale handles —
// which `cargo check` cannot see.

import assert from 'node:assert/strict';

import { addDuplicateImages, addTestVideo, seedGallery, thumbnailCacheInfo } from './seed.mjs';

/** Installs the mock before any page script runs. */
export async function installNativeMock(page) {
  await page.addInitScript(() => {
    const IMAGE = /\.(jpe?g|png|gif|webp|bmp|avif|svg)$/i;
    const VIDEO = /\.(mp4|m4v|mov|webm|mkv|avi)$/i;
    const files = new Map(); // absolute mock path -> File
    const blobUrls = new Map();
    const listeners = new Map();
    const calls = [];
    window.__mockCalls = calls;

    const opfsRoot = () => navigator.storage.getDirectory();

    async function directoryFor(path) {
      const parts = path.split('/').filter(Boolean).slice(1); // drop "mock"
      let handle = await opfsRoot();
      for (const part of parts) handle = await handle.getDirectoryHandle(part);
      return handle;
    }

    async function fileFor(path) {
      const cached = files.get(path);
      if (cached) return cached;
      const parts = path.split('/').filter(Boolean).slice(1);
      const name = parts.pop();
      let handle = await opfsRoot();
      for (const part of parts) handle = await handle.getDirectoryHandle(part);
      const file = await (await handle.getFileHandle(name)).getFile();
      files.set(path, file);
      return file;
    }

    // A reload renders from the cached index without calling scan_folder, so
    // the in-memory `files` map would otherwise be empty and convertFileSrc()
    // would hand out a `pending:` URL that the browser cannot load. Preload
    // the OPFS tree once per document so asset URLs resolve immediately.
    const preloadFiles = (async () => {
      try {
        const walk = async (directory, prefix) => {
          for await (const [name, entry] of directory.entries()) {
            if (entry.kind === 'directory') {
              await walk(entry, `${prefix}${name}/`);
              continue;
            }
            try {
              files.set(`/mock/${prefix}${name}`, await entry.getFile());
            } catch {
              /* best effort */
            }
          }
        };
        await walk(await opfsRoot(), '');
      } catch {
        /* best effort */
      }
    })();

    const invoke = async (command, args = {}) => {
      calls.push({ command, args });
      switch (command) {
        case 'pick_folder':
          return '/mock/picked';
        case 'scan_folder': {
          if (args.path === '/mock/gone') throw new Error('ENOENT: no such folder');
          const root = await directoryFor(args.path);
          const entries = [];
          const walk = async (directory, prefix) => {
            for await (const [name, entry] of directory.entries()) {
              if (entry.kind === 'directory') {
                await walk(entry, `${prefix}${name}/`);
                continue;
              }
              const kind = IMAGE.test(name) ? 'image' : VIDEO.test(name) ? 'video' : null;
              if (!kind) continue;
              const file = await entry.getFile();
              const path = `${args.path}/${prefix}${name}`;
              files.set(path, file);
              entries.push({
                name,
                kind,
                relative: `${prefix}${name}`,
                path,
                size: file.size,
                modified: file.lastModified,
              });
            }
          };
          await walk(root, '');
          entries.sort((left, right) => left.relative.localeCompare(right.relative));
          return { name: args.path.split('/').filter(Boolean).pop(), entries };
        }
        case 'make_thumbnail': {
          const file = await fileFor(args.path);
          const bitmap = await createImageBitmap(file);
          const scale = Math.min(1, args.width / bitmap.width);
          const width = Math.max(1, Math.round(bitmap.width * scale));
          const height = Math.max(1, Math.round(bitmap.height * scale));
          const canvas = new OffscreenCanvas(width, height);
          canvas.getContext('2d').drawImage(bitmap, 0, 0, width, height);
          const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.82 });
          const natural = { width: bitmap.width, height: bitmap.height };
          bitmap.close();
          // Mirrors `Response::new([w u32 LE][h u32 LE][jpeg])`.
          const payload = new Uint8Array(8 + blob.size);
          const header = new DataView(payload.buffer);
          header.setUint32(0, natural.width, true);
          header.setUint32(4, natural.height, true);
          payload.set(new Uint8Array(await blob.arrayBuffer()), 8);
          return payload.buffer;
        }
        case 'hash_files': {
          const toHex = (buffer) =>
            [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
          const results = [];
          for (const path of args.paths) {
            try {
              const file = await fileFor(path);
              if (args.full) {
                results.push(toHex(await crypto.subtle.digest('SHA-256', await file.arrayBuffer())));
              } else {
                const windowSize = 64 * 1024;
                const head = new Uint8Array(await file.slice(0, windowSize).arrayBuffer());
                const tail =
                  file.size > windowSize
                    ? new Uint8Array(await file.slice(file.size - windowSize).arrayBuffer())
                    : new Uint8Array();
                const data = new Uint8Array(8 + head.length + tail.length);
                new DataView(data.buffer).setBigUint64(0, BigInt(file.size), true);
                data.set(head, 8);
                data.set(tail, 8 + head.length);
                results.push(toHex(await crypto.subtle.digest('SHA-256', data)));
              }
            } catch {
              results.push(null);
            }
          }
          return results;
        }
        case 'dhash_files': {
          const results = [];
          for (const path of args.paths) {
            try {
              const file = await fileFor(path);
              const bitmap = await createImageBitmap(file);
              const canvas = new OffscreenCanvas(9, 8);
              const context = canvas.getContext('2d');
              context.drawImage(bitmap, 0, 0, 9, 8);
              const { data } = context.getImageData(0, 0, 9, 8);
              const grid = [];
              for (let index = 0; index < 72; index += 1) {
                const offset = index * 4;
                grid.push(Math.round(0.299 * data[offset] + 0.587 * data[offset + 1] + 0.114 * data[offset + 2]));
              }
              let hash = '';
              let nibble = 0;
              let bits = 0;
              for (let row = 0; row < 8; row += 1) {
                for (let column = 0; column < 8; column += 1) {
                  nibble = (nibble << 1) | (grid[row * 9 + column] > grid[row * 9 + column + 1] ? 1 : 0);
                  bits += 1;
                  if (bits === 4) {
                    hash += nibble.toString(16);
                    nibble = 0;
                    bits = 0;
                  }
                }
              }
              results.push({
                hash,
                width: bitmap.width,
                height: bitmap.height,
                flat: Math.max(...grid) - Math.min(...grid) <= 6,
              });
              bitmap.close();
            } catch {
              results.push(null);
            }
          }
          return results;
        }
        case 'trash_files': {
          const results = [];
          for (const path of args.paths) {
            if (!files.has(path)) {
              results.push('missing');
              continue;
            }
            files.delete(path);
            try {
              const parts = path.split('/').filter(Boolean).slice(1);
              const name = parts.pop();
              let directory = await opfsRoot();
              for (const part of parts) directory = await directory.getDirectoryHandle(part);
              await directory.removeEntry(name);
            } catch {
              /* already gone */
            }
            results.push(null);
          }
          return results;
        }
        case 'reveal_in_folder':
          return null;
        case 'video_poster':
          // Mirrors a machine without ffmpeg: the web layer must fall back to
          // the placeholder card and still play the clip in the lightbox.
          throw new Error('ffmpeg unavailable');
        case 'allow_folder':
        case 'watch_folder':
        case 'unwatch_folder':
          return null;
        default:
          throw new Error(`mock: unhandled command ${command}`);
      }
    };

    window.__TAURI__ = {
      core: {
        invoke,
        // The real implementation returns an `asset:` URL; a blob URL keeps the
        // same "no copy through IPC" behaviour that the app relies on.
        convertFileSrc: (path) => {
          const existing = blobUrls.get(path);
          if (existing && !existing.startsWith('pending:')) return existing;
          const file = files.get(path);
          if (file) {
            const url = URL.createObjectURL(file);
            blobUrls.set(path, url);
            return url;
          }
          blobUrls.set(path, `pending:${path}`);
          return blobUrls.get(path);
        },
      },
      window: {
        getCurrentWindow: () => ({
          setFullscreen: async (value) => {
            calls.push({ command: 'window_set_fullscreen', args: { value } });
          },
        }),
      },
      event: {
        listen: async (event, handler) => {
          if (!listeners.has(event)) listeners.set(event, new Set());
          listeners.get(event).add(handler);
          return () => listeners.get(event)?.delete(handler);
        },
      },
    };

    // Resolve convertFileSrc() lazily: the app only reads it after a scan, and
    // scanning is what registers the files.
    window.__resolveAssetUrls = async () => {
      await preloadFiles;
      for (const [path, value] of [...blobUrls]) {
        if (!value.startsWith('pending:')) continue;
        const file = await fileFor(path);
        blobUrls.set(path, URL.createObjectURL(file));
      }
    };

    window.__emitFolderChanged = async (path) => {
      await window.__resolveAssetUrls();
      for (const handler of listeners.get('library://changed') || []) {
        handler({ event: 'library://changed', payload: path });
      }
    };

    window.__resolveAssetUrls();
  });
}

/** Rewrites the seeded folder into a native (path) source. */
export async function convertToPathSource(page, { path = '/mock/travel', name = 'travel' } = {}) {
  await page.evaluate(
    async ({ path, name }) => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('shiguang-db');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('sources', 'readwrite');
        tx.objectStore('sources').put({ id: 'seed-dir', galleryId: 'default', kind: 'path', name, path, enabled: true });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    },
    { path, name },
  );
}

export async function runNativeSmoke(page, { log = console.log } = {}) {
  const step = (name) => log(`▸ ${name}`);

  step('native: boot with the mocked bridge');
  await page.goto(page.__baseUrl, { waitUntil: 'load' });
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => Boolean(window.__TAURI__)), true, 'mock bridge must be installed');

  step('native: folder picker + scan through Rust-shaped commands');
  await seedGallery(page, { perFolder: 10 });
  await convertToPathSource(page);
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('.photo-card.is-loaded', { timeout: 30000 });
  await page.waitForTimeout(600);

  assert.equal(await page.locator('.photo-card').count(), 11);
  assert.match(await page.locator('#imageCount').textContent(), /1 个目录 · 11 张图片/);

  const commands = await page.evaluate(() => window.__mockCalls.map((call) => call.command));
  assert.ok(commands.includes('scan_folder'), 'scanning must go through scan_folder');
  assert.ok(commands.includes('watch_folder'), 'native folders must be watched');
  assert.ok(commands.includes('make_thumbnail'), 'thumbnails must be rendered natively');
  const allowedPaths = await page.evaluate(() =>
    window.__mockCalls.filter((call) => call.command === 'allow_folder').map((call) => call.args.path),
  );
  assert.ok(
    allowedPaths.includes('/mock/travel'),
    'a folder stored in a previous session must be allowed in the asset scope again after a restart',
  );
  assert.ok(
    !commands.some((command) => command.startsWith('plugin:')),
    'no permission/picker plugin calls are needed for an existing folder',
  );

  step('native: thumbnails decode the 8 byte header');
  const cache = await thumbnailCacheInfo(page);
  assert.ok(cache.count >= 11, 'native thumbnails must be cached like web ones');
  assert.equal(cache.hasBytesField, true);
  // The mock keeps the seeded aspect ratios (e.g. 900x600), proving the header
  // was parsed instead of guessed from the JPEG bytes.
  assert.ok(Object.keys(cache.naturalSizes).some((shape) => shape === '900x600'), JSON.stringify(cache.naturalSizes));
  const firstCardRatio = await page.locator('.photo-card .image-shell').first().evaluate((node) => node.style.aspectRatio);
  assert.match(firstCardRatio, /\d+ \/ \d+/);

  step('native: lightbox streams originals through the asset URL');
  await page.evaluate(() => window.__resolveAssetUrls());
  await page.locator('.photo-card').first().click();
  await page.waitForSelector('#lightbox[open]');
  await page.waitForFunction(
    () => {
      const image = document.querySelector('#lightboxImage');
      return image && image.complete && image.naturalWidth > 0;
    },
    null,
    { timeout: 10000 },
  );
  const src = await page.locator('#lightboxImage').getAttribute('src');
  assert.ok(src && src.length > 0);
  assert.match(await page.locator('#lightboxCaption').textContent(), /travel\/.*\.jpg · \d+ KB/);

  step('native: arrow keys keep working with asset URLs (no revocation)');
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(400);
  assert.equal(await page.locator('#lightbox').evaluate((node) => node.open), true);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);

  step('native: an unreadable folder only loses itself');
  await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('shiguang-db');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction('sources', 'readwrite');
      tx.objectStore('sources').put({
        id: 'gone-dir',
        galleryId: 'default',
        kind: 'path',
        name: 'gone',
        path: '/mock/gone',
        enabled: true,
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  });
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('.photo-card.is-loaded', { timeout: 20000 });
  await page.waitForTimeout(500);
  assert.equal(await page.locator('.photo-card').count(), 11, 'the healthy folder must still render');
  assert.equal(await page.locator('#loading').evaluate((node) => node.hidden), true, 'the spinner must not get stuck');
  await page.locator('#manageButton').click();
  await page.waitForSelector('#directoryDialog[open]');
  const detail = await page.locator('.directory-row', { hasText: 'gone' }).locator('.directory-detail').textContent();
  assert.match(detail, /无法访问/);
  await page.locator('.directory-row', { hasText: 'gone' }).locator('.remove-button').click();
  await page.waitForTimeout(600);
  await page.keyboard.press('Escape');

  step('native: folder change notification triggers a rescan');
  const before = await page.evaluate(() => window.__mockCalls.length);
  await page.evaluate(async () => {
    // Add one more image to the OPFS folder, then let the watcher fire.
    const root = await navigator.storage.getDirectory();
    const folder = await root.getDirectoryHandle('travel');
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 640;
    const context = canvas.getContext('2d');
    context.fillStyle = '#2f6f4f';
    context.fillRect(0, 0, 640, 640);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.7));
    const handle = await folder.getFileHandle('watched.jpg', { create: true });
    const writable = await handle.createWritable();
    await writable.write(blob);
    await writable.close();
    await window.__emitFolderChanged('/mock/travel');
  });
  await page.waitForFunction(() => /12 张图片/.test(document.querySelector('#imageCount').textContent || ''), null, {
    timeout: 15000,
  });
  const after = await page.evaluate(() => window.__mockCalls.length);
  assert.ok(after > before, 'a watcher event must trigger a rescan');
  log('  gallery picked up the new file without a manual refresh');

  step('native: editing a file in place refreshes its metadata and thumbnail');
  const photoSrcBefore = await page.locator('.photo-card[aria-label="photo-1.jpg"] img').getAttribute('src');
  await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const folder = await root.getDirectoryHandle('travel');
    const canvas = document.createElement('canvas');
    canvas.width = 500;
    canvas.height = 500;
    const context = canvas.getContext('2d');
    context.fillStyle = '#cc3333';
    context.fillRect(0, 0, 500, 500);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.8));
    const handle = await folder.getFileHandle('photo-1.jpg');
    const writable = await handle.createWritable();
    await writable.write(blob);
    await writable.close();
    await window.__emitFolderChanged('/mock/travel');
  });
  await page.waitForFunction(
    (beforeSrc) => {
      const card = document.querySelector('.photo-card[aria-label="photo-1.jpg"]');
      const image = card?.querySelector('img');
      return Boolean(
        image &&
          image.getAttribute('src') &&
          image.getAttribute('src') !== beforeSrc &&
          image.naturalWidth === 500,
      );
    },
    photoSrcBefore,
    { timeout: 15000 },
  );

  step('native: video folder (inline <video> cover without ffmpeg, playback through the asset URL)');
  await addTestVideo(page, { folderName: 'clips', name: 'clip.webm' });
  await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('shiguang-db');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction('sources', 'readwrite');
      tx.objectStore('sources').put({
        id: 'clips-dir',
        galleryId: 'default',
        kind: 'path',
        name: 'clips',
        path: '/mock/clips',
        enabled: true,
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  });
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('.photo-card.is-video.is-loaded', { timeout: 30000 });
  await page.waitForTimeout(500);

  assert.equal(await page.locator('.photo-card.is-video').count(), 1);
  const videoCard = page.locator('.photo-card.is-video');
  // video_poster fails in the mock (no ffmpeg) -> the card falls back to an
  // inline <video> cover rendered by the webview instead of a bare placeholder.
  await page.waitForFunction(
    () => {
      const video = document.querySelector('.photo-card.is-video .video-cover');
      return video && video.readyState >= 2;
    },
    null,
    { timeout: 10000 },
  );
  assert.equal(
    await videoCard.evaluate((node) => node.classList.contains('is-placeholder')),
    false,
    'the inline cover replaces the placeholder',
  );
  assert.equal(await videoCard.evaluate((node) => node.classList.contains('has-cover')), true);
  assert.equal(await videoCard.locator('.video-play').isVisible(), true);
  await page.waitForFunction(
    () => /\d+:\d{2}/.test(document.querySelector('.photo-card.is-video .video-duration')?.textContent || ''),
    null,
    { timeout: 15000 },
  );
  assert.match(await page.locator('#imageCount').textContent(), /1 个视频/);

  await videoCard.click();
  await page.waitForSelector('#lightbox[open]');
  await page.waitForFunction(
    () => {
      const video = document.querySelector('#lightboxVideo');
      return video && !video.hidden && video.readyState >= 1 && video.duration > 0;
    },
    null,
    { timeout: 10000 },
  );
  assert.equal(await page.locator('#zoomIn').isDisabled(), true);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  assert.equal(await page.locator('#lightboxVideo').evaluate((node) => node.getAttribute('src')), null);

  step('native: duplicate detection through hash_files / dhash_files');
  await addDuplicateImages(page, { folderName: 'dups' });
  await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('shiguang-db');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction('sources', 'readwrite');
      tx.objectStore('sources').put({
        id: 'dups-dir',
        galleryId: 'default',
        kind: 'path',
        name: 'dups',
        path: '/mock/dups',
        enabled: true,
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  });
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('.photo-card.is-loaded', { timeout: 30000 });
  await page.waitForTimeout(400);
  const beforeHidden = await page.locator('.photo-card').count();

  await page.locator('#duplicatesButton').click();
  await page.waitForSelector('#duplicatesDialog[open]');
  await page.locator('#duplicatesScanButton').click();
  await page.waitForFunction(
    () => document.querySelectorAll('#duplicatesList .duplicate-group').length > 0,
    null,
    { timeout: 60000 },
  );
  await page.waitForFunction(() => !document.querySelector('#duplicatesScanButton').disabled, null, {
    timeout: 60000,
  });

  const exactGroup = page
    .locator('.duplicate-group')
    .filter({ has: page.locator('.duplicate-group-head', { hasText: '完全相同' }) })
    .filter({ hasText: 'dup-a.jpg' });
  assert.equal(await exactGroup.count(), 1);
  assert.equal(await exactGroup.locator('.duplicate-row').count(), 2);
  assert.match(await exactGroup.locator('.duplicate-group-head').textContent(), /完全相同 × 2/);
  const similarGroups = page
    .locator('.duplicate-group')
    .filter({ has: page.locator('.duplicate-group-head', { hasText: '视觉相似' }) })
    .filter({ hasText: 'similar.jpg' });
  assert.ok((await similarGroups.count()) > 0);

  const duplicateCommands = await page.evaluate(() => window.__mockCalls.map((call) => call.command));
  assert.ok(duplicateCommands.includes('hash_files'), 'content hashing must run in Rust');
  assert.ok(duplicateCommands.includes('dhash_files'), 'perceptual hashing must run in Rust');

  await exactGroup.locator('.duplicate-row', { hasText: 'dup-b.jpg' }).locator('.duplicate-check').check();
  await page.locator('#duplicatesHideSelectedButton').click();
  await page.waitForTimeout(400);
  assert.equal(await page.locator('.photo-card').count(), beforeHidden - 1);
  await page.locator('#duplicatesRestoreButton').click();
  await page.waitForTimeout(400);
  assert.equal(await page.locator('.photo-card').count(), beforeHidden);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);

  step('native: compare review, keep and trash');
  await page.locator('#duplicatesButton').click();
  await page.waitForSelector('#duplicatesDialog[open]');
  const nativeExact = page
    .locator('.duplicate-group')
    .filter({ has: page.locator('.duplicate-group-head', { hasText: '完全相同' }) })
    .filter({ hasText: 'dup-a.jpg' });
  await nativeExact.locator('.duplicate-group-compare').click();
  await page.waitForSelector('#compareDialog[open]');
  await page.waitForFunction(() => document.querySelectorAll('#compareBody .compare-pane').length === 2);
  assert.match(await page.locator('#compareVerdict').textContent(), /内容完全一致/);

  step('native: compare view zooms, drags and resets every pane together');
  const zoomLevel = page.locator('#compareZoomLevel');
  assert.equal(await zoomLevel.textContent(), '100%');
  for (let index = 0; index < 4; index += 1) await page.locator('#compareZoomIn').click();
  assert.equal(await zoomLevel.textContent(), '300%');
  assert.equal(
    await page.locator('#compareDialog').evaluate((node) => node.style.getPropertyValue('--zoom')),
    '3',
  );
  const mediaBox = await page.locator('.compare-pane .compare-media').first().boundingBox();
  await page.mouse.move(mediaBox.x + mediaBox.width / 2, mediaBox.y + mediaBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(mediaBox.x + mediaBox.width / 2 - 70, mediaBox.y + mediaBox.height / 2 - 40, { steps: 5 });
  await page.mouse.up();
  const comparePan = await page.locator('#compareDialog').evaluate((node) => ({
    x: node.style.getPropertyValue('--pan-x'),
    y: node.style.getPropertyValue('--pan-y'),
  }));
  assert.notEqual(comparePan.x, '0px', 'dragging at 300% should pan the shared compare view');
  assert.notEqual(comparePan.y, '0px', 'the same drag should pan vertically too');
  await page.keyboard.press('0');
  assert.equal(await zoomLevel.textContent(), '100%');
  assert.equal(
    await page.locator('#compareDialog').evaluate((node) => node.style.getPropertyValue('--pan-x')),
    '0px',
  );

  step('native: review keeps the selected copy and advances');
  assert.equal(await page.locator('#compareNav').isVisible(), true);
  assert.equal(await page.locator('.compare-pane.is-keeper').count(), 1);
  const firstPane = page.locator('.compare-pane').first();
  const secondPane = page.locator('.compare-pane').nth(1);
  assert.ok((await page.locator('#compareKeeperHint').textContent())?.includes('1 / 2'));
  await secondPane.locator('.compare-picker').check();
  assert.equal(await page.locator('.compare-pane.is-keeper').count(), 2);
  assert.equal(await secondPane.evaluate((node) => node.classList.contains('is-keeper')), true);
  assert.ok((await page.locator('#compareKeeperHint').textContent())?.includes('2 / 2'));
  await firstPane.locator('.compare-picker').uncheck();
  assert.equal(await page.locator('.compare-pane.is-keeper').count(), 1);
  assert.ok((await page.locator('#compareKeeperHint').textContent())?.includes('1 / 2'));
  assert.match(await page.locator('#compareKeepNext').textContent(), /隐藏其余（1）/);
  await page.locator('#compareKeepNext').click();
  await page.waitForTimeout(500);
  await page.evaluate(() => {
    const compare = document.querySelector('#compareDialog');
    if (compare.open) compare.close();
  });
  await page.waitForTimeout(300);
  const hiddenRow = page
    .locator('.duplicate-group')
    .filter({ has: page.locator('.duplicate-group-head', { hasText: '完全相同' }) })
    .locator('.duplicate-row.is-hidden');
  assert.equal(await hiddenRow.count(), 1, 'keep action hides the other member');
  await page.locator('#duplicatesRestoreButton').click();
  await page.waitForTimeout(300);

  step('native: compare review trashes the rest');
  await nativeExact.locator('.duplicate-group-compare').click();
  await page.waitForSelector('#compareDialog[open]');
  await page.waitForFunction(() => document.querySelectorAll('#compareBody .compare-pane').length === 2);
  const compareTrash = page.locator('#compareTrashRest');
  assert.equal(await compareTrash.isVisible(), true, 'native review can trash the other copies');
  const trashCallsBeforeCompare = await page.evaluate(
    () => window.__mockCalls.filter((call) => call.command === 'trash_files').length,
  );
  const scansBeforeCompare = await page.evaluate(
    () => window.__mockCalls.filter((call) => call.command === 'scan_folder').length,
  );
  await compareTrash.click();
  await page.waitForSelector('#confirmDialog[open]');
  assert.match(await page.locator('#confirmText').textContent(), /移到回收站/);
  await page.locator('#confirmOk').click();
  await page.waitForFunction(
    (before) => window.__mockCalls.filter((call) => call.command === 'trash_files').length > before,
    trashCallsBeforeCompare,
    { timeout: 15000 },
  );
  await page.waitForFunction(
    (before) => window.__mockCalls.filter((call) => call.command === 'scan_folder').length > before,
    scansBeforeCompare,
    { timeout: 15000 },
  );
  await page.waitForTimeout(500);

  const trashCalls = await page.evaluate(() =>
    window.__mockCalls.filter((call) => call.command === 'trash_files').map((call) => call.args.paths[0]),
  );
  assert.equal(trashCalls.length, 1);
  assert.match(trashCalls[0], /mock\/dups\/dup-[ab]\.jpg$/);
  await page.evaluate(() => {
    const compare = document.querySelector('#compareDialog');
    if (compare.open) compare.close();
    const duplicates = document.querySelector('#duplicatesDialog');
    if (duplicates.open) duplicates.close();
  });
  await page.waitForTimeout(300);

  step('native: batch keep-one moves every other copy to the trash');
  await addDuplicateImages(page, { folderName: 'batchdups' });
  await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('shiguang-db');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction('sources', 'readwrite');
      tx.objectStore('sources').put({
        id: 'batchdups-dir',
        galleryId: 'default',
        kind: 'path',
        name: 'batchdups',
        path: '/mock/batchdups',
        enabled: true,
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  });
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('.photo-card.is-loaded', { timeout: 30000 });
  await page.locator('#duplicatesButton').click();
  await page.waitForSelector('#duplicatesDialog[open]');
  await page.locator('#duplicatesScanButton').click();
  await page.waitForFunction(
    () => {
      const button = document.querySelector('#duplicatesScanButton');
      const status = document.querySelector('#duplicatesStatus')?.textContent || '';
      return button && !button.disabled && !status.includes('正在');
    },
    null,
    { timeout: 60000 },
  );
  await page.locator('.duplicates-level-chip', { hasText: '完全相同' }).click();
  await page.waitForFunction(() => {
    const active = document.querySelector('.duplicates-level-chip.active');
    return Boolean(active && (active.textContent || '').startsWith('完全相同'));
  });
  await page.waitForFunction(() => document.querySelectorAll('#duplicatesList .duplicate-group').length > 0);
  const batchTrashButton = page.locator('#duplicatesKeepBestTrashButton');
  assert.equal(await batchTrashButton.isVisible(), true, 'the native build exposes batch trash');
  const trashCallsBefore = await page.evaluate(
    () => window.__mockCalls.filter((call) => call.command === 'trash_files').length,
  );
  const scansBefore = await page.evaluate(
    () => window.__mockCalls.filter((call) => call.command === 'scan_folder').length,
  );
  await batchTrashButton.click();
  await page.waitForSelector('#confirmDialog[open]');
  assert.match(await page.locator('#confirmText').textContent(), /回收站/);
  await page.locator('#confirmOk').click();
  await page.waitForFunction(
    (before) => window.__mockCalls.filter((call) => call.command === 'trash_files').length > before,
    trashCallsBefore,
    { timeout: 15000 },
  );
  await page.waitForFunction(
    (before) => window.__mockCalls.filter((call) => call.command === 'scan_folder').length > before,
    scansBefore,
    { timeout: 15000 },
  );
  await page.waitForTimeout(400);
  assert.match(await page.locator('#toast').textContent(), /回收站/);
  await page.evaluate(() => {
    const duplicates = document.querySelector('#duplicatesDialog');
    if (duplicates.open) duplicates.close();
  });
  await page.waitForTimeout(300);

  step('native: slideshow keeps advancing through images and restores fullscreen on close');
  await page.selectOption('#kindFilter', 'image');
  await page.waitForTimeout(400);
  await page.locator('.photo-card').first().click();
  await page.waitForSelector('#lightbox[open]');
  const slideshowCaption = await page.locator('#lightboxCaption').textContent();
  await page.locator('#slideshowButton').click();
  await page.waitForFunction(
    () => window.__mockCalls.some((call) => call.command === 'window_set_fullscreen' && call.args.value === true),
    null,
    { timeout: 5000 },
  );
  assert.equal(await page.locator('#slideshowButton').evaluate((node) => node.classList.contains('active')), true);
  await page.waitForFunction(
    (previous) => {
      const caption = document.querySelector('#lightboxCaption')?.textContent;
      return Boolean(caption && caption !== previous);
    },
    slideshowCaption,
    { timeout: 15000 },
  );
  const secondSlideshowCaption = await page.locator('#lightboxCaption').textContent();
  await page.waitForFunction(
    (previous) => {
      const caption = document.querySelector('#lightboxCaption')?.textContent;
      return Boolean(caption && caption !== previous);
    },
    secondSlideshowCaption,
    { timeout: 15000 },
  );
  await page.keyboard.press('Escape');
  await page.waitForFunction(
    () => window.__mockCalls.some((call) => call.command === 'window_set_fullscreen' && call.args.value === false),
    null,
    { timeout: 5000 },
  );
  assert.equal(await page.locator('#slideshowButton').evaluate((node) => node.classList.contains('active')), false);
  assert.equal(await page.locator('#lightbox').evaluate((node) => node.open), false);
}
