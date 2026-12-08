// Chrome, Edge and Firefox cannot show HEIC/HEIF (iPhone photos) in <img>, so they are decoded here, in memory
// (nothing is written to disk):
//   1. With the GPU's HEVC decoder through WebCodecs when available (src/heic-hw.js): tens of milliseconds.
//   2. Otherwise with libheif compiled to WebAssembly, in worker threads (src/heic-worker.js): seconds per photo.
// HEIC files also carry a small embedded thumbnail (~320 px). It is decoded first in the viewer, as a placeholder
// while the full image decodes, and used for grid thumbnails when only libheif is available.
//
// Decodes are queued by priority: the viewer's placeholder, the image being viewed, its neighbours (prefetch),
// then grid thumbnails. Results are ImageBitmaps, drawn straight to a canvas (no re-encoding).
import { parseHeif, singleImageHeif } from './heif-parse.js';
import { hwDecode, hwSupported } from './heic-hw.js';

const HEIC_MIME = new Set(['image/heic', 'image/heif', 'image/heic-sequence', 'image/heif-sequence']);
export const isHeicMime = (mime) => HEIC_MIME.has(mime);

export const PRIORITY = { preview: 0, view: 1, prefetch: 2, thumb: 3 };

// Runs at most n tasks at once, lowest prio() first. prio is read when a task is picked, so a queued prefetch can
// be promoted when the user opens that image.
function limiter(n) {
  const queue = [];
  let active = 0;
  const next = () => {
    while (active < n && queue.length) {
      let best = 0;
      for (let i = 1; i < queue.length; i++) if (queue[i].prio() < queue[best].prio()) best = i;
      const [t] = queue.splice(best, 1);
      active++;
      Promise.resolve().then(t.fn).then(t.resolve, t.reject).finally(() => { active--; next(); });
    }
  };
  return (prio, fn) => new Promise((resolve, reject) => { queue.push({ prio, fn, resolve, reject }); next(); });
}
const hwQueue = limiter(2);

// ---------- the browser's own decoder ----------
// Safari (iPhone, iPad, Mac) shows HEIC itself: there createImageBitmap() decodes it in a moment, with no 100 MB
// WebAssembly decode that a phone may not have the memory for. Other browsers reject it at once; after a first
// rejection (and no success) it is not tried again.
let nativeOk = null; // null = unknown, true = works, false = not supported
async function nativeDecode(blob, maxSide) {
  let bmp;
  try {
    bmp = await createImageBitmap(blob);
  } catch (e) {
    if (nativeOk === null) nativeOk = false;
    throw e;
  }
  nativeOk = true;
  const scale = maxSide ? Math.min(1, maxSide / Math.max(bmp.width, bmp.height)) : 1;
  if (scale === 1) return bmp;
  try {
    return await createImageBitmap(bmp, { resizeWidth: Math.round(bmp.width * scale), resizeHeight: Math.round(bmp.height * scale), resizeQuality: 'medium' });
  } finally { bmp.close(); }
}

// ---------- libheif worker pool ----------
// A small pool of workers, each with its own libheif instance (~1.4 MB WASM, compiled once per worker, created on
// first use). Decoding a 12 MP photo needs ~100 MB of worker memory at peak, so the pool stays small.
const POOL_SIZE = Math.max(1, Math.min(2, (navigator.hardwareConcurrency || 2) - 1));
const workers = []; // { worker, busy, fail }
const pending = new Map(); // id -> { resolve, reject }
let nextId = 0;
const TIMEOUT_MS = 60000;

function spawn() {
  const worker = new Worker(new URL('./heic-worker.js', import.meta.url), { type: 'module' });
  const slot = { worker, busy: false, fail: null };
  worker.onmessage = ({ data }) => {
    const p = pending.get(data.id);
    pending.delete(data.id);
    if (p) (data.bitmap ? p.resolve(data.bitmap) : p.reject(new Error(data.error)));
  };
  // An uncaught error inside the worker (or a decode that never answers) would leave its task waiting forever:
  // fail that task and replace the worker, whose libheif state may be broken.
  worker.onerror = (e) => { e.preventDefault?.(); slot.fail?.(new Error(e.message || 'HEIC worker error')); };
  workers.push(slot);
  return slot;
}
function retire(slot) {
  slot.worker.terminate();
  workers.splice(workers.indexOf(slot), 1);
}

const waiting = []; // { prio: () => number, buffer, maxSide, resolve, reject }
function pump() {
  while (waiting.length) {
    const slot = workers.find((w) => !w.busy) || (workers.length < POOL_SIZE ? spawn() : null);
    if (!slot) return;
    let best = 0;
    for (let i = 1; i < waiting.length; i++) if (waiting[i].prio() < waiting[best].prio()) best = i;
    const [task] = waiting.splice(best, 1);
    slot.busy = true;
    run(slot, task).finally(() => { slot.busy = false; pump(); });
  }
}
async function run(slot, task) {
  let timer;
  try {
    const id = nextId++;
    const done = new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      slot.fail = (err) => { pending.delete(id); retire(slot); reject(err); };
      timer = setTimeout(() => slot.fail(new Error('HEIC decode timed out')), TIMEOUT_MS);
    });
    slot.worker.postMessage({ id, buffer: task.buffer, maxSide: task.maxSide }, [task.buffer]);
    task.resolve(await done);
  } catch (e) { task.reject(e); } finally { clearTimeout(timer); slot.fail = null; }
}
// HEIF file (ArrayBuffer, transferred) -> ImageBitmap of its primary image, via libheif.
function libheifDecode(buffer, prio, maxSide) {
  return new Promise((resolve, reject) => {
    waiting.push({ prio, buffer, maxSide, resolve, reject });
    pump();
  });
}

// HEIC blob -> ImageBitmap, optionally scaled down so its longest side is maxSide (caller closes it).
// which: 'primary' = the full image; 'thumb' = the embedded thumbnail (throws if there is none);
//        'auto' = the full image when the GPU can decode it, else the embedded thumbnail (for small previews).
// priority may be a function (see limiter). Throws if the file cannot be decoded.
export async function decodeHeic(blob, priority = PRIORITY.view, maxSide = 0, which = 'primary') {
  const prio = typeof priority === 'function' ? priority : () => priority;
  if (nativeOk !== false) {
    // The embedded thumbnail is only worth it when the full image is slow to decode: not with a native decoder.
    if (which === 'thumb' && nativeOk) throw new Error('Native decoding: no separate thumbnail');
    if (which !== 'thumb') {
      try { return await nativeDecode(blob, maxSide); } catch { /* not supported here, or a damaged file: below */ }
    }
  }
  const buffer = await blob.arrayBuffer();
  let info = null;
  try { info = parseHeif(buffer); } catch { /* not readable here: libheif decides */ }
  let img = info?.primary;
  if (which === 'thumb') {
    img = info?.thumb;
    if (!img) throw new Error('No embedded thumbnail');
  } else if (which === 'auto' && info?.thumb && !(img && await hwSupported(img))) {
    img = info.thumb;
  }
  if (img && await hwSupported(img)) {
    try { return await hwQueue(prio, () => hwDecode(img, maxSide)); } catch { /* fall back to libheif */ }
  }
  if (img && img !== info.primary && img.tiles.length === 1) return libheifDecode(singleImageHeif(img), prio, maxSide);
  if (which === 'thumb') throw new Error('Embedded thumbnail not decodable');
  return libheifDecode(buffer, prio, maxSide);
}

// ---------- viewer cache ----------
// Full-size images for the viewer, by media id: the current one plus prefetched neighbours, each with its embedded
// thumbnail (placeholder) and the fetched file. A 12 MP bitmap takes ~48 MB, so only a few are kept.
const MAX_CACHED = 3;
const cache = new Map(); // id -> { blob: Promise<Blob|null>, priority, full?: Promise<ImageBitmap|null>, preview?: ... }
const closeLater = (p) => p?.then((b) => b?.close());

function entryFor(id, src) {
  let e = cache.get(id);
  if (e) { cache.delete(id); cache.set(id, e); return e; } // mark as recently used
  e = { blob: fetch(src).then((r) => (r.ok ? r.blob() : null)).catch(() => null), priority: Infinity };
  cache.set(id, e);
  while (cache.size > MAX_CACHED) {
    const [oldId, old] = cache.entries().next().value;
    cache.delete(oldId);
    closeLater(old.full); closeLater(old.preview);
  }
  return e;
}

// Returns a cached/decoding ImageBitmap of a HEIC media item, or null on failure. Do not close the result:
// the cache owns it (draw it to a canvas right away; evicting it later does not affect what was drawn).
export function heicBitmap(id, src, priority = PRIORITY.view) {
  const e = entryFor(id, src);
  e.priority = Math.min(e.priority, priority);
  e.full ||= (async () => {
    try { const b = await e.blob; return b && await decodeHeic(b, () => e.priority); } catch { return null; }
  })();
  return e.full;
}

// The item's embedded thumbnail (small, decodes fast), or null if it has none. Same ownership as heicBitmap.
export function heicPreview(id, src) {
  const e = entryFor(id, src);
  e.preview ||= (async () => {
    try { const b = await e.blob; return b && await decodeHeic(b, PRIORITY.preview, 0, 'thumb'); } catch { return null; }
  })();
  return e.preview;
}

export function clearHeic() {
  for (const e of cache.values()) { closeLater(e.full); closeLater(e.preview); }
  cache.clear();
}
