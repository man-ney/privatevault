<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { revealMenu } from '../popup.js';
import { formatDuration } from '../format.js';

const props = defineProps({
  src: { type: String, required: true },
  title: { type: String, default: '' },
  hasNext: Boolean,
  hasPrev: Boolean,
  autoNext: Boolean,
  theater: Boolean,
  audio: Boolean, // an audio file: the picture area shows a music icon and the title
  // Mini player (bottom corner of the home page, like YouTube): only prev/play/next and the progress bar,
  // and no keyboard shortcuts (the page underneath keeps its keys, e.g. Space scrolls).
  mini: Boolean,
  // Phone mini player bar: just the picture and a thin progress line; a tap opens the watch page again.
  bare: Boolean,
  // The parent covers the screen with the player itself ("page fullscreen"): used where the browser cannot make
  // an element fullscreen (iPhone Safari only lets the bare <video> go fullscreen, which loses these controls).
  pageFs: Boolean,
});
const emit = defineEmits(['next', 'prev', 'update:autoNext', 'toggle-theater', 'playing', 'expand', 'page-fs']);

// Per-viewer preferences; storage may be unavailable, so every access is guarded.
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } },
};

const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const ICONS = {
  play: 'M8 5.14v13.72a1 1 0 0 0 1.5.86l11-6.86a1 1 0 0 0 0-1.72l-11-6.86A1 1 0 0 0 8 5.14z',
  pause: 'M6 5h4v14H6zM14 5h4v14h-4z',
  replay: 'M12 5V1.5L7 6l5 4.5V7a6 6 0 1 1-6 6H4a8 8 0 1 0 8-8z',
  next: 'M6 6.5v11a.75.75 0 0 0 1.15.63L15.5 12 7.15 5.87A.75.75 0 0 0 6 6.5zM16 6h2v12h-2z',
  prev: 'M18 6.5v11a.75.75 0 0 1-1.15.63L8.5 12l8.35-6.13A.75.75 0 0 1 18 6.5zM6 6h2v12H6z',
  high: 'M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 8v8a4.47 4.47 0 0 0 2.5-4zM14 3.23v2.06a7 7 0 0 1 0 13.42v2.06a9 9 0 0 0 0-17.54z',
  low: 'M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 8v8a4.47 4.47 0 0 0 2.5-4z',
  mute: 'M3 9v6h4l5 5V4L7 9H3zm17.6 3 2.2-2.2-1.4-1.4-2.2 2.2-2.2-2.2-1.4 1.4 2.2 2.2-2.2 2.2 1.4 1.4 2.2-2.2 2.2 2.2 1.4-1.4z',
  gear: 'M19.43 12.98a7.8 7.8 0 0 0 0-1.96l2.11-1.65a.5.5 0 0 0 .12-.64l-2-3.46a.5.5 0 0 0-.61-.22l-2.49 1a7.3 7.3 0 0 0-1.69-.98l-.38-2.65A.49.49 0 0 0 14 2h-4a.49.49 0 0 0-.49.42l-.38 2.65a7.7 7.7 0 0 0-1.69.98l-2.49-1a.5.5 0 0 0-.61.22l-2 3.46a.49.49 0 0 0 .12.64l2.11 1.65a7.9 7.9 0 0 0 0 1.96l-2.11 1.65a.5.5 0 0 0-.12.64l2 3.46a.5.5 0 0 0 .61.22l2.49-1c.52.4 1.08.73 1.69.98l.38 2.65c.03.24.24.42.49.42h4c.25 0 .46-.18.49-.42l.38-2.65a7.7 7.7 0 0 0 1.69-.98l2.49 1a.5.5 0 0 0 .61-.22l2-3.46a.5.5 0 0 0-.12-.64zM12 15.5a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7z',
  pip: 'M19 11h-8v6h8v-6zm4 8V5a2 2 0 0 0-2-2H3a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h18a2 2 0 0 0 2-2zm-2 .02H3V4.97h18v14.05z',
  theater: 'M19 6H5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2zm0 10H5V8h14v8z',
  full: 'M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z',
  exitFull: 'M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z',
};

const wrap = ref(null);
const video = ref(null);
const bar = ref(null);
const playing = ref(false);
const ended = ref(false);
const loading = ref(true);
const errorMsg = ref('');
const current = ref(0);
const duration = ref(0);
const bufferedEnd = ref(0);
const volume = ref(Math.min(1, Math.max(0, Number(store.get('pv-volume', 1)) || 0)));
const muted = ref(!!store.get('pv-muted', false));
const rate = ref(SPEEDS.includes(store.get('pv-rate', 1)) ? store.get('pv-rate', 1) : 1);
// "Lặp lại" is remembered, and excludes auto-next: turning one on turns the other off.
const loop = ref(!!store.get('pv-loop', false) && !props.autoNext);
const realFs = ref(false);
const fullscreen = computed(() => realFs.value || props.pageFs);
const controlsVisible = ref(true);
const settings = ref(null); // null | 'main' | 'speed'
const settingsEl = ref(null);
watch(() => props.mini, (m) => {
  if (!m) return;
  settings.value = null;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  if (props.pageFs) emit('page-fs', false);
});
// Scrolled down, the top of the player (and of this menu) can be under the sticky top bar: bring it into view.
watch(settings, (v) => { if (v) nextTick(() => revealMenu(settingsEl.value)); });
const hover = ref(null); // { x, width, time }
const dragging = ref(null); // seconds, while dragging the scrubber
const flash = ref(null); // { icon?, text?, key }
const pipSupported = typeof document !== 'undefined' && document.pictureInPictureEnabled;
let hideTimer = null, flashTimer = null;

const shown = computed(() => (dragging.value !== null ? dragging.value : current.value));
const pct = (t) => (duration.value ? Math.min(100, Math.max(0, (t / duration.value) * 100)) : 0);
const volumeIcon = computed(() => (muted.value || volume.value === 0 ? 'mute' : volume.value < 0.5 ? 'low' : 'high'));
const volumeModel = computed({
  get: () => (muted.value ? 0 : volume.value),
  set: (v) => { volume.value = v; muted.value = v === 0; },
});
const showUI = computed(() => controlsVisible.value || !playing.value || !!settings.value || dragging.value !== null);
const tipLeft = computed(() => {
  if (!hover.value) return 0;
  const half = previewOn.value ? previewSize.value.w / 2 + 3 : 28;
  return Math.min(Math.max(hover.value.x, half), hover.value.width - half);
});
const rateLabel = (r) => (r === 1 ? 'Chuẩn' : String(r));

watch(volume, (v) => { if (video.value) video.value.volume = v; store.set('pv-volume', v); });
watch(muted, (v) => { if (video.value) video.value.muted = v; store.set('pv-muted', v); });
watch(rate, (v) => { if (video.value) { video.value.playbackRate = v; video.value.defaultPlaybackRate = v; } store.set('pv-rate', v); });
watch(loop, (v) => {
  if (video.value) video.value.loop = v;
  store.set('pv-loop', v);
  if (v && props.autoNext) emit('update:autoNext', false);
});
watch(() => props.autoNext, (v) => { if (v) loop.value = false; });
watch(() => props.src, () => {
  wantAutoplay = true;
  // Switching videos is a user action (or follows one): try again with the user's own mute setting.
  if (autoMuted.value) { autoMuted.value = false; if (video.value) video.value.muted = muted.value; }
  ended.value = false; errorMsg.value = ''; loading.value = true;
  current.value = 0; duration.value = 0; bufferedEnd.value = 0; dragging.value = null; hover.value = null;
  resetPreview();
  updateMediaSession();
});
watch(() => [props.hasNext, props.hasPrev, props.title], updateMediaSession);

function applyPrefs() {
  const v = video.value;
  if (!v) return;
  v.volume = volume.value; v.muted = muted.value;
  v.playbackRate = rate.value; v.defaultPlaybackRate = rate.value; v.loop = loop.value;
}

// ---------- autoplay ----------
// Every opened video starts by itself. Browsers block autoplay *with sound* when the page has had no user
// interaction (reload, Back/Forward, new tab); then it plays muted, like YouTube, with a "tap to unmute" button.
// That forced mute is temporary: it is not saved as the user's mute preference.
const autoMuted = ref(false);
let wantAutoplay = true;
async function tryAutoplay() {
  const v = video.value;
  if (!v || !wantAutoplay || !v.paused) return;
  wantAutoplay = false;
  try {
    await v.play();
  } catch (e) {
    if (e?.name !== 'NotAllowedError' || v.muted) return;
    autoMuted.value = true;
    v.muted = true;
    try { await v.play(); } catch { autoMuted.value = false; v.muted = muted.value; }
  }
}
function unmuteAuto() {
  const v = video.value;
  autoMuted.value = false;
  if (v) v.muted = muted.value;
}

// ---------- video events ----------
const onMeta = () => {
  if (!autoMuted.value) applyPrefs();
  duration.value = Number.isFinite(video.value.duration) ? video.value.duration : 0;
  tryAutoplay();
};
// Read from the event's element: a last "timeupdate" arrives after unmount, when the ref is already null.
const onTime = (e) => { if (dragging.value === null) current.value = e.target.currentTime; updateBuffered(); };
function updateBuffered() {
  const v = video.value, b = v?.buffered;
  if (!b) return;
  let end = 0;
  for (let i = 0; i < b.length; i++) if (b.start(i) <= v.currentTime + 0.5) end = Math.max(end, b.end(i));
  bufferedEnd.value = end;
}
watch(playing, (p) => emit('playing', p), { immediate: true });
const onPlay = () => { playing.value = true; ended.value = false; poke(); };
const onPause = () => { playing.value = false; controlsVisible.value = true; };
const onEnded = () => {
  playing.value = false; ended.value = true; controlsVisible.value = true;
  if (props.autoNext && props.hasNext) emit('next'); // auto-play: go straight to the next video
};
const onError = () => {
  loading.value = false;
  errorMsg.value = 'Trình duyệt không phát được video này. Định dạng có thể chưa được hỗ trợ (ví dụ HEVC/H.265 hoặc một số file MKV).';
};
const onVolumeChange = () => {
  const v = video.value;
  if (!v || autoMuted.value) return; // the temporary autoplay mute is not the user's choice
  volume.value = v.volume; muted.value = v.muted;
};

// ---------- actions ----------
function showFlash(icon, text = '') {
  clearTimeout(flashTimer);
  flash.value = { icon, text, key: Date.now() };
  flashTimer = setTimeout(() => { flash.value = null; }, 650);
}
function togglePlay() {
  const v = video.value;
  if (!v || errorMsg.value) return;
  if (v.paused || v.ended) {
    if (v.ended) v.currentTime = 0;
    v.play().catch(() => {});
    showFlash('play');
  } else {
    v.pause();
    showFlash('pause');
  }
}
function seekTo(t) {
  const v = video.value;
  if (!v || !duration.value) return;
  v.currentTime = Math.min(Math.max(0, t), duration.value);
  current.value = v.currentTime;
}
function seekBy(d) {
  seekTo((video.value?.currentTime || 0) + d);
  showFlash(null, `${d > 0 ? '+' : '−'}${Math.abs(d)} giây`);
}
function changeVolume(d) {
  const next = Math.round(Math.min(1, Math.max(0, (muted.value ? 0 : volume.value) + d)) * 100) / 100;
  volume.value = next; muted.value = next === 0;
  showFlash(volumeIcon.value, `${Math.round(next * 100)}%`);
}
function toggleMute() {
  if (autoMuted.value) { unmuteAuto(); showFlash(volumeIcon.value); return; }
  if (muted.value || volume.value === 0) { muted.value = false; if (volume.value === 0) volume.value = 0.5; }
  else muted.value = true;
  showFlash(volumeIcon.value);
}
function changeRate(dir) {
  const i = SPEEDS.indexOf(rate.value);
  const next = SPEEDS[Math.min(SPEEDS.length - 1, Math.max(0, i + dir))];
  rate.value = next;
  showFlash(null, `${rateLabel(next)}x`);
}
async function toggleFullscreen() {
  const v = video.value;
  if (props.pageFs) { emit('page-fs', false); return; }
  try {
    if (document.fullscreenElement) { await document.exitFullscreen(); return; }
    if (!wrap.value.requestFullscreen) throw new Error('unsupported');
    await wrap.value.requestFullscreen({ navigationUI: 'hide' });
    // Phones: a landscape video turns the screen sideways, like YouTube (only allowed in fullscreen).
    if (v && v.videoWidth > v.videoHeight) screen.orientation?.lock?.('landscape')?.catch(() => {});
  } catch {
    // iPhone (or fullscreen refused): cover the page instead of the native <video> fullscreen, so the
    // prev/next buttons, settings and the rest of these controls stay available.
    emit('page-fs', true);
  }
}
async function togglePip() {
  try {
    if (document.pictureInPictureElement) await document.exitPictureInPicture();
    else await video.value.requestPictureInPicture();
  } catch { /* not supported for this video */ }
}
const onFullscreenChange = () => {
  realFs.value = document.fullscreenElement === wrap.value;
  if (!document.fullscreenElement) { try { screen.orientation?.unlock?.(); } catch { /* unsupported */ } }
};


// ---------- controls visibility ----------
function poke() {
  controlsVisible.value = true;
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => { controlsVisible.value = false; }, 2600);
}
const onLeave = () => { clearTimeout(hideTimer); if (playing.value && !settings.value) controlsVisible.value = false; };
// Touch, like YouTube's app: a tap shows/hides the controls (play/pause is the big button in the middle),
// double-tapping the left or right third seeks 10 s back/forward (keep tapping to seek further).
let lastPointer = 'mouse', wasVisible = false, lastTap = { t: 0, side: 0 };
function onSurfaceDown(e) {
  lastPointer = e.pointerType;
  wasVisible = showUI.value && controlsVisible.value; // read before touchstart pokes the controls
}
function onSurfaceClick(e) {
  if (props.bare) { emit('expand'); return; }
  if (settings.value) { settings.value = null; return; }
  if (lastPointer !== 'touch' || props.mini) { togglePlay(); return; }
  const r = wrap.value.getBoundingClientRect();
  const x = e.clientX - r.left;
  const side = x < r.width / 3 ? -1 : x > (r.width * 2) / 3 ? 1 : 0;
  const now = Date.now();
  if (side && side === lastTap.side && now - lastTap.t < 350) {
    seekBy(10 * side);
    lastTap.t = now;
    return;
  }
  lastTap = { t: now, side };
  if (wasVisible && playing.value) { clearTimeout(hideTimer); controlsVisible.value = false; } else poke();
}
const onSurfaceDblclick = () => { if (!props.mini && lastPointer !== 'touch') toggleFullscreen(); };
defineExpose({ togglePlay });
// Keep keyboard shortcuts working after clicking a control: don't leave focus on the button.
const releaseFocus = (e) => { const b = e.target.closest('button'); if (b && e.detail > 0) b.blur(); };

// ---------- scrubber ----------
function timeAt(clientX) {
  const r = bar.value.getBoundingClientRect();
  return (Math.min(Math.max(clientX - r.left, 0), r.width) / r.width) * duration.value;
}
function onBarMove(e) {
  if (!duration.value) return;
  const r = bar.value.getBoundingClientRect();
  hover.value = { x: Math.min(Math.max(e.clientX - r.left, 0), r.width), width: r.width, time: timeAt(e.clientX) };
  if (dragging.value !== null) dragging.value = hover.value.time;
  requestPreview(hover.value.time);
}
function onBarDown(e) {
  if (!duration.value || e.button !== 0) return;
  bar.value.setPointerCapture(e.pointerId);
  dragging.value = timeAt(e.clientX);
  onBarMove(e);
}
function onBarUp() {
  if (dragging.value === null) return;
  seekTo(dragging.value);
  dragging.value = null;
}
const onBarLeave = () => { if (dragging.value === null) hover.value = null; };

// ---------- scrubber preview ----------
// A second, hidden <video> on the same stream is seeked to the hovered time and its frame is shown above the
// time tip. Times are rounded to buckets (about 200 per video) so frames can be reused; frames are kept in memory
// only (never written to disk) and dropped when the video changes or the player closes.
// Only one seek runs at a time; while it runs, only the latest hovered bucket is remembered.
const PREVIEW_BOX = { w: 160, h: 120 }; // the frame is fitted inside this box
const MAX_FRAMES = 300;
const previewCanvas = ref(null);
const previewSize = ref({ w: 160, h: 90 });
const previewHas = ref(false); // the canvas holds a frame of this video
const previewFailed = ref(false);
const previewOn = computed(() => !props.audio && !previewFailed.value && previewHas.value);
const frames = new Map(); // bucket -> ImageBitmap (Map order = least recently used first)
let pv = null, pvBusy = false, pvWant = null, pvTimer = null, pvGen = 0;

const bucketStep = () => Math.max(1, duration.value / 200);
const bucketOf = (t) => Math.round(t / bucketStep());

function drawPreview(bmp) {
  const c = previewCanvas.value;
  if (!c) return;
  if (c.width !== bmp.width || c.height !== bmp.height) { c.width = bmp.width; c.height = bmp.height; }
  c.getContext('2d').drawImage(bmp, 0, 0);
  previewHas.value = true;
}

function requestPreview(t) {
  if (props.audio || previewFailed.value || !duration.value) return;
  const b = bucketOf(t);
  const hit = frames.get(b);
  if (hit) {
    frames.delete(b); frames.set(b, hit); // mark as recently used
    drawPreview(hit);
    return;
  }
  pvWant = b; // the canvas keeps the previous frame until this one is ready
  pumpPreview();
}

function ensurePreviewVideo() {
  if (pv) return pv;
  const v = document.createElement('video');
  v.muted = true; v.playsInline = true; v.preload = 'metadata';
  // Events of a video already replaced by resetPreview() are ignored.
  v.addEventListener('loadedmetadata', () => { if (pv === v) pumpPreview(); });
  v.addEventListener('seeked', () => { if (pv === v) onPreviewSeeked(); });
  v.addEventListener('error', () => { if (pv === v) { previewFailed.value = true; finishSeek(); } });
  v.src = props.src;
  return (pv = v);
}

function pumpPreview() {
  if (pvBusy || pvWant === null) return;
  const v = ensurePreviewVideo();
  if (v.readyState < 1) return; // loadedmetadata calls back
  const b = pvWant;
  pvWant = null;
  if (frames.has(b)) { if (hover.value && bucketOf(hover.value.time) === b) drawPreview(frames.get(b)); return pumpPreview(); }
  pvBusy = true;
  v.dataset.bucket = b;
  pvTimer = setTimeout(finishSeek, 8000); // a stuck seek must not block later previews
  v.currentTime = Math.min(b * bucketStep(), Math.max(0, (Number.isFinite(v.duration) ? v.duration : duration.value) - 0.1));
}

async function onPreviewSeeked() {
  const v = pv, gen = pvGen, b = Number(v.dataset.bucket);
  if (!pvBusy) return;
  try {
    if (v.videoWidth) {
      const s = Math.min(PREVIEW_BOX.w / v.videoWidth, PREVIEW_BOX.h / v.videoHeight);
      const w = Math.max(2, Math.round(v.videoWidth * s)), h = Math.max(2, Math.round(v.videoHeight * s));
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      c.getContext('2d').drawImage(v, 0, 0, w, h);
      const bmp = await createImageBitmap(c);
      if (gen !== pvGen) { bmp.close(); return; }
      previewSize.value = { w, h };
      frames.set(b, bmp);
      if (frames.size > MAX_FRAMES) { const [k, old] = frames.entries().next().value; frames.delete(k); old.close(); }
      if (hover.value && bucketOf(hover.value.time) === b) drawPreview(bmp);
    }
  } catch { /* no frame */ }
  if (gen === pvGen) finishSeek();
}

function finishSeek() {
  clearTimeout(pvTimer);
  pvBusy = false;
  pumpPreview();
}

function resetPreview() {
  pvGen++;
  clearTimeout(pvTimer);
  pvBusy = false; pvWant = null;
  if (pv) { pv.removeAttribute('src'); pv.load(); pv = null; }
  for (const bmp of frames.values()) bmp.close();
  frames.clear();
  previewHas.value = false; previewFailed.value = false;
}

// ---------- keyboard (YouTube-style shortcuts) ----------
function onKey(e) {
  if (props.mini) return;
  if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.target.closest?.('input, textarea, select, [contenteditable="true"]')) return;
  if (document.querySelector('.modal-backdrop')) return;
  // Esc first closes the settings menu (preventDefault tells the watch page not to leave as well).
  if (e.key === 'Escape' && settings.value) { settings.value = null; e.preventDefault(); return; }
  const v = video.value;
  let handled = true;
  switch (e.key) {
    case ' ': case 'k': togglePlay(); break;
    case 'j': seekBy(-10); break;
    case 'l': seekBy(10); break;
    case 'ArrowLeft': seekBy(-5); break;
    case 'ArrowRight': seekBy(5); break;
    case 'ArrowUp': changeVolume(0.05); break;
    case 'ArrowDown': changeVolume(-0.05); break;
    case 'm': toggleMute(); break;
    case 'f': toggleFullscreen(); break;
    case 't': if (!fullscreen.value) emit('toggle-theater'); break;
    case 'i': if (pipSupported) togglePip(); break;
    case 'N': if (props.hasNext) emit('next'); break;
    case 'P': if (props.hasPrev) emit('prev'); break;
    // In fullscreen, Page Down / Page Up also go to the next / previous file (handy with a presentation clicker).
    case 'PageDown': if (fullscreen.value && props.hasNext) emit('next'); else handled = false; break;
    case 'PageUp': if (fullscreen.value && props.hasPrev) emit('prev'); else handled = false; break;
    case '>': changeRate(1); break;
    case '<': changeRate(-1); break;
    case '.': if (v?.paused) seekTo(v.currentTime + 1 / 30); else handled = false; break;
    case ',': if (v?.paused) seekTo(v.currentTime - 1 / 30); else handled = false; break;
    case 'Home': seekTo(0); break;
    case 'End': seekTo(duration.value); break;
    default:
      if (/^[0-9]$/.test(e.key)) seekTo((Number(e.key) / 10) * duration.value);
      else handled = false;
  }
  if (handled) { e.preventDefault(); poke(); }
}

// ---------- media keys / OS media controls ----------
function updateMediaSession() {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({ title: props.title || 'PrivateVault' });
    navigator.mediaSession.setActionHandler('nexttrack', props.hasNext ? () => emit('next') : null);
    navigator.mediaSession.setActionHandler('previoustrack', props.hasPrev ? () => emit('prev') : null);
    navigator.mediaSession.setActionHandler('seekbackward', () => seekBy(-10));
    navigator.mediaSession.setActionHandler('seekforward', () => seekBy(10));
  } catch { /* unsupported action */ }
}

// Any click outside the settings menu closes it (the menu and the gear button stop their own clicks).
const closeSettings = () => { settings.value = null; };

onMounted(() => {
  window.addEventListener('keydown', onKey);
  document.addEventListener('click', closeSettings);
  document.addEventListener('fullscreenchange', onFullscreenChange);
  updateMediaSession();
  poke();
});
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey);
  document.removeEventListener('click', closeSettings);
  document.removeEventListener('fullscreenchange', onFullscreenChange);
  clearTimeout(hideTimer); clearTimeout(flashTimer);
  resetPreview();
  if (document.pictureInPictureElement === video.value) document.exitPictureInPicture().catch(() => {});
  if ('mediaSession' in navigator) {
    try {
      for (const a of ['nexttrack', 'previoustrack', 'seekbackward', 'seekforward']) navigator.mediaSession.setActionHandler(a, null);
      navigator.mediaSession.metadata = null;
    } catch { /* ignore */ }
  }
});
</script>

<template>
  <div ref="wrap" :class="['vp', { 'vp-hidden': !showUI, 'vp-fs': fullscreen, 'vp-scrub': dragging !== null, 'vp-mini': mini, 'vp-bare': bare }]" @mousemove="poke" @mouseleave="onLeave" @touchstart.passive="poke">
    <video
      ref="video"
      :src="src"
      playsinline
      preload="metadata"
      @loadedmetadata="onMeta"
      @durationchange="onMeta"
      @timeupdate="onTime"
      @progress="updateBuffered"
      @play="onPlay"
      @pause="onPause"
      @ended="onEnded"
      @waiting="loading = true"
      @seeking="loading = true"
      @canplay="loading = false"
      @playing="loading = false"
      @seeked="loading = false"
      @error="onError"
      @volumechange="onVolumeChange"
      @ratechange="rate = video.playbackRate"
    ></video>

    <div v-if="audio" class="vp-audio">
      <svg width="72" height="72" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M9 18V5l12-2v13M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0zm12-2a3 3 0 1 1-6 0 3 3 0 0 1 6 0z" />
      </svg>
      <span>{{ title }}</span>
    </div>
    <div class="vp-surface" @pointerdown="onSurfaceDown" @click="onSurfaceClick" @dblclick="onSurfaceDblclick"></div>
    <!-- Touch screens: big prev / play / next in the middle (shown with the other controls) -->
    <div v-if="!mini" class="vp-center">
      <button v-if="hasPrev" class="vp-cbtn" title="Video trước" @click.stop="emit('prev')"><svg viewBox="0 0 24 24"><path :d="ICONS.prev" /></svg></button>
      <button v-if="!(loading && !errorMsg && !ended)" class="vp-cbtn big" :title="playing ? 'Tạm dừng' : 'Phát'" @click.stop="togglePlay(); poke()">
        <svg viewBox="0 0 24 24"><path :d="ICONS[ended ? 'replay' : playing ? 'pause' : 'play']" /></svg>
      </button>
      <span v-else class="vp-cgap"></span>
      <button v-if="hasNext" class="vp-cbtn" title="Video tiếp theo" @click.stop="emit('next')"><svg viewBox="0 0 24 24"><path :d="ICONS.next" /></svg></button>
    </div>
    <div v-if="!mini" class="vp-top"><slot name="top" /></div>
    <div v-if="bare" class="vp-line"><span :style="{ width: pct(shown) + '%' }"></span></div>
    <div v-if="loading && !errorMsg && !ended" class="vp-spinner"></div>
    <button v-if="autoMuted" class="vp-unmute" @click.stop="unmuteAuto">
      <svg viewBox="0 0 24 24"><path :d="ICONS.mute" /></svg> Bấm để bật tiếng
    </button>
    <div v-if="flash" :key="flash.key" class="vp-flash">
      <svg v-if="flash.icon" viewBox="0 0 24 24"><path :d="ICONS[flash.icon]" /></svg>
      <span v-if="flash.text">{{ flash.text }}</span>
    </div>
    <div v-if="errorMsg" class="vp-error">{{ errorMsg }}</div>

    <div class="vp-gradient"></div>
    <div class="vp-controls" @click="releaseFocus">
      <div
        ref="bar"
        :class="['vp-bar', { active: hover || dragging !== null }]"
        role="slider"
        aria-label="Thanh tiến độ"
        :aria-valuemax="Math.round(duration)"
        :aria-valuenow="Math.round(shown)"
        @pointerdown="onBarDown"
        @pointermove="onBarMove"
        @pointerup="onBarUp"
        @pointercancel="onBarUp"
        @pointerleave="onBarLeave"
      >
        <div class="vp-track">
          <div class="vp-buffer" :style="{ width: pct(bufferedEnd) + '%' }"></div>
          <div v-if="hover" class="vp-hoverfill" :style="{ width: pct(hover.time) + '%' }"></div>
          <div class="vp-played" :style="{ width: pct(shown) + '%' }"></div>
        </div>
        <div class="vp-knob" :style="{ left: pct(shown) + '%' }"></div>
        <div v-show="hover" :class="['vp-tip', { 'vp-tip-pic': previewOn }]" :style="{ left: tipLeft + 'px' }">
          <canvas v-show="previewOn" ref="previewCanvas" class="vp-preview" :style="{ width: previewSize.w + 'px', height: previewSize.h + 'px' }"></canvas>
          <span>{{ hover ? formatDuration(hover.time) : '' }}</span>
        </div>
      </div>

      <div class="vp-row">
        <div class="vp-group">
          <button v-if="hasPrev" class="vp-btn vp-dup" title="Video trước (Shift+P)" @click="emit('prev')"><svg viewBox="0 0 24 24"><path :d="ICONS.prev" /></svg></button>
          <button class="vp-btn vp-dup" :title="ended ? 'Xem lại' : playing ? 'Tạm dừng (k)' : 'Phát (k)'" @click="togglePlay">
            <svg viewBox="0 0 24 24"><path :d="ICONS[ended ? 'replay' : playing ? 'pause' : 'play']" /></svg>
          </button>
          <button v-if="hasNext" class="vp-btn vp-dup" title="Video tiếp theo (Shift+N)" @click="emit('next')"><svg viewBox="0 0 24 24"><path :d="ICONS.next" /></svg></button>
          <div v-if="!mini" class="vp-volume">
            <button class="vp-btn" :title="muted || volume === 0 ? 'Bật tiếng (m)' : 'Tắt tiếng (m)'" @click="toggleMute"><svg viewBox="0 0 24 24"><path :d="ICONS[volumeIcon]" /></svg></button>
            <input v-model.number="volumeModel" class="vp-vol" type="range" min="0" max="1" step="0.01" aria-label="Âm lượng" :style="{ '--v': volumeModel * 100 + '%' }" />
          </div>
          <span v-if="!mini" class="vp-time">{{ formatDuration(shown) || '0:00' }} <span>/ {{ formatDuration(duration) || '0:00' }}</span></span>
        </div>
        <div v-if="!mini" class="vp-group">
          <label v-if="hasNext" class="vp-auto" title="Tự động phát video tiếp theo">
            <input type="checkbox" :checked="autoNext" @change="emit('update:autoNext', $event.target.checked)" />
            <span class="vp-switch"></span>
          </label>
          <button :class="['vp-btn', 'vp-gear', { on: settings }]" title="Cài đặt" @click.stop="settings = settings ? null : 'main'"><svg viewBox="0 0 24 24"><path :d="ICONS.gear" fill-rule="evenodd" /></svg></button>
          <button v-if="pipSupported" class="vp-btn hide-xs" title="Hình trong hình (i)" @click="togglePip"><svg viewBox="0 0 24 24"><path :d="ICONS.pip" /></svg></button>
          <button v-if="!fullscreen" class="vp-btn hide-xs" :title="theater ? 'Chế độ mặc định (t)' : 'Chế độ rạp hát (t)'" @click="emit('toggle-theater')"><svg viewBox="0 0 24 24"><path :d="ICONS.theater" /></svg></button>
          <button class="vp-btn" :title="fullscreen ? 'Thoát toàn màn hình (f)' : 'Toàn màn hình (f)'" @click="toggleFullscreen"><svg viewBox="0 0 24 24"><path :d="ICONS[fullscreen ? 'exitFull' : 'full']" /></svg></button>
        </div>
      </div>
    </div>

    <div v-if="settings" ref="settingsEl" class="vp-menu" @click.stop>
      <template v-if="settings === 'main'">
        <button @click="settings = 'speed'"><span>Tốc độ phát</span><b>{{ rateLabel(rate) }} ›</b></button>
        <button @click="loop = !loop"><span>Lặp lại</span><b>{{ loop ? 'Bật' : 'Tắt' }}</b></button>
      </template>
      <template v-else>
        <button class="vp-menu-back" @click="settings = 'main'">‹ Tốc độ phát</button>
        <button v-for="s in SPEEDS" :key="s" :class="{ on: s === rate }" @click="rate = s; settings = null"><span>{{ rateLabel(s) }}</span><b v-if="s === rate">✓</b></button>
      </template>
    </div>
  </div>
</template>
