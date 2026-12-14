/** Masonry (2-column) layout for consecutive post images. */

import { getImageOptimize } from './settings.js';

const GAP = 6;
const dirty = new Set();
const widths = new WeakMap();
let scheduled = false;
let resizeObserver = null;
let enabled = true;

function imageDims(item) {
  const img = item.tagName === 'IMG' ? item : item.querySelector('img');
  if (!img) return null;
  const w = img.naturalWidth || Number(img.getAttribute('width')) || 0;
  const h = img.naturalHeight || Number(img.getAttribute('height')) || 0;
  return w > 0 && h > 0 ? { w, h } : null;
}

function layout(grid) {
  const items = [...grid.children];
  const width = grid.clientWidth;
  widths.set(grid, width);
  if (items.length < 2 || !width) return;
  const colW = (width - GAP) / 2;
  const heights = [0, 0];
  grid.classList.add('is-masonry');
  for (const item of items) {
    const dims = imageDims(item);
    const col = heights[0] <= heights[1] ? 0 : 1;
    item.style.left = `${col === 0 ? 0 : colW + GAP}px`;
    item.style.top = `${heights[col]}px`;
    // Measured height includes captions (Flickr source link); ratio is fallback.
    const fallback = dims ? dims.h * (Math.min(dims.w, colW) / dims.w) : colW * 1.3;
    heights[col] += (item.offsetHeight || fallback) + GAP;
  }
  grid.style.height = `${Math.max(heights[0], heights[1]) - GAP}px`;
}

function flush() {
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(() => {
    scheduled = false;
    const grids = [...dirty];
    dirty.clear();
    for (const grid of grids) if (grid.isConnected) layout(grid);
  });
}

function schedule(grid) {
  if (!grid || !enabled) return;
  dirty.add(grid);
  resizeObserver?.observe(grid);
  flush();
}

function applySetting() {
  enabled = getImageOptimize();
  for (const grid of document.querySelectorAll('.post-image-grid')) {
    if (enabled) {
      schedule(grid);
      continue;
    }
    grid.classList.remove('is-masonry');
    grid.style.height = '';
    for (const item of grid.children) {
      item.style.left = '';
      item.style.top = '';
    }
  }
}

export function wireImageGrids() {
  enabled = getImageOptimize();
  window.addEventListener('voz:settings', applySetting);
  if ('ResizeObserver' in window) {
    resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (widths.get(entry.target) !== entry.target.clientWidth) schedule(entry.target);
      }
    });
  } else {
    window.addEventListener('resize', () => document.querySelectorAll('.post-image-grid').forEach(schedule));
  }
  document.addEventListener('load', (event) => {
    if (event.target instanceof HTMLImageElement) schedule(event.target.closest('.post-image-grid'));
  }, true);
  new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      if (mutation.target instanceof Element) schedule(mutation.target.closest('.post-image-grid'));
      for (const node of mutation.addedNodes) {
        if (node.nodeType !== 1) continue;
        if (node.matches?.('.post-image-grid')) schedule(node);
        else node.querySelectorAll?.('.post-image-grid').forEach(schedule);
      }
    }
  }).observe(document.body, { childList: true, subtree: true });
  document.querySelectorAll('.post-image-grid').forEach(schedule);
}
