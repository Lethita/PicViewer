// Shared runtime state, DOM references and small UI helpers.

import { messages } from './i18n.js';

export const OBJECT_URL_LIMIT = 600;

const storedLocale = localStorage.getItem('locale');

export const state = {
  locale: storedLocale === 'en' ? 'en' : 'zh',
  galleries: [],
  activeGallery: localStorage.getItem('activeGallery') || 'default',
  directories: [],
  images: [],
  shuffled: [],
  visible: 0,
  activeIndex: 0,
  loading: false,
  renderPending: false,
  renderVersion: 0,
  previewQueue: [],
  previewWorkers: 0,
  pendingScroll: null,
  lightboxUrl: null,
  zoom: 1,
  panX: 0,
  panY: 0,
  favorites: new Set(),
  favoriteOrder: new Map(),
  seen: new Set(),
  hidden: new Set(JSON.parse(localStorage.getItem('hiddenKeys') || '[]')),
  view: { query: '', kind: 'all', directoryId: 'all', favoritesOnly: false, unseenOnly: false, sort: 'random' },
  slideshow: false,
  lastFocusedCard: null,
};

/** directoryId -> images[] (in-memory scan cache, avoids rescanning on gallery switch) */
export const imageCache = new Map();

/** directoryId -> source record */
export const directoryMap = new Map();

export const t = (key) => messages[state.locale][key];

export const scrollKey = (galleryId) => `galleryScroll:${galleryId}`;

export function newId() {
  return crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/* -------------------------------------------------------------------------- */
/* DOM                                                                        */

const $ = (selector) => document.querySelector(selector);

export const elements = {
  addButton: $('#addButton'),
  dialogAddButton: $('#dialogAddButton'),
  galleryAddButton: $('#galleryAddButton'),
  manageButton: $('#manageButton'),
  refreshButton: $('#refreshButton'),
  languageButton: $('#languageButton'),
  galleryMenuButton: $('#galleryMenuButton'),
  galleryMenu: $('#galleryMenu'),
  galleryOptions: $('#galleryOptions'),
  newGalleryButton: $('#newGalleryButton'),
  currentGalleryName: $('#currentGalleryName'),
  imageCount: $('#imageCount'),
  favoriteFilter: $('#favoriteFilter'),
  shuffleButton: $('#shuffleButton'),
  galleryEmpty: $('#galleryEmpty'),
  galleryEmptyText: $('#galleryEmptyText'),
  gallery: $('#gallery'),
  loading: $('#loading'),
  directoryDialog: $('#directoryDialog'),
  directoryList: $('#directoryList'),
  lightbox: $('#lightbox'),
  lightboxImage: $('#lightboxImage'),
  lightboxVideo: $('#lightboxVideo'),
  lightboxCaption: $('#lightboxCaption'),
  previousImage: $('#previousImage'),
  nextImage: $('#nextImage'),
  zoomIn: $('#zoomIn'),
  zoomOut: $('#zoomOut'),
  fullscreenImage: $('#fullscreenImage'),
  favoriteImage: $('#favoriteImage'),
  toast: $('#toast'),
  galleryDialog: $('#galleryDialog'),
  duplicatesButton: $('#duplicatesButton'),
  duplicatesDialog: $('#duplicatesDialog'),
  duplicatesStatus: $('#duplicatesStatus'),
  duplicatesLevels: $('#duplicatesLevels'),
  duplicatesSelectAllButton: $('#duplicatesSelectAllButton'),
  duplicatesKeepBestButton: $('#duplicatesKeepBestButton'),
  duplicatesKeepBestTrashButton: $('#duplicatesKeepBestTrashButton'),
  duplicatesList: $('#duplicatesList'),
  duplicatesScanButton: $('#duplicatesScanButton'),
  duplicatesCancelButton: $('#duplicatesCancelButton'),
  duplicatesRestoreButton: $('#duplicatesRestoreButton'),
  duplicatesCompareButton: $('#duplicatesCompareButton'),
  duplicatesHideSelectedButton: $('#duplicatesHideSelectedButton'),
  duplicatesTrashButton: $('#duplicatesTrashButton'),
  compareDialog: $('#compareDialog'),
  compareNav: $('#compareNav'),
  comparePrevGroup: $('#comparePrevGroup'),
  compareNextGroup: $('#compareNextGroup'),
  compareGroupPosition: $('#compareGroupPosition'),
  compareVerdict: $('#compareVerdict'),
  compareBody: $('#compareBody'),
  compareKeeperHint: $('#compareKeeperHint'),
  compareKeepNext: $('#compareKeepNext'),
  compareTrashRest: $('#compareTrashRest'),
  confirmDialog: $('#confirmDialog'),
  confirmText: $('#confirmText'),
  confirmOk: $('#confirmOk'),
  confirmCancel: $('#confirmCancel'),
  galleryForm: $('#galleryForm'),
  galleryNameInput: $('#galleryNameInput'),
  searchInput: $('#searchInput'),
  kindFilter: $('#kindFilter'),
  directoryFilter: $('#directoryFilter'),
  sortSelect: $('#sortSelect'),
  unseenFilter: $('#unseenFilter'),
  resetSeenButton: $('#resetSeenButton'),
  shortcutsButton: $('#shortcutsButton'),
  shortcutsDialog: $('#shortcutsDialog'),
  slideshowButton: $('#slideshowButton'),
};

export const objectUrls = new Map();

export function objectUrlFor(cacheKey) {
  const url = objectUrls.get(cacheKey);
  if (!url) return null;
  objectUrls.delete(cacheKey);
  objectUrls.set(cacheKey, url);
  return url;
}

export function rememberObjectUrl(cacheKey, url) {
  const existing = objectUrls.get(cacheKey);
  if (existing) {
    URL.revokeObjectURL(url);
    return existing;
  }
  objectUrls.set(cacheKey, url);
  while (objectUrls.size > OBJECT_URL_LIMIT) {
    const [oldestKey, oldestUrl] = objectUrls.entries().next().value;
    objectUrls.delete(oldestKey);
    URL.revokeObjectURL(oldestUrl);
  }
  return url;
}

export function revokeObjectUrls() {
  objectUrls.forEach((url) => URL.revokeObjectURL(url));
  objectUrls.clear();
}

/** Revokes the decoded thumbnails belonging to one directory. */
export function dropObjectUrlsFor(directoryId) {
  const prefix = `${directoryId}:`;
  for (const [key, url] of [...objectUrls]) {
    if (!key.startsWith(prefix)) continue;
    objectUrls.delete(key);
    URL.revokeObjectURL(url);
  }
}

/* -------------------------------------------------------------------------- */
/* files & thumbnails                                                         */

/** Caches resolved subdirectory handles for worker scans (no handles there). */
export const subdirectoryHandles = new Map();

export function toast(message, action) {
  clearTimeout(toast.timer);
  elements.toast.replaceChildren();
  const text = document.createElement('span');
  text.textContent = message;
  elements.toast.appendChild(text);
  if (action?.label && typeof action.onClick === 'function') {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'toast-action';
    button.textContent = action.label;
    button.onclick = () => {
      clearTimeout(toast.timer);
      elements.toast.classList.remove('show');
      action.onClick();
    };
    elements.toast.appendChild(button);
  }
  elements.toast.classList.add('show');
  toast.timer = setTimeout(() => elements.toast.classList.remove('show'), action ? 6000 : 2400);
}

export function galleryName(gallery) {
  return gallery.id === 'default' ? t('defaultGallery') : gallery.name;
}

export function isLive(version, card) {
  return version === state.renderVersion && card.isConnected;
}

export function isLoadedThumb(image) {
  return Boolean(image.thumb && objectUrls.has(image.thumb.key));
}

/** Small confirmation dialog; resolves true when the user accepts. */
export function confirmAction(message) {
  return new Promise((resolve) => {
    elements.confirmText.textContent = message;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      elements.confirmOk.onclick = null;
      elements.confirmCancel.onclick = null;
      elements.confirmDialog.onclose = null;
      if (elements.confirmDialog.open) elements.confirmDialog.close();
      resolve(value);
    };
    elements.confirmOk.onclick = () => finish(true);
    elements.confirmCancel.onclick = () => finish(false);
    elements.confirmDialog.onclose = () => finish(false);
    elements.confirmDialog.showModal();
  });
}

export function isTypingTarget(target) {
  if (!target || !target.tagName) return false;
  const tag = target.tagName.toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || target.isContentEditable;
}
