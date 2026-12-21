// Duplicate workspace dialog: level filter, chunked group list, batch actions and row thumbnails.

import { confirmDisposal, disposalKind, disposalPlan, disposeImages, duplicatesState, fingerprintCache, notifyDuplicatesChanged, persistHiddenState, pruneDuplicates, scanDuplicates, selectedImages, setDuplicatesStatus, setHidden, setWorkspaceRenderer, similarityInfoForGroup, similarityLevelLabel, suggestedKeepKey, toastDisposal, trashImages } from './duplicate-core.js';
import { closeCompare, openCompare } from './compare.js';
import { confirmAction, elements, objectUrlFor, objectUrls, rememberObjectUrl, state, t, toast } from './state.js';
import { getThumbnail, putThumbnail } from './db.js';
import { fileFor, makeThumbnail } from './media.js';
import { collectImages, refreshSources, renderShell, setImages } from './gallery.js';
import { formatBytes, thumbKeyFor } from './shared.js';
import * as native from './native.js';

/** How many duplicate groups are appended per render chunk. */
const DUPLICATE_GROUP_CHUNK = 30;

/** How many groups the dialog currently shows; kept across action re-renders. */

/** How many groups the dialog currently shows; kept across action re-renders. */
let duplicatesMoreObserver = null;

let duplicateThumbObserver = null;

/** Row image -> { image, glyph } for the lazy duplicate-row thumbnail loader. */

/** Row image -> { image, glyph } for the lazy duplicate-row thumbnail loader. */
const duplicateRowTargets = new WeakMap();

/** Groups currently shown by the similarity-level filter. */

function restoreHidden() {
  if (!state.hidden.size) return;
  state.hidden.clear();
  localStorage.removeItem('hiddenKeys');
  const active = state.directories.filter((directory) => directory.enabled !== false);
  setImages(collectImages(active));
  renderShell();
  renderDuplicatesDialog();
}

/**
 * Drops fingerprint rows (IndexedDB and memory) that no longer match a file in
 * the collected library. Only the directories that were actually read are
 * considered, so disabled or unrelated folders keep their cache.
 */

/** Thumbnail for a duplicate row: memory -> cached 320 -> generate on demand. */
async function rowThumbnailUrl(image) {
  if (image.kind === 'video') return null;
  if (image.thumb && objectUrls.has(image.thumb.key)) return objectUrlFor(image.thumb.key);
  const cachedKey = thumbKeyFor(image.cacheKey, 320);
  const cached = await getThumbnail(cachedKey).catch(() => null);
  if (cached?.blob) return rememberObjectUrl(cachedKey, URL.createObjectURL(cached.blob));
  let poster = null;
  if (image.absolutePath) poster = await native.thumbnail(image.absolutePath, 320).catch(() => null);
  else {
    const file = await fileFor(image).catch(() => null);
    if (file) poster = await makeThumbnail(file, 320).catch(() => null);
  }
  if (!poster) return null;
  putThumbnail(cachedKey, poster, 320);
  return rememberObjectUrl(cachedKey, URL.createObjectURL(poster.blob));
}

function ensureDuplicateThumbObserver() {
  if (duplicateThumbObserver) return duplicateThumbObserver;
  duplicateThumbObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const img = entry.target;
        if (!img.isConnected) {
          duplicateThumbObserver.unobserve(img);
          continue;
        }
        if (entry.isIntersecting) loadDuplicateThumb(img);
        else releaseDuplicateThumb(img);
      }
    },
    { root: elements.duplicatesList, rootMargin: '320px 0px' },
  );
  return duplicateThumbObserver;
}

function loadDuplicateThumb(img) {
  const target = duplicateRowTargets.get(img);
  if (!target) return;
  const state = img.dataset.thumbState;
  if (state === 'loading' || state === 'loaded' || state === 'empty') return;
  img.dataset.thumbState = 'loading';
  rowThumbnailUrl(target.image)
    .then((url) => {
      if (!img.isConnected || img.dataset.thumbState !== 'loading') return;
      if (!url) {
        img.dataset.thumbState = 'empty';
        target.glyph.hidden = false;
        return;
      }
      img.dataset.thumbState = 'loaded';
      img.src = url;
    })
    .catch(() => {
      if (img.dataset.thumbState !== 'loading') return;
      img.dataset.thumbState = 'empty';
      target.glyph.hidden = false;
    });
}

function releaseDuplicateThumb(img) {
  if (!duplicateRowTargets.has(img)) return;
  const state = img.dataset.thumbState;
  if (state === 'released') return;
  if (state === 'loading') {
    // Invalidate the in-flight load so it cannot paint after the row left view.
    img.dataset.thumbState = 'released';
    return;
  }
  if (state !== 'loaded') return;
  img.removeAttribute('src');
  img.dataset.thumbState = 'released';
  const target = duplicateRowTargets.get(img);
  if (target) target.glyph.hidden = false;
}

function createDuplicateRow(image, group) {
  const hidden = state.hidden.has(image.key);
  const suggestedKey = suggestedKeepKey(group);
  const row = document.createElement('div');
  row.className = `duplicate-row${hidden ? ' is-hidden' : ''}`;
  row.onclick = (event) => {
    if (event.target instanceof Element && event.target.closest('input,button')) return;
    openCompare(group, image.key);
  };

  const check = document.createElement('input');
  check.type = 'checkbox';
  check.className = 'duplicate-check';
  check.checked = duplicatesState.selected.has(image.key);
  check.dataset.imageKey = image.key;
  check.setAttribute('aria-label', image.name);
  check.onchange = () => {
    if (check.checked) duplicatesState.selected.add(image.key);
    else duplicatesState.selected.delete(image.key);
    syncDuplicateSelectionDom();
  };

  const thumb = document.createElement('button');
  thumb.type = 'button';
  thumb.className = 'duplicate-thumb';
  thumb.title = t('duplicatesCompare');
  thumb.onclick = () => openCompare(group, image.key);
  const glyph = document.createElement('span');
  glyph.textContent = image.kind === 'video' ? '\u25B6' : '\u25A1';
  const img = document.createElement('img');
  img.alt = '';
  img.decoding = 'async';
  img.addEventListener('load', () => {
    glyph.hidden = true;
  });
  img.addEventListener('error', () => {
    img.dataset.thumbState = 'empty';
    img.removeAttribute('src');
    glyph.hidden = false;
  });
  thumb.append(img, glyph);
  if (image.kind === 'video') {
    img.dataset.thumbState = 'empty';
  } else {
    img.dataset.thumbState = 'idle';
    duplicateRowTargets.set(img, { image, glyph });
    ensureDuplicateThumbObserver().observe(img);
  }

  const info = document.createElement('div');
  info.className = 'duplicate-info';
  const titleRow = document.createElement('div');
  titleRow.className = 'duplicate-title-row';
  const name = document.createElement('div');
  name.className = 'duplicate-name';
  name.textContent = image.name;
  titleRow.appendChild(name);
  if (image.key === suggestedKey) {
    const badge = document.createElement('span');
    badge.className = 'duplicate-badge is-suggested';
    badge.textContent = t('compareSuggestedKeep');
    badge.title = t('compareSuggestedKeepHint');
    titleRow.appendChild(badge);
  }
  if (hidden) {
    const badge = document.createElement('span');
    badge.className = 'duplicate-badge is-hidden';
    badge.textContent = t('duplicatesHidden');
    titleRow.appendChild(badge);
  }
  const detail = document.createElement('div');
  detail.className = 'duplicate-detail';
  const record = fingerprintCache.get(image.cacheKey) || {};
  const dimensions = record.width > 0 && record.height > 0 ? `${record.width}×${record.height} · ` : '';
  detail.textContent = `${image.path} · ${dimensions}${formatBytes(image.size || 0)}`;
  info.append(titleRow, detail);

  row.append(check, thumb, info);
  return row;
}

/** Updates the footer buttons without rebuilding the list (keeps scroll). */

/** Updates the footer buttons without rebuilding the list (keeps scroll). */
function renderDuplicatesActions() {
  if (!elements.duplicatesList) return;
  const selected = selectedImages();
  elements.duplicatesCompareButton.hidden = duplicatesState.running || selected.length < 2;
  elements.duplicatesCompareButton.disabled = selected.length < 2;
  elements.duplicatesCompareButton.textContent = t('duplicatesCompareSelected')(selected.length);
  elements.duplicatesHideSelectedButton.hidden = duplicatesState.running || selected.length === 0;
  elements.duplicatesHideSelectedButton.textContent = t('duplicatesHideSelected')(selected.length);
  const disposable = selected.filter((image) => disposalKind(image));
  const permanent = disposable.some((image) => disposalKind(image) === 'delete');
  elements.duplicatesTrashButton.hidden = duplicatesState.running || disposable.length === 0;
  elements.duplicatesTrashButton.textContent = permanent
    ? t('duplicatesDeleteSelected')(disposable.length)
    : t('duplicatesTrashSelected')(disposable.length);
  renderDuplicatesBatchControls();
}

function renderDuplicatesBatchControls() {
  const selectAll = elements.duplicatesSelectAllButton;
  const keepBest = elements.duplicatesKeepBestButton;
  const keepBestTrash = elements.duplicatesKeepBestTrashButton;
  if (!selectAll || !keepBest) return;
  const available =
    duplicatesState.scanned && !duplicatesState.running && duplicatesState.filteredGroups.length > 0;
  selectAll.hidden = !available;
  keepBest.hidden = !available;
  if (keepBestTrash) keepBestTrash.hidden = !available;
  if (!available) return;
  const selectable = duplicatesState.filteredGroups.flat();
  const allSelected =
    selectable.length > 0 && selectable.every((image) => duplicatesState.selected.has(image.key));
  selectAll.textContent = allSelected ? t('duplicatesClearSelection') : t('duplicatesSelectAll');
  selectAll.dataset.mode = allSelected ? 'clear' : 'all';
  const hideable = duplicatesState.filteredGroups.reduce(
    (total, group) => total + Math.max(0, group.length - 1),
    0,
  );
  keepBest.textContent = t('duplicatesKeepBestAll')(duplicatesState.filteredGroups.length);
  keepBest.disabled = hideable === 0;
  keepBest.dataset.hideable = String(hideable);
  if (keepBestTrash) {
    let canDispose = false;
    let permanent = false;
    for (const group of duplicatesState.filteredGroups) {
      const bestKey = keeperKeyForGroup(group);
      for (const image of group) {
        if (image.key === bestKey) continue;
        const kind = disposalKind(image);
        if (!kind) continue;
        canDispose = true;
        if (kind === 'delete') permanent = true;
      }
    }
    keepBestTrash.hidden = !canDispose;
    keepBestTrash.disabled = !canDispose || hideable === 0;
    keepBestTrash.textContent = permanent
      ? t('duplicatesKeepBestDeleteAll')(duplicatesState.filteredGroups.length)
      : t('duplicatesKeepBestTrashAll')(duplicatesState.filteredGroups.length);
  }
}

function syncDuplicateSelectionDom() {
  const list = elements.duplicatesList;
  if (list) {
    for (const section of list.querySelectorAll('.duplicate-group')) {
      const checks = [...section.querySelectorAll('.duplicate-check')];
      let selectedCount = 0;
      for (const check of checks) {
        const selected = duplicatesState.selected.has(check.dataset.imageKey);
        check.checked = selected;
        if (selected) selectedCount += 1;
      }
      const groupCheck = section.querySelector('.duplicate-group-check');
      if (groupCheck) {
        groupCheck.checked = checks.length > 0 && selectedCount === checks.length;
        groupCheck.indeterminate = selectedCount > 0 && selectedCount < checks.length;
      }
    }
  }
  renderDuplicatesActions();
}

function keeperKeyForGroup(group) {
  return suggestedKeepKey(group) || group[0]?.key || null;
}

function offerHiddenUndo(snapshot, message) {
  toast(message, {
    label: t('undo'),
    onClick: () => {
      state.hidden = new Set(snapshot);
      persistHiddenState();
      renderDuplicatesDialog();
    },
  });
}

async function keepOnePerFilteredGroup() {
  const groups = duplicatesState.filteredGroups.filter((group) => group.length > 1);
  if (!groups.length) return;
  const hideCount = groups.reduce((total, group) => total + group.length - 1, 0);
  const confirmed = await confirmAction(t('confirmKeepBestBatch')(hideCount));
  if (!confirmed) return;
  const snapshot = new Set(state.hidden);
  let changed = false;
  let hidden = 0;
  for (const group of groups) {
    const bestKey = keeperKeyForGroup(group);
    for (const image of group) {
      if (image.key === bestKey) {
        if (state.hidden.has(image.key)) {
          state.hidden.delete(image.key);
          changed = true;
        }
        continue;
      }
      if (!state.hidden.has(image.key)) {
        state.hidden.add(image.key);
        changed = true;
        hidden += 1;
      }
    }
  }
  duplicatesState.selected.clear();
  if (changed) persistHiddenState();
  renderDuplicatesDialog();
  if (hidden) offerHiddenUndo(snapshot, t('duplicatesKeptOne')(hidden));
}

async function keepOnePerFilteredGroupAndTrash() {
  const groups = duplicatesState.filteredGroups.filter((group) => group.length > 1);
  if (!groups.length) return;
  const targets = [];
  const fallbackHides = [];
  const keepers = [];
  for (const group of groups) {
    const bestKey = keeperKeyForGroup(group);
    if (!bestKey) continue;
    keepers.push(bestKey);
    for (const image of group) {
      if (image.key === bestKey) continue;
      if (disposalKind(image)) targets.push(image);
      else fallbackHides.push(image);
    }
  }
  if (!targets.length) {
    if (fallbackHides.length) keepOnePerFilteredGroup();
    return;
  }
  const plan = disposalPlan(targets);
  const confirmed = await confirmDisposal(plan);
  if (!confirmed) return;
  const result = await disposeImages(plan.targets);
  const succeeded = result.succeeded;
  let changed = false;
  for (const key of keepers) {
    if (state.hidden.delete(key)) changed = true;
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
  if (succeeded.length) {
    if (changed) persistHiddenState();
    pruneDuplicates(new Set(succeeded.map((image) => image.key)));
    await refreshSources([...new Set(succeeded.map((image) => image.directoryId))]);
  } else if (changed) {
    persistHiddenState();
  }
  toastDisposal(result);
  notifyDuplicatesChanged();
}

function renderScanningPlaceholder() {
  const wrapper = document.createElement('div');
  wrapper.className = 'duplicates-scanning';
  wrapper.setAttribute('aria-hidden', 'true');
  const orb = document.createElement('div');
  orb.className = 'scan-orb';
  orb.appendChild(document.createElement('span'));
  const caption = document.createElement('p');
  caption.className = 'scan-caption';
  caption.textContent = t('duplicatesScanningHint');
  const skeleton = document.createElement('div');
  skeleton.className = 'scan-skeleton';
  for (let index = 0; index < 4; index += 1) {
    const row = document.createElement('div');
    row.className = 'scan-skeleton-row';
    row.style.setProperty('--s', String(index));
    const thumb = document.createElement('span');
    thumb.className = 'scan-skeleton-thumb';
    const lines = document.createElement('span');
    lines.className = 'scan-skeleton-lines';
    lines.append(document.createElement('i'), document.createElement('i'));
    row.append(thumb, lines);
    skeleton.appendChild(row);
  }
  wrapper.append(orb, caption, skeleton);
  elements.duplicatesList.appendChild(wrapper);
}

function resetDuplicatesForGalleryChange() {
  duplicatesState.scanned = false;
  duplicatesState.cancelled = false;
  duplicatesState.exactGroups = [];
  duplicatesState.similarGroups = [];
  duplicatesState.selected.clear();
  duplicatesState.compare = null;
  duplicatesState.levelFilter = 'all';
  duplicatesState.status = '';
  duplicatesState.galleryId = state.activeGallery;
  duplicatesState.filteredGroups = [];
  duplicatesState.renderedGroups = 0;
  if (elements.compareDialog.open) elements.compareDialog.close();
}

export function renderDuplicatesDialog() {
  if (!elements.duplicatesList) return;
  if (!duplicatesState.running && duplicatesState.galleryId && duplicatesState.galleryId !== state.activeGallery) {
    resetDuplicatesForGalleryChange();
  }
  elements.duplicatesScanButton.disabled = duplicatesState.running;
  elements.duplicatesScanButton.hidden = duplicatesState.running;
  elements.duplicatesScanButton.textContent = duplicatesState.scanned ? t('duplicatesRescan') : t('duplicatesScan');
  elements.duplicatesCancelButton.hidden = !duplicatesState.running;
  elements.duplicatesRestoreButton.hidden = state.hidden.size === 0;
  elements.duplicatesRestoreButton.textContent = t('duplicatesRestore')(state.hidden.size);

  const previousScroll = elements.duplicatesDialog.open ? elements.duplicatesList.scrollTop : 0;
  if (duplicateThumbObserver) duplicateThumbObserver.disconnect();
  if (duplicatesMoreObserver) {
    duplicatesMoreObserver.disconnect();
    duplicatesMoreObserver = null;
  }
  if (duplicatesState.running) {
    for (const button of [
      elements.duplicatesCompareButton,
      elements.duplicatesHideSelectedButton,
      elements.duplicatesTrashButton,
    ]) {
      button.hidden = true;
    }
    duplicatesState.renderedGroups = 0;
    duplicatesState.filteredGroups = [];
    if (elements.duplicatesLevels) elements.duplicatesLevels.replaceChildren();
    elements.duplicatesList.replaceChildren();
    renderScanningPlaceholder();
    renderDuplicatesBatchControls();
    return;
  }

  elements.duplicatesList.replaceChildren();
  if (!duplicatesState.scanned) {
    duplicatesState.renderedGroups = 0;
    duplicatesState.filteredGroups = [];
    if (elements.duplicatesLevels) elements.duplicatesLevels.replaceChildren();
    if (!duplicatesState.status) setDuplicatesStatus(t('duplicatesHint'));
    renderDuplicatesActions();
    return;
  }

  const { exactGroups, similarGroups } = duplicatesState;
  // Selection may point at images that disappeared after a rescan.
  const known = new Set([...exactGroups, ...similarGroups].flat().map((image) => image.key));
  for (const key of [...duplicatesState.selected]) if (!known.has(key)) duplicatesState.selected.delete(key);

  setDuplicatesStatus(
    exactGroups.length || similarGroups.length
      ? t('duplicatesFound')(exactGroups.length, similarGroups.length)
      : t('duplicatesNone'),
  );

  const similarInfo = similarGroups.map((group) => ({ group, info: similarityInfoForGroup(group) }));
  const levelCounts = {
    all: exactGroups.length + similarGroups.length,
    exact: exactGroups.length,
    high: 0,
    medium: 0,
    low: 0,
  };
  for (const item of similarInfo) levelCounts[item.info.level] += 1;
  if (duplicatesState.levelFilter !== 'all' && levelCounts[duplicatesState.levelFilter] === 0) {
    duplicatesState.levelFilter = 'all';
  }
  const filter = duplicatesState.levelFilter;
  if (elements.duplicatesLevels) {
    elements.duplicatesLevels.replaceChildren();
    for (const [id, label, count] of [
      ['all', t('similarityLevelAll'), levelCounts.all],
      ['exact', t('similarityLevelExact'), levelCounts.exact],
      ['high', t('similarityLevelHigh'), levelCounts.high],
      ['medium', t('similarityLevelMedium'), levelCounts.medium],
      ['low', t('similarityLevelLow'), levelCounts.low],
    ]) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `chip-button duplicates-level-chip${id === filter ? ' active' : ''}`;
      chip.textContent = `${label} ${count}`;
      chip.setAttribute('aria-pressed', String(id === filter));
      chip.disabled = id !== 'all' && count === 0;
      chip.onclick = () => {
        if (duplicatesState.levelFilter === id) return;
        duplicatesState.levelFilter = id;
        duplicatesState.renderedGroups = 0;
        renderDuplicatesDialog();
      };
      elements.duplicatesLevels.appendChild(chip);
    }
  }

  let appendSequence = 0;
  const appendGroup = (heading, items, level) => {
    const section = document.createElement('div');
    section.className = 'duplicate-group';
    section.dataset.level = level || 'exact';
    section.style.setProperty('--enter-delay', `${Math.min(appendSequence, 12) * 18}ms`);
    appendSequence += 1;
    const head = document.createElement('div');
    head.className = 'duplicate-group-head';
    const title = document.createElement('span');
    title.className = 'duplicate-group-title';
    const select = document.createElement('input');
    select.type = 'checkbox';
    select.className = 'duplicate-group-check';
    select.setAttribute('aria-label', t('duplicatesSelectGroup'));
    const selectedCount = items.filter((image) => duplicatesState.selected.has(image.key)).length;
    select.checked = selectedCount === items.length;
    select.indeterminate = selectedCount > 0 && selectedCount < items.length;
    select.onchange = () => {
      for (const image of items) {
        if (select.checked) duplicatesState.selected.add(image.key);
        else duplicatesState.selected.delete(image.key);
      }
      syncDuplicateSelectionDom();
    };
    const label = document.createElement('span');
    label.className = 'duplicate-group-label';
    label.textContent = heading;
    title.append(select, label);
    const visibleCount = items.filter((image) => !state.hidden.has(image.key)).length;
    if (items.length > 1 && visibleCount === 1) {
      const handled = document.createElement('span');
      handled.className = 'duplicate-group-state';
      handled.textContent = t('duplicatesGroupHandled');
      title.appendChild(handled);
    }
    const compare = document.createElement('button');
    compare.type = 'button';
    compare.className = 'text-button duplicate-group-compare';
    compare.textContent = t('duplicatesCompare');
    compare.onclick = () => openCompare(items, suggestedKeepKey(items) || items[0]?.key || null);
    head.append(title, compare);
    section.appendChild(head);
    items.forEach((image) => section.appendChild(createDuplicateRow(image, items)));
    elements.duplicatesList.appendChild(section);
  };

  const levelOrder = { high: 0, medium: 1, low: 2 };
  const distanceRank = (info) => (Number.isFinite(info.distance) ? info.distance : 99);
  const visibleExact = filter === 'all' || filter === 'exact' ? exactGroups : [];
  const visibleSimilar =
    filter === 'all' ? similarInfo : filter === 'exact' ? [] : similarInfo.filter((item) => item.info.level === filter);
  visibleSimilar.sort(
    (left, right) =>
      levelOrder[left.info.level] - levelOrder[right.info.level] ||
      distanceRank(left.info) - distanceRank(right.info) ||
      right.group.length - left.group.length,
  );
  const entries = [
    ...visibleExact.map((items) => {
      const wasted = items.slice(1).reduce((total, image) => total + (image.size || 0), 0);
      return { heading: t('exactGroup')(items.length, formatBytes(wasted)), items, level: 'exact' };
    }),
    ...visibleSimilar.map(({ group: items, info }) => ({
      heading: `${t('similarGroup')(items.length)} · ${similarityLevelLabel(info.level)}（${t('similarityDistance')(
        Number.isFinite(info.distance) ? info.distance : '?',
      )}）`,
      items,
      level: info.level,
    })),
  ];
  duplicatesState.filteredGroups = entries.map((entry) => entry.items);

  // Thousands of duplicate groups must not build thousands of rows (and their
  // thumbnails) in one synchronous pass. Append a chunk and let the scroll
  // container pull in the next one when its sentinel approaches.
  const renderMoreButton = () => {
    if (duplicatesMoreObserver) {
      duplicatesMoreObserver.disconnect();
      duplicatesMoreObserver = null;
    }
    if (duplicatesState.renderedGroups >= entries.length) return;
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'text-button duplicates-more';
    more.textContent = t('duplicatesLoadMore')(duplicatesState.renderedGroups, entries.length);
    const observer = new IntersectionObserver(
      (observed) => {
        if (observed.some((entry) => entry.isIntersecting)) activate();
      },
      { root: elements.duplicatesList, rootMargin: '400px 0px' },
    );
    const activate = () => {
      observer.disconnect();
      if (duplicatesMoreObserver === observer) duplicatesMoreObserver = null;
      more.remove();
      loadMore();
    };
    more.onclick = activate;
    duplicatesMoreObserver = observer;
    elements.duplicatesList.appendChild(more);
    observer.observe(more);
  };

  const loadMore = () => {
    const next = Math.min(entries.length, duplicatesState.renderedGroups + DUPLICATE_GROUP_CHUNK);
    for (let index = duplicatesState.renderedGroups; index < next; index += 1) {
      appendGroup(entries[index].heading, entries[index].items, entries[index].level);
    }
    duplicatesState.renderedGroups = next;
    renderMoreButton();
  };

  const initial = Math.min(entries.length, Math.max(DUPLICATE_GROUP_CHUNK, duplicatesState.renderedGroups));
  for (let index = 0; index < initial; index += 1) {
    appendGroup(entries[index].heading, entries[index].items, entries[index].level);
  }
  duplicatesState.renderedGroups = initial;
  renderMoreButton();
  renderDuplicatesActions();
  if (previousScroll > 0) elements.duplicatesList.scrollTop = previousScroll;
}

elements.duplicatesButton.onclick = () => {
  elements.duplicatesDialog.showModal();
  renderDuplicatesDialog();
};
elements.duplicatesScanButton.onclick = () => scanDuplicates();
elements.duplicatesCancelButton.onclick = () => {
  duplicatesState.cancelled = true;
  setDuplicatesStatus(t('duplicatesCancelled'));
};
elements.duplicatesSelectAllButton.onclick = () => {
  const selectable = duplicatesState.filteredGroups.flat();
  if (!selectable.length) return;
  const allSelected = selectable.every((image) => duplicatesState.selected.has(image.key));
  if (allSelected) duplicatesState.selected.clear();
  else for (const image of selectable) duplicatesState.selected.add(image.key);
  syncDuplicateSelectionDom();
};
elements.duplicatesKeepBestButton.onclick = () => {
  keepOnePerFilteredGroup();
};
elements.duplicatesKeepBestTrashButton.onclick = () => {
  keepOnePerFilteredGroupAndTrash();
};
elements.duplicatesRestoreButton.onclick = () => restoreHidden();
elements.duplicatesCompareButton.onclick = () => {
  const selected = selectedImages();
  if (selected.length >= 2) openCompare(selected, selected[0].key);
};
elements.duplicatesHideSelectedButton.onclick = () => {
  const selected = selectedImages();
  if (!selected.length) return;
  const snapshot = new Set(state.hidden);
  const newlyHidden = selected.filter((image) => !state.hidden.has(image.key)).length;
  if (!setHidden(selected, true)) return;
  duplicatesState.selected.clear();
  renderDuplicatesDialog();
  if (newlyHidden) offerHiddenUndo(snapshot, t('duplicatesHiddenCount')(newlyHidden));
};
elements.duplicatesTrashButton.onclick = async () => {
  const targets = selectedImages().filter((image) => disposalKind(image));
  if (!targets.length) return;
  await trashImages(targets);
  renderDuplicatesDialog();
};
elements.compareDialog.addEventListener('close', closeCompare);
elements.duplicatesDialog.addEventListener('close', () => {
  // The groups live in duplicatesState; releasing the row DOM frees the
  // decoded thumbnails while the dialog is closed.
  if (duplicateThumbObserver) duplicateThumbObserver.disconnect();
  if (duplicatesMoreObserver) {
    duplicatesMoreObserver.disconnect();
    duplicatesMoreObserver = null;
  }
  duplicatesState.renderedGroups = 0;
  duplicatesState.filteredGroups = [];
  duplicatesState.levelFilter = 'all';
  if (elements.duplicatesLevels) elements.duplicatesLevels.replaceChildren();
  elements.duplicatesList.replaceChildren();
  renderDuplicatesBatchControls();
});

setWorkspaceRenderer(renderDuplicatesDialog);
