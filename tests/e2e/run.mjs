// E2E runner: starts the static server, launches a real browser, runs the smoke
// suite and tears everything down. `pnpm test:e2e`.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright';

import { installNativeMock, runNativeSmoke } from './native-mock.mjs';
import { runSmoke } from './smoke.mjs';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const port = Number(process.env.E2E_PORT || 4181);
const baseUrl = `http://127.0.0.1:${port}/`;

const chromeCandidates = [
  process.env.CHROME_PATH,
  process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : null,
  process.platform === 'win32' ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' : null,
  process.platform === 'win32' ? 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe' : null,
  process.platform === 'linux' ? '/usr/bin/google-chrome' : null,
  process.platform === 'linux' ? '/usr/bin/chromium' : null,
].filter(Boolean);

async function launchBrowser() {
  for (const executablePath of chromeCandidates) {
    if (!existsSync(executablePath)) continue;
    return { browser: await chromium.launch({ headless: true, executablePath }), label: executablePath };
  }
  const browser = await chromium.launch({ headless: true });
  return { browser, label: 'bundled chromium' };
}

async function waitForServer(url, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`server did not answer on ${url}`);
}

const server = spawn(process.execPath, [join(projectRoot, 'scripts/serve.mjs'), '--port', String(port)], {
  stdio: 'ignore',
});
let browser = null;
let exitCode = 0;

try {
  await waitForServer(baseUrl);
  const launched = await launchBrowser();
  browser = launched.browser;
  console.log(`browser: ${launched.label}`);

  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  page.__baseUrl = baseUrl;

  const errors = [];
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console: ${message.text()}`);
  });

  await runSmoke(page);

  // Second pass: the same app driven through the native (Tauri) bridge, which
  // is mocked on top of OPFS (see native-mock.mjs).
  const nativeContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const nativePage = await nativeContext.newPage();
  nativePage.__baseUrl = baseUrl;
  nativePage.on('pageerror', (error) => errors.push(`native pageerror: ${error.message}`));
  nativePage.on('console', (message) => {
    if (message.type() === 'error') errors.push(`native console: ${message.text()}`);
  });
  await installNativeMock(nativePage);
  await runNativeSmoke(nativePage);
  await nativeContext.close();

  console.log('\n=== console / page errors ===');
  if (errors.length) {
    console.log(errors.join('\n'));
    exitCode = 1;
  } else {
    console.log('none');
    console.log('\nE2E PASSED');
  }
} catch (error) {
  console.error(error);
  exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  server.kill();
}

process.exit(exitCode);
