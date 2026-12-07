<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { placeMenu } from '../popup.js';
import MediaCard from './MediaCard.vue';
import VideoPlayer from './VideoPlayer.vue';
import Icon from './Icon.vue';
import { formatDate, formatSize, formatViews, kindOf, timeAgo } from '../format.js';
import { PRIORITY as HEIC_PRIORITY, heicBitmap, heicPreview, isHeicMime } from '../heic.js';

const props = defineProps({
  item: { type: Object, required: true },
  items: { type: Array, required: true },
  all: { type: Array, default: () => [] }, // every file of the library, for suggestions after `items`
  mediaUrl: { type: Function, required: true },
  canEncrypt: Boolean,
  me: { type: Object, default: null }, // logged-in user's { likes, views, playlists }; null when not logged in
  // Mini player: back on the home page, the video keeps playing in a small window in the corner (like YouTube).
  // The page stays mounted, so it is the very same <video> element: playback goes on without a break.
  mini: Boolean,
});
const emit = defineEmits(['back', 'open', 'encrypt', 'export', 'remove', 'like', 'save', 'rename', 'move', 'playing', 'expand', 'close-mini']);
const liked = computed(() => !!props.me?.likes[props.item.key]);
const views = computed(() => props.me?.views[props.item.key]?.c || 0);
// When the item was viewed before this visit: captured as the item opens, before this view is recorded.
const lastSeen = ref('');
watch(() => props.item.key, () => {
  const v = props.me?.views[props.item.key];
  lastSeen.value = v ? new Date(v.t).toISOString() : '';
}, { immediate: true });
const saved = computed(() => !!props.me?.playlists.some((p) => p.items.includes(props.item.key)));
const moreOpen = ref(false);
const moreEl = ref(null);
const toggleMore = () => { moreOpen.value = !moreOpen.value; if (moreOpen.value) nextTick(() => placeMenu(moreEl.value)); };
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
const isTheater = computed(() => theater.value && (kind.value === 'video' || kind.value === 'image'));

// ---------- image viewer: fullscreen / theater (the video player has its own controls) ----------
const playerEl = ref(null);
const isFullscreen = ref(false);
const onFullscreenChange = () => { isFullscreen.value = !!playerEl.value && document.fullscreenElement === playerEl.value; };
const toggleFullscreen = () => {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else playerEl.value?.requestFullscreen?.().catch(() => {});
};
// Leaving images for a video: the video player manages fullscreen itself.
watch(kind, (k) => { if (k !== 'image' && isFullscreen.value) document.exitFullscreen().catch(() => {}); });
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
function onPointerDown(e) {
  if (kind.value !== 'image' || !mediaEl() || e.target.closest('button') || e.button > 0) return;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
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

const sideEl = ref(null); // "Up next" list: scrolls on its own in the two-column layout
watch(() => props.item.id, () => { if (props.mini) return; window.scrollTo({ top: 0 }); if (sideEl.value) sideEl.value.scrollTop = 0; });
watch(() => props.mini, (m) => { if (m) moreOpen.value = false; });

const onKey = (e) => {
  if (props.mini) return;
  if (e.defaultPrevented || e.target.closest?.('input, textarea')) return;
  // Esc closes an open menu first; only then does it leave the watch page.
  if (e.key === 'Escape' && moreOpen.value) { moreOpen.value = false; return; }
  if (e.key === 'Escape' && !document.fullscreenElement) emit('back');
  if (!playable.value) {
    if (e.key === 'ArrowRight' && nextItem.value) emit('open', nextItem.value);
    if (e.key === 'ArrowLeft' && prevItem.value) emit('open', prevItem.value);
  }
  if (kind.value === 'image' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    if (e.key === '+' || e.key === '=') { e.preventDefault(); zoomStep(1.5); }
    if (e.key === '-' || e.key === '_') { e.preventDefault(); zoomStep(1 / 1.5); }
    if (e.key === '0') { e.preventDefault(); zoomAnim.value = true; resetZoom(); }
    if (e.key === 'f' || e.key === 'F') { e.preventDefault(); toggleFullscreen(); }
    if (e.key === 't' || e.key === 'T') { e.preventDefault(); theater.value = !theater.value; }
  }
};
onMounted(() => { window.addEventListener('keydown', onKey); window.addEventListener('resize', reclamp); document.addEventListener('fullscreenchange', onFullscreenChange); });
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey);
  window.removeEventListener('resize', reclamp);
  document.removeEventListener('fullscreenchange', onFullscreenChange);
  if (isFullscreen.value) document.exitFullscreen().catch(() => {});
});
</script>

<template>
  <div :class="['watch', { theater: isTheater && !mini, mini }]">
    <div class="watch-main">
      <div
        ref="playerEl"
        :class="['player', kind, { fs: isFullscreen, zoomed }]"
        @wheel="onWheel"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointercancel="onPointerUp"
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
          @playing="(p) => emit('playing', p)"
          @next="nextVideo && emit('open', nextVideo)"
          @prev="prevVideo && emit('open', prevVideo)"
          @toggle-theater="theater = !theater"
        />
        <div v-else-if="heic && heicState === 'loading'" class="unsupported">Đang giải mã ảnh HEIC…</div>
        <div v-else-if="heic && heicState === 'error'" class="unsupported">Không đọc được ảnh HEIC này.</div>
        <canvas v-else-if="heic" ref="heicCanvas" :key="item.id" :class="{ 'heic-preview': heicState === 'preview' }":style="mediaStyle" @dblclick="onMediaDblclick"></canvas>
        <img v-else-if="kind === 'image'" ref="imgEl" :key="item.id" :src="mediaUrl(item)" alt="" draggable="false" :style="mediaStyle" @dblclick="onMediaDblclick" />
        <div v-else class="unsupported">Không xem trước được loại file này.</div>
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
          <button v-if="!isFullscreen" class="img-btn" :title="theater ? 'Chế độ mặc định (t)' : 'Chế độ rạp (t)'" @click="theater = !theater">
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
        <button class="icon-btn small" title="Mở lại trang xem" @click="emit('expand')"><Icon name="expand" :size="18" /></button>
        <button class="icon-btn small" title="Đóng" @click="emit('close-mini')"><Icon name="close" :size="18" /></button>
      </div>
      <template v-else>
      <h1 class="watch-title">{{ item.name }}</h1>
      <div class="watch-bar">
        <div class="watch-channel">
          <div class="avatar"><Icon name="folder" :size="18" /></div>
          <div>
            <strong>{{ item.album || 'Thư mục gốc' }}</strong>
            <small>{{ formatSize(item.size) }}</small>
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
            <div v-if="moreOpen" ref="moreEl" class="menu-pop" @click="moreOpen = false">
              <button @click="emit('rename', item)"><Icon name="edit" :size="16" /> Đổi tên</button>
              <button v-if="canEncrypt" @click="emit('move', item)"><Icon name="folder" :size="16" /> Di chuyển đến thư mục…</button>
              <button v-if="!item.encrypted && canEncrypt" @click="emit('encrypt', item)"><Icon name="lock" :size="16" /> Mã hóa file này</button>
              <button v-if="item.encrypted" @click="emit('export', item)"><Icon name="download" :size="16" /> Xuất ra file thường</button>
              <button v-if="item.encrypted" @click="emit('remove', item)"><Icon name="trash" :size="16" /> Xóa file mã hóa</button>
            </div>
          </div>
        </div>
      </div>
      <!-- Description box like YouTube: exact view count + date on the first line -->
      <div class="watch-desc">
        <strong>
          <template v-if="me">{{ formatViews(views, true) }}&nbsp;&nbsp;</template>{{ formatDate(item.date) }}
        </strong>
        <span v-if="me && lastSeen" class="muted"> · Bạn xem lần trước {{ timeAgo(lastSeen) }}</span>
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
          :compact="!isTheater"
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
        />
      </template>
      <div v-if="upNextMore" ref="upNextEnd" class="side-end"></div>
    </aside>
  </div>
</template>
