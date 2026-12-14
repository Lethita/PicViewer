// Dependency-free dev server (any platform). Windows users can still use start.cmd.
// Usage: node scripts/serve.mjs [--port 4173] [--open]

import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const defaultPort = 4173;

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

function parseArgs(argv) {
  const options = { port: defaultPort, open: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--open') options.open = true;
    else if (argument === '--port') options.port = Number(argv[index += 1]) || defaultPort;
    else if (argument.startsWith('--port=')) options.port = Number(argument.slice(7)) || defaultPort;
  }
  return options;
}

function openBrowser(url) {
  const command =
    process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]]
    : ['xdg-open', [url]];
  try {
    spawn(command[0], command[1], { stdio: 'ignore', detached: true }).unref();
  } catch {
    /* opening a browser is best effort */
  }
}

const { port, open } = parseArgs(process.argv.slice(2));
const url = `http://127.0.0.1:${port}/`;

const server = createServer((request, response) => {
  const requestPath = decodeURIComponent(new URL(request.url, url).pathname);
  const relative = requestPath === '/' ? 'index.html' : requestPath.replace(/^\/+/, '');
  const file = join(projectRoot, normalize(relative));

  if (!file.startsWith(projectRoot + sep) || !existsSync(file) || !statSync(file).isFile()) {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('Not Found');
    return;
  }

  response.writeHead(200, {
    'Content-Type': mimeTypes[extname(file).toLowerCase()] || 'application/octet-stream',
    'Cache-Control': 'no-cache',
  });
  createReadStream(file).pipe(response);
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.log(`PicViewer is already running at ${url}`);
    if (open) openBrowser(url);
    process.exit(0);
  }
  console.error(error);
  process.exit(1);
});

server.listen(port, '127.0.0.1', () => {
  console.log(`PicViewer is running at ${url}`);
  console.log('Press Ctrl+C to stop.');
  if (open) openBrowser(url);
});
