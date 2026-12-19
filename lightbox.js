// Full-size viewer: navigation, zoom/pan, video, slideshow and fullscreen.

import { elements, isLoadedThumb, objectUrlFor, state, t, toast } from './state.js';
import { markSeen, persistFavorite } from './db.js';
import { fileFor } from './media.js';
import { clamp } from './shared.js';
import * as native from './native.js';

export let lightboxToken = 0;

export function formatCaption(image) {
  if (!image.size) return image.path;
  const kilobytes = Math.max(1, Math.round(image.size / 1024));
  const date = new Date(image.lastModified).toLocaleDateString(state.locale === 'zh' ? 'zh-CN' : 'en-US');
  return `${image.path} · ${kilobytes} KB · ${date}`;
}

export function applyZoom() {
  const img = elements.lightboxImage;
  const maxX = Math.max(0, ((state.zoom - 1) * img.offsetWidth) / 2);
  const maxY = Math.max(0, ((state.zoom - 1) * img.offsetHeight) / 2);
  state.panX = clamp(state.panX, -maxX, maxX);
  state.panY = clamp(state.panY, -maxY, maxY);
  img.style.setProperty('--zoom', String(state.zoom));
  img.style.setProperty('--pan-x', `${state.panX}px`);
  img.style.setProperty('--pan-y', `${state.panY}px`);
  elements.lightbox.classList.toggle('is-zoomed', state.zoom > 1);
}

export function zoomBy(delta) {
  if (elements.lightboxVideo && !elements.lightboxVideo.hidden) return;
  state.zoom = clamp(Number((state.zoom + delta).toFixed(2)), 0.5, 4);
  if (state.zoom <= 1) {
    state.panX = 0;
    state.panY = 0;
  }
  applyZoom();
}

export function updateFavoriteButton(image) {
  elements.favoriteImage.classList.toggle('active', Boolean(image && state.favorites.has(image.key)));
}

export async function openLightbox(index) {
  const image = state.shuffled[index];
  if (!image) return;
  const token = (lightboxToken += 1);
  markSeen(image);

  state.activeIndex = index;
  state.zoom = 1;
  state.panX = 0;
  state.panY = 0;
  if (state.lightboxUrl) URL.revokeObjectURL(state.lightboxUrl);
  state.lightboxUrl = null;
  stopLightboxVideo();

  const isVideo = image.kind === 'video';
  elements.lightboxImage.hidden = isVideo;
  elements.lightboxVideo.hidden = !isVideo;
  elements.zoomIn.disabled = isVideo;
  elements.zoomOut.disabled = isVideo;

  elements.lightboxCaption.textContent = formatCaption(image);
  updateFavoriteButton(image);
  applyZoom();

  if (isVideo) {
    if (!elements.lightbox.open) elements.lightbox.showModal();
    if (image.absolutePath) {
      elements.lightboxVideo.src = native.fileUrl(image.absolutePath);
    } else {
      const file = await fileFor(image).catch(() => null);
      if (token !== lightboxToken) return;
      if (!file) {
        toast(t('imageUnreadable'));
        return;
      }
      state.lightboxUrl = URL.createObjectURL(file);
      elements.lightboxVideo.src = state.lightboxUrl;
    }
    elements.lightboxVideo.play().catch(() => {});
    scheduleSlideshow();
    return;
  }

  // Show the already-decoded thumbnail first so navigation feels instant.
  const previewUrl = isLoadedThumb(image) ? objectUrlFor(image.thumb.key) : null;
  elements.lightboxImage.removeAttribute('src');
  if (previewUrl) elements.lightboxImage.src = previewUrl;
  if (!elements.lightbox.open) elements.lightbox.showModal();

  if (image.absolutePath) {
    // Native folder: the webview streams the original from disk, so there is
    // no second in-memory copy of a potentially huge photo.
    elements.lightboxImage.src = native.fileUrl(image.absolutePath);
    applyZoom();
    scheduleSlideshow();
    return;
  }

  const file = await fileFor(image).catch(() => null);
  if (token !== lightboxToken) return;
  if (!file) {
    toast(t('imageUnreadable'));
    return;
  }

  elements.lightboxCaption.textContent = formatCaption(image);
  state.lightboxUrl = URL.createObjectURL(file);
  elements.lightboxImage.src = state.lightboxUrl;
  applyZoom();
  scheduleSlideshow();
}

export function moveLightbox(step) {
  if (!state.shuffled.length) return;
  openLightbox((state.activeIndex + step + state.shuffled.length) % state.shuffled.length);
}

export const SLIDESHOW_DELAY = 3000;

export let slideshowTimer = null;

export function updateSlideshowButton() {
  if (!elements.slideshowButton) return;
  elements.slideshowButton.classList.toggle('active', state.slideshow);
  elements.slideshowButton.setAttribute('aria-pressed', String(state.slideshow));
  elements.slideshowButton.textContent = state.slideshow ? '\u2016' : '\u25B7';
}

export function clearSlideshowTimer() {
  clearTimeout(slideshowTimer);
  slideshowTimer = null;
}

/** Queues the next slide; videos advance when they finish instead of on a timer. */
export function scheduleSlideshow() {
  clearSlideshowTimer();
  if (!state.slideshow || !elements.lightbox.open) return;
  if (elements.lightboxVideo && !elements.lightboxVideo.hidden) return;
  slideshowTimer = setTimeout(() => {
    if (state.slideshow && elements.lightbox.open) moveLightbox(1);
  }, SLIDESHOW_DELAY);
}

export async function setSlideshow(enabled) {
  state.slideshow = enabled;
  updateSlideshowButton();
  clearSlideshowTimer();
  if (enabled && elements.lightbox.open) {
    if (!isFullscreenActive()) {
      const entered = await enterFullscreen();
      if (entered) slideshowOwnsFullscreen = true;
    }
    if (state.slideshow) scheduleSlideshow();
    toast(t('slideshow'));
    return;
  }
  if (!enabled && slideshowOwnsFullscreen) {
    slideshowOwnsFullscreen = false;
    await exitFullscreen();
  }
}

export function stopLightboxVideo() {
  const video = elements.lightboxVideo;
  if (!video) return;
  video.pause();
  video.removeAttribute('src');
  video.load();
}

export function closeLightbox() {
  lightboxToken += 1;
  slideshowOwnsFullscreen = false;
  exitFullscreen();
  clearSlideshowTimer();
  state.slideshow = false;
  updateSlideshowButton();
  stopLightboxVideo();
  elements.lightboxVideo.hidden = true;
  elements.lightboxImage.hidden = false;
  if (state.lightboxUrl) URL.revokeObjectURL(state.lightboxUrl);
  state.lightboxUrl = null;
  elements.lightboxImage.removeAttribute('src');
  if (state.lastFocusedCard?.isConnected) state.lastFocusedCard.focus({ preventScroll: true });
}

/* -------------------------------------------------------------------------- */
/* adding folders                                                             */

elements.slideshowButton.onclick = () => setSlideshow(!state.slideshow);
elements.lightboxVideo.addEventListener('ended', () => {
  if (state.slideshow && elements.lightbox.open) moveLightbox(1);
});

export function toggleFavorite(image = state.shuffled[state.activeIndex]) {
  if (!image) return;
  const added = !state.favorites.has(image.key);
  if (added) {
    state.favorites.add(image.key);
    state.favoriteOrder.set(image.key, Date.now());
  } else {
    state.favorites.delete(image.key);
    state.favoriteOrder.delete(image.key);
  }
  persistFavorite(image, added);
  updateFavoriteButton(image);
}

elements.favoriteImage.onclick = () => toggleFavorite();

elements.zoomIn.onclick = () => zoomBy(0.25);
elements.zoomOut.onclick = () => zoomBy(-0.25);
let nativeWindowFullscreen = false;
let slideshowOwnsFullscreen = false;

function isFullscreenActive() {
  return Boolean(document.fullscreenElement) || nativeWindowFullscreen;
}

function updateFullscreenButton() {
  const active = isFullscreenActive();
  elements.fullscreenImage.classList.toggle('active', active);
  elements.fullscreenImage.setAttribute('aria-pressed', String(active));
}

/** Desktop builds fullscreen the native window first; browsers use the Fullscreen API. */
async function enterFullscreen() {
  if (isFullscreenActive()) return true;
  if (native.available() && (await native.setWindowFullscreen(true).catch(() => false))) {
    nativeWindowFullscreen = true;
    updateFullscreenButton();
    return true;
  }
  // A <dialog> cannot be fullscreened (the spec rejects it with
  // "Dialog elements are invalid"), so the document root goes fullscreen and
  // the modal lightbox in the top layer keeps covering the whole screen.
  const target = document.documentElement;
  const request = target.requestFullscreen || target.webkitRequestFullscreen;
  if (!request) return false;
  try {
    const result = request.call(target);
    if (result && typeof result.then === 'function') await result;
    return true;
  } catch {
    return false;
  }
}

async function exitFullscreen() {
  if (nativeWindowFullscreen) {
    nativeWindowFullscreen = false;
    await native.setWindowFullscreen(false).catch(() => false);
    updateFullscreenButton();
  }
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
}

async function toggleFullscreen() {
  if (isFullscreenActive()) {
    await exitFullscreen();
    return;
  }
  if (!(await enterFullscreen())) toast(t('fullscreenFailed'));
}

elements.fullscreenImage.onclick = () => toggleFullscreen();

document.addEventListener('fullscreenchange', () => {
  updateFullscreenButton();
  // Leaving fullscreen (Esc) while the slideshow owns it stops the slideshow too.
  if (!document.fullscreenElement && slideshowOwnsFullscreen) {
    slideshowOwnsFullscreen = false;
    if (state.slideshow) setSlideshow(false);
  }
});
elements.previousImage.onclick = () => moveLightbox(-1);
elements.nextImage.onclick = () => moveLightbox(1);

elements.lightboxImage.addEventListener('dblclick', () => {
  if (state.zoom === 1) {
    state.zoom = 2;
    applyZoom();
  } else {
    state.zoom = 1;
    state.panX = 0;
    state.panY = 0;
    applyZoom();
  }
});

elements.lightbox.addEventListener(
  'wheel',
  (event) => {
    event.preventDefault();
    zoomBy(event.deltaY < 0 ? 0.15 : -0.15);
  },
  { passive: false },
);

let panDrag = null;

elements.lightboxImage.addEventListener('pointerdown', (event) => {
  if (state.zoom <= 1) return;
  panDrag = { id: event.pointerId, x: event.clientX, y: event.clientY, panX: state.panX, panY: state.panY };
  elements.lightboxImage.setPointerCapture?.(event.pointerId);
  elements.lightboxImage.classList.add('is-panning');
});

elements.lightboxImage.addEventListener('pointermove', (event) => {
  if (!panDrag || event.pointerId !== panDrag.id) return;
  state.panX = panDrag.panX + (event.clientX - panDrag.x);
  state.panY = panDrag.panY + (event.clientY - panDrag.y);
  applyZoom();
});

['pointerup', 'pointercancel'].forEach((type) => {
  elements.lightboxImage.addEventListener(type, () => {
    if (!panDrag) return;
    panDrag = null;
    elements.lightboxImage.classList.remove('is-panning');
  });
});

elements.lightbox.addEventListener('close', closeLightbox);
