// Cross-platform replacement for the old PowerShell prepare script.
// Copies the static frontend into the Tauri `frontendDist` folder.

import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outputDirectory = join(projectRoot, '.tauri-dist');
const entries = [
  'index.html',
  'styles.css',
  'app.js',
  'state.js',
  'db.js',
  'media.js',
  'lightbox.js',
  'gallery.js',
  'duplicate-core.js',
  'compare.js',
  'duplicates.js',
  'native.js',
  'shared.js',
  'i18n.js',
  'scan-core.js',
  'scan-worker.js',
  'thumbnail-worker.js',
  'icons',
];

rmSync(outputDirectory, { recursive: true, force: true });
mkdirSync(outputDirectory, { recursive: true });

for (const entry of entries) {
  const source = join(projectRoot, entry);
  if (!existsSync(source)) {
    console.error(`[prepare-tauri] missing frontend file: ${entry}`);
    process.exit(1);
  }
  cpSync(source, join(outputDirectory, entry), { recursive: true });
}

console.log(`[prepare-tauri] frontend copied to ${outputDirectory}`);
