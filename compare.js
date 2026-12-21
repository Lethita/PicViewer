// Side-by-side / overlay compare view for duplicate groups.

import { confirmDisposal, disposalKind, disposalPlan, disposeImages, duplicatesState, fingerprintCache, notifyDuplicatesChanged, persistHiddenState, pruneDuplicates, setCompareRefresher, similarityLevelLabel, suggestedKeepKey, toastDisposal } from './duplicate-core.js';
import { elements, state, t, toast } from './state.js';
import { getThumbnail } from './db.js';
import { fileFor } from './media.js';
import { refreshSources } from './gallery.js';
import { clamp, formatBytes, hammingDistanceHex, similarityLevelForDistance, thumbKeyFor } from './shared.js';
import * as native from './native.js';

const compareUrls = new Set();

/** Shared zoom/pan state for every compare pane. 1 means fit the pane. */

/** Shared zoom/pan state for every compare pane. 1 means fit the pane. */
const COMPARE_ZOOM_MIN = 1;

const COMPARE_ZOOM_MAX = 8;

const COMPARE_ZOOM_STEP = 0.5;

let compareZoom = 1;

let comparePanX = 0;

let comparePanY = 0;

let compareDrag = null;

let compareViewKey = '';

let compareGroupIndex = -1;

let compareOverlayChoice = null;

let compareSplit = 0.5;

let compareOverlayDrag = null;

const compareZoomOutButton = document.getElementById('compareZoomOut');

const compareZoomInButton = document.getElementById('compareZoomIn');

const compareFitButton = document.getElementById('compareFit');

const compareActualButton = document.getElementById('compareActual');

const compareExpandButton = document.getElementById('compareExpand');

const compareOverlayButton = document.getElementById('compareOverlay');

const compareZoomLabel = document.getElementById('compareZoomLevel');

function clampCompare(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function roundCompareZoom(value) {
  return Math.round(value * 100) / 100;
}

function comparePercent() {
  return Math.round(compareZoom * 100);
}

function compareKeyFor(group) {
  return group.map((image) => image.key).join('\u0001');
}

/** Syncs the shared transform, the zoom readouts and the toolbar buttons. */

/** Syncs the shared transform, the zoom readouts and the toolbar buttons. */
function applyCompareView() {
  compareZoom = clampCompare(compareZoom, COMPARE_ZOOM_MIN, COMPARE_ZOOM_MAX);
  const dialog = elements.compareDialog;
  const body = elements.compareBody;
  if (!dialog || !body) return;

  if (compareZoom <= COMPARE_ZOOM_MIN) {
    comparePanX = 0;
    comparePanY = 0;
  } else {
    // One shared pan offset, so clamp to the smallest overflow every pane can
    // cover: otherwise a narrower image would expose blank space in its box.
    let maxX = Infinity;
    let maxY = Infinity;
    for (const img of body.querySelectorAll('.compare-media img')) {
      const box = img.parentElement;
      if (!box || !img.offsetWidth || !img.offsetHeight) continue;
      maxX = Math.min(maxX, Math.max(0, (img.offsetWidth * compareZoom - box.clientWidth) / 2));
      maxY = Math.min(maxY, Math.max(0, (img.offsetHeight * compareZoom - box.clientHeight) / 2));
    }
    if (!Number.isFinite(maxX)) maxX = 0;
    if (!Number.isFinite(maxY)) maxY = 0;
    comparePanX = clampCompare(comparePanX, -maxX, maxX);
    comparePanY = clampCompare(comparePanY, -maxY, maxY);
  }

  dialog.style.setProperty('--zoom', String(compareZoom));
  dialog.style.setProperty('--pan-x', `${comparePanX}px`);
  dialog.style.setProperty('--pan-y', `${comparePanY}px`);
  dialog.classList.toggle('is-zoomed', compareZoom > COMPARE_ZOOM_MIN);
  dialog.classList.toggle('is-panning', Boolean(compareDrag));

  const percent = comparePercent();
  if (compareZoomLabel) {
    const description = t('compareZoomPercent')(percent);
    compareZoomLabel.textContent = `${percent}%`;
    compareZoomLabel.title = description;
    compareZoomLabel.setAttribute('aria-label', description);
  }
  for (const meta of body.querySelectorAll('.compare-meta[data-compare-info]')) {
    meta.textContent = `${meta.dataset.compareInfo} · ${t('compareZoomPercent')(percent)}`;
  }

  if (compareZoomOutButton) compareZoomOutButton.disabled = compareZoom <= COMPARE_ZOOM_MIN;
  if (compareZoomInButton) compareZoomInButton.disabled = compareZoom >= COMPARE_ZOOM_MAX;
  if (compareFitButton) compareFitButton.disabled = compareZoom <= COMPARE_ZOOM_MIN;
}

function setCompareZoom(value) {
  if (!Number.isFinite(value)) return;
  compareZoom = roundCompareZoom(clampCompare(value, COMPARE_ZOOM_MIN, COMPARE_ZOOM_MAX));
  if (compareZoom <= COMPARE_ZOOM_MIN) {
    comparePanX = 0;
    comparePanY = 0;
  }
  applyCompareView();
}

function zoomCompareBy(delta) {
  setCompareZoom(compareZoom + delta);
}

/** Zoom that renders the image at its natural pixel size (clamped to 1–8). */

/** Zoom that renders the image at its natural pixel size (clamped to 1–8). */
function actualCompareZoom(img) {
  if (!img || !img.naturalWidth || !img.offsetWidth) return null;
  return roundCompareZoom(clampCompare(img.naturalWidth / img.offsetWidth, COMPARE_ZOOM_MIN, COMPARE_ZOOM_MAX));
}

function toggleCompareActual(img) {
  if (compareZoom > COMPARE_ZOOM_MIN) {
    setCompareZoom(1);
    return;
  }
  const actual = actualCompareZoom(img);
  if (actual && actual > COMPARE_ZOOM_MIN) setCompareZoom(actual);
}

function resetCompareView() {
  compareDrag = null;
  compareZoom = 1;
  comparePanX = 0;
  comparePanY = 0;
  applyCompareView();
}

/**
 * Best candidate to keep in a compare group: highest resolution (pixel count
 * from the fingerprint) first, then the largest file. Ties never get a badge,
 * so byte-identical copies of the same size are all treated equally.
 */

function compareVerdict(images) {
  const records = images.map((image) => fingerprintCache.get(image.cacheKey) || {});
  const fulls = records.map((record) => record.full).filter(Boolean);
  if (fulls.length === images.length && new Set(fulls).size === 1) return t('compareExact');
  const hashes = records.map((record) => record.dhash).filter(Boolean);
  if (hashes.length >= 2) {
    let worst = 0;
    for (let left = 0; left < hashes.length; left += 1) {
      for (let right = left + 1; right < hashes.length; right += 1) {
        worst = Math.max(worst, hammingDistanceHex(hashes[left], hashes[right]));
      }
    }
    if (Number.isFinite(worst)) {
      return t('compareSimilar')(similarityLevelLabel(similarityLevelForDistance(worst)), worst);
    }
  }
  return t('compareDifferent');
}

async function mediaSourceUrl(image) {
  if (image.absolutePath) return native.fileUrl(image.absolutePath);
  const file = await fileFor(image).catch(() => null);
  if (!file) return null;
  const url = URL.createObjectURL(file);
  compareUrls.add(url);
  return url;
}

/** Loads the original into a pane, releasing a URL whose pane is already gone. */

/** Loads the original into a pane, releasing a URL whose pane is already gone. */
function loadCompareOriginal(img, image) {
  mediaSourceUrl(image)
    .then((url) => {
      if (!url) return;
      if (!img.isConnected) {
        if (compareUrls.delete(url)) URL.revokeObjectURL(url);
        return;
      }
      img.src = url;
    })
    .catch(() => {});
}

/** Small cached placeholder while the original decodes; URLs stay in compareUrls. */

/** Small cached placeholder while the original decodes; URLs stay in compareUrls. */
function loadCompareThumbnail(img, image) {
  if (image.kind === 'video') return;
  getThumbnail(thumbKeyFor(image.cacheKey, 320))
    .then((cached) => {
      if (!cached?.blob || !img.isConnected || img.getAttribute('src')) return;
      const url = URL.createObjectURL(cached.blob);
      compareUrls.add(url);
      img.src = url;
    })
    .catch(() => {});
}

export function openCompare(group, primaryKey) {
  compareGroupIndex = duplicatesState.filteredGroups.indexOf(group);
  compareOverlayChoice = null;
  compareSplit = 0.5;
  compareOverlayDrag = null;
  const keepKeys = new Set();
  const preferred =
    primaryKey && group.some((image) => image.key === primaryKey)
      ? primaryKey
      : suggestedKeepKey(group) || group[0]?.key || null;
  if (preferred) keepKeys.add(preferred);
  duplicatesState.compare = { group, keepKeys };
  compareViewKey = compareKeyFor(group);
  resetCompareView();
  if (!elements.compareDialog.open) elements.compareDialog.showModal();
  renderCompare();
}

function clearCompareUrls() {
  for (const url of compareUrls) URL.revokeObjectURL(url);
  compareUrls.clear();
}

function isCompareOverlayActive(compareState = duplicatesState.compare) {
  if (!compareState || compareState.group.length !== 2) return false;
  if (compareOverlayChoice === null) return elements.compareDialog.classList.contains('is-expanded');
  return compareOverlayChoice;
}

function compareBaseMeta(image) {
  const record = fingerprintCache.get(image.cacheKey) || {};
  const dimensions = record.width > 0 && record.height > 0 ? `${record.width}×${record.height} · ` : '';
  return `${image.path}\n${dimensions}${formatBytes(image.size || 0)}`;
}

function createCompareMedia(image) {
  const media = document.createElement('div');
  media.className = 'compare-media';
  const img = document.createElement('img');
  img.alt = image.name;
  img.loading = 'lazy';
  img.decoding = 'async';
  img.draggable = false;
  media.appendChild(img);
  img.addEventListener('load', () => {
    if (elements.compareDialog.open) applyCompareView();
  });
  loadCompareThumbnail(img, image);
  loadCompareOriginal(img, image);
  return media;
}

function createComparePick(image, keepKeys) {
  const pick = document.createElement('label');
  pick.className = 'compare-pick';
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.className = 'compare-picker';
  box.checked = keepKeys.has(image.key);
  box.setAttribute('aria-label', t('comparePickKeeper'));
  box.addEventListener('change', () => setCompareKeep(image.key, box.checked));
  const pickText = document.createElement('span');
  pickText.textContent = t('comparePickKeeper');
  pick.append(box, pickText);
  return pick;
}

function createCompareMeta(image) {
  const baseMeta = compareBaseMeta(image);
  const meta = document.createElement('div');
  meta.className = 'compare-meta';
  meta.dataset.compareInfo = baseMeta;
  meta.textContent = `${baseMeta} · ${t('compareZoomPercent')(comparePercent())}`;
  return meta;
}

function buildCompareOverlay(group, keepKeys, suggestedKey) {
  const [imageA, imageB] = group;
  const wrap = document.createElement('div');
  wrap.className = 'compare-overlay';
  const stage = document.createElement('div');
  stage.className = 'compare-overlay-stage';
  stage.style.setProperty('--split', `${compareSplit * 100}%`);

  const layerB = createCompareMedia(imageB);
  layerB.classList.add('compare-overlay-layer', 'compare-overlay-layer-b');
  const layerA = createCompareMedia(imageA);
  layerA.classList.add('compare-overlay-layer', 'compare-overlay-layer-a');

  const tagFor = (letter, image, className) => {
    const tag = document.createElement('span');
    tag.className = `compare-overlay-tag ${className}${keepKeys.has(image.key) ? ' is-keeper' : ''}`;
    tag.dataset.compareKey = image.key;
    tag.textContent = `${letter} · ${image.name}`;
    tag.title = image.name;
    return tag;
  };
  const tagA = tagFor('A', imageA, 'compare-overlay-tag-a');
  const tagB = tagFor('B', imageB, 'compare-overlay-tag-b');

  const divider = document.createElement('div');
  divider.className = 'compare-overlay-divider';
  divider.tabIndex = 0;
  divider.setAttribute('role', 'slider');
  divider.setAttribute('aria-label', t('compareOverlayHint'));
  divider.setAttribute('aria-valuemin', '0');
  divider.setAttribute('aria-valuemax', '100');
  divider.setAttribute('aria-valuenow', String(Math.round(compareSplit * 100)));
  const knob = document.createElement('span');
  knob.textContent = '\u2194';
  knob.setAttribute('aria-hidden', 'true');
  divider.appendChild(knob);

  const tip = document.createElement('span');
  tip.className = 'compare-overlay-tip';
  tip.textContent = t('compareOverlayTip');

  stage.append(layerB, layerA, tagA, tagB, divider, tip);

  const applySplit = (clientX) => {
    const rect = stage.getBoundingClientRect();
    if (!rect.width) return;
    compareSplit = clampCompare((clientX - rect.left) / rect.width, 0.02, 0.98);
    stage.style.setProperty('--split', `${compareSplit * 100}%`);
    divider.setAttribute('aria-valuenow', String(Math.round(compareSplit * 100)));
  };
  stage.addEventListener('pointerdown', (event) => {
    if (!(event.target instanceof Element) || !event.target.closest('.compare-overlay-divider')) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    compareOverlayDrag = { id: event.pointerId, stage };
    try {
      stage.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is best-effort; dragging still tracks inside the stage.
    }
    applySplit(event.clientX);
  });
  stage.addEventListener('pointermove', (event) => {
    if (!compareOverlayDrag || event.pointerId !== compareOverlayDrag.id) return;
    applySplit(event.clientX);
  });
  const endDrag = (event) => {
    if (!compareOverlayDrag || event.pointerId !== compareOverlayDrag.id) return;
    const draggedStage = compareOverlayDrag.stage;
    compareOverlayDrag = null;
    try {
      if (draggedStage.hasPointerCapture?.(event.pointerId)) draggedStage.releasePointerCapture(event.pointerId);
    } catch {
      // The browser may already have released the pointer.
    }
  };
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    stage.addEventListener(type, endDrag);
  }
  divider.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    event.stopPropagation();
    compareSplit = clampCompare(compareSplit + (event.key === 'ArrowRight' ? 0.05 : -0.05), 0.02, 0.98);
    stage.style.setProperty('--split', `${compareSplit * 100}%`);
    divider.setAttribute('aria-valuenow', String(Math.round(compareSplit * 100)));
  });

  wrap.appendChild(stage);

  const dock = document.createElement('div');
  dock.className = 'compare-overlay-dock';
  for (const [letter, image] of [['A', imageA], ['B', imageB]]) {
    const item = document.createElement('div');
    item.className = `compare-overlay-item${keepKeys.has(image.key) ? ' is-keeper' : ''}`;
    item.dataset.compareKey = image.key;
    const letterEl = document.createElement('span');
    letterEl.className = 'compare-overlay-letter';
    letterEl.textContent = letter;
    letterEl.setAttribute('aria-hidden', 'true');
    const name = document.createElement('span');
    name.className = 'compare-name';
    name.textContent = image.name;
    name.title = image.name;
    item.append(letterEl, name);
    if (image.key === suggestedKey) {
      const badge = document.createElement('span');
      badge.className = 'compare-badge';
      badge.textContent = t('compareSuggestedKeep');
      badge.title = t('compareSuggestedKeepHint');
      item.appendChild(badge);
    }
    if (state.hidden.has(image.key)) {
      const badge = document.createElement('span');
      badge.className = 'compare-badge is-hidden';
      badge.textContent = t('duplicatesHidden');
      item.appendChild(badge);
    }
    const pick = createComparePick(image, keepKeys);
    pick.classList.add('compare-overlay-pick');
    item.appendChild(pick);
    if (image.absolutePath && native.available()) {
      const reveal = document.createElement('button');
      reveal.type = 'button';
      reveal.className = 'compare-reveal';
      reveal.textContent = '\u2197';
      reveal.title = t('duplicatesReveal');
      reveal.setAttribute('aria-label', t('duplicatesReveal'));
      reveal.onclick = (event) => {
        event.stopPropagation();
        native.revealInFolder(image.absolutePath).catch(() => {});
      };
      item.appendChild(reveal);
    }
    item.appendChild(createCompareMeta(image));
    dock.appendChild(item);
  }
  wrap.appendChild(dock);
  return wrap;
}

async function renderCompare() {
  const body = elements.compareBody;
  if (!body) return;
  const compareState = duplicatesState.compare;
  if (!compareState) {
    body.replaceChildren();
    return;
  }
  const group = compareState.group;
  const keepKeys = compareState.keepKeys || (compareState.keepKeys = new Set());

  // A pruned/replaced group invalidates the previous zoom, pan and drag.
  const viewKey = compareKeyFor(group);
  if (viewKey !== compareViewKey) {
    compareViewKey = viewKey;
    resetCompareView();
  } else {
    compareDrag = null;
  }

  elements.compareVerdict.textContent = compareVerdict(group);
  clearCompareUrls();
  body.replaceChildren();
  compareOverlayDrag = null;

  const overlayActive = isCompareOverlayActive(compareState);
  body.classList.toggle('is-overlay', overlayActive);
  body.dataset.panes = String(group.length);
  if (compareOverlayButton) {
    compareOverlayButton.hidden = group.length !== 2;
    compareOverlayButton.setAttribute('aria-pressed', String(overlayActive));
  }

  const suggestedKey = suggestedKeepKey(group);

  if (overlayActive) {
    body.appendChild(buildCompareOverlay(group, keepKeys, suggestedKey));
  } else {
  for (const image of group) {
    const isHidden = state.hidden.has(image.key);
    const isKept = keepKeys.has(image.key);
    const pane = document.createElement('div');
    pane.className = `compare-pane${isHidden ? ' is-hidden' : ''}${isKept ? ' is-keeper' : ''}`;
    pane.dataset.imageKey = image.key;
    pane.dataset.compareKey = image.key;

    const media = document.createElement('div');
    media.className = 'compare-media';
    const img = document.createElement('img');
    img.alt = image.name;
    img.loading = 'lazy';
    img.decoding = 'async';
    img.draggable = false;
    media.appendChild(img);
    img.addEventListener('load', () => {
      if (elements.compareDialog.open) applyCompareView();
    });
    loadCompareThumbnail(img, image);
    loadCompareOriginal(img, image);

    const heading = document.createElement('div');
    heading.className = 'compare-heading';
    const name = document.createElement('div');
    name.className = 'compare-name';
    name.textContent = image.name;
    heading.appendChild(name);
    if (image.key === suggestedKey) {
      const badge = document.createElement('span');
      badge.className = 'compare-badge';
      badge.textContent = t('compareSuggestedKeep');
      badge.title = t('compareSuggestedKeepHint');
      heading.appendChild(badge);
    }
    if (isHidden) {
      const badge = document.createElement('span');
      badge.className = 'compare-badge is-hidden';
      badge.textContent = t('duplicatesHidden');
      heading.appendChild(badge);
    }
    const pick = document.createElement('label');
    pick.className = 'compare-pick';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.className = 'compare-picker';
    box.checked = isKept;
    box.setAttribute('aria-label', t('comparePickKeeper'));
    box.addEventListener('change', () => {
      setCompareKeep(image.key, box.checked);
    });
    const pickText = document.createElement('span');
    pickText.textContent = t('comparePickKeeper');
    pick.append(box, pickText);
    heading.appendChild(pick);
    if (image.absolutePath && native.available()) {
      const reveal = document.createElement('button');
      reveal.type = 'button';
      reveal.className = 'compare-reveal';
      reveal.textContent = '\u2197';
      reveal.title = t('duplicatesReveal');
      reveal.setAttribute('aria-label', t('duplicatesReveal'));
      reveal.onclick = (event) => {
        event.stopPropagation();
        native.revealInFolder(image.absolutePath).catch(() => {});
      };
      heading.appendChild(reveal);
    }

    const record = fingerprintCache.get(image.cacheKey) || {};
    const dimensions = record.width > 0 && record.height > 0 ? `${record.width}×${record.height} · ` : '';
    const baseMeta = `${image.path}\n${dimensions}${formatBytes(image.size || 0)}`;
    const meta = document.createElement('div');
    meta.className = 'compare-meta';
    meta.dataset.compareInfo = baseMeta;
    meta.textContent = `${baseMeta} · ${t('compareZoomPercent')(comparePercent())}`;

    pane.append(media, heading, meta);
    body.appendChild(pane);
  }
  }
  applyCompareView();
  updateCompareReviewControls();
}

function compareKeepImages(compareState = duplicatesState.compare) {
  if (!compareState || !compareState.keepKeys) return [];
  return compareState.group.filter((image) => compareState.keepKeys.has(image.key));
}

function compareOtherImages(compareState = duplicatesState.compare) {
  if (!compareState) return [];
  const keepKeys = compareState.keepKeys;
  return compareState.group.filter((image) => !keepKeys || !keepKeys.has(image.key));
}

function setCompareKeep(imageKey, keep) {
  const compareState = duplicatesState.compare;
  if (!compareState) return;
  if (!compareState.keepKeys) compareState.keepKeys = new Set();
  if (keep) compareState.keepKeys.add(imageKey);
  else compareState.keepKeys.delete(imageKey);
  for (const holder of elements.compareBody.querySelectorAll('.compare-pane, .compare-overlay-item')) {
    const selected = compareState.keepKeys.has(holder.dataset.compareKey);
    holder.classList.toggle('is-keeper', selected);
    const box = holder.querySelector('.compare-picker');
    if (box) box.checked = selected;
  }
  for (const tag of elements.compareBody.querySelectorAll('.compare-overlay-tag')) {
    tag.classList.toggle('is-keeper', compareState.keepKeys.has(tag.dataset.compareKey));
  }
  updateCompareReviewControls();
}

function updateCompareReviewControls() {
  const compareState = duplicatesState.compare;
  if (!compareState) return;
  const keepers = compareKeepImages(compareState);
  const others = compareOtherImages(compareState);
  const keepCount = keepers.length;
  if (elements.compareKeeperHint) {
    elements.compareKeeperHint.textContent =
      keepCount > 0
        ? t('compareKeepSummary')(keepCount, compareState.group.length)
        : t('comparePickAtLeastOne');
  }
  const groups = duplicatesState.filteredGroups;
  if (compareGroupIndex < 0 || groups[compareGroupIndex] !== compareState.group) {
    const found = groups.indexOf(compareState.group);
    if (found >= 0) compareGroupIndex = found;
  }
  const trackable =
    compareGroupIndex >= 0 &&
    compareGroupIndex < groups.length &&
    groups[compareGroupIndex] === compareState.group;
  if (elements.compareNav) elements.compareNav.hidden = !trackable;
  if (trackable) {
    if (elements.compareGroupPosition) {
      elements.compareGroupPosition.textContent = t('compareGroupPosition')(compareGroupIndex + 1, groups.length);
    }
    if (elements.comparePrevGroup) elements.comparePrevGroup.disabled = compareGroupIndex <= 0;
    if (elements.compareNextGroup) elements.compareNextGroup.disabled = compareGroupIndex >= groups.length - 1;
  }
  if (elements.compareKeepNext) {
    elements.compareKeepNext.disabled = keepCount === 0;
    elements.compareKeepNext.textContent =
      others.length > 0 ? t('compareHideRestNext')(others.length) : t('compareNextGroup');
  }
  const disposable = others.filter((image) => disposalKind(image));
  const permanent = disposable.some((image) => disposalKind(image) === 'delete');
  if (elements.compareTrashRest) {
    const canDispose = keepCount > 0 && disposable.length > 0;
    elements.compareTrashRest.hidden = !canDispose;
    elements.compareTrashRest.disabled = !canDispose;
    elements.compareTrashRest.textContent = canDispose
      ? permanent
        ? t('compareDeleteRest')(disposable.length)
        : t('compareTrashRest')(disposable.length)
      : '';
  }
}

function moveCompareGroup(delta) {
  if (compareGroupIndex < 0) return;
  const groups = duplicatesState.filteredGroups;
  const nextIndex = compareGroupIndex + delta;
  if (nextIndex < 0 || nextIndex >= groups.length) return;
  const nextGroup = groups[nextIndex];
  openCompare(nextGroup, suggestedKeepKey(nextGroup) || nextGroup[0]?.key || null);
}

function advanceCompareAfter(handledGroup, oldIndex, removed) {
  if (oldIndex < 0) {
    if (elements.compareDialog.open) elements.compareDialog.close();
    return;
  }
  const groups = duplicatesState.filteredGroups;
  const currentIndex = groups.indexOf(handledGroup);
  let nextIndex;
  if (currentIndex >= 0) nextIndex = currentIndex + 1;
  else if (removed) nextIndex = oldIndex;
  else nextIndex = oldIndex + 1;
  if (nextIndex < 0 || nextIndex >= groups.length) {
    if (elements.compareDialog.open) elements.compareDialog.close();
    toast(t('compareFinished'));
    return;
  }
  const nextGroup = groups[nextIndex];
  openCompare(nextGroup, suggestedKeepKey(nextGroup) || nextGroup[0]?.key || null);
}

function keepCompareSelectionAndAdvance() {
  const compareState = duplicatesState.compare;
  if (!compareState) return;
  const keepers = compareKeepImages(compareState);
  if (!keepers.length) return;
  const keepSet = new Set(keepers.map((image) => image.key));
  const handledGroup = compareState.group;
  const oldIndex = compareGroupIndex;
  let changed = false;
  for (const image of compareState.group) {
    if (keepSet.has(image.key)) {
      if (state.hidden.delete(image.key)) changed = true;
    } else if (!state.hidden.has(image.key)) {
      state.hidden.add(image.key);
      changed = true;
    }
  }
  duplicatesState.selected.clear();
  if (changed) persistHiddenState();
  notifyDuplicatesChanged();
  advanceCompareAfter(handledGroup, oldIndex, false);
}

async function trashCompareRest() {
  const compareState = duplicatesState.compare;
  if (!compareState) return;
  const keepers = compareKeepImages(compareState);
  if (!keepers.length) return;
  const keepSet = new Set(keepers.map((image) => image.key));
  const group = compareState.group;
  const others = group.filter((image) => !keepSet.has(image.key));
  const targets = others.filter((image) => disposalKind(image));
  const fallbackHides = others.filter((image) => !disposalKind(image));
  if (!targets.length) {
    if (fallbackHides.length) keepCompareSelectionAndAdvance();
    return;
  }
  const plan = disposalPlan(targets);
  const confirmed = await confirmDisposal(plan);
  if (!confirmed) return;
  const result = await disposeImages(plan.targets);
  const succeeded = result.succeeded;
  let changed = false;
  for (const image of keepers) {
    if (state.hidden.delete(image.key)) changed = true;
  }
  for (const image of succeeded) {
    if (state.hidden.delete(image.key)) changed = true;
  }
  for (const image of fallbackHides) {
    if (!state.hidden.has(image.key)) {
      state.hidden.add(image.key);
      changed = true;
    }
  }
  duplicatesState.selected.clear();
  const oldIndex = compareGroupIndex;
  if (succeeded.length) {
    if (changed) persistHiddenState();
    pruneDuplicates(new Set(succeeded.map((image) => image.key)));
    await refreshSources([...new Set(succeeded.map((image) => image.directoryId))]);
  } else if (changed) {
    persistHiddenState();
  }
  toastDisposal(result);
  notifyDuplicatesChanged();
  if (succeeded.length) advanceCompareAfter(group, oldIndex, true);
}

export function closeCompare() {
  duplicatesState.compare = null;
  compareViewKey = '';
  compareDrag = null;
  compareGroupIndex = -1;
  compareOverlayChoice = null;
  compareSplit = 0.5;
  compareOverlayDrag = null;
  compareZoom = 1;
  comparePanX = 0;
  comparePanY = 0;
  if (compareExpandButton) {
    compareExpandButton.setAttribute('aria-pressed', 'false');
    elements.compareDialog.classList.remove('is-expanded');
  }
  clearCompareUrls();
  elements.compareBody.replaceChildren();
  elements.compareBody.classList.remove('is-overlay');
  applyCompareView();
  if (elements.compareNav) elements.compareNav.hidden = true;
  if (elements.compareKeeperHint) elements.compareKeeperHint.textContent = '';
}

/* -------------------------------------------------- compare interactions -- */

if (compareZoomOutButton) compareZoomOutButton.onclick = () => zoomCompareBy(-COMPARE_ZOOM_STEP);
if (compareZoomInButton) compareZoomInButton.onclick = () => zoomCompareBy(COMPARE_ZOOM_STEP);
if (compareFitButton) compareFitButton.onclick = () => setCompareZoom(1);
if (compareActualButton) {
  compareActualButton.onclick = () => {
    const actual = actualCompareZoom(elements.compareBody?.querySelector('.compare-media img'));
    if (actual) setCompareZoom(actual);
  };
}
if (elements.compareKeepNext) elements.compareKeepNext.onclick = keepCompareSelectionAndAdvance;
if (elements.compareTrashRest) elements.compareTrashRest.onclick = trashCompareRest;
if (elements.comparePrevGroup) elements.comparePrevGroup.onclick = () => moveCompareGroup(-1);
if (elements.compareNextGroup) elements.compareNextGroup.onclick = () => moveCompareGroup(1);
if (compareOverlayButton) {
  compareOverlayButton.onclick = () => {
    compareOverlayChoice = !isCompareOverlayActive();
    renderCompare();
  };
}
if (compareExpandButton) {
  compareExpandButton.onclick = () => {
    const expanded = elements.compareDialog.classList.toggle('is-expanded');
    compareExpandButton.setAttribute('aria-pressed', String(expanded));
    // Expanding a pair switches to the full-width overlay (wipe) layout; the
    // toolbar button can still switch back to side-by-side inside it.
    compareOverlayChoice = null;
    renderCompare();
    // The media boxes changed size, so the pan limits must be recalculated.
    applyCompareView();
  };
}

elements.compareBody.addEventListener(
  'wheel',
  (event) => {
    if (!elements.compareDialog.open || !event.deltaY) return;
    if (!(event.target instanceof Element) || !event.target.closest('.compare-media')) return;
    event.preventDefault();
    setCompareZoom(compareZoom * (event.deltaY < 0 ? 1.2 : 1 / 1.2));
  },
  { passive: false },
);

elements.compareBody.addEventListener('pointerdown', (event) => {
  if (compareZoom <= COMPARE_ZOOM_MIN) return;
  if (compareDrag) return;
  if (event.pointerType === 'mouse' && event.button !== 0) return;
  const media = event.target instanceof Element ? event.target.closest('.compare-media') : null;
  if (!media) return;
  compareDrag = { id: event.pointerId, x: event.clientX, y: event.clientY, panX: comparePanX, panY: comparePanY };
  try {
    elements.compareBody.setPointerCapture(event.pointerId);
  } catch {
    // Pointer capture is best-effort; dragging still tracks inside the body.
  }
  applyCompareView();
});

elements.compareBody.addEventListener('pointermove', (event) => {
  if (!compareDrag || event.pointerId !== compareDrag.id) return;
  comparePanX = compareDrag.panX + (event.clientX - compareDrag.x);
  comparePanY = compareDrag.panY + (event.clientY - compareDrag.y);
  applyCompareView();
});

// Pointer capture may retarget the click to the body, so resolve the media
// under the pointer when the event target itself is no longer the image.
elements.compareBody.addEventListener('dblclick', (event) => {
  const target = event.target instanceof Element ? event.target : null;
  let media = target?.closest('.compare-media') || null;
  if (!media && typeof document.elementsFromPoint === 'function') {
    for (const node of document.elementsFromPoint(event.clientX, event.clientY)) {
      const match = node instanceof Element ? node.closest('.compare-media') : null;
      if (match) {
        media = match;
        break;
      }
    }
  }
  if (!media) return;
  const img = media.querySelector('img');
  if (img) toggleCompareActual(img);
});

function endCompareDrag(event) {
  if (!compareDrag) return;
  if (event && event.pointerId !== compareDrag.id) return;
  const pointerId = compareDrag.id;
  compareDrag = null;
  if (elements.compareBody.hasPointerCapture?.(pointerId)) {
    try {
      elements.compareBody.releasePointerCapture(pointerId);
    } catch {
      // The browser may already have released the pointer.
    }
  }
  applyCompareView();
}

for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  elements.compareBody.addEventListener(type, endCompareDrag);
}

document.addEventListener('keydown', (event) => {
  if (!elements.compareDialog.open) return;
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  const target = event.target;
  if (
    target instanceof Element &&
    (target.closest('input, textarea, select, [contenteditable]') || target.isContentEditable)
  ) {
    return;
  }
  if (event.key === '+' || event.key === '=') {
    event.preventDefault();
    zoomCompareBy(COMPARE_ZOOM_STEP);
  } else if (event.key === '-' || event.key === '_') {
    event.preventDefault();
    zoomCompareBy(-COMPARE_ZOOM_STEP);
  } else if (event.key === '0') {
    event.preventDefault();
    setCompareZoom(1);
  }
});

window.addEventListener('resize', () => {
  if (elements.compareDialog.open) applyCompareView();
});

setCompareRefresher(() => {
  if (elements.compareDialog.open) renderCompare();
});
