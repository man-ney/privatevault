// Thumbnails are rendered in the browser from the (decrypted) media stream and kept only in memory
// as blob URLs. Nothing is written to disk; clearThumbs() revokes them on lock or folder change.
import { PRIORITY, clearHeic, decodeHeic, isHeicMime } from './heic.js';

const W = 480, H = 270;
const MAX_ACTIVE = 3;
const cache = new Map(); // id -> Promise<{ url, duration }>
const queue = [];
let active = 0;
let generation = 0;

function pump() {
  while (active < MAX_ACTIVE && queue.length) {
    const task = queue.shift();
    active++;
    task().finally(() => { active--; pump(); });
  }
}

function coverBlob(source, sw, sh) {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
  const scale = Math.max(W / sw, H / sh);
  const dw = sw * scale, dh = sh * scale;
  ctx.drawImage(source, (W - dw) / 2, (H - dh) / 2, dw, dh);
  return new Promise((resolve) => canvas.toBlob((b) => resolve(b ? URL.createObjectURL(b) : null), 'image/jpeg', 0.82));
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
      const pending = coverBlob(v, v.videoWidth, v.videoHeight); // draws synchronously
      finish(await pending);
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

async function imageThumb(src, mime) {
  const none = { url: null, duration: null, animated: false };
  let blob;
  try {
    const res = await fetch(src);
    if (!res.ok) return none;
    blob = await res.blob();
  } catch { return none; }
  if (isHeicMime(mime)) {
    // Decoded straight to a bitmap (lowest priority: an image being viewed is decoded first). Without hardware
    // HEVC decoding, the photo's embedded thumbnail is used: decoding the full photo in WASM takes seconds.
    let bmp;
    try {
      bmp = await decodeHeic(blob, PRIORITY.thumb, 2 * W, 'auto');
      return { url: await coverBlob(bmp, bmp.width, bmp.height), duration: null, animated: false };
    } catch { return none; } finally { bmp?.close(); }
  }
  const animated = await isAnimated(blob, mime);
  const tmp = URL.createObjectURL(blob);
  try {
    return await new Promise((resolve) => {
      const img = new Image();
      img.decoding = 'async';
      img.onload = async () => resolve({ url: await coverBlob(img, img.naturalWidth, img.naturalHeight), duration: null, animated });
      img.onerror = () => resolve({ ...none, animated });
      img.src = tmp;
    });
  } finally { URL.revokeObjectURL(tmp); }
}

export function thumbnail(id, src, kind, mime = '') {
  if (!cache.has(id)) {
    const gen = generation;
    cache.set(id, new Promise((resolve) => {
      queue.push(() => (kind === 'video' ? videoThumb(src) : imageThumb(src, mime)).then((r) => {
        if (gen !== generation && r.url) { URL.revokeObjectURL(r.url); r = { ...r, url: null }; }
        resolve(r);
      }));
      pump();
    }));
  }
  return cache.get(id);
}

export function clearThumbs() {
  generation++;
  clearHeic();
  queue.length = 0;
  for (const p of cache.values()) p.then((r) => r.url && URL.revokeObjectURL(r.url));
  cache.clear();
}
