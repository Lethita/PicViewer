// Entry point: locale, global shortcuts and boot.

import { directoryMap, elements, isTypingTarget, revokeObjectUrls, scrollKey, state, t } from './state.js';
import { flushSeen, loadFavoritesFor, loadGalleries, loadSeen, migrateLocalFavorites, sourcesFor, trimThumbnailCache } from './db.js';
import { releaseCoverUrls } from './media.js';
import { applyZoom, moveLightbox, setSlideshow, toggleFavorite, zoomBy } from './lightbox.js';
import { closeGalleryMenu, createGallery, loadGallery, renderDirectories, renderGalleryPicker, renderShell, restoreScroll, startNativeWatchers, stopNativeWatchers, syncViewControls } from './gallery.js';
import { renderDuplicatesDialog } from './duplicates.js';

function applyLocale() {
  document.documentElement.lang = state.locale === 'zh' ? 'zh-CN' : 'en';
  document.title = t('title');
  document.querySelectorAll('[data-i18n]').forEach((node) => {
    node.textContent = t(node.dataset.i18n);
  });
  document.querySelectorAll('[data-i18n-placeholder]').forEach((node) => {
    node.placeholder = t(node.dataset.i18nPlaceholder);
  });
  document.querySelectorAll('[data-i18n-aria]').forEach((node) => {
    node.setAttribute('aria-label', t(node.dataset.i18nAria));
  });
  document.querySelectorAll('[data-i18n-title]').forEach((node) => {
    node.title = t(node.dataset.i18nTitle);
  });
  elements.languageButton.textContent = state.locale === 'zh' ? 'EN' : '中';
  elements.languageButton.setAttribute('aria-label', t('switchLanguage'));
  renderGalleryPicker();
  syncViewControls();
  renderShell();
  renderDirectories();
  renderDuplicatesDialog();
}

elements.shortcutsButton.onclick = () => elements.shortcutsDialog.showModal();

elements.languageButton.onclick = () => {
  state.locale = state.locale === 'zh' ? 'en' : 'zh';
  localStorage.setItem('locale', state.locale);
  applyLocale();
};

elements.galleryMenuButton.onclick = (event) => {
  event.stopPropagation();
  const open = elements.galleryMenu.hidden;
  elements.galleryMenu.hidden = !open;
  elements.galleryMenuButton.setAttribute('aria-expanded', String(open));
};
elements.newGalleryButton.onclick = () => {
  closeGalleryMenu();
  elements.galleryNameInput.value = '';
  elements.galleryDialog.showModal();
  elements.galleryNameInput.focus();
};
elements.galleryForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const name = elements.galleryNameInput.value.trim();
  if (!name) return;
  elements.galleryDialog.close();
  await createGallery(name);
});

document.querySelectorAll('[data-close]').forEach((button) => {
  button.onclick = () => document.getElementById(button.dataset.close).close();
});

elements.lightbox.addEventListener('click', (event) => {
  if (event.target === elements.lightbox || event.target === elements.lightbox.querySelector('figure')) {
    elements.lightbox.close();
  }
});
elements.directoryDialog.addEventListener('click', (event) => {
  if (event.target === elements.directoryDialog) elements.directoryDialog.close();
});
elements.galleryDialog.addEventListener('click', (event) => {
  if (event.target === elements.galleryDialog) elements.galleryDialog.close();
});
elements.duplicatesDialog.addEventListener('click', (event) => {
  if (event.target === elements.duplicatesDialog) elements.duplicatesDialog.close();
});
elements.shortcutsDialog.addEventListener('click', (event) => {
  if (event.target === elements.shortcutsDialog) elements.shortcutsDialog.close();
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    closeGalleryMenu();
    return;
  }
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (isTypingTarget(event.target)) return;

  if (event.key === '?' || (event.key === '/' && event.shiftKey)) {
    event.preventDefault();
    if (elements.shortcutsDialog.open) elements.shortcutsDialog.close();
    else elements.shortcutsDialog.showModal();
    return;
  }
  if (event.key === '/' && !event.shiftKey && !elements.lightbox.open) {
    event.preventDefault();
    elements.searchInput.focus();
    elements.searchInput.select();
    return;
  }

  if (!elements.lightbox.open) return;
  const key = event.key.toLowerCase();
  if (event.key === 'ArrowLeft' || key === 'k') moveLightbox(-1);
  else if (event.key === 'ArrowRight' || key === 'j') moveLightbox(1);
  else if (event.key === ' ' && !elements.lightboxVideo.hidden) {
    event.preventDefault();
    if (elements.lightboxVideo.paused) elements.lightboxVideo.play().catch(() => {});
    else elements.lightboxVideo.pause();
  } else if (key === 'f') toggleFavorite();
  else if (key === 's') setSlideshow(!state.slideshow);
  else if (event.key === '+' || event.key === '=') zoomBy(0.25);
  else if (event.key === '-') zoomBy(-0.25);
  else if (event.key === '0') {
    state.zoom = 1;
    state.panX = 0;
    state.panY = 0;
    applyZoom();
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushSeen();
});

window.addEventListener('beforeunload', () => {
  flushSeen();
  releaseCoverUrls();
  stopNativeWatchers();
  revokeObjectUrls();
  if (state.lightboxUrl) URL.revokeObjectURL(state.lightboxUrl);
});

async function init() {
  // Ask once so the browser does not evict folder handles and thumbnails.
  navigator.storage?.persist?.().catch(() => {});

  startNativeWatchers();

  try {
    state.galleries = await loadGalleries();
  } catch {
    state.galleries = [{ id: 'default', name: '默认图库', createdAt: Date.now() }];
  }
  if (!state.galleries.some((gallery) => gallery.id === state.activeGallery)) {
    state.activeGallery = state.galleries[0].id;
    localStorage.setItem('activeGallery', state.activeGallery);
  }

  try {
    state.directories = await sourcesFor(state.activeGallery);
  } catch {
    state.directories = [];
  }
  state.directories.forEach((directory) => directoryMap.set(directory.id, directory));

  await loadSeen();
  await loadFavoritesFor(state.activeGallery);
  await migrateLocalFavorites();

  applyLocale();
  restoreScroll(Number(sessionStorage.getItem(scrollKey(state.activeGallery)) || 0));

  // The in-memory byte estimate starts at zero every session, so audit the
  // stored cache once (and enforce the budget) instead of only after writes.
  const auditThumbnails = () => trimThumbnailCache();
  if ('requestIdleCallback' in window) requestIdleCallback(auditThumbnails, { timeout: 4000 });
  else setTimeout(auditThumbnails, 2000);

  if (state.directories.length) await loadGallery();
}

init();
