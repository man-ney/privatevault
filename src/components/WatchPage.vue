<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { placeMenu } from '../popup.js';
import MediaCard from './MediaCard.vue';
import VideoPlayer from './VideoPlayer.vue';
import Icon from './Icon.vue';
import { isPhone } from '../phone.js';
import { folderAvatar, formatDate, formatSize, formatViews, kindOf, timeAgo } from '../format.js';
import { PRIORITY as HEIC_PRIORITY, heicBitmap, heicPreview, isHeicMime } from '../heic.js';
import { describe } from '../mediainfo.js';

const props = defineProps({
  item: { type: Object, required: true },
  items: { type: Array, required: true },
  all: { type: Array, default: () => [] }, // every file of the library, for suggestions after `items`
  mediaUrl: { type: Function, required: true },
  loadInfo: { type: Function, default: null }, // item -> Promise of its metadata (EXIF, tags, codecs…)
  canEncrypt: Boolean,
  me: { type: Object, default: null }, // logged-in user's { likes, views, playlists }; null when not logged in
  // Mini player: back on the home page, the video keeps playing in a small window in the corner (like YouTube).
  // The page stays mounted, so it is the very same <video> element: playback goes on without a break.
  mini: Boolean,
});
const emit = defineEmits(['back', 'open', 'encrypt', 'export', 'remove', 'like', 'save', 'rename', 'move', 'playing', 'expand', 'close-mini', 'minimize', 'folder']);
const channelAvatar = computed(() => folderAvatar(props.item.album));
// Files directly in the item's folder (what its folder page shows first), like a channel's video count.
const folderCount = computed(() => {
  const a = props.item.album || '';
  return (props.all.length ? props.all : props.items).filter((f) => (f.album || '') === a).length;
});
const liked = computed(() => !!props.me?.likes[props.item.key]);
const views = computed(() => props.me?.views[props.item.key]?.c || 0);
// When the item was viewed before this visit: captured as the item opens, before this view is recorded.
const lastSeen = ref('');
watch(() => props.item.key, () => {
  const v = props.me?.views[props.item.key];
  lastSeen.value = v ? new Date(v.t).toISOString() : '';
}, { immediate: true });
// Metadata of the file for the description box, kept for the files already opened in this page's lifetime.
const infoCache = new Map();
const info = ref(null);
const descOpen = ref(false);
watch(() => props.item.id, async (id) => {
  descOpen.value = false;
  const cacheKey = `${id}|${props.item.size}`;
  info.value = infoCache.get(cacheKey) || null;
  if (info.value || !props.loadInfo) return;
  try {
    const data = await props.loadInfo(props.item);
    if (infoCache.size > 300) infoCache.delete(infoCache.keys().next().value);
    infoCache.set(cacheKey, data);
    if (props.item.id === id) info.value = data;
  } catch { /* no metadata: the box shows the basics only */ }
}, { immediate: true });
const desc = computed(() => describe(props.item, info.value));
const saved = computed(() => !!props.me?.playlists.some((p) => p.items.includes(props.item.key)));
const moreOpen = ref(false);
const moreEl = ref(null);
const toggleMore = () => { moreOpen.value = !moreOpen.value; if (moreOpen.value && !isPhone.value) nextTick(() => placeMenu(moreEl.value)); };
const closeMore = () => { moreOpen.value = false; };
watch(() => props.item.id, closeMore);
onMounted(() => document.addEventListener('click', closeMore));
onBeforeUnmount(() => document.removeEventListener('click', closeMore));

const kind = computed(() => kindOf(props.item));
// HEIC images are decoded in a worker and drawn to a canvas (browsers other than Safari cannot show them).
// The previous/next HEIC images are decoded ahead so stepping through photos is instant.
const heic = computed(() => kind.value === 'image' && isHeicMime(props.item.mime));
// While the full image decodes, its small embedded thumbnail is shown (blurred) on the same canvas.
const heicState = ref('loading'); // 'loading' | 'preview' | 'ready' | 'error'
const heicCanvas = ref(null);
let heicBmp = null;
function drawHeic() {
  const c = heicCanvas.value, b = heicBmp;
  if (!c || !b) return;
  c.width = b.width; c.height = b.height;
  c.getContext('2d').drawImage(b, 0, 0);
}
watch(heicCanvas, () => { try { drawHeic(); } catch { /* bitmap evicted: the decode watcher retries */ } });
watch(() => [props.item.id, heic.value], async () => {
  heicBmp = null;
  if (!heic.value) return;
  const id = props.item.id;
  heicState.value = 'loading';
  heicPreview(id, props.mediaUrl(props.item)).then((p) => {
    if (!p || props.item.id !== id || heicState.value !== 'loading') return;
    heicBmp = p;
    heicState.value = 'preview';
    try { drawHeic(); } catch { heicBmp = null; heicState.value = 'loading'; }
  });
  let bmp = await heicBitmap(id, props.mediaUrl(props.item), HEIC_PRIORITY.view);
  if (props.item.id !== id) return;
  heicBmp = bmp;
  heicState.value = bmp ? 'ready' : 'error';
  try { drawHeic(); } catch { // evicted (closed) before it was drawn: decode again
    bmp = await heicBitmap(id, props.mediaUrl(props.item), HEIC_PRIORITY.view);
    if (props.item.id !== id) return;
    heicBmp = bmp;
    try { drawHeic(); } catch { heicState.value = 'error'; }
  }
  for (const it of [nextItem.value, prevItem.value]) {
    if (it && it.id !== id && kindOf(it) === 'image' && isHeicMime(it.mime)) heicBitmap(it.id, props.mediaUrl(it), HEIC_PRIORITY.prefetch);
  }
}, { immediate: true });
const index = computed(() => props.items.findIndex((i) => i.id === props.item.id));
const nextItem = computed(() => (index.value >= 0 && props.items.length > 1 ? props.items[(index.value + 1) % props.items.length] : null));
const prevItem = computed(() => (index.value >= 0 && props.items.length > 1 ? props.items[(index.value - 1 + props.items.length) % props.items.length] : null));
// For the player, next/previous stay on the same kind (video -> video, audio -> audio), like a playlist.
const findVideo = (step) => {
  const list = props.items, n = list.length, i = index.value, want = kind.value === 'audio' ? 'audio' : 'video';
  if (i < 0) return null;
  for (let k = 1; k < n; k++) {
    const it = list[(i + step * k + n * k) % n];
    if (kindOf(it) === want) return it;
  }
  return null;
};
const playable = computed(() => kind.value === 'video' || kind.value === 'audio');
const nextVideo = computed(() => findVideo(1));
const prevVideo = computed(() => findVideo(-1));
// "Up next": the rest of the current list in its order (wrapping around), then other files of the library as
// suggestions (same folder first, then the library's order, i.e. newest first). Shown in pages of UP_NEXT_PAGE
// that grow as the end of the list scrolls into view.
const UP_NEXT_PAGE = 30;
const upNextAll = computed(() => {
  const i = index.value, list = props.items;
  const rest = i < 0 ? list.filter((f) => f.id !== props.item.id) : [...list.slice(i + 1), ...list.slice(0, i)];
  const inList = new Set(list.map((f) => f.id));
  inList.add(props.item.id);
  const others = props.all.filter((f) => !inList.has(f.id));
  const album = props.item.album;
  const suggestions = [...others.filter((f) => f.album === album), ...others.filter((f) => f.album !== album)];
  return { rest, suggestions };
});
const upNextLimit = ref(UP_NEXT_PAGE);
watch(() => props.item.id, () => { upNextLimit.value = UP_NEXT_PAGE; });
const upNext = computed(() => {
  const { rest, suggestions } = upNextAll.value;
  const n = upNextLimit.value;
  return { rest: rest.slice(0, n), suggestions: suggestions.slice(0, Math.max(0, n - rest.length)) };
});
const upNextMore = computed(() => upNextLimit.value < upNextAll.value.rest.length + upNextAll.value.suggestions.length);
const upNextEnd = ref(null); // sentinel after the last card: loads the next page when it comes near the screen
let upNextObserver = null;
watch(upNextEnd, (el) => {
  upNextObserver?.disconnect();
  if (!el) return;
  upNextObserver = new IntersectionObserver((entries) => {
    if (!entries.some((e) => e.isIntersecting)) return;
    upNextLimit.value += UP_NEXT_PAGE;
    // Observe again after the new cards render: if the end is still near, the initial callback loads another page.
    upNextObserver.unobserve(el);
    requestAnimationFrame(() => requestAnimationFrame(() => upNextObserver?.observe(el)));
  }, { rootMargin: '600px' });
  upNextObserver.observe(el);
});
onBeforeUnmount(() => upNextObserver?.disconnect());

const readPref = (key, fallback) => { try { const v = localStorage.getItem(key); return v === null ? fallback : v === '1'; } catch { return fallback; } };
const savePref = (key, v) => { try { localStorage.setItem(key, v ? '1' : '0'); } catch { /* storage unavailable */ } };
const autoplay = ref(readPref('pv-autoplay', true));
const theater = ref(readPref('pv-theater', false));
watch(autoplay, (v) => savePref('pv-autoplay', v));
watch(theater, (v) => savePref('pv-theater', v));
// In theater mode "Up next" sits below the player and uses the same card grid as the home page.
// Images share the same theater setting as videos.
// Phones have one layout (player on top, list below), so theater mode does not apply there.
const isTheater = computed(() => theater.value && !isPhone.value && (kind.value === 'video' || kind.value === 'image'));
// Phone mini player bar: its own play/pause button (the player inside is too small for controls).
const vp = ref(null);
const isPlaying = ref(false);
const onPlaying = (p) => { isPlaying.value = p; emit('playing', p); };

// ---------- image viewer: fullscreen / theater (the video player has its own controls) ----------
const playerEl = ref(null);
// Real fullscreen where the browser allows it. iPhone Safari only lets a <video> go fullscreen, so there (or
// whenever the request fails) the viewer covers the screen itself ("page fullscreen"), with a history entry so
// the phone's Back button leaves it instead of the page.
const realFs = ref(false);
const pageFs = ref(false);
const isFullscreen = computed(() => realFs.value || pageFs.value);
const fsElement = () => document.fullscreenElement || document.webkitFullscreenElement || null;
const onFullscreenChange = () => { realFs.value = !!playerEl.value && fsElement() === playerEl.value; };
function exitRealFs() {
  const exit = document.exitFullscreen || document.webkitExitFullscreen;
  try { const r = exit?.call(document); r?.catch?.(() => {}); } catch { /* not in fullscreen */ }
}
function setPageFs(on) {
  if (on === pageFs.value) return;
  pageFs.value = on;
  document.documentElement.classList.toggle('page-fs', on); // no page scrolling underneath
  if (on) history.pushState({ ...history.state, pageFs: true }, '');
  else if (history.state?.pageFs) history.back();
}
const onPopFs = () => { if (pageFs.value && !history.state?.pageFs) { pageFs.value = false; document.documentElement.classList.remove('page-fs'); } };
async function toggleFullscreen() {
  if (pageFs.value) { setPageFs(false); return; }
  if (fsElement()) { exitRealFs(); return; }
  const el = playerEl.value, request = el?.requestFullscreen || el?.webkitRequestFullscreen;
  try {
    if (!request) throw new Error('unsupported');
    await request.call(el);
    if (el.webkitRequestFullscreen && !el.requestFullscreen) setTimeout(() => { if (!fsElement()) setPageFs(true); }, 300);
  } catch { setPageFs(true); }
}
const exitFullscreen = () => { if (pageFs.value) setPageFs(false); else if (realFs.value) exitRealFs(); };
// Leaving images for a video: the video player manages fullscreen itself.
watch(kind, (k) => { if (k !== 'image') exitFullscreen(); });
watch(() => props.mini, (m) => { if (m) exitFullscreen(); });
const position = computed(() => (index.value >= 0 ? `${index.value + 1} / ${props.items.length}` : ''));

// ---------- image zoom / pan (like Google Photos): wheel or pinch zooms around the pointer, drag pans ----------
const imgEl = ref(null);
const zoom = ref({ s: 1, x: 0, y: 0 }); // transform of the image box: translate(x, y) scale(s), origin top-left
const zoomAnim = ref(false); // short transition for wheel/keyboard steps, none while dragging/pinching
const MAX_ZOOM = 10;
const zoomed = computed(() => zoom.value.s > 1.001);
const zoomPct = computed(() => `${Math.round(zoom.value.s * 100)}%`);
const mediaEl = () => (heic.value ? heicCanvas.value : imgEl.value);
const resetZoom = () => { zoom.value = { s: 1, x: 0, y: 0 }; };
watch(() => props.item.id, resetZoom);
// Keep the picture covering the box when it is larger than the box, centred when smaller.
function clampZoom(s, x, y) {
  const el = mediaEl();
  if (!el) return { s: 1, x: 0, y: 0 };
  s = Math.min(MAX_ZOOM, Math.max(1, s));
  if (s <= 1.001) return { s: 1, x: 0, y: 0 };
  const W = el.offsetWidth, H = el.offsetHeight;
  const nw = el.naturalWidth || el.width || W, nh = el.naturalHeight || el.height || H;
  const f = Math.min(W / nw, H / nh), dw = nw * f, dh = nh * f, ox = (W - dw) / 2, oy = (H - dh) / 2;
  const fit = (t, size, off, box) => (s * size <= box ? (box - s * size) / 2 - s * off : Math.min(-s * off, Math.max(box - s * (off + size), t)));
  return { s, x: fit(x, dw, ox, W), y: fit(y, dh, oy, H) };
}
// Point (in the image box's untransformed coordinates) of a client position.
function boxPoint(cx, cy) {
  const el = mediaEl(), r = playerEl.value.getBoundingClientRect();
  return { px: cx - r.left - playerEl.value.clientLeft - el.offsetLeft, py: cy - r.top - playerEl.value.clientTop - el.offsetTop };
}
// Zoom to scale s keeping the content under (px, py) fixed.
function zoomAt(s, px, py) {
  const z = zoom.value;
  s = Math.min(MAX_ZOOM, Math.max(1, s));
  const k = s / z.s;
  zoom.value = clampZoom(s, px - (px - z.x) * k, py - (py - z.y) * k);
}
function onWheel(e) {
  if (kind.value !== 'image' || !mediaEl() || e.target.closest('button')) return;
  e.preventDefault();
  const dy = e.deltaMode === 1 ? e.deltaY * 40 : e.deltaMode === 2 ? e.deltaY * 800 : e.deltaY;
  const { px, py } = boxPoint(e.clientX, e.clientY);
  zoomAnim.value = Math.abs(dy) >= 50; // mouse wheel notches animate; trackpad/pinch deltas are already smooth
  zoomAt(zoom.value.s * Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.002)), px, py);
}
function zoomStep(factor) {
  const el = mediaEl();
  if (!el) return;
  zoomAnim.value = true;
  zoomAt(zoom.value.s * factor, el.offsetWidth / 2, el.offsetHeight / 2);
}
// Pointer drag (pan) and two-finger pinch.
const pointers = new Map();
let gesture = null;
const dragging = ref(false);
// Touch: swiping an image left/right goes to the next/previous one (when not zoomed in).
let swipe = null;
function onPointerDown(e) {
  if (kind.value !== 'image' || !mediaEl() || e.target.closest('button') || e.button > 0) return;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  swipe = e.pointerType === 'touch' && pointers.size === 1 && !zoomed.value ? { x: e.clientX, y: e.clientY } : null;
  if (pointers.size === 1 && !zoomed.value) return; // nothing to pan; let the page scroll / dblclick work
  e.currentTarget.setPointerCapture?.(e.pointerId);
  startGesture();
}
function startGesture() {
  const pts = [...pointers.values()];
  const z = zoom.value;
  zoomAnim.value = false;
  if (pts.length >= 2) {
    const [a, b] = pts;
    const mid = boxPoint((a.x + b.x) / 2, (a.y + b.y) / 2);
    gesture = { pinch: true, dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, mid, z };
  } else if (pts.length === 1 && zoomed.value) {
    gesture = { pinch: false, x: pts[0].x, y: pts[0].y, z };
  } else gesture = null;
  dragging.value = !!gesture;
}
function onPointerMove(e) {
  if (!pointers.has(e.pointerId)) return;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (!gesture) return;
  const pts = [...pointers.values()], g = gesture;
  if (g.pinch && pts.length >= 2) {
    const [a, b] = pts;
    const mid = boxPoint((a.x + b.x) / 2, (a.y + b.y) / 2);
    const s = Math.min(MAX_ZOOM, Math.max(1, g.z.s * Math.hypot(a.x - b.x, a.y - b.y) / g.dist));
    const k = s / g.z.s;
    zoom.value = clampZoom(s, mid.px - (g.mid.px - g.z.x) * k, mid.py - (g.mid.py - g.z.y) * k);
  } else if (!g.pinch) {
    zoom.value = clampZoom(g.z.s, g.z.x + e.clientX - g.x, g.z.y + e.clientY - g.y);
  }
}
function onPointerUp(e) {
  if (!pointers.delete(e.pointerId)) return;
  if (swipe && e.type === 'pointerup' && !pointers.size && props.items.length > 1) {
    const dx = e.clientX - swipe.x, dy = e.clientY - swipe.y;
    if (Math.abs(dx) > 60 && Math.abs(dy) < Math.abs(dx) / 2) emit('open', dx < 0 ? nextItem.value : prevItem.value);
  }
  swipe = null;
  startGesture(); // continue with the remaining finger (pinch → pan), or stop
}
// Double-click: reset when zoomed, otherwise toggle fullscreen as before.
const onMediaDblclick = (e) => {
  if (zoomed.value) { zoomAnim.value = true; resetZoom(); return; }
  if (e.target === mediaEl()) toggleFullscreen();
};
// The box changes size with fullscreen / theater / window resizes: keep the view valid.
const reclamp = () => { const z = zoom.value; if (z.s > 1) zoom.value = clampZoom(z.s, z.x, z.y); };
watch([isFullscreen, theater], () => requestAnimationFrame(reclamp));
const mediaStyle = computed(() => {
  const z = zoom.value;
  return {
    transform: z.s === 1 ? '' : `translate(${z.x}px, ${z.y}px) scale(${z.s})`,
    transformOrigin: '0 0',
    transition: zoomAnim.value && !dragging.value ? 'transform .12s ease-out' : 'none',
    cursor: zoomed.value ? (dragging.value ? 'grabbing' : 'grab') : '',
    touchAction: zoomed.value ? 'none' : 'pan-y',
  };
});

// ---------- phone: drag the player down to minimise it (like the YouTube app) ----------
// The player follows the finger and shrinks towards the mini player's spot while the watch page fades away and
// the home page (kept underneath) shows through. Let go far or fast enough and it glides into place: a video/audio
// goes on in the mini player, anything else just goes home. Otherwise it springs back.
const drag = ref(null); // { y0, x0, t0, locked } while a finger is on the player
const dragDy = ref(0);
const dragBack = ref(false); // animating back to place after a short drag
const dragGeo = ref(null); // { left, top, width, tx, ty, s }: from the player's rect to the mini player's
const DRAG_SKIP = '.vp-bar, .vp-menu, .vp-vol, input';
const DRAG_MS = 220;
let dragTimer = 0;
// Where the mini player's picture will be: same numbers as --mini-pw / --mini-row in style.css.
function miniBox() {
  const w = Math.min(window.innerWidth * 0.6, 320);
  const nav = document.querySelector('.bottom-nav')?.offsetHeight || 0;
  return { x: window.innerWidth - 8 - w, y: window.innerHeight - nav - 8 - 48 - (w * 9) / 16, w };
}
function onDragStart(e) {
  if (!isPhone.value || props.mini || isFullscreen.value || document.fullscreenElement || zoomed.value) return;
  if (e.touches.length !== 1 || e.target.closest(DRAG_SKIP)) { drag.value = null; return; }
  if (dragDy.value && !dragBack.value) return; // already gliding into the mini player
  const t = e.touches[0];
  drag.value = { x0: t.clientX, y0: t.clientY, t0: performance.now(), locked: null };
}
function onDragMove(e) {
  const d = drag.value;
  if (!d) return;
  if (e.touches.length !== 1) { cancelDrag(); return; }
  const t = e.touches[0], dy = t.clientY - d.y0, dx = t.clientX - d.x0;
  // Decide once, on the first clear movement: downwards = drag the player; anything else = leave it alone
  // (page scroll, image swipe).
  if (d.locked === null) {
    if (Math.abs(dy) < 6 && Math.abs(dx) < 6) return;
    d.locked = dy > 0 && dy > Math.abs(dx);
    if (!d.locked) { drag.value = null; return; }
    swipe = null; // not an image swipe
    clearTimeout(dragTimer);
    dragBack.value = false;
    const r = playerEl.value.getBoundingClientRect(), m = miniBox();
    dragGeo.value = { left: r.left, top: r.top, tx: m.x - r.left, ty: Math.max(1, m.y - r.top), s: m.w / r.width };
  }
  if (e.cancelable) e.preventDefault(); // no page scroll / pull-to-refresh while dragging
  dragDy.value = Math.min(dragGeo.value.ty, Math.max(0, dy));
}
function onDragEnd() {
  const d = drag.value;
  drag.value = null;
  if (!d?.locked) return;
  const dy = dragDy.value, speed = dy / Math.max(1, performance.now() - d.t0);
  if (dragP.value > 0.3 || (dy > 40 && speed > 0.6)) {
    dragDy.value = dragGeo.value.ty; // glide the rest of the way, then switch to the mini player
    dragTimer = setTimeout(() => emit(playable.value ? 'minimize' : 'back'), DRAG_MS);
  } else cancelDrag();
}
function cancelDrag() {
  drag.value = null;
  if (!dragDy.value) return;
  dragBack.value = true;
  dragDy.value = 0;
  clearTimeout(dragTimer);
  dragTimer = setTimeout(() => { dragBack.value = false; dragGeo.value = null; }, DRAG_MS);
}
const dragP = computed(() => (dragGeo.value ? dragDy.value / dragGeo.value.ty : 0));
const dragStyle = computed(() => {
  const g = dragGeo.value;
  if (!g || (!dragDy.value && !dragBack.value)) return null;
  const p = dragP.value;
  return {
    transform: dragDy.value ? `translate(${p * g.tx}px, ${dragDy.value}px) scale(${1 - p * (1 - g.s)})` : '',
    transformOrigin: '0 0',
    transition: drag.value ? 'none' : `transform ${DRAG_MS}ms ease-out, border-radius ${DRAG_MS}ms`,
    borderRadius: `${p * 12}px`,
  };
});
watch(() => props.mini, () => { clearTimeout(dragTimer); drag.value = null; dragDy.value = 0; dragBack.value = false; dragGeo.value = null; });

const sideEl = ref(null); // "Up next" list: scrolls on its own in the two-column layout
const rootEl = ref(null);
watch(() => props.item.id, () => {
  if (props.mini) return;
  if (isPhone.value) { if (rootEl.value) rootEl.value.scrollTop = 0; } // the phone watch page scrolls on its own
  else window.scrollTo({ top: 0 });
  if (sideEl.value) sideEl.value.scrollTop = 0;
});
watch(() => props.mini, (m) => { if (m) moreOpen.value = false; });

const onKey = (e) => {
  if (props.mini) return;
  if (e.defaultPrevented || e.target.closest?.('input, textarea')) return;
  // Esc closes an open menu first; only then does it leave the watch page.
  if (e.key === 'Escape' && moreOpen.value) { moreOpen.value = false; return; }
  if (e.key === 'Escape' && pageFs.value) { setPageFs(false); return; }
  if (e.key === 'Escape' && !fsElement()) emit('back');
  if (!playable.value) {
    if (e.key === 'ArrowRight' && nextItem.value) emit('open', nextItem.value);
    if (e.key === 'ArrowLeft' && prevItem.value) emit('open', prevItem.value);
    // Fullscreen photo viewer: Page Down / Page Up step through the files too (like the video player).
    if (isFullscreen.value && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const to = e.key === 'PageDown' ? nextItem.value : e.key === 'PageUp' ? prevItem.value : null;
      if (to) { e.preventDefault(); emit('open', to); }
    }
  }
  if (kind.value === 'image' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    if (e.key === '+' || e.key === '=') { e.preventDefault(); zoomStep(1.5); }
    if (e.key === '-' || e.key === '_') { e.preventDefault(); zoomStep(1 / 1.5); }
    if (e.key === '0') { e.preventDefault(); zoomAnim.value = true; resetZoom(); }
    if (e.key === 'f' || e.key === 'F') { e.preventDefault(); toggleFullscreen(); }
    if (e.key === 't' || e.key === 'T') { e.preventDefault(); theater.value = !theater.value; }
  }
};
onMounted(() => { window.addEventListener('keydown', onKey); window.addEventListener('resize', reclamp); document.addEventListener('fullscreenchange', onFullscreenChange); document.addEventListener('webkitfullscreenchange', onFullscreenChange); window.addEventListener('popstate', onPopFs); });
onBeforeUnmount(() => {
  clearTimeout(dragTimer);
  window.removeEventListener('keydown', onKey);
  window.removeEventListener('resize', reclamp);
  document.removeEventListener('fullscreenchange', onFullscreenChange);
  document.removeEventListener('webkitfullscreenchange', onFullscreenChange);
  window.removeEventListener('popstate', onPopFs);
  if (realFs.value) exitRealFs();
  if (pageFs.value) { pageFs.value = false; document.documentElement.classList.remove('page-fs'); }
});
</script>

<template>
  <div ref="rootEl" :class="['watch', { theater: isTheater && !mini, mini, dragging: dragDy > 0 || dragBack, 'drag-anim': (dragDy > 0 || dragBack) && !drag }]" :style="dragDy || dragBack ? { '--drag-p': dragP } : null">
    <div class="watch-main">
      <div
        ref="playerEl"
        :class="['player', kind, { fs: isFullscreen, 'page-fs': pageFs, zoomed }]"
        @wheel="onWheel"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointercancel="onPointerUp"
        :style="dragStyle"
        @touchstart="onDragStart"
        @touchmove="onDragMove"
        @touchend="onDragEnd"
        @touchcancel="cancelDrag"
      >
        <VideoPlayer
          v-if="playable"
          v-model:auto-next="autoplay"
          :audio="kind === 'audio'"
          :src="mediaUrl(item)"
          :title="item.name"
          :has-next="!!nextVideo"
          :has-prev="!!prevVideo"
          :theater="theater"
          :mini="mini"
          :bare="mini && isPhone"
          :page-fs="pageFs"
          ref="vp"
          @playing="onPlaying"
          @expand="emit('expand')"
          @next="nextVideo && emit('open', nextVideo)"
          @prev="prevVideo && emit('open', prevVideo)"
          @toggle-theater="theater = !theater"
          @page-fs="setPageFs"
        >
          <template #top>
            <button class="vp-btn player-collapse" title="Thu nhỏ" @click.stop="emit('back')"><Icon name="chevron-down" :size="28" /></button>
          </template>
        </VideoPlayer>
        <div v-else-if="heic && heicState === 'loading'" class="unsupported">Đang giải mã ảnh HEIC…</div>
        <div v-else-if="heic && heicState === 'error'" class="unsupported">Không đọc được ảnh HEIC này.</div>
        <canvas v-else-if="heic" ref="heicCanvas" :key="item.id" :class="{ 'heic-preview': heicState === 'preview' }":style="mediaStyle" @dblclick="onMediaDblclick"></canvas>
        <img v-else-if="kind === 'image'" ref="imgEl" :key="item.id" :src="mediaUrl(item)" alt="" draggable="false" :style="mediaStyle" @dblclick="onMediaDblclick" />
        <div v-else class="unsupported">Không xem trước được loại file này.</div>
        <button v-if="!playable && !mini && !isFullscreen" class="img-btn player-collapse" title="Quay lại" @click="emit('back')"><Icon name="chevron-down" :size="28" /></button>
        <template v-if="kind === 'image' && items.length > 1">
          <button class="nav prev" title="Trước (←)" @click="emit('open', prevItem)"><Icon name="back" :size="28" /></button>
          <button class="nav next" title="Sau (→)" @click="emit('open', nextItem)"><Icon name="next" :size="28" /></button>
        </template>
        <div v-if="kind === 'image'" class="img-bar">
          <span class="img-pos">{{ position }}</span>
          <span class="img-name" v-if="isFullscreen">{{ item.name }}</span>
          <span class="spacer"></span>
          <button class="img-btn" title="Thu nhỏ (-)" :disabled="!zoomed" @click="zoomStep(1 / 1.5)"><span class="img-zoom-sign">−</span></button>
          <button class="img-zoom" title="Về kích thước vừa khung (0)" :disabled="!zoomed" @click="zoomAnim = true; resetZoom()">{{ zoomPct }}</button>
          <button class="img-btn" title="Phóng to (+)" @click="zoomStep(1.5)"><span class="img-zoom-sign">+</span></button>
          <button v-if="!isFullscreen && !isPhone" class="img-btn" :title="theater ? 'Chế độ mặc định (t)' : 'Chế độ rạp (t)'" @click="theater = !theater">
            <Icon :name="theater ? 'theater-off' : 'theater'" :size="20" />
          </button>
          <button class="img-btn" :title="isFullscreen ? 'Thoát toàn màn hình (f)' : 'Toàn màn hình (f)'" @click="toggleFullscreen">
            <Icon :name="isFullscreen ? 'fullscreen-exit' : 'fullscreen'" :size="20" />
          </button>
        </div>
      </div>
      <div v-if="mini" class="mini-info">
        <div class="mini-text" title="Mở lại trang xem" @click="emit('expand')">
          <strong>{{ item.name }}</strong>
          <small>{{ item.album || 'Thư mục gốc' }}</small>
        </div>
        <button v-if="playable" class="icon-btn mini-play" :title="isPlaying ? 'Tạm dừng' : 'Phát'" @click="vp?.togglePlay()">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor"><path :d="isPlaying ? 'M6 5h4v14H6zM14 5h4v14h-4z' : 'M8 5.14v13.72a1 1 0 0 0 1.5.86l11-6.86a1 1 0 0 0 0-1.72l-11-6.86A1 1 0 0 0 8 5.14z'" /></svg>
        </button>
        <button class="icon-btn small mini-expand" title="Mở lại trang xem" @click="emit('expand')"><Icon name="expand" :size="18" /></button>
        <button class="icon-btn small" title="Đóng" @click="emit('close-mini')"><Icon name="close" :size="18" /></button>
      </div>
      <template v-else>
      <h1 class="watch-title">{{ item.name }}</h1>
      <div class="watch-bar">
        <!-- The folder plays the part of YouTube's channel: clicking it opens the folder's page -->
        <div class="watch-channel" role="link" tabindex="0" title="Mở trang thư mục"
          @click="emit('folder', item.album || '')" @keydown.enter="emit('folder', item.album || '')">
          <div class="avatar" :style="channelAvatar ? { background: channelAvatar.color, color: '#fff' } : null">
            <template v-if="channelAvatar">{{ channelAvatar.letter }}</template><Icon v-else name="folder" :size="18" />
          </div>
          <div>
            <strong>{{ item.album || 'Thư mục gốc' }}</strong>
            <small>{{ folderCount }} file · {{ formatSize(item.size) }}</small>
          </div>
        </div>
        <div class="watch-actions">
          <template v-if="me">
            <button :class="['btn', { liked }]" :title="liked ? 'Bỏ thích' : 'Thích'" @click="emit('like', item)"><Icon name="heart" :size="16" /> {{ liked ? 'Đã thích' : 'Thích' }}</button>
            <button :class="['btn', { liked: saved }]" title="Lưu vào playlist" @click="emit('save', item)"><Icon name="playlist" :size="16" /> Lưu</button>
          </template>
          <span v-if="item.encrypted" class="lock-mark" title="Đã mã hóa"><Icon name="lock" :size="18" /></span>
          <!-- Rename and encryption actions stay out of sight in a ⋮ menu, like YouTube's "…" button -->
          <div class="more-wrap" @click.stop>
            <button :class="['btn', 'round', { open: moreOpen }]" title="Thêm" @click="toggleMore"><Icon name="more" :size="18" /></button>
            <Teleport to="body" :disabled="!isPhone">
            <div v-if="moreOpen && isPhone" class="sheet-scrim" @click.stop="moreOpen = false"></div>
            <div v-if="moreOpen" ref="moreEl" :class="['menu-pop', { sheet: isPhone }]" @click.stop="moreOpen = false">
              <div v-if="isPhone" class="sheet-title">{{ item.name }}</div>
              <button @click="emit('rename', item)"><Icon name="edit" :size="16" /> Đổi tên</button>
              <button v-if="canEncrypt" @click="emit('move', item)"><Icon name="folder" :size="16" /> Di chuyển đến thư mục…</button>
              <button v-if="!item.encrypted && canEncrypt" @click="emit('encrypt', item)"><Icon name="lock" :size="16" /> Mã hóa file này</button>
              <button v-if="item.encrypted" @click="emit('export', item)"><Icon name="download" :size="16" /> Xuất ra file thường</button>
              <button v-if="item.encrypted" @click="emit('remove', item)"><Icon name="trash" :size="16" /> Xóa file mã hóa</button>
            </div>
            </Teleport>
          </div>
        </div>
      </div>
      <!-- Description box like YouTube: exact view count + date on the first line -->
      <div class="watch-desc">
        <strong>
          <template v-if="me">{{ formatViews(views, true) }}&nbsp;&nbsp;</template>{{ formatDate(item.date) }}
        </strong>
        <span v-if="me && lastSeen" class="muted"> · Bạn xem lần trước {{ timeAgo(lastSeen) }}</span>
        <div v-if="desc.summary" class="desc-summary">{{ desc.summary }}</div>
        <p v-for="(t, k) in desc.texts" :key="k" :class="['desc-text', { clamp: !descOpen }]">{{ t }}</p>
        <dl v-if="descOpen" class="desc-rows">
          <template v-for="r in desc.rows" :key="r.label"><dt>{{ r.label }}</dt><dd>{{ r.value }}</dd></template>
        </dl>
        <button class="desc-more" @click="descOpen = !descOpen">{{ descOpen ? 'Ẩn bớt' : 'Thông tin chi tiết' }}</button>
      </div>
      </template>
    </div>
    <aside v-if="!mini" ref="sideEl" class="watch-side">
      <div class="side-head">
        <strong>Tiếp theo</strong>
        <label v-if="playable" class="switch"><input v-model="autoplay" type="checkbox" /> Tự phát</label>
      </div>
      <template v-for="(group, g) in [upNext.rest, upNext.suggestions]" :key="g">
        <div v-if="g === 1 && group.length" class="side-sub">Đề xuất khác</div>
        <MediaCard
          v-for="it in group"
          :key="it.id"
          :item="it"
          :src="mediaUrl(it)"
          :compact="!isTheater && !isPhone"
          :can-encrypt="canEncrypt"
          :views="me?.views[it.key]?.c || 0"
          :liked="!!me?.likes[it.key]"
          @open="emit('open', it)"
          @save="emit('save', it)"
          @encrypt="emit('encrypt', it)"
          @export="emit('export', it)"
          @remove="emit('remove', it)"
          @rename="emit('rename', it)"
          @move="emit('move', it)"
          @folder="(a) => emit('folder', a)"
        />
      </template>
      <div v-if="upNextMore" ref="upNextEnd" class="side-end"></div>
    </aside>
  </div>
</template>
