// Dependency-free syntax check for every hand-written JavaScript file in the
// project. Replaces the long `node --check ...` list that used to live in
// package.json so new modules are picked up automatically.

import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const extensions = new Set(['.js', '.mjs', '.cjs']);
const skippedDirectories = new Set(['.git', '.tauri-dist', 'node_modules', 'target', 'src-tauri', 'docs']);

/**
 * @param {string} directory
 * @param {string[]} found
 */
function collect(directory, found) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (skippedDirectories.has(entry.name)) continue;
      collect(join(directory, entry.name), found);
      continue;
    }
    if (entry.isFile() && extensions.has(extname(entry.name))) found.push(join(directory, entry.name));
  }
}

const files = [];
collect(projectRoot, files);
files.sort();

let failed = 0;
for (const file of files) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (error) {
    failed += 1;
    console.error(`[check-syntax] ${relative(projectRoot, file)}`);
    const details = error.stderr?.toString() || error.stdout?.toString() || error.message;
    console.error(details.trim());
  }
}

if (failed) {
  console.error(`[check-syntax] ${failed} file(s) failed`);
  process.exit(1);
}
console.log(`[check-syntax] ${files.length} files OK`);
