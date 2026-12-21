// End-to-end smoke test: real Chrome, real FileSystemDirectoryHandle (OPFS),
// real IndexedDB. Covers the flows that pure unit tests cannot reach.

import assert from 'node:assert/strict';

import {
  addCrossGallerySource,
  addDuplicateImages,
  addDuplicatePairs,
  addTestVideo,
  favoriteRecords,
  indexKeys,
  seedGallery,
  seenCount,
  thumbnailCacheInfo,
} from './seed.mjs';

const IMAGE_COUNT = 11; // 10 root images + 1 nested, `notes.txt` ignored

export async function runSmoke(page, { log = console.log } = {}) {
  const step = (name) => log(`▸ ${name}`);

  const expectCards = (count) =>
    page.waitForFunction(
      (expected) => document.querySelectorAll('.photo-card.is-loaded').length >= expected,
      count,
      { timeout: 30000 },
    );

  // ---------------------------------------------------------------- boot --
  step('boot: empty state');
  await page.goto(page.__baseUrl, { waitUntil: 'load' });
  await page.waitForTimeout(400);
  assert.equal(await page.locator('#galleryEmptyText').textContent(), '还没有关联图片目录');
  assert.equal(await page.locator('#imageCount').textContent(), '尚未添加图片');
  assert.equal(await page.locator('#galleryEmpty').isVisible(), true);

  // -------------------------------------------------------------- gallery --
  step('gallery: scan, masonry, thumbnails');
  await seedGallery(page, { perFolder: 10 });
  await page.reload({ waitUntil: 'load' });
  await expectCards(IMAGE_COUNT);
  await page.waitForTimeout(400);

  assert.equal(await page.locator('.photo-card').count(), IMAGE_COUNT);
  assert.match(await page.locator('#imageCount').textContent(), /1 个目录 · 11 张图片/);
  assert.equal(await page.locator('.gallery-column').count(), 5);

  const ratios = await page.locator('.photo-card .image-shell').evaluateAll((nodes) =>
    nodes.map((node) => node.style.aspectRatio).filter(Boolean),
  );
  assert.ok(ratios.length >= 10, 'aspect ratios should come from the thumbnail dimensions');

  step('gallery: sharded index + sharded thumbnail cache');
  assert.deepEqual(await indexKeys(page), ['seed-dir#0000', 'seed-dir#meta'], 'index must be chunked with a meta record');
  const cache = await thumbnailCacheInfo(page);
  assert.ok(cache.count >= IMAGE_COUNT, 'thumbnails should be cached');
  assert.equal(cache.hasBytesField, true, 'cache entries must record their byte size for the budget');
  assert.deepEqual(Object.keys(cache.tiers), ['720'], 'desktop @2x should use the 720px tier');
  const dpr = await page.evaluate(() => window.devicePixelRatio);
  assert.ok(dpr >= 2, `this suite expects a 2x viewport, got ${dpr}`);

  step('gallery: warm start paints from the cached index');
  const warmStart = Date.now();
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('.photo-card', { timeout: 20000 });
  log(`  first card after ${Date.now() - warmStart}ms`);
  assert.ok((await page.locator('.photo-card').count()) >= IMAGE_COUNT);

  // ------------------------------------------------------------- lightbox --
  step('lightbox: open, caption, keyboard navigation');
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
  const caption = await page.locator('#lightboxCaption').textContent();
  assert.match(caption, /travel\/.*\.jpg · \d+ KB/);
  assert.match(await page.locator('#lightboxImage').getAttribute('src'), /^blob:/);

  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(300);
  assert.notEqual(await page.locator('#lightboxCaption').textContent(), caption, 'arrow key should move on');

  step('lightbox: zoom, drag to pan, favorite');
  await page.locator('#zoomIn').click();
  assert.equal(await page.locator('#lightboxImage').evaluate((node) => node.style.getPropertyValue('--zoom')), '1.25');
  const box = await page.locator('#lightboxImage').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 - 60, box.y + box.height / 2 - 40, { steps: 5 });
  await page.mouse.up();
  const pan = await page.locator('#lightboxImage').evaluate((node) => ({
    x: node.style.getPropertyValue('--pan-x'),
    y: node.style.getPropertyValue('--pan-y'),
  }));
  assert.notEqual(pan.x, '0px', 'dragging while zoomed should pan the image');
  assert.equal(await page.locator('#lightbox').evaluate((node) => node.classList.contains('is-zoomed')), true);

  await page.locator('#favoriteImage').click();
  assert.equal(await page.locator('#favoriteImage').evaluate((node) => node.classList.contains('active')), true);
  const favorites = await favoriteRecords(page);
  assert.equal(favorites.length, 1);
  assert.equal(favorites[0].galleryId, 'default', 'favorites are scoped to the active gallery');
  assert.ok(favorites[0].addedAt > 0);

  step('lightbox: fullscreen toggles the document root');
  await page.locator('#fullscreenImage').click();
  // `fullscreenchange` arrives a task after the request resolves.
  await page.waitForFunction(
    () =>
      document.fullscreenElement === document.documentElement &&
      document.querySelector('#fullscreenImage').classList.contains('active'),
    null,
    { timeout: 5000 },
  );
  await page.locator('#fullscreenImage').click();
  await page.waitForFunction(() => !document.fullscreenElement, null, { timeout: 5000 });

  step('lightbox: closing restores focus and releases the original-size URL');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(250);
  assert.equal(await page.locator('#lightbox').evaluate((node) => node.open), false);
  assert.equal(await page.locator('#lightboxImage').getAttribute('src'), null);
  assert.match(await page.evaluate(() => document.activeElement?.className || ''), /photo-card/);

  // --------------------------------------------------------------- locale --
  step('locale: English and back');
  await page.locator('#languageButton').click();
  assert.equal(await page.locator('html').getAttribute('lang'), 'en');
  assert.match(await page.locator('#imageCount').textContent(), /folders · \d+ images/);
  assert.equal(await page.locator('#addButton span[data-i18n]').textContent(), 'Add folder');
  assert.equal(await page.locator('#shuffleButton').getAttribute('aria-label'), 'Shuffle');
  assert.equal(await page.locator('#previousImage').getAttribute('aria-label'), 'Previous');
  assert.equal(await page.locator('#galleryEmptyText').textContent(), 'No images in these folders');
  await page.locator('#languageButton').click();
  assert.equal(await page.locator('html').getAttribute('lang'), 'zh-CN');

  // ------------------------------------------------------------ galleries --
  step('galleries: create, switch, delete (two-step confirm)');
  await page.locator('#galleryMenuButton').click();
  await page.locator('#newGalleryButton').click();
  await page.waitForSelector('#galleryDialog[open]');
  await page.locator('#galleryNameInput').fill('Second');
  await page.locator('#galleryForm button[type=submit]').click();
  await page.waitForTimeout(600);
  assert.equal(await page.locator('#currentGalleryName').textContent(), 'Second');
  assert.equal(await page.locator('#imageCount').textContent(), '尚未添加图片');
  assert.equal(await page.locator('#galleryEmpty').isVisible(), true);

  await page.locator('#galleryMenuButton').click();
  assert.equal(await page.locator('.gallery-option').count(), 2);
  await page.locator('.gallery-option', { hasText: '默认图库' }).click();
  await expectCards(IMAGE_COUNT);
  assert.equal(await page.locator('#currentGalleryName').textContent(), '默认图库');

  await page.locator('#galleryMenuButton').click();
  const removeGallery = page.locator('.gallery-option-row', { hasText: 'Second' }).locator('.gallery-remove');
  await removeGallery.click();
  assert.equal(await removeGallery.textContent(), '确认删除');
  await removeGallery.click();
  await page.waitForTimeout(400);
  await page.locator('#galleryMenuButton').click();
  assert.equal(await page.locator('.gallery-option').count(), 1);
  await page.keyboard.press('Escape');

  // -------------------------------------------------------------- layouts --
  step('layout: masonry re-flows on resize');
  await page.setViewportSize({ width: 900, height: 800 });
  await page.waitForTimeout(500);
  assert.equal(await page.locator('.gallery-column').count(), 3);
  assert.ok((await page.locator('.photo-card').count()) >= IMAGE_COUNT, 'resize keeps rendered cards');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(500);
  assert.equal(await page.locator('.gallery-column').count(), 5);

  // --------------------------------------------------------- interactions --
  step('filters: favorites only');
  await page.locator('#favoriteFilter').click();
  await page.waitForTimeout(500);
  assert.equal(await page.locator('.photo-card').count(), 1);
  await page.locator('#favoriteFilter').click();
  await page.waitForTimeout(500);
  assert.equal(await page.locator('.photo-card').count(), IMAGE_COUNT);

  step('index: refresh rescans, rewrites the shards and keeps them usable');
  await page.locator('#refreshButton').click();
  await page.waitForTimeout(1500);
  assert.equal(await page.locator('.photo-card').count(), IMAGE_COUNT);
  assert.match(await page.locator('#toast').textContent(), /刷新/);
  assert.deepEqual(
    await indexKeys(page),
    ['seed-dir#0000', 'seed-dir#meta'],
    'a rescan must not delete its own chunks (live-cursor regression)',
  );

  step('index: the rewritten shards are used on the next start');
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('.photo-card.is-loaded', { timeout: 20000 });
  assert.equal(await page.locator('.photo-card').count(), IMAGE_COUNT);
  assert.equal(await page.locator('#imageCount').textContent(), '1 个目录 · 11 张图片');

  step('folders: disable, enable');
  await page.locator('#manageButton').click();
  await page.waitForSelector('#directoryDialog[open]');
  await page.locator('.toggle-button').click();
  await page.waitForTimeout(600);
  assert.equal(await page.locator('#galleryEmpty').isVisible(), true, 'disabling the only folder empties the gallery');
  await page.locator('.toggle-button').click();
  await expectCards(IMAGE_COUNT);

  step('folders: remove prunes favorites, index and thumbnails');
  await page.locator('.remove-button').click();
  await page.waitForTimeout(600);
  assert.equal(await page.locator('#galleryEmpty').isVisible(), true);
  assert.equal(await page.locator('#imageCount').textContent(), '尚未添加图片');
  assert.equal((await favoriteRecords(page)).length, 0, 'removing a folder prunes its favorites');
  assert.deepEqual(await indexKeys(page), []);
  assert.equal((await thumbnailCacheInfo(page)).count, 0);

  // --------------------------------------------------------------- videos --
  step('video: detected as media, placeholder/poster card and duration badge');
  await seedGallery(page, { perFolder: 10 });
  await addTestVideo(page, { folderName: 'travel' });
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('.photo-card.is-video.is-loaded', { timeout: 30000 });
  await page.waitForTimeout(600);

  assert.equal(await page.locator('.photo-card.is-video').count(), 1);
  assert.equal(await page.locator('.photo-card').count(), 12);
  assert.match(await page.locator('#imageCount').textContent(), /11 张图片 · 1 个视频/);
  assert.equal(await page.locator('.photo-card.is-video .video-play').isVisible(), true);
  await page.waitForFunction(
    () => /\d+:\d{2}/.test(document.querySelector('.photo-card.is-video .video-duration')?.textContent || ''),
    null,
    { timeout: 15000 },
  );
  // The browser build draws a poster frame from the File with canvas.
  await page.waitForFunction(() => {
    const card = document.querySelector('.photo-card.is-video');
    return card && !card.classList.contains('is-placeholder') && card.classList.contains('is-loaded');
  }, null, { timeout: 15000 });

  step('video: lightbox plays it and releases the decoder on close');
  await page.locator('.photo-card.is-video').click();
  await page.waitForSelector('#lightbox[open]');
  await page.waitForFunction(
    () => {
      const video = document.querySelector('#lightboxVideo');
      return video && !video.hidden && video.readyState >= 1 && video.duration > 0;
    },
    null,
    { timeout: 10000 },
  );
  assert.equal(await page.locator('#lightboxImage').evaluate((node) => node.hidden), true, 'the image element hides for videos');
  assert.equal(await page.locator('#zoomIn').isDisabled(), true, 'zoom does not apply to videos');
  assert.match(await page.locator('#lightboxVideo').getAttribute('src'), /^blob:/);

  await page.locator('#lightboxVideo').evaluate((node) => {
    node.pause();
    node.currentTime = 0;
  });
  await page.keyboard.press(' ');
  await page.waitForTimeout(200);
  const played = await page.locator('#lightboxVideo').evaluate((node) => ({ paused: node.paused, time: node.currentTime }));
  assert.equal(played.paused, false, 'space starts playback');
  assert.ok(played.time > 0, 'playback advances');
  await page.keyboard.press(' ');
  await page.waitForTimeout(150);
  assert.equal(await page.locator('#lightboxVideo').evaluate((node) => node.paused), true, 'space pauses playback');

  await page.keyboard.press('Escape');
  await page.waitForTimeout(250);
  const released = await page.locator('#lightboxVideo').evaluate((node) => ({ src: node.getAttribute('src'), hidden: node.hidden }));
  assert.equal(released.src, null, 'closing drops the video source');
  assert.equal(released.hidden, true);
  assert.equal(await page.locator('#lightboxImage').evaluate((node) => node.hidden), false);

  // ------------------------------------------------------------ duplicates --
  step('duplicates: exact copies and a re-encoded copy are grouped');
  await addDuplicateImages(page, { folderName: 'travel' });
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('.photo-card.is-loaded', { timeout: 30000 });
  // The browser build has no folder watcher, so new files need a refresh.
  await page.locator('#refreshButton').click();
  await page.waitForFunction(
    () => /14 张图片/.test(document.querySelector('#imageCount').textContent || ''),
    null,
    { timeout: 30000 },
  );
  await page.waitForTimeout(400);
  const cardsBeforeHiding = await page.locator('.photo-card').count();

  await page.locator('#duplicatesButton').click();
  await page.waitForSelector('#duplicatesDialog[open]');
  await page.locator('#duplicatesScanButton').click();
  await page.waitForFunction(
    () => document.querySelectorAll('#duplicatesList .duplicate-group').length > 0,
    null,
    { timeout: 60000 },
  );
  await page.waitForFunction(
    () => !document.querySelector('#duplicatesScanButton').disabled,
    null,
    { timeout: 60000 },
  );

  const exactGroup = page
    .locator('.duplicate-group')
    .filter({ has: page.locator('.duplicate-group-head', { hasText: '完全相同' }) })
    .filter({ hasText: 'dup-a.jpg' });
  assert.equal(await exactGroup.count(), 1, 'the identical pair shares one exact group');
  assert.equal(await exactGroup.locator('.duplicate-row').count(), 2);
  assert.match(await exactGroup.locator('.duplicate-group-head').textContent(), /完全相同 × 2/);
  assert.match(await exactGroup.locator('.duplicate-group-head').textContent(), /可省/);

  const similarGroup = page
    .locator('.duplicate-group')
    .filter({ has: page.locator('.duplicate-group-head', { hasText: '视觉相似' }) })
    .filter({ hasText: 'similar.jpg' });
  assert.ok((await similarGroup.count()) > 0, 'the re-encoded copy shows up as similar');

  step('duplicates: hiding removes the card from the gallery and can be restored');
  await exactGroup.locator('.duplicate-row', { hasText: 'dup-b.jpg' }).locator('.duplicate-check').check();
  await page.locator('#duplicatesHideSelectedButton').click();
  await page.waitForTimeout(400);
  assert.equal(await page.locator('.photo-card').count(), cardsBeforeHiding - 1);
  assert.match(await page.locator('#duplicatesRestoreButton').textContent(), /恢复隐藏（1）/);

  await page.locator('#duplicatesRestoreButton').click();
  await page.waitForTimeout(500);
  assert.equal(await page.locator('.photo-card').count(), cardsBeforeHiding);
  assert.equal(await page.locator('#duplicatesRestoreButton').isVisible(), false);

  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  assert.equal(await page.locator('#duplicatesDialog').evaluate((node) => node.open), false);

  // ----------------------------------------------------------- gallery view --
  step('view: search, kind filter and name sort');
  await page.fill('#searchInput', 'dup-');
  await page.waitForTimeout(400);
  const searched = await page.locator('.photo-card .photo-meta').allTextContents();
  assert.deepEqual([...searched].sort(), ['dup-a.jpg', 'dup-b.jpg']);

  await page.fill('#searchInput', '');
  await page.waitForTimeout(400);
  await page.selectOption('#kindFilter', 'video');
  await page.waitForTimeout(400);
  assert.equal(await page.locator('.photo-card').count(), 1);
  assert.equal(await page.locator('.photo-card.is-video').count(), 1);
  await page.selectOption('#kindFilter', 'all');
  await page.waitForTimeout(300);

  await page.selectOption('#sortSelect', 'name');
  await page.waitForTimeout(400);
  // Cards live in columns, so compare by insertion index rather than DOM order.
  const sortedNames = await page.evaluate(() =>
    [...document.querySelectorAll('.photo-card')]
      .sort((left, right) => Number(left.dataset.index) - Number(right.dataset.index))
      .map((card) => card.querySelector('.photo-meta').textContent),
  );
  assert.deepEqual(sortedNames, [...sortedNames].sort((a, b) => a.localeCompare(b, 'en')), 'name sort');
  await page.selectOption('#sortSelect', 'random');
  await page.waitForTimeout(300);

  const folderOptions = await page.locator('#directoryFilter option').allTextContents();
  assert.ok(folderOptions.length >= 2, 'the folder filter lists "all" plus the gallery folders');

  step('view: unseen tracking, filter and reset');
  await page.waitForTimeout(600); // let any pending seen flush finish
  const seenBeforeReset = await seenCount(page);
  assert.ok(seenBeforeReset >= 1, 'opening the lightbox records the image as seen');

  await page.locator('#resetSeenButton').click();
  await page.waitForTimeout(500);
  assert.equal(await seenCount(page), 0, 'reset clears the stored seen history');
  assert.equal(await page.locator('#resetSeenButton').isVisible(), false);

  await page.locator('#unseenFilter').click();
  await page.waitForTimeout(500);
  const unseenTotal = await page.locator('.photo-card').count();
  assert.ok(unseenTotal > 0, 'after a reset every item is unseen');

  await page.locator('.photo-card').first().click();
  await page.waitForSelector('#lightbox[open]');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(700);
  assert.equal(await seenCount(page), 1, 'opening an item marks it seen');
  assert.equal(await page.locator('#resetSeenButton').isVisible(), true);

  await page.locator('#unseenFilter').click();
  await page.waitForTimeout(300);
  await page.locator('#unseenFilter').click();
  await page.waitForTimeout(500);
  assert.equal(await page.locator('.photo-card').count(), unseenTotal - 1, 'the seen item drops out of the unseen view');
  await page.locator('#unseenFilter').click();
  await page.waitForTimeout(400);

  step('shortcuts: ? opens help, / focuses the search box');
  // Shortcuts are ignored while a select/input has focus.
  await page.locator('.gallery-heading h1').click();
  await page.keyboard.press('?');
  await page.waitForSelector('#shortcutsDialog[open]');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  assert.equal(await page.locator('#shortcutsDialog').evaluate((node) => node.open), false);
  await page.keyboard.press('/');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'searchInput');
  await page.keyboard.press('Escape');
  await page.locator('#searchInput').blur();

  step('slideshow: advances the lightbox and stops on close');
  await page.locator('.photo-card').first().click();
  await page.waitForSelector('#lightbox[open]');
  const captionBefore = await page.locator('#lightboxCaption').textContent();
  await page.locator('#slideshowButton').click();
  await page.waitForFunction(
    (before) => document.querySelector('#lightboxCaption').textContent !== before,
    captionBefore,
    { timeout: 8000 },
  );
  assert.equal(await page.locator('#slideshowButton').evaluate((node) => node.classList.contains('active')), true);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  assert.equal(await page.locator('#slideshowButton').evaluate((node) => node.classList.contains('active')), false);

  // ------------------------------------------- duplicates: active gallery --
  step('duplicates: the same physical folder linked twice is not reported as a duplicate');
  await addCrossGallerySource(page, { galleryId: 'other-gallery', name: 'Other' });
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('.photo-card.is-loaded', { timeout: 30000 });
  await page.locator('#duplicatesButton').click();
  await page.waitForSelector('#duplicatesDialog[open]');
  await page.locator('#duplicatesScanButton').click();
  await page.waitForFunction(() => !document.querySelector('#duplicatesScanButton').disabled, null, {
    timeout: 60000,
  });
  await page.waitForTimeout(300);

  const sameFolderGroup = page
    .locator('.duplicate-group')
    .filter({ has: page.locator('.duplicate-group-head', { hasText: '完全相同' }) })
    .filter({ hasText: 'dup-a.jpg' });
  assert.equal(await sameFolderGroup.count(), 1);
  assert.equal(
    await sameFolderGroup.locator('.duplicate-row').count(),
    2,
    'only the active gallery contributes rows to the duplicate scan',
  );
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);

  step('duplicates: copies in another gallery are not mixed into the scan');
  await addDuplicateImages(page, { folderName: 'other-copy' });
  await addCrossGallerySource(page, { galleryId: 'other-gallery', name: 'Other', folderName: 'other-copy' });
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('.photo-card.is-loaded', { timeout: 30000 });
  await page.locator('#duplicatesButton').click();
  await page.waitForSelector('#duplicatesDialog[open]');
  await page.locator('#duplicatesScanButton').click();
  await page.waitForFunction(() => !document.querySelector('#duplicatesScanButton').disabled, null, {
    timeout: 60000,
  });
  await page.waitForTimeout(300);

  const crossGroup = page
    .locator('.duplicate-group')
    .filter({ has: page.locator('.duplicate-group-head', { hasText: '完全相同' }) })
    .filter({ hasText: 'dup-a.jpg' });
  assert.equal(await crossGroup.count(), 1);
  assert.equal(
    await crossGroup.locator('.duplicate-row').count(),
    2,
    'a duplicated folder linked to another gallery must not add rows to the active gallery scan',
  );

  await crossGroup.locator('.duplicate-group-compare').click();
  await page.waitForSelector('#compareDialog[open]');
  await page.waitForFunction(() => document.querySelectorAll('#compareBody .compare-pane').length === 2);
  assert.match(await page.locator('#compareVerdict').textContent(), /内容完全一致/);
  assert.equal(await page.locator('#compareTrashRest').isVisible(), true, 'handle-backed folders can delete copies');
  assert.match(await page.locator('#compareTrashRest').textContent(), /删除其余（1）并下一组/);
  assert.equal(await page.locator('#compareNav').isVisible(), true);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);

  step('duplicates: selecting two rows enables the compare button');
  const crossRows = crossGroup.locator('.duplicate-row');
  await crossRows.nth(0).locator('.duplicate-check').check();
  await crossRows.nth(1).locator('.duplicate-check').check();
  await page.waitForTimeout(150);
  assert.equal(await page.locator('#duplicatesCompareButton').isVisible(), true);
  assert.match(await page.locator('#duplicatesCompareButton').textContent(), /对比所选（2）/);
  await page.locator('#duplicatesCompareButton').click();
  await page.waitForSelector('#compareDialog[open]');
  await page.waitForFunction(() => document.querySelectorAll('#compareBody .compare-pane').length === 2);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  await page.keyboard.press('Escape');

  step('duplicates: review keeps the chosen copy and advances');
  await page.locator('#duplicatesButton').click();
  await page.waitForSelector('#duplicatesDialog[open]');
  const keepGroup = page
    .locator('.duplicate-group')
    .filter({ has: page.locator('.duplicate-group-head', { hasText: '完全相同' }) })
    .filter({ hasText: 'dup-a.jpg' });
  const keepRowsBefore = await keepGroup.locator('.duplicate-row').count();
  await keepGroup.locator('.duplicate-group-compare').click();
  await page.waitForSelector('#compareDialog[open]');
  await page.waitForFunction(() => document.querySelectorAll('#compareBody .compare-pane').length >= 2);
  assert.equal(await page.locator('#compareNav').isVisible(), true);
  assert.equal(await page.locator('.compare-pane.is-keeper').count(), 1);
  await page.locator('#compareKeepNext').click();
  await page.waitForTimeout(400);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  assert.equal(
    await keepGroup.locator('.duplicate-row.is-hidden').count(),
    keepRowsBefore - 1,
    'review keep should hide every other member of the group',
  );
  assert.equal(await page.locator('#duplicatesRestoreButton').isVisible(), true);
  await page.locator('#duplicatesRestoreButton').click();
  await page.waitForTimeout(300);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);

  step('compare: expanded review uses the full window and an overlay wipe');
  await page.locator('#duplicatesButton').click();
  await page.waitForSelector('#duplicatesDialog[open]');
  const overlayGroup = page
    .locator('.duplicate-group')
    .filter({ has: page.locator('.duplicate-group-head', { hasText: '完全相同' }) })
    .filter({ hasText: 'dup-a.jpg' });
  await overlayGroup.locator('.duplicate-group-compare').click();
  await page.waitForSelector('#compareDialog[open]');
  await page.waitForFunction(() => document.querySelectorAll('#compareBody .compare-pane').length === 2);
  await page.locator('#compareExpand').click();
  await page.waitForSelector('#compareBody.is-overlay .compare-overlay-stage');
  assert.equal(await page.locator('#compareOverlay').getAttribute('aria-pressed'), 'true');
  const stageBox = await page.locator('.compare-overlay-stage').boundingBox();
  const viewport = page.viewportSize();
  assert.ok(stageBox.width > viewport.width * 0.86, 'overlay stage spans the expanded window');
  assert.ok(stageBox.height > viewport.height * 0.55, 'overlay stage uses the expanded height');
  const divider = page.locator('.compare-overlay-divider');
  const dividerBox = await divider.boundingBox();
  await page.mouse.move(dividerBox.x + dividerBox.width / 2, dividerBox.y + dividerBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(dividerBox.x + 160, dividerBox.y + dividerBox.height / 2, { steps: 5 });
  await page.mouse.up();
  const splitAfterDrag = await page
    .locator('.compare-overlay-stage')
    .evaluate((node) => node.style.getPropertyValue('--split'));
  assert.notEqual(splitAfterDrag, '50%', 'dragging the divider moves the wipe split');
  assert.ok(
    await page.locator('.compare-overlay-tag').first().isVisible(),
    'the overlay labels both sides so the differing copies stay identifiable',
  );
  await page.locator('#compareOverlay').click();
  await page.waitForFunction(() => document.querySelectorAll('#compareBody .compare-pane').length === 2);
  assert.equal(
    await page.locator('#compareBody').evaluate((node) => node.classList.contains('is-overlay')),
    false,
  );
  const expandedMedia = await page.locator('.compare-pane .compare-media').first().boundingBox();
  assert.ok(expandedMedia.height > viewport.height * 0.42, 'side-by-side media fills the expanded height');
  await page.locator('#compareExpand').click();
  await page.waitForFunction(() => document.querySelectorAll('#compareBody .compare-pane').length === 2);
  assert.equal(await page.locator('#compareExpand').getAttribute('aria-pressed'), 'false');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);

  // ---------------------------------------------------------------- memory --
  step('memory: off-screen cards release decoded thumbnails and reload on scroll back');
  await seedGallery(page, { perFolder: 60, folderName: 'stress', id: 'stress-dir' });
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('.photo-card.is-loaded', { timeout: 30000 });
  let rendered = 0;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await page.waitForTimeout(120);
    const count = await page.locator('.photo-card').count();
    const loadingHidden = await page.locator('#loading').evaluate((node) => node.hidden);
    if (count === rendered && loadingHidden) break;
    rendered = count;
  }
  assert.ok(rendered >= 60, `expected the stress folder cards to render, got ${rendered}`);
  await page.waitForTimeout(400);
  const releasedCards = await page.evaluate(
    () =>
      [...document.querySelectorAll('.photo-card')].filter(
        (card) => card.dataset.previewState === 'released' && !card.querySelector('img')?.getAttribute('src'),
      ).length,
  );
  assert.ok(releasedCards > 0, 'cards far above the viewport must release their decoded thumbnail');

  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForFunction(
    () => {
      const cards = [...document.querySelectorAll('.photo-card')];
      return (
        cards.length > 5 &&
        cards.slice(0, 5).every((card) => {
          const image = card.querySelector('img');
          return card.dataset.previewState === 'loaded' && card.classList.contains('is-loaded') && Boolean(image?.getAttribute('src'));
        })
      );
    },
    null,
    { timeout: 20000 },
  );

  // ------------------------------------------------------- duplicate list --
  step('duplicates: large result sets render in chunks and lazy-load thumbnails');
  await addDuplicateImages(page, { folderName: 'dupchunk' });
  await addDuplicatePairs(page, { pairs: 40 });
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
  await page.waitForFunction(() => document.querySelectorAll('#duplicatesList .duplicate-group').length > 0);
  assert.equal(
    await page.locator('#duplicatesCompareButton').isVisible(),
    false,
    'the compare button must stay hidden until two rows are selected',
  );
  assert.equal(
    await page.locator('#duplicatesList .duplicate-group').count(),
    30,
    'a large result set starts with one render chunk',
  );
  assert.equal(await page.locator('#duplicatesList .duplicates-more').isVisible(), true);
  await page.waitForFunction(
    () => {
      const list = document.querySelector('#duplicatesList');
      const box = list.getBoundingClientRect();
      const visible = [...list.querySelectorAll('.duplicate-row')].filter((row) => {
        const rect = row.getBoundingClientRect();
        return rect.bottom > box.top && rect.top < box.bottom;
      });
      return visible.length > 0 && visible.every((row) => row.querySelector('img')?.naturalWidth > 0);
    },
    null,
    { timeout: 15000 },
  );
  const lazyState = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('#duplicatesList .duplicate-row')];
    return {
      broken: rows.filter((row) => {
        const image = row.querySelector('img');
        return image?.getAttribute('src') && image.naturalWidth === 0;
      }).length,
      unloaded: rows.filter((row) => !row.querySelector('img')?.getAttribute('src')).length,
    };
  });
  assert.equal(lazyState.broken, 0, 'visible duplicate thumbnails must not be broken');
  assert.ok(lazyState.unloaded > 20, 'rows far below the scroll port must stay unloaded');

  const levelChips = await page.locator('.duplicates-level-chip').allTextContents();
  assert.equal(levelChips.length, 5, 'duplicate results are grouped into similarity levels');
  assert.match(levelChips[0], /^全部 \d+$/);
  assert.match(levelChips[1], /^完全相同 \d+$/);
  assert.equal(
    await page.locator('#duplicatesKeepBestTrashButton').isVisible(),
    true,
    'handle-backed folders expose batch delete',
  );
  assert.match(await page.locator('#duplicatesKeepBestTrashButton').textContent(), /每组保留一张并删除其余/);
  const similarLevelLabel = await page.evaluate(() => {
    const chip = [...document.querySelectorAll('.duplicates-level-chip')].find((button) => {
      const text = button.textContent || '';
      return !text.startsWith('全部') && !text.startsWith('完全相同') && !button.disabled;
    });
    if (!chip) return null;
    chip.click();
    return (chip.textContent || '').split(' ')[0];
  });
  assert.ok(similarLevelLabel, 'expected at least one non-empty visual similarity level');
  await page.waitForFunction(
    (label) => {
      const groups = [...document.querySelectorAll('#duplicatesList .duplicate-group')];
      return (
        groups.length > 0 &&
        groups.every((group) => {
          const heading = group.querySelector('.duplicate-group-head')?.textContent || '';
          return heading.includes('视觉相似') && heading.includes(label);
        })
      );
    },
    similarLevelLabel,
    { timeout: 15000 },
  );
  await page.locator('.duplicates-level-chip', { hasText: '全部' }).click();
  await page.waitForFunction(() => {
    const active = document.querySelector('.duplicates-level-chip.active');
    return Boolean(active && (active.textContent || '').startsWith('全部'));
  });
  await page.waitForFunction(() => document.querySelectorAll('#duplicatesList .duplicate-group').length > 0);

  await page.evaluate(() => {
    const list = document.querySelector('#duplicatesList');
    list.scrollTop = list.scrollHeight;
  });
  await page.waitForFunction(() => document.querySelectorAll('#duplicatesList .duplicate-group').length > 30, null, {
    timeout: 15000,
  });
  await page.waitForFunction(
    () => {
      const list = document.querySelector('#duplicatesList');
      const box = list.getBoundingClientRect();
      const visible = [...list.querySelectorAll('.duplicate-row')].filter((row) => {
        const rect = row.getBoundingClientRect();
        return rect.bottom > box.top && rect.top < box.bottom;
      });
      return (
        visible.length > 0 &&
        visible.every((row) => {
          const image = row.querySelector('img');
          return Boolean(image?.getAttribute('src')) && image.naturalWidth > 0;
        })
      );
    },
    null,
    { timeout: 15000 },
  );
  const afterScroll = await page.evaluate(() => {
    const list = document.querySelector('#duplicatesList');
    const box = list.getBoundingClientRect();
    const rows = [...list.querySelectorAll('.duplicate-row')];
    return rows.filter((row) => {
      const rect = row.getBoundingClientRect();
      return rect.bottom < box.top - 320 && !row.querySelector('img')?.getAttribute('src');
    }).length;
  });
  assert.ok(afterScroll > 0, 'duplicate thumbnails scrolled far away must be released');

  const firstGroup = page.locator('#duplicatesList .duplicate-group').first();
  const firstGroupRows = await firstGroup.locator('.duplicate-row').count();
  await firstGroup.locator('.duplicate-group-check').check();
  assert.equal(await firstGroup.locator('.duplicate-check:checked').count(), firstGroupRows);
  assert.equal(await page.locator('#duplicatesCompareButton').isVisible(), true);
  assert.match(
    await page.locator('#duplicatesCompareButton').textContent(),
    new RegExp(`对比所选（${firstGroupRows}）`),
  );
  await firstGroup.locator('.duplicate-group-check').uncheck();
  assert.equal(await page.locator('#duplicatesCompareButton').isVisible(), false);

  await page.locator('#duplicatesSelectAllButton').click();
  assert.match(await page.locator('#duplicatesCompareButton').textContent(), /对比所选（[1-9]\d*）/);
  assert.equal(await page.locator('#duplicatesSelectAllButton').textContent(), '取消全选');
  await page.locator('#duplicatesSelectAllButton').click();
  assert.equal(await page.locator('#duplicatesCompareButton').isVisible(), false);
  assert.equal(await page.locator('#duplicatesSelectAllButton').textContent(), '全选当前');

  await page.locator('.duplicates-level-chip', { hasText: '完全相同' }).click();
  await page.waitForFunction(() => {
    const active = document.querySelector('.duplicates-level-chip.active');
    return Boolean(active && (active.textContent || '').startsWith('完全相同'));
  });
  await page.waitForFunction(() => document.querySelectorAll('#duplicatesList .duplicate-group').length > 0);
  const hiddenBefore = await page.locator('#duplicatesList .duplicate-row.is-hidden').count();
  await page.locator('#duplicatesKeepBestButton').click();
  await page.waitForSelector('#confirmDialog[open]');
  assert.match(await page.locator('#confirmText').textContent(), /每组保留一张/);
  await page.locator('#confirmOk').click();
  await page.waitForFunction(
    () => /每组保留一张/.test(document.querySelector('#toast')?.textContent || ''),
    null,
    { timeout: 10000 },
  );
  const hiddenAfter = await page.locator('#duplicatesList .duplicate-row.is-hidden').count();
  assert.ok(hiddenAfter > hiddenBefore, 'batch keep should hide the other copies');
  assert.equal(await page.locator('#duplicatesRestoreButton').isVisible(), true);

  const deleteRow = page.locator('#duplicatesList .duplicate-row:not(.is-hidden)').first();
  await deleteRow.locator('.duplicate-check').check();
  const deleteSelectedButton = page.locator('#duplicatesTrashButton');
  assert.equal(await deleteSelectedButton.isVisible(), true);
  assert.match(await deleteSelectedButton.textContent(), /删除所选（1）/);
  await deleteSelectedButton.click();
  await page.waitForSelector('#confirmDialog[open]');
  assert.match(await page.locator('#confirmText').textContent(), /永久删除/);
  await page.locator('#confirmOk').click();
  await page.waitForFunction(
    () => /永久删除/.test(document.querySelector('#toast')?.textContent || ''),
    null,
    { timeout: 15000 },
  );
  await page.waitForTimeout(400);
}
