<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import MediaCard from './MediaCard.vue';
import VideoPlayer from './VideoPlayer.vue';
import Icon from './Icon.vue';
import { formatDate, formatSize, formatViews, kindOf, timeAgo } from '../format.js';

const props = defineProps({
  item: { type: Object, required: true },
  items: { type: Array, required: true },
  mediaUrl: { type: Function, required: true },
  canEncrypt: Boolean,
  me: { type: Object, default: null }, // logged-in user's { likes, views, playlists }; null when not logged in
});
const emit = defineEmits(['back', 'open', 'encrypt', 'export', 'remove', 'like', 'save']);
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
const closeMore = () => { moreOpen.value = false; };
watch(() => props.item.id, closeMore);
onMounted(() => document.addEventListener('click', closeMore));
onBeforeUnmount(() => document.removeEventListener('click', closeMore));

const kind = computed(() => kindOf(props.item));
const index = computed(() => props.items.findIndex((i) => i.id === props.item.id));
const nextItem = computed(() => (index.value >= 0 && props.items.length > 1 ? props.items[(index.value + 1) % props.items.length] : null));
const prevItem = computed(() => (index.value >= 0 && props.items.length > 1 ? props.items[(index.value - 1 + props.items.length) % props.items.length] : null));
// For the video player, next/previous skip over images (like a video playlist).
const findVideo = (step) => {
  const list = props.items, n = list.length, i = index.value;
  if (i < 0) return null;
  for (let k = 1; k < n; k++) {
    const it = list[(i + step * k + n * k) % n];
    if (kindOf(it) === 'video') return it;
  }
  return null;
};
const nextVideo = computed(() => findVideo(1));
const prevVideo = computed(() => findVideo(-1));
const upNext = computed(() => {
  const i = index.value, list = props.items;
  if (i < 0) return list.slice(0, 30);
  return [...list.slice(i + 1), ...list.slice(0, i)].slice(0, 30);
});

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

const sideEl = ref(null); // "Up next" list: scrolls on its own in the two-column layout
watch(() => props.item.id, () => { window.scrollTo({ top: 0 }); if (sideEl.value) sideEl.value.scrollTop = 0; });

const onKey = (e) => {
  if (e.defaultPrevented || e.target.closest?.('input, textarea')) return;
  // Esc closes an open menu first; only then does it leave the watch page.
  if (e.key === 'Escape' && moreOpen.value) { moreOpen.value = false; return; }
  if (e.key === 'Escape' && !document.fullscreenElement) emit('back');
  if (kind.value !== 'video') {
    if (e.key === 'ArrowRight' && nextItem.value) emit('open', nextItem.value);
    if (e.key === 'ArrowLeft' && prevItem.value) emit('open', prevItem.value);
  }
  if (kind.value === 'image' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    if (e.key === 'f' || e.key === 'F') { e.preventDefault(); toggleFullscreen(); }
    if (e.key === 't' || e.key === 'T') { e.preventDefault(); theater.value = !theater.value; }
  }
};
onMounted(() => { window.addEventListener('keydown', onKey); document.addEventListener('fullscreenchange', onFullscreenChange); });
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey);
  document.removeEventListener('fullscreenchange', onFullscreenChange);
  if (isFullscreen.value) document.exitFullscreen().catch(() => {});
});
</script>

<template>
  <div :class="['watch', { theater: isTheater }]">
    <div class="watch-main">
      <div ref="playerEl" :class="['player', kind, { fs: isFullscreen }]">
        <VideoPlayer
          v-if="kind === 'video'"
          v-model:auto-next="autoplay"
          :src="mediaUrl(item)"
          :title="item.name"
          :has-next="!!nextVideo"
          :has-prev="!!prevVideo"
          :theater="theater"
          @next="nextVideo && emit('open', nextVideo)"
          @prev="prevVideo && emit('open', prevVideo)"
          @toggle-theater="theater = !theater"
        />
        <img v-else-if="kind === 'image'" :key="item.id" :src="mediaUrl(item)" alt="" @dblclick="toggleFullscreen" />
        <div v-else class="unsupported">Không xem trước được loại file này.</div>
        <template v-if="kind === 'image' && items.length > 1">
          <button class="nav prev" title="Trước (←)" @click="emit('open', prevItem)"><Icon name="back" :size="28" /></button>
          <button class="nav next" title="Sau (→)" @click="emit('open', nextItem)"><Icon name="next" :size="28" /></button>
        </template>
        <div v-if="kind === 'image'" class="img-bar">
          <span class="img-pos">{{ position }}</span>
          <span class="img-name" v-if="isFullscreen">{{ item.name }}</span>
          <span class="spacer"></span>
          <button v-if="!isFullscreen" class="img-btn" :title="theater ? 'Chế độ mặc định (t)' : 'Chế độ rạp (t)'" @click="theater = !theater">
            <Icon :name="theater ? 'theater-off' : 'theater'" :size="20" />
          </button>
          <button class="img-btn" :title="isFullscreen ? 'Thoát toàn màn hình (f)' : 'Toàn màn hình (f)'" @click="toggleFullscreen">
            <Icon :name="isFullscreen ? 'fullscreen-exit' : 'fullscreen'" :size="20" />
          </button>
        </div>
      </div>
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
          <!-- Encryption actions stay out of sight in a ⋮ menu, like YouTube's "…" button -->
          <div v-if="item.encrypted || canEncrypt" class="more-wrap" @click.stop>
            <button :class="['btn', 'round', { open: moreOpen }]" title="Thêm" @click="moreOpen = !moreOpen"><Icon name="more" :size="18" /></button>
            <div v-if="moreOpen" class="menu-pop" @click="moreOpen = false">
              <button v-if="!item.encrypted" @click="emit('encrypt', item)"><Icon name="lock" :size="16" /> Mã hóa file này</button>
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
    </div>
    <aside ref="sideEl" class="watch-side">
      <div class="side-head">
        <strong>Tiếp theo</strong>
        <label v-if="kind === 'video'" class="switch"><input v-model="autoplay" type="checkbox" /> Tự phát</label>
      </div>
      <MediaCard
        v-for="it in upNext"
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
      />
    </aside>
  </div>
</template>
