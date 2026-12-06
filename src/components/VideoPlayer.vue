<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { formatDuration } from '../format.js';

const props = defineProps({
  src: { type: String, required: true },
  title: { type: String, default: '' },
  hasNext: Boolean,
  hasPrev: Boolean,
  autoNext: Boolean,
  theater: Boolean,
});
const emit = defineEmits(['next', 'prev', 'update:autoNext', 'toggle-theater']);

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
const loop = ref(false);
const fullscreen = ref(false);
const controlsVisible = ref(true);
const settings = ref(null); // null | 'main' | 'speed'
const hover = ref(null); // { x, width, time }
const dragging = ref(null); // seconds, while dragging the scrubber
const flash = ref(null); // { icon?, text?, key }
const countdown = ref(0);
const pipSupported = typeof document !== 'undefined' && document.pictureInPictureEnabled;
let hideTimer = null, flashTimer = null, countdownTimer = null;

const shown = computed(() => (dragging.value !== null ? dragging.value : current.value));
const pct = (t) => (duration.value ? Math.min(100, Math.max(0, (t / duration.value) * 100)) : 0);
const volumeIcon = computed(() => (muted.value || volume.value === 0 ? 'mute' : volume.value < 0.5 ? 'low' : 'high'));
const volumeModel = computed({
  get: () => (muted.value ? 0 : volume.value),
  set: (v) => { volume.value = v; muted.value = v === 0; },
});
const showUI = computed(() => controlsVisible.value || !playing.value || !!settings.value || dragging.value !== null);
const tipLeft = computed(() => (hover.value ? Math.min(Math.max(hover.value.x, 28), hover.value.width - 28) : 0));
const rateLabel = (r) => (r === 1 ? 'Chuẩn' : String(r));

watch(volume, (v) => { if (video.value) video.value.volume = v; store.set('pv-volume', v); });
watch(muted, (v) => { if (video.value) video.value.muted = v; store.set('pv-muted', v); });
watch(rate, (v) => { if (video.value) { video.value.playbackRate = v; video.value.defaultPlaybackRate = v; } store.set('pv-rate', v); });
watch(loop, (v) => { if (video.value) video.value.loop = v; });
watch(() => props.src, () => {
  cancelCountdown();
  wantAutoplay = true;
  // Switching videos is a user action (or follows one): try again with the user's own mute setting.
  if (autoMuted.value) { autoMuted.value = false; if (video.value) video.value.muted = muted.value; }
  ended.value = false; errorMsg.value = ''; loading.value = true;
  current.value = 0; duration.value = 0; bufferedEnd.value = 0; dragging.value = null; hover.value = null;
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
const onTime = () => { if (dragging.value === null) current.value = video.value.currentTime; updateBuffered(); };
function updateBuffered() {
  const v = video.value, b = v?.buffered;
  if (!b) return;
  let end = 0;
  for (let i = 0; i < b.length; i++) if (b.start(i) <= v.currentTime + 0.5) end = Math.max(end, b.end(i));
  bufferedEnd.value = end;
}
const onPlay = () => { playing.value = true; ended.value = false; cancelCountdown(); poke(); };
const onPause = () => { playing.value = false; controlsVisible.value = true; };
const onEnded = () => {
  playing.value = false; ended.value = true; controlsVisible.value = true;
  if (props.autoNext && props.hasNext) startCountdown();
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
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await wrap.value.requestFullscreen();
  } catch { /* not allowed */ }
}
async function togglePip() {
  try {
    if (document.pictureInPictureElement) await document.exitPictureInPicture();
    else await video.value.requestPictureInPicture();
  } catch { /* not supported for this video */ }
}
const onFullscreenChange = () => { fullscreen.value = document.fullscreenElement === wrap.value; };

// ---------- autoplay-next countdown ----------
function startCountdown() {
  cancelCountdown();
  countdown.value = 5;
  countdownTimer = setInterval(() => {
    countdown.value--;
    if (countdown.value <= 0) { cancelCountdown(); emit('next'); }
  }, 1000);
}
function cancelCountdown() { clearInterval(countdownTimer); countdownTimer = null; countdown.value = 0; }

// ---------- controls visibility ----------
function poke() {
  controlsVisible.value = true;
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => { controlsVisible.value = false; }, 2600);
}
const onLeave = () => { clearTimeout(hideTimer); if (playing.value && !settings.value) controlsVisible.value = false; };
function onSurfaceClick() {
  if (settings.value) { settings.value = null; return; }
  togglePlay();
}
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

// ---------- keyboard (YouTube-style shortcuts) ----------
function onKey(e) {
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
  clearTimeout(hideTimer); clearTimeout(flashTimer); cancelCountdown();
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
  <div ref="wrap" :class="['vp', { 'vp-hidden': !showUI, 'vp-fs': fullscreen }]" @mousemove="poke" @mouseleave="onLeave" @touchstart.passive="poke">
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

    <div class="vp-surface" @click="onSurfaceClick" @dblclick="toggleFullscreen"></div>
    <div v-if="loading && !errorMsg && !ended" class="vp-spinner"></div>
    <button v-if="autoMuted" class="vp-unmute" @click.stop="unmuteAuto">
      <svg viewBox="0 0 24 24"><path :d="ICONS.mute" /></svg> Bấm để bật tiếng
    </button>
    <div v-if="flash" :key="flash.key" class="vp-flash">
      <svg v-if="flash.icon" viewBox="0 0 24 24"><path :d="ICONS[flash.icon]" /></svg>
      <span v-if="flash.text">{{ flash.text }}</span>
    </div>
    <div v-if="errorMsg" class="vp-error">{{ errorMsg }}</div>
    <div v-if="countdown" class="vp-upnext">
      <p>Video tiếp theo sau <b>{{ countdown }}</b> giây</p>
      <div>
        <button class="vp-pill" @click="cancelCountdown">Hủy</button>
        <button class="vp-pill primary" @click="cancelCountdown(); emit('next')">Phát ngay</button>
      </div>
    </div>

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
        <div v-if="hover" class="vp-tip" :style="{ left: tipLeft + 'px' }">{{ formatDuration(hover.time) }}</div>
      </div>

      <div class="vp-row">
        <div class="vp-group">
          <button v-if="hasPrev" class="vp-btn" title="Video trước (Shift+P)" @click="emit('prev')"><svg viewBox="0 0 24 24"><path :d="ICONS.prev" /></svg></button>
          <button class="vp-btn" :title="ended ? 'Xem lại' : playing ? 'Tạm dừng (k)' : 'Phát (k)'" @click="togglePlay">
            <svg viewBox="0 0 24 24"><path :d="ICONS[ended ? 'replay' : playing ? 'pause' : 'play']" /></svg>
          </button>
          <button v-if="hasNext" class="vp-btn" title="Video tiếp theo (Shift+N)" @click="emit('next')"><svg viewBox="0 0 24 24"><path :d="ICONS.next" /></svg></button>
          <div class="vp-volume">
            <button class="vp-btn" :title="muted || volume === 0 ? 'Bật tiếng (m)' : 'Tắt tiếng (m)'" @click="toggleMute"><svg viewBox="0 0 24 24"><path :d="ICONS[volumeIcon]" /></svg></button>
            <input v-model.number="volumeModel" class="vp-vol" type="range" min="0" max="1" step="0.01" aria-label="Âm lượng" :style="{ '--v': volumeModel * 100 + '%' }" />
          </div>
          <span class="vp-time">{{ formatDuration(shown) || '0:00' }} <span>/ {{ formatDuration(duration) || '0:00' }}</span></span>
        </div>
        <div class="vp-group">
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

    <div v-if="settings" class="vp-menu" @click.stop>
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
