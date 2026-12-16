// Sets the workspace version to the next patch with a `-dev` suffix so beta
// builds never collide with a stable release. Used by the beta workflow.
//
// Versions that already carry a suffix are kept as they are, so a branch that
// deliberately pins e.g. `0.0.4-rc1` is not rewritten.

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** `0.0.2` -> `0.0.3-dev`; `0.0.3-dev` stays as it is. */
export function devVersion(current) {
  if (current.includes('-')) return current;
  const [major, minor, patch] = current.split('.').map(Number);
  return `${major}.${minor}.${patch + 1}-dev`;
}

function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const configPath = join(root, 'src-tauri/tauri.conf.json');
  const packagePath = join(root, 'package.json');
  const cargoPath = join(root, 'src-tauri/Cargo.toml');

  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const version = devVersion(config.version);
  config.version = version;
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);

  const pkg = JSON.parse(readFileSync(packagePath, 'utf8'));
  pkg.version = version;
  writeFileSync(packagePath, `${JSON.stringify(pkg, null, 2)}\n`);

  const cargo = readFileSync(cargoPath, 'utf8');
  writeFileSync(cargoPath, cargo.replace(/^version = "[^"]+"/m, `version = "${version}"`));

  console.log(`[dev-version] beta version: ${version}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
