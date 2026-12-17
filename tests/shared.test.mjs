import assert from 'node:assert/strict';
import test from 'node:test';

import { readFileSync } from 'node:fs';

import { devVersion } from '../scripts/dev-version.mjs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  IMAGE_EXTENSIONS,
  VIDEO_EXTENSIONS,
  filterImages,
  cacheKeyFor,
  clamp,
  columnCountFor,
  dhashFromGrid,
  formatBytes,
  formatDuration,
  groupExactDuplicates,
  groupSimilarImages,
  hammingDistanceHex,
  isFlatGrid,
  isImageName,
  isMediaName,
  mediaKindFor,
  planThumbnailEvictions,
  sameImageSet,
  shortestColumn,
  shuffle,
  sizeCollisions,
  sortImages,
  thumbKeyFor,
  thumbnailWidthFor,
} from '../shared.js';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

test('mediaKindFor classifies images, videos and everything else', () => {
  assert.equal(mediaKindFor('a.JPG'), 'image');
  assert.equal(mediaKindFor('anim.svg'), 'image');
  assert.equal(mediaKindFor('clip.mp4'), 'video');
  assert.equal(mediaKindFor('CLIP.MOV'), 'video');
  assert.equal(mediaKindFor('a.webm'), 'video');
  assert.equal(mediaKindFor('notes.txt'), null);
  assert.equal(mediaKindFor('a.webp'), 'image');
  assert.equal(isMediaName('clip.mkv'), true);
  assert.equal(isImageName('clip.mkv'), false);
});

test('the Rust extension lists stay in sync with shared.js', () => {
  const rust = readFileSync(join(projectRoot, 'src-tauri/src/library.rs'), 'utf8');
  const parse = (name) => {
    const match = new RegExp(`const ${name}: &\\[&str\\] = &\\[([^\\]]*)\\]`).exec(rust);
    assert.ok(match, `${name} not found in library.rs`);
    return (match[1].match(/"([^"]+)"/g) || []).map((value) => value.slice(1, -1)).sort();
  };
  assert.deepEqual(parse('IMAGE_EXTENSIONS'), [...IMAGE_EXTENSIONS].sort());
  assert.deepEqual(parse('VIDEO_EXTENSIONS'), [...VIDEO_EXTENSIONS].sort());
});

test('formatDuration renders m:ss and h:mm:ss', () => {
  assert.equal(formatDuration(0), '');
  assert.equal(formatDuration(Number.NaN), '');
  assert.equal(formatDuration(-5), '');
  assert.equal(formatDuration(0.4), '0:01');
  assert.equal(formatDuration(59.4), '0:59');
  assert.equal(formatDuration(90), '1:30');
  assert.equal(formatDuration(3600), '1:00:00');
  assert.equal(formatDuration(3725), '1:02:05');
});

test('isImageName handles supported extensions case-insensitively', () => {
  assert.equal(isImageName('a.JPG'), true);
  assert.equal(isImageName('holiday.raw'), false);
  assert.equal(isImageName('no-extension'), false);
  assert.equal(isImageName('.gitignore'), false);
  assert.equal(isImageName('archive.tar.gz'), false);
  assert.equal(isImageName('anim.svg'), true);
});

test('shuffle keeps every item and never mutates the source', () => {
  const source = [1, 2, 3, 4, 5];
  const result = shuffle(source);
  assert.deepEqual(source, [1, 2, 3, 4, 5]);
  assert.deepEqual([...result].sort(), [1, 2, 3, 4, 5]);
  assert.deepEqual(shuffle([]), []);
});

test('shuffle is deterministic with an injected random source', () => {
  assert.deepEqual(shuffle([1, 2, 3], () => 0), [2, 3, 1]);
});

test('columnCountFor matches the responsive breakpoints', () => {
  assert.equal(columnCountFor(320), 2);
  assert.equal(columnCountFor(680), 2);
  assert.equal(columnCountFor(681), 3);
  assert.equal(columnCountFor(980), 3);
  assert.equal(columnCountFor(1300), 4);
  assert.equal(columnCountFor(1301), 5);
});

test('shortestColumn picks the least filled column', () => {
  const columns = [{ dataset: { height: '100' } }, { dataset: { height: '40' } }, { dataset: { height: '400' } }];
  assert.equal(shortestColumn(columns), columns[1]);
});

test('cacheKeyFor is stable and changes with size or mtime', () => {
  const base = { directoryId: 'dir', relativePath: 'a/b.jpg', size: 10, lastModified: 20 };
  assert.equal(cacheKeyFor(base), 'dir:a/b.jpg:10:20');
  assert.notEqual(cacheKeyFor(base), cacheKeyFor({ ...base, size: 11 }));
  assert.notEqual(cacheKeyFor(base), cacheKeyFor({ ...base, lastModified: 21 }));
});

test('sameImageSet compares by key regardless of order', () => {
  const left = [{ key: 'a' }, { key: 'b' }];
  assert.equal(sameImageSet(left, [{ key: 'b' }, { key: 'a' }]), true);
  assert.equal(sameImageSet(left, [{ key: 'a' }]), false);
  assert.equal(sameImageSet(left, [{ key: 'a' }, { key: 'c' }]), false);
});

test('clamp keeps zoom and pan values inside their range', () => {
  assert.equal(clamp(5, 0.5, 4), 4);
  assert.equal(clamp(0, 0.5, 4), 0.5);
  assert.equal(clamp(2, 0.5, 4), 2);
});

test('thumbnailWidthFor picks the smallest tier that covers cssWidth * dpr', () => {
  // 5 columns on a 1440px screen: ~250 CSS px per card.
  assert.equal(thumbnailWidthFor(250, 1), 320);
  assert.equal(thumbnailWidthFor(250, 2), 720);
  assert.equal(thumbnailWidthFor(250, 1.5), 480);
  // 2 columns on a narrow phone screen.
  assert.equal(thumbnailWidthFor(180, 3), 720);
  // Never returns more than the largest tier.
  assert.equal(thumbnailWidthFor(1600, 2), 720);
  // Degenerate inputs still produce a tier.
  assert.equal(thumbnailWidthFor(0, 0), 320);
  assert.equal(thumbnailWidthFor(Number.NaN, 1), 320);
});

test('thumbKeyFor keeps tiers apart but shares the file identity', () => {
  const cacheKey = cacheKeyFor({ directoryId: 'dir', relativePath: 'a.jpg', size: 1, lastModified: 2 });
  assert.equal(thumbKeyFor(cacheKey, 320), 'dir:a.jpg:1:2@320');
  assert.notEqual(thumbKeyFor(cacheKey, 320), thumbKeyFor(cacheKey, 720));
});

test('planThumbnailEvictions keeps the cache inside the byte budget', () => {
  const records = [
    { key: 'a', bytes: 60 },
    { key: 'b', bytes: 60 },
    { key: 'c', bytes: 60 },
  ];
  const plan = planThumbnailEvictions(records, { bytesLimit: 150, countLimit: 100 });
  assert.deepEqual(plan.doomed, ['a']);
  assert.equal(plan.bytes, 120);
  assert.equal(plan.count, 2);
});

test('planThumbnailEvictions keeps the cache inside the record budget', () => {
  const records = [{ key: 'a', bytes: 1 }, { key: 'b', bytes: 1 }, { key: 'c', bytes: 1 }];
  const plan = planThumbnailEvictions(records, { bytesLimit: 1e9, countLimit: 1 });
  assert.deepEqual(plan.doomed, ['a', 'b']);
  assert.equal(plan.count, 1);
  assert.equal(plan.bytes, 1);
});

test('planThumbnailEvictions evicts until both budgets fit', () => {
  const records = [
    { key: 'a', bytes: 10 },
    { key: 'b', bytes: 10 },
    { key: 'c', bytes: 10 },
    { key: 'd', bytes: 10 },
  ];
  const plan = planThumbnailEvictions(records, { bytesLimit: 25, countLimit: 2 });
  assert.deepEqual(plan.doomed, ['a', 'b']);
  assert.equal(plan.bytes, 20);
  assert.equal(plan.count, 2);
});

test('planThumbnailEvictions is a no-op when the cache fits', () => {
  const records = [{ key: 'a', bytes: 10 }];
  assert.deepEqual(planThumbnailEvictions(records, { bytesLimit: 10, countLimit: 1 }), { doomed: [], bytes: 10, count: 1 });
  assert.deepEqual(planThumbnailEvictions([], { bytesLimit: 10, countLimit: 1 }), { doomed: [], bytes: 0, count: 0 });
});

test('formatBytes uses binary units', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1023), '1023 B');
  assert.equal(formatBytes(1024), '1 KB');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(12 * 1024 * 1024), '12 MB');
});

test('sizeCollisions keeps only files that share a size', () => {
  const media = [
    { key: 'a', size: 10 },
    { key: 'b', size: 10 },
    { key: 'c', size: 20 },
    { key: 'd', size: 0 },
  ];
  assert.deepEqual(sizeCollisions(media).map((item) => item.key), ['a', 'b']);
  assert.deepEqual(sizeCollisions([{ key: 'x', size: 5 }]), []);
});

test('groupExactDuplicates needs a full hash and groups equal content', () => {
  const items = [
    { key: 'a', full: 'aaa' },
    { key: 'b', full: 'aaa' },
    { key: 'c', full: 'ccc' },
    { key: 'd', full: undefined },
  ];
  const groups = groupExactDuplicates(items);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].map((item) => item.key), ['a', 'b']);
});

test('hammingDistanceHex counts differing bits', () => {
  assert.equal(hammingDistanceHex('0000', '0000'), 0);
  assert.equal(hammingDistanceHex('0000', 'ffff'), 16);
  assert.equal(hammingDistanceHex('0f0f', '0f0e'), 1);
  assert.equal(hammingDistanceHex('abc', 'abc'), 0);
  assert.equal(hammingDistanceHex('abc', 'abd'), 1);
  assert.equal(hammingDistanceHex('zzzz', '0000'), Infinity);
  assert.equal(hammingDistanceHex('', ''), Infinity);
});

test('dhashFromGrid encodes brighter-to-the-right pixels as zero bits', () => {
  const rising = [];
  const falling = [];
  for (let row = 0; row < 8; row += 1) {
    for (let column = 0; column < 9; column += 1) {
      rising.push(column);
      falling.push(9 - column);
    }
  }
  assert.equal(dhashFromGrid(rising), '0000000000000000');
  assert.equal(dhashFromGrid(falling), 'ffffffffffffffff');
  assert.equal(dhashFromGrid(rising).length, 16);
});

test('isFlatGrid flags solid images', () => {
  assert.equal(isFlatGrid(new Array(72).fill(120)), true);
  assert.equal(isFlatGrid(new Array(72).fill(120).map((value, index) => value + (index % 3))), true);
  assert.equal(isFlatGrid(new Array(72).fill(0).map((_, index) => index * 3)), false);
});

test('groupSimilarImages clusters close dHashes with guards', () => {
  const base = { dhash: '0123456789abcdef', width: 900, height: 600, size: 1000 };
  const near = { key: 'b', ...base, dhash: '0123456789abcdee' }; // distance 1
  const far = { key: 'c', ...base, dhash: '0123ffffffffffff' }; // far away
  assert.equal(
    groupSimilarImages([{ key: 'a', ...base }, near, far]).length,
    1,
    'only the close pair groups',
  );

  const flat = { key: 'd', ...base, dhash: '0123456789abcdef', flat: true };
  assert.equal(groupSimilarImages([{ key: 'a', ...base }, flat]).length, 0, 'flat images never match');

  const differentAspect = { key: 'e', ...base, dhash: '0123456789abcdef', width: 600, height: 900 };
  assert.equal(groupSimilarImages([{ key: 'a', ...base }, differentAspect]).length, 0, 'aspect ratio guard');

  const huge = { key: 'f', ...base, dhash: '0123456789abcdef', size: 100000 };
  assert.equal(groupSimilarImages([{ key: 'a', ...base }, huge]).length, 0, 'size ratio guard');

  const otherBucket = { key: 'g', ...base, dhash: 'fedcba9876543210' };
  assert.equal(groupSimilarImages([{ key: 'a', ...base }, otherBucket]).length, 0, 'unrelated hash');

  // A single bit inside the first 16 bits must still match (band indexing).
  const firstBandDiffers = { key: 'h', ...base, dhash: '1123456789abcdef' };
  const banded = groupSimilarImages([{ key: 'a', ...base }, firstBandDiffers]);
  assert.equal(banded.length, 1, 'band indexing finds near duplicates in the first band');
});

test('devVersion bumps the patch and appends -dev', () => {
  assert.equal(devVersion('0.0.2'), '0.0.3-dev');
  assert.equal(devVersion('1.2.9'), '1.2.10-dev');
  assert.equal(devVersion('0.0.3-dev'), '0.0.3-dev', 'an existing suffix is left alone');
  assert.equal(devVersion('0.1.0-rc1'), '0.1.0-rc1');
});

const sampleImages = [
  { key: 'a', name: 'Beach.jpg', relativePath: 'Beach.jpg', kind: 'image', directoryId: 'dir-1', lastModified: 300 },
  { key: 'b', name: 'alpha.jpg', relativePath: 'sub/alpha.jpg', kind: 'image', directoryId: 'dir-2', lastModified: 100 },
  { key: 'c', name: 'clip.webm', relativePath: 'clip.webm', kind: 'video', directoryId: 'dir-1', lastModified: 200 },
];

test('filterImages applies query, kind, folder, favorites and unseen', () => {
  const base = { query: '', kind: 'all', directoryId: 'all', favoritesOnly: false, unseenOnly: false };
  assert.equal(filterImages(sampleImages, base).length, 3);
  assert.deepEqual(filterImages(sampleImages, { ...base, query: 'beach' }).map((i) => i.key), ['a']);
  assert.deepEqual(filterImages(sampleImages, { ...base, query: 'SUB' }).map((i) => i.key), ['b']);
  assert.deepEqual(filterImages(sampleImages, { ...base, kind: 'video' }).map((i) => i.key), ['c']);
  assert.deepEqual(filterImages(sampleImages, { ...base, directoryId: 'dir-1' }).map((i) => i.key), ['a', 'c']);
  assert.deepEqual(
    filterImages(sampleImages, { ...base, favoritesOnly: true }, { favorites: new Set(['b']) }).map((i) => i.key),
    ['b'],
  );
  assert.deepEqual(
    filterImages(sampleImages, { ...base, unseenOnly: true }, { seen: new Set(['a']) }).map((i) => i.key),
    ['b', 'c'],
  );
});

test('sortImages orders by newest, name, favorites and shuffle', () => {
  assert.deepEqual(sortImages(sampleImages, 'newest').map((i) => i.key), ['a', 'c', 'b']);
  assert.deepEqual(sortImages(sampleImages, 'name', { locale: 'en' }).map((i) => i.key), ['b', 'a', 'c']);
  const order = new Map([['a', 10], ['b', 30], ['c', 20]]);
  assert.deepEqual(sortImages(sampleImages, 'favorited', { favoritesOrder: order }).map((i) => i.key), ['b', 'c', 'a']);
  assert.deepEqual(sortImages(sampleImages, 'random', { random: () => 0 }).map((i) => i.key), ['b', 'c', 'a']);
  // The input array is never mutated.
  assert.deepEqual(sampleImages.map((i) => i.key), ['a', 'b', 'c']);
});
