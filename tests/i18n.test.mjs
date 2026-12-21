import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { locales, messages } from '../i18n.js';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => readFileSync(join(projectRoot, file), 'utf8');

const html = read('index.html');
// Every frontend module is scanned for t('key') references.
const sourceModules = ['app.js', 'state.js', 'db.js', 'media.js', 'lightbox.js', 'gallery.js', 'duplicate-core.js', 'compare.js', 'duplicates.js'];
const app = sourceModules.map(read).join('\n');

/** Keys referenced from markup: data-i18n, data-i18n-aria, data-i18n-title, data-i18n-placeholder. */
function keysFromMarkup(source) {
  const found = new Set();
  for (const match of source.matchAll(/data-i18n(?:-aria|-title|-placeholder)?="([^"]+)"/g)) {
    found.add(match[1]);
  }
  return found;
}

/** Keys referenced from code: t('key') / t("key"). */
function keysFromCode(source) {
  const found = new Set();
  for (const match of source.matchAll(/\bt\(\s*['"]([A-Za-z0-9_]+)['"]\s*\)/g)) {
    found.add(match[1]);
  }
  return found;
}

test('every locale exposes the same keys and value kinds', () => {
  const reference = locales[0];
  const referenceKeys = Object.keys(messages[reference]).sort();
  for (const locale of locales.slice(1)) {
    const keys = Object.keys(messages[locale]).sort();
    assert.deepEqual(keys, referenceKeys, `locale "${locale}" drifted from "${reference}"`);
    for (const key of referenceKeys) {
      assert.equal(
        typeof messages[locale][key],
        typeof messages[reference][key],
        `key "${key}" is ${typeof messages[locale][key]} in "${locale}" but ${typeof messages[reference][key]} in "${reference}"`,
      );
    }
  }
});

test('every key used in index.html exists in every locale', () => {
  const used = keysFromMarkup(html);
  assert.ok(used.size > 20, `expected the markup to use i18n keys, found ${used.size}`);
  for (const locale of locales) {
    const missing = [...used].filter((key) => !(key in messages[locale]));
    assert.deepEqual(missing, [], `locale "${locale}" is missing markup key(s): ${missing.join(', ')}`);
  }
});

test('every key used in app.js exists in every locale', () => {
  const used = keysFromCode(app);
  assert.ok(used.size > 20, `expected the code to use i18n keys, found ${used.size}`);
  for (const locale of locales) {
    const missing = [...used].filter((key) => !(key in messages[locale]));
    assert.deepEqual(missing, [], `locale "${locale}" is missing code key(s): ${missing.join(', ')}`);
  }
});

test('the dictionary has no unused keys', () => {
  const used = new Set([...keysFromMarkup(html), ...keysFromCode(app)]);
  const unused = Object.keys(messages[locales[0]]).filter((key) => !used.has(key));
  assert.deepEqual(unused, [], `unused i18n key(s): ${unused.join(', ')}`);
});

test('interpolated messages are functions with stable arity', () => {
  for (const key of ['imageCount', 'indexing', 'photoCount', 'galleryCreated']) {
    for (const locale of locales) {
      assert.equal(typeof messages[locale][key], 'function', `${key} must be a function in ${locale}`);
    }
    const arities = new Set(locales.map((locale) => messages[locale][key].length));
    assert.equal(arities.size, 1, `${key} must take the same number of arguments in every locale`);
  }
});
