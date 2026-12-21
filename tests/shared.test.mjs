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
  maxHammingDistance,
  mediaKindFor,
  planThumbnailEvictions,
  sameImageSet,
  shortestColumn,
  shuffle,
  sizeCollisions,
  similarityLevelForDistance,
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
  assert.equal(mediaKindFor('holiday.raw'), null);
  assert.equal(mediaKindFor('no-extension'), null);
  assert.equal(mediaKindFor('.gitignore'), null);
  assert.equal(mediaKindFor('archive.tar.gz'), null);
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

test('sameImageSet treats a changed cacheKey as a different image', () => {
  const left = [
    { key: 'a', cacheKey: 'dir:a.jpg:10:20' },
    { key: 'b', cacheKey: 'dir:b.jpg:30:40' },
  ];
  assert.equal(
    sameImageSet(left, [
      { key: 'b', cacheKey: 'dir:b.jpg:30:40' },
      { key: 'a', cacheKey: 'dir:a.jpg:10:20' },
    ]),
    true,
    'same keys and cacheKeys in another order are unchanged',
  );
  assert.equal(
    sameImageSet(left, [
      { key: 'b', cacheKey: 'dir:b.jpg:30:40' },
      { key: 'a', cacheKey: 'dir:a.jpg:11:20' },
    ]),
    false,
    'same key with a new size is a change',
  );
  assert.equal(
    sameImageSet(left, [
      { key: 'b', cacheKey: 'dir:b.jpg:30:40' },
      { key: 'a', cacheKey: 'dir:a.jpg:10:21' },
    ]),
    false,
    'same key with a new lastModified is a change',
  );
  assert.equal(sameImageSet([{ key: 'a' }], [{ key: 'a' }]), true, 'a missing cacheKey falls back to the key');
  assert.equal(
    sameImageSet([{ key: 'a' }], [{ key: 'a', cacheKey: 'dir:a.jpg:10:20' }]),
    false,
    'a missing cacheKey only equals another missing cacheKey',
  );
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

test('groupSimilarImages finds hashes that differ across all four 16-bit bands', () => {
  const base = { width: 900, height: 600, size: 1000 };
  const zero = { key: 'zero', ...base, dhash: '0000000000000000' };
  const fourBits = { key: 'four', ...base, dhash: '1000100010001000' }; // distance 4, spread over 4 nibbles
  const sixBits = { key: 'six', ...base, dhash: '1100110010001000' }; // distance 6, spread over 6 nibbles

  // These differ from `zero` inside every 16-bit band, so the old 4-band index
  // never compared them even though they are within the default maxDistance.
  const groups = groupSimilarImages([zero, fourBits, sixBits]);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].map((item) => item.key).sort(), ['four', 'six', 'zero']);

  // Same idea from a non-zero base: one flipped bit in nibbles 1, 5, 9 and 13.
  const nonzero = { key: 'base', ...base, dhash: '0123456789abcdef' };
  const spread = { key: 'spread', ...base, dhash: '0023446788abccef' };
  assert.equal(hammingDistanceHex(nonzero.dhash, spread.dhash), 4);
  const nonzeroGroups = groupSimilarImages([nonzero, spread]);
  assert.equal(nonzeroGroups.length, 1);
  assert.deepEqual(nonzeroGroups[0].map((item) => item.key).sort(), ['base', 'spread']);
});

test('groupSimilarImages compares every pair once maxDistance reaches 16', () => {
  const base = { width: 900, height: 600, size: 1000 };
  const zero = { key: 'zero', ...base, dhash: '0000000000000000' };
  const sixteenBits = { key: 'sixteen', ...base, dhash: '1111111111111111' }; // distance 16, one bit per nibble
  const opposite = { key: 'opposite', ...base, dhash: 'ffffffffffffffff' }; // distance 64
  assert.equal(
    groupSimilarImages([zero, sixteenBits], { maxDistance: 6 }).length,
    0,
    'distance 16 is too far by default',
  );
  const groups = groupSimilarImages([zero, sixteenBits], { maxDistance: 16 });
  assert.equal(groups.length, 1, 'maxDistance 16 falls back to one bucket');
  assert.deepEqual(groups[0].map((item) => item.key).sort(), ['sixteen', 'zero']);
  assert.equal(
    groupSimilarImages([zero, opposite], { maxDistance: 16 }).length,
    0,
    'the maxDistance guard still rejects hashes that are farther apart',
  );
});

test('similarityLevelForDistance buckets distances into high, medium and low', () => {
  assert.equal(similarityLevelForDistance(0), 'high');
  assert.equal(similarityLevelForDistance(1), 'high');
  assert.equal(similarityLevelForDistance(2), 'high');
  assert.equal(similarityLevelForDistance(3), 'medium');
  assert.equal(similarityLevelForDistance(4), 'medium');
  assert.equal(similarityLevelForDistance(5), 'low');
  assert.equal(similarityLevelForDistance(6), 'low');
  assert.equal(similarityLevelForDistance(Number.POSITIVE_INFINITY), 'low');
});

test('maxHammingDistance returns the worst pair inside a group', () => {
  assert.equal(maxHammingDistance(['0000', '0000', '0001']), 1);
  assert.equal(maxHammingDistance(['0000', '0001', '00ff']), 8);
  assert.equal(maxHammingDistance(['0000']), Number.POSITIVE_INFINITY);
  assert.equal(maxHammingDistance(['0000', 'zzzz']), Number.POSITIVE_INFINITY);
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

test('filterImages prefers the precomputed searchText and falls back to name and path', () => {
  const images = [
    { key: 'a', name: 'Beach.jpg', relativePath: 'Beach.jpg', searchText: 'beach.jpg\ncustom-tag' },
    { key: 'b', name: 'Alpha.jpg', relativePath: 'sub/Alpha.jpg' },
  ];
  const base = { query: '', kind: 'all', directoryId: 'all' };
  assert.deepEqual(filterImages(images, { ...base, query: 'custom-tag' }).map((i) => i.key), ['a']);
  assert.deepEqual(filterImages(images, { ...base, query: 'beach' }).map((i) => i.key), ['a']);
  assert.deepEqual(filterImages(images, { ...base, query: 'sub/alpha' }).map((i) => i.key), ['b']);
  // Without searchText the name and path are still joined with a newline and lowercased.
  assert.deepEqual(filterImages(images, { ...base, query: 'alpha.jpg\nsub' }).map((i) => i.key), ['b']);

  const precomputedOnly = { key: 'c', name: 'Beach-extra.jpg', relativePath: 'hidden/Beach-extra.jpg', searchText: 'only-this' };
  assert.deepEqual(filterImages([precomputedOnly], { ...base, query: 'beach' }), [], 'searchText replaces the fallback haystack');
  assert.deepEqual(filterImages([precomputedOnly], { ...base, query: 'only-this' }).map((i) => i.key), ['c']);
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

test('sortImages name ordering stays locale-aware across repeated calls', () => {
  const images = [
    { key: 'z', name: 'Zeta.jpg' },
    { key: 'a', name: 'alpha.jpg' },
    { key: 'b', name: 'Beta.jpg' },
    { key: 'g', name: 'gamma.jpg' },
  ];
  const expected = ['a', 'b', 'g', 'z'];
  assert.deepEqual(sortImages(images, 'name', { locale: 'en' }).map((i) => i.key), expected);
  // The cached collator is reused and yields the same order.
  assert.deepEqual(sortImages(images, 'name', { locale: 'en' }).map((i) => i.key), expected);
  assert.deepEqual(images.map((i) => i.key), ['z', 'a', 'b', 'g'], 'input order is untouched');

  // Equal favorite timestamps use the same collator for the tie-break.
  const tied = [
    { key: 'x', name: 'delta.jpg' },
    { key: 'y', name: 'Charlie.jpg' },
  ];
  const favoritesOrder = new Map([
    ['x', 1],
    ['y', 1],
  ]);
  assert.deepEqual(
    sortImages(tied, 'favorited', { favoritesOrder, locale: 'en' }).map((i) => i.key),
    ['y', 'x'],
  );
});
