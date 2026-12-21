# PicViewer

[简体中文](./README.zh-CN.md) | English

A local masonry image browser built with Tauri. Create multiple galleries, link different local folders, and browse randomized images without uploading them anywhere.

![PicViewer application screenshot](./docs/screenshot.png)

## Start

Download stable builds from [GitHub Releases](https://github.com/Lethita/PicViewer/releases); the NSIS `.exe` installer is recommended. Every push to `dev` refreshes a pre-release tagged `beta` whose installer is versioned as the next patch plus `-dev` (for example `PicViewer-0.0.3-dev-windows-x64-setup.exe`, NSIS only), so unfinished work can be tried without waiting for a version tag. Pushing a `v*` tag that matches the app version makes GitHub Actions build and publish the installers automatically.

To run from source without building the desktop app, any platform can start the bundled static server:

```bash
pnpm start
```

Windows users can also double-click `start.cmd`, which does the same thing with PowerShell only — no Node.js, Python or other dependencies required. Close the command window to stop the server. To use another port:

```powershell
.\start.cmd -Port 8080
```

If PicViewer is already running on the default port, the launcher opens the existing page. Chrome or Edge is recommended for folder access.

## Features

- Add and remove multiple local folders, enable or disable them per gallery
- **Native folder access on desktop**: folders are opened by the OS picker and remembered as paths, so there is no browser permission prompt on every launch, and folders are rescanned automatically when files change
- Create, switch and delete independent galleries
- Search by name, filter by type/folder, sort by shuffle, newest, name or date favorited
- Per-gallery favorites, “unseen only” tracking with reset, slideshow mode, and a `?` shortcuts help
- Recursively discover JPG, PNG, GIF, WebP, BMP, AVIF, and SVG images, plus MP4, M4V, MOV, WebM, MKV and AVI videos
- Videos play in the lightbox with native controls (Space toggles playback); grid cards show a poster frame and duration. The browser build draws the poster with canvas; the desktop build asks `ffmpeg` when it is on PATH. When no poster can be produced, the card falls back to an inline muted `<video>` element showing the video's own first frame, and only shows a placeholder when the codec is unsupported
- Randomized masonry layout with incremental loading
- Full-size preview, zoom with drag-to-pan, fullscreen mode, and keyboard navigation
- Find duplicates within the **currently selected gallery**: byte-identical copies (size + edge SHA-256, then full SHA-256) and visually similar pictures (64-bit dHash); other galleries are never mixed into the scan, filter results by similarity level (identical, high, medium, low), select whole groups or all filtered results, batch keep one per group (hide the rest or move them to the system trash on desktop), review groups one by one with previous/next navigation, mark any number of copies to keep, then hide or move the rest to the system trash on desktop with one-click advance, compare side by side or as a full-width overlay wipe with a draggable divider using synchronized zoom/pan and 1:1 view, auto-fit the available space (expanded view fills the window and opens pairs in the overlay layout), and undo hidden batches
- Copies in folders added through the browser File System Access API are permanently deleted (there is no recycle bin for folder handles); native folder paths use the system trash
- Remember folder handles and thumbnails with IndexedDB, plus a sharded folder index so the next start renders almost instantly instead of rescanning everything
- Thumbnails are generated off-thread (Rust on desktop, a Web Worker in the browser), sized to the actual column width, and kept within a byte budget
- Chinese and English interface

Windows, macOS and Linux are all supported by the desktop build; the browser build uses the File System Access API and needs Chrome or Edge.

## Development

Node.js, pnpm, Rust and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for your platform are required:

```bash
pnpm install
pnpm dev      # copies the frontend to .tauri-dist and starts Tauri
```

Build the installers with `pnpm build` (the bundle targets are platform specific: NSIS/MSI on Windows, app/dmg on macOS, deb/appimage on Linux).

| Script | Description |
| --- | --- |
| `pnpm start` | Serve the web build in the browser |
| `pnpm dev` | Run the Tauri desktop app |
| `pnpm build` | Build desktop installers |

| `pnpm check` | Syntax check + frontend bundle |
| `pnpm test` | Unit tests (pure helpers + i18n consistency) |
| `pnpm test:e2e` | Browser end-to-end suite (Playwright, real IndexedDB + OPFS) |
| `pnpm capture:screenshot` | Regenerate `docs/screenshot.png` |
| `pnpm icons` | Regenerate the app icon set from `icons/app-icon-1024.png` |

For UI iteration the browser path is the fastest loop: run `pnpm start` and reload the page after editing `app.js` / `styles.css`.

Rust tests and lints:

```bash
cd src-tauri && cargo test && cargo clippy --all-targets -- -D warnings
```

Layout:

```
index.html, styles.css     UI shell and theme
app.js                     entry point: locale, global shortcuts, boot
state.js                   shared state, DOM references, small UI helpers
db.js                      IndexedDB: galleries, sources, favorites, seen, thumbnails, index
media.js                   file access, thumbnail/poster generation, content hashing
gallery.js                 scanning, gallery loading, masonry, toolbar
lightbox.js                viewer: zoom/pan, video, slideshow, fullscreen
duplicate-core.js          fingerprints, hashing, hidden/disposal actions, duplicate scan
compare.js                 side-by-side / overlay compare view
duplicates.js              duplicate workspace dialog: levels, group list, batch actions
i18n.js                    zh/en dictionary (checked by unit tests)
shared.js                  pure helpers (also used by the tests)
native.js                  Tauri bridge (native folders, thumbnails, watching)
scan-core.js               directory traversal shared with the worker
scan-worker.js             off-thread folder scanning (browser build)
thumbnail-worker.js        off-thread WebP thumbnail generation (browser build)
server.ps1, start.cmd      dependency-free Windows launcher
scripts/                   cross-platform dev server and Tauri asset copy
tests/                     unit tests + Playwright end-to-end suite
src-tauri/src/library.rs   native scanning, thumbnails, folder watching
src-tauri/src/watch.rs     debounced filesystem event pump
```

Module dependencies are a one-way chain: `state -> db -> media -> lightbox -> gallery -> duplicate-core -> compare -> duplicates -> app`.

Desktop builds let Rust open folders, scan them and render thumbnails; the browser build falls back to the File System Access API. The end-to-end suite exercises both paths (the native bridge is mocked over OPFS, see `tests/e2e/native-mock.mjs`).

The e2e suite needs a browser: it uses a locally installed Chrome when one is found, otherwise `npx playwright install chromium` and it falls back to the bundled build.

## License

Released under the [MIT License](./LICENSE).
