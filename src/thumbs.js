// Thumbnails are rendered in the browser from the (decrypted) media stream and kept only in memory
// as blob URLs. Nothing is written to disk; clearThumbs() revokes them on lock or folder change.
//
// JPEGs first try the preview the camera embedded in the EXIF data (/api/thumb reads only the file's head), which
// is near-instant. When that preview is too small to look sharp it is shown at once and the full photo is decoded
// later, after every card on screen has something.
//
// Scheduling: embedded previews, full images and videos have separate slots (a <video> seek is much heavier than an
// image decode). Every card asks for its thumbnail as soon as it mounts, so the whole page fills in the background.
// Among queued requests, cards on screen go first, then cards still without any picture, then grid order (top
// down). A request whose cards all unmounted before it started is dropped.
//
// Keeping the page smooth: decoding, scaling and JPEG encoding run in Web Workers (src/thumb-worker.js); only video
// seeks and HEIC decodes start on the main thread. Cards on screen get every slot; the background fill uses at most
// BG_SLOTS, starts each task when the browser is idle, and pauses while the user scrolls.
import { PRIORITY, clearHeic, decodeHeic, isHeicMime } from './heic.js';

const W = 480, H = 270;
const SLOTS = { quick: 6, image: 4, video: 2 };
const BG_SLOTS = { quick: 2, image: 1, video: 1 };
const SCROLL_PAUSE_MS = 250;
const SHARP_W = 320; // an embedded preview at least this wide (once rotated) is kept as the final thumbnail
const cache = new Map(); // id -> entry { promise, task, watchers, partial, listeners }
const queues = { quick: [], image: [], video: [] };
const active = { quick: 0, image: 0, video: 0 };
let generation = 0, seq = 0;

const isVisible = (task) => { for (const w of task.entry.watchers) if (w()) return true; return false; };
// Higher runs first: on screen, then still blank; ties in request order (cards mount in grid order, so the
// background fill goes from the top of the page down).
const rank = (t) => (isVisible(t) ? 2 : 0) + (t.entry.partial ? 0 : 1);

let lastScroll = 0;
const retry = { quick: 0, image: 0, video: 0 }; // pending setTimeout of a paused background fill
if (typeof window !== 'undefined') {
  // Cards that scrolled into view start right away (once their observers have reported), not when a slot frees up.
  let scrollPump = 0;
  const onScroll = () => {
    lastScroll = performance.now();
    if (!scrollPump) scrollPump = setTimeout(() => { scrollPump = 0; for (const lane of Object.keys(queues)) pump(lane); }, 100);
  };
  window.addEventListener('scroll', onScroll, { capture: true, passive: true }); // also inner scroll boxes
  window.addEventListener('wheel', onScroll, { passive: true });
}
const idle = (fn) => (typeof requestIdleCallback === 'function' ? requestIdleCallback(fn, { timeout: 1000 }) : setTimeout(fn, 50));

function pump(lane) {
  const q = queues[lane];
  while (active[lane] < SLOTS[lane] && q.length) {
    let best = 0, bestRank = rank(q[0]);
    for (let i = 1; i < q.length; i++) {
      const r = rank(q[i]);
      if (r > bestRank || (r === bestRank && q[i].seq < q[best].seq)) { best = i; bestRank = r; }
    }
    const background = bestRank < 2;
    if (background) {
      if (active[lane] >= BG_SLOTS[lane]) return;
      const wait = lastScroll + SCROLL_PAUSE_MS - performance.now();
      if (wait > 0) {
        if (!retry[lane]) retry[lane] = setTimeout(() => { retry[lane] = 0; pump(lane); }, wait + 10);
        return;
      }
    }
    const [task] = q.splice(best, 1);
    task.entry.task = null;
    active[lane]++;
    const run = () => task.run().finally(() => { active[lane]--; pump(lane); });
    if (background) idle(run); else run();
  }
}

// ---------- worker pool ----------
const POOL = Math.max(1, Math.min(2, (navigator.hardwareConcurrency || 2) - 1));
const workers = [];
const calls = new Map(); // id -> resolve
let nextCall = 0, nextWorker = 0, workersBroken = typeof OffscreenCanvas !== 'function' || typeof Worker !== 'function';
function callWorker(msg, transfer = []) {
  if (workersBroken) return Promise.resolve(null);
  try {
    if (workers.length < POOL) {
      const w = new Worker(new URL('./thumb-worker.js', import.meta.url), { type: 'module' });
      w.onmessage = ({ data }) => { const r = calls.get(data.id); calls.delete(data.id); r?.(data); };
      w.onerror = (e) => { e.preventDefault?.(); workersBroken = true; for (const r of calls.values()) r(null); calls.clear(); };
      workers.push(w);
    }
    const id = nextCall++;
    return new Promise((resolve) => {
      calls.set(id, resolve);
      workers[nextWorker++ % workers.length].postMessage({ ...msg, id }, transfer);
    });
  } catch { workersBroken = true; return Promise.resolve(null); }
}
const toUrl = (blob) => (blob ? URL.createObjectURL(blob) : null);
const absolute = (src) => new URL(src, location.href).href;

// Covers an ImageBitmap (closed here) in a worker, or on the main thread when workers are unavailable.
async function coverBitmap(bmp) {
  const r = await callWorker({ op: 'bitmap', bitmap: bmp }, [bmp]);
  if (r) return r.blob ? toUrl(r.blob) : null;
  try { return await coverBlob(bmp, bmp.width, bmp.height); } finally { bmp.close(); }
}

// Draws `source` (sw x sh, stored with EXIF `orientation`) to cover the W x H thumbnail.
function coverBlob(source, sw, sh, orientation = 1) {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
  const swap = orientation >= 5; // 5-8 are rotated by 90 degrees
  const ow = swap ? sh : sw, oh = swap ? sw : sh; // upright size
  const scale = Math.max(W / ow, H / oh);
  ctx.translate(W / 2, H / 2);
  ctx.scale(scale, scale);
  // EXIF orientations 2-8 as rotate/flip about the centre.
  const [rot, flip] = [[0, 1], [0, -1], [180, 1], [180, -1], [90, -1], [90, 1], [270, -1], [270, 1]][orientation - 1] || [0, 1];
  ctx.rotate((rot * Math.PI) / 180);
  ctx.scale(flip, 1);
  ctx.drawImage(source, -sw / 2, -sh / 2, sw, sh);
  return new Promise((resolve) => canvas.toBlob((b) => resolve(b ? URL.createObjectURL(b) : null), 'image/jpeg', 0.82));
}

// Audio has no picture: only its duration is read (from the metadata at the start of the file).
function audioThumb(src) {
  return new Promise((resolve) => {
    const a = new Audio();
    a.preload = 'metadata';
    let done = false;
    const finish = (duration) => {
      if (done) return;
      done = true; clearTimeout(timer);
      a.removeAttribute('src'); a.load();
      resolve({ url: null, duration });
    };
    const timer = setTimeout(() => finish(null), 15000);
    a.addEventListener('loadedmetadata', () => finish(Number.isFinite(a.duration) ? a.duration : null));
    a.addEventListener('error', () => finish(null));
    a.src = src;
  });
}

function videoThumb(src) {
  return new Promise((resolve) => {
    const v = document.createElement('video');
    v.muted = true; v.preload = 'metadata'; v.playsInline = true;
    let duration = null, done = false;
    const finish = (url) => {
      if (done) return;
      done = true; clearTimeout(timer);
      v.removeAttribute('src'); v.load();
      resolve({ url, duration });
    };
    const timer = setTimeout(() => finish(null), 20000);
    v.addEventListener('loadedmetadata', () => {
      duration = Number.isFinite(v.duration) ? v.duration : null;
      v.currentTime = duration ? Math.min(duration * 0.1, 10) : 0.1;
    });
    v.addEventListener('seeked', async () => {
      if (done) return;
      if (!v.videoWidth) return finish(null);
      let url = null;
      try { url = await coverBitmap(await createImageBitmap(v)); } catch { /* no frame */ }
      finish(url);
    });
    v.addEventListener('error', () => finish(null));
    v.src = src;
  });
}

// Formats that can hold an animation. GIF is assumed animated when the browser cannot tell.
const ANIMATABLE = new Set(['image/gif', 'image/webp', 'image/png', 'image/apng', 'image/avif']);
async function isAnimated(blob, mime) {
  if (!ANIMATABLE.has(mime)) return false;
  if (typeof ImageDecoder === 'function') {
    let d;
    try {
      d = new ImageDecoder({ data: await blob.arrayBuffer(), type: mime });
      await d.tracks.ready;
      const t = d.tracks.selectedTrack;
      return !!t && (t.animated || t.frameCount > 1);
    } catch { /* fall through */ } finally { try { d?.close(); } catch { /* ignore */ } }
  }
  return mime === 'image/gif';
}

// Decodes off the main thread (createImageBitmap); <img> is only the fallback, e.g. for SVG.
async function decodeImage(blob) {
  try {
    const bmp = await createImageBitmap(blob);
    return { source: bmp, w: bmp.width, h: bmp.height, close: () => bmp.close() };
  } catch { /* fall back */ }
  const tmp = URL.createObjectURL(blob);
  const img = new Image();
  img.src = tmp;
  try {
    await img.decode();
    return { source: img, w: img.naturalWidth, h: img.naturalHeight, close: () => {} };
  } catch { return null; } finally { URL.revokeObjectURL(tmp); }
}

// The camera's embedded preview of a JPEG: { url, width } or null when the file has none.
async function embeddedThumb(src) {
  const r = await callWorker({ op: 'url', url: absolute(src.replace('/api/media/', '/api/thumb/')), embedded: true });
  if (r) return r.blob ? { url: toUrl(r.blob), width: r.width } : null;
  let bmp;
  try {
    const res = await fetch(src.replace('/api/media/', '/api/thumb/'));
    if (!res.ok) return null;
    const orientation = Number(res.headers.get('X-Orientation')) || 1;
    bmp = await createImageBitmap(await res.blob(), { imageOrientation: 'none' });
    const url = await coverBlob(bmp, bmp.width, bmp.height, orientation);
    return url && { url, width: orientation >= 5 ? bmp.height : bmp.width };
  } catch { return null; } finally { bmp?.close(); }
}

async function imageThumb(src, mime) {
  const none = { url: null, duration: null, animated: false };
  if (!isHeicMime(mime)) {
    const r = await callWorker({ op: 'url', url: absolute(src), mime });
    if (r?.blob) return { url: toUrl(r.blob), duration: null, animated: !!r.animated };
    if (r?.error === 'http') return none;
    // Worker missing, or the browser cannot decode it in a worker (e.g. SVG): main-thread path below.
  }
  let blob;
  try {
    const res = await fetch(src);
    if (!res.ok) return none;
    blob = await res.blob();
  } catch { return none; }
  if (isHeicMime(mime)) {
    // Decoded straight to a bitmap (lowest priority: an image being viewed is decoded first). The photo's embedded
    // thumbnail (one small HEVC tile) is used whenever there is one, even with hardware decoding: the full photo is
    // a grid of ~48 tiles. Files without one fall back to the full image.
    let bmp;
    try {
      bmp = await decodeHeic(blob, PRIORITY.thumb, 2 * W, 'thumb')
        .catch(() => decodeHeic(blob, PRIORITY.thumb, 2 * W, 'auto'));
      const url = await coverBitmap(bmp);
      bmp = null; // closed by coverBitmap
      return { url, duration: null, animated: false };
    } catch { return none; } finally { bmp?.close(); }
  }
  const [animated, img] = await Promise.all([isAnimated(blob, mime), decodeImage(blob)]);
  if (!img) return { ...none, animated };
  try {
    return { url: await coverBlob(img.source, img.w, img.h), duration: null, animated };
  } finally { img.close(); }
}

// Requests the thumbnail of `id`. `visible` () => boolean tells the scheduler whether the asking card is on screen;
// `onPartial(url)` receives a blurry early picture when one is shown before the final thumbnail.
// Returns { promise, release }: call release() when the card unmounts.
export function thumbnail(id, src, kind, mime = '', visible = () => true, onPartial = null) {
  let entry = cache.get(id);
  if (!entry) {
    const gen = generation;
    entry = { watchers: new Set(), listeners: new Set(), task: null, partial: null };
    const e = entry;
    const enqueue = (lane, run) => {
      e.task = { entry: e, seq: ++seq, lane, run };
      queues[lane].push(e.task);
      queueMicrotask(() => pump(lane));
    };
    e.promise = new Promise((resolve) => {
      e.resolve = resolve;
      const full = () => (kind === 'video' ? videoThumb(src) : kind === 'audio' ? audioThumb(src) : imageThumb(src, mime)).then((r) => {
        if (gen !== generation && r.url) { URL.revokeObjectURL(r.url); r = { ...r, url: null }; }
        if (r.url && e.partial) URL.revokeObjectURL(e.partial);
        else if (e.partial) r = { ...r, url: e.partial }; // keep the preview when the full decode fails
        resolve(r);
      });
      if (mime !== 'image/jpeg') return enqueue(kind === 'video' || kind === 'audio' ? 'video' : 'image', full);
      enqueue('quick', () => embeddedThumb(src).then((t) => {
        if (gen !== generation) { if (t) URL.revokeObjectURL(t.url); return resolve({ url: null, duration: null, animated: false }); }
        if (t && t.width >= SHARP_W) return resolve({ url: t.url, duration: null, animated: false });
        if (t) { e.partial = t.url; for (const fn of e.listeners) fn(t.url); }
        if (!e.watchers.size) { cache.delete(id); if (t) URL.revokeObjectURL(t.url); return resolve({ url: null, cancelled: true }); }
        enqueue('image', full);
      }));
    });
    cache.set(id, entry);
  }
  entry.watchers.add(visible);
  if (onPartial) { entry.listeners.add(onPartial); if (entry.partial) onPartial(entry.partial); }
  const e = entry;
  const release = () => {
    e.watchers.delete(visible);
    if (onPartial) e.listeners.delete(onPartial);
    const t = e.task;
    if (t && !e.watchers.size && cache.get(id) === e) {
      const q = queues[t.lane], i = q.indexOf(t);
      if (i < 0) return; // running: finishes and stays cached
      q.splice(i, 1);
      e.task = null;
      cache.delete(id);
      if (e.partial) URL.revokeObjectURL(e.partial);
      e.resolve({ url: null, duration: null, animated: false, cancelled: true });
    }
  };
  return { promise: entry.promise, release };
}

export function clearThumbs() {
  generation++;
  clearHeic();
  for (const lane of Object.keys(queues)) {
    for (const t of queues[lane]) t.entry.resolve({ url: null, duration: null, animated: false, cancelled: true });
    queues[lane].length = 0;
  }
  for (const e of cache.values()) {
    const partial = e.partial;
    e.promise.then((r) => { if (r.url) URL.revokeObjectURL(r.url); if (partial && partial !== r.url) URL.revokeObjectURL(partial); });
  }
  cache.clear();
}
