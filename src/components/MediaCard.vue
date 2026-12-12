<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { placeMenu } from '../popup.js';
import { thumbnail } from '../thumbs.js';
import { folderAvatar, formatDuration, formatSize, formatViews, kindOf, timeAgo } from '../format.js';
import Icon from './Icon.vue';
import { canHover, isPhone } from '../phone.js';

const props = defineProps({
  item: { type: Object, required: true },
  src: { type: String, required: true },
  compact: Boolean,
  active: Boolean,
  canEncrypt: Boolean,
  selectable: Boolean, // can be ticked for "encrypt selected"
  selected: Boolean,
  selecting: Boolean, // selection mode: clicking the card toggles it instead of opening it
  views: { type: Number, default: 0 }, // this user's view count
  liked: Boolean,
  inPlaylist: Boolean, // shown inside a playlist: offer "remove from playlist"
});
const emit = defineEmits(['open', 'encrypt', 'export', 'remove', 'select', 'select-start', 'save', 'unlist', 'rename', 'move', 'folder']);
const onClick = (e) => {
  if (!props.selecting) emit('open', props.item);
  else if (props.selectable) emit('select', e);
};

const root = ref(null);
const thumb = ref(null);
const duration = ref(null);
const loaded = ref(false);
const preview = ref(false);
const animated = ref(false); // animated GIF/WebP/PNG/AVIF: plays on hover like a video
const menu = ref(false);
const menuEl = ref(null);
// On a phone the menu is a bottom sheet (teleported to <body>), so it needs no placement.
const toggleMenu = () => { menu.value = !menu.value; if (menu.value && !isPhone.value) nextTick(() => placeMenu(menuEl.value)); };
// "Channel" avatar like YouTube's mobile feed: the folder's first letter on a colour picked from its name.
const avatar = computed(() => folderAvatar(props.item.album));
// Like YouTube's channel name/avatar: opens the folder's page (outside selection mode).
const onFolder = (e) => {
  if (props.selecting) return;
  e.stopPropagation();
  emit('folder', props.item.album || '');
};
const kind = computed(() => kindOf(props.item));
let observer = null, hoverTimer = null, request = null, onScreen = false, unmounted = false;

async function load() {
  if (kind.value === 'other') { loaded.value = true; return; }
  // Requested right away (filled in the background); the observer tells the queue whether this card is on screen,
  // so cards in view are served first.
  request = thumbnail(props.item.id, props.src, kind.value, props.item.mime, () => onScreen, (url) => {
    if (!unmounted) { thumb.value = url; loaded.value = true; }
  });
  const r = await request.promise;
  if (unmounted || r.cancelled) return;
  thumb.value = r.url; duration.value = r.duration; animated.value = !!r.animated; loaded.value = true;
  observer?.disconnect();
}
onMounted(() => {
  observer = new IntersectionObserver((entries) => {
    onScreen = entries[entries.length - 1].isIntersecting;
  }, { rootMargin: '400px' });
  observer.observe(root.value);
  load();
});
onBeforeUnmount(() => { unmounted = true; observer?.disconnect(); request?.release(); clearTimeout(hoverTimer); });

// Hovering a video or animated-image card (grid or "Up next" list) plays a muted preview after a short delay.
const enter = () => { if (!canHover.value) return; if (kind.value === 'video' || animated.value) hoverTimer = setTimeout(() => { preview.value = true; }, 600); };
// A tap on the bottom sheet also makes the card "lose the mouse": only close the menu that way with a real mouse.
const leave = () => { clearTimeout(hoverTimer); preview.value = false; if (!isPhone.value) menu.value = false; };
</script>

<template>
  <article ref="root" :class="['card', { compact, active, selecting, selected, dim: selecting && !selectable }]" @click="onClick" @mouseenter="enter" @mouseleave="leave">
    <div class="thumb">
      <button v-if="selectable && selecting && !compact" :class="['select-box', { on: selected }]" :title="selected ? 'Bỏ chọn' : 'Chọn'" @click.stop="emit('select', $event)"><Icon name="check" :size="15" /></button>
      <img v-if="thumb" :src="thumb" alt="" draggable="false" />
      <div v-else :class="['thumb-ph', { shimmer: !loaded }]"><Icon v-if="loaded" :name="kind === 'video' ? 'video' : kind === 'audio' ? 'music' : 'image'" :size="compact ? 22 : 30" /></div>
      <img v-if="preview && animated" class="preview" :src="src" alt="" draggable="false" />
      <video v-else-if="preview" class="preview" :src="src" muted autoplay loop playsinline></video>
      <span v-if="duration" class="duration">{{ formatDuration(duration) }}</span>
      <span v-else-if="animated" class="duration">{{ item.mime === 'image/gif' ? 'GIF' : 'ẢNH ĐỘNG' }}</span>
      <span v-else-if="kind === 'image' && !compact" class="duration">ẢNH</span>
      <span v-else-if="kind === 'audio' && loaded" class="duration">ÂM THANH</span>
      <span v-if="item.encrypted" class="lock-badge" title="Đã mã hóa"><Icon name="lock" :size="14" /></span>
    </div>
    <div class="card-body">
      <div v-if="!compact" class="card-avatar" :style="avatar ? { background: avatar.color } : null" title="Mở thư mục" @click="onFolder">
        <template v-if="avatar">{{ avatar.letter }}</template><Icon v-else name="folder" :size="16" />
      </div>
      <div class="card-text">
        <div class="card-title" :title="item.name">{{ item.name }}</div>
        <!-- Two lines on a wide screen; one line "folder • views • time" on a phone -->
        <div class="card-metas">
          <div class="card-meta"><span class="card-folder" title="Mở thư mục" @click="onFolder">{{ item.album || 'Thư mục gốc' }}</span></div>
          <div class="card-meta">
            <!-- Like YouTube: "1,2 N lượt xem • 3 ngày trước"; the file size is in the tooltip -->
            <span :title="formatSize(item.size)">{{ formatViews(views) }}</span> • {{ timeAgo(item.date) }}
            <Icon v-if="liked" name="heart" :size="13" class="liked-mark" />
          </div>
        </div>
      </div>
      <!-- ⋮ menu sits to the right of the title, like YouTube -->
      <div v-if="!selecting" class="card-actions">
        <button :class="['card-menu', { open: menu }]" title="Tùy chọn" @click.stop="toggleMenu"><Icon name="more" :size="20" /></button>
        <Teleport to="body" :disabled="!isPhone">
        <div v-if="menu && isPhone" class="sheet-scrim" @click.stop="menu = false"></div>
        <div v-if="menu" ref="menuEl" :class="['menu-pop', { sheet: isPhone }]" @click.stop>
          <div v-if="isPhone" class="sheet-title">{{ item.name }}</div>
          <button @click="menu = false; emit('save', item)"><Icon name="playlist" :size="16" /> Lưu vào playlist</button>
          <button v-if="inPlaylist" @click="menu = false; emit('unlist', item)"><Icon name="close" :size="16" /> Xóa khỏi playlist này</button>
          <button v-if="selectable" @click="menu = false; emit('select-start', item)"><Icon name="select" :size="16" /> Chọn</button>
          <button @click="menu = false; emit('rename', item)"><Icon name="edit" :size="16" /> Đổi tên</button>
          <button v-if="canEncrypt" @click="menu = false; emit('move', item)"><Icon name="folder" :size="16" /> Di chuyển đến thư mục…</button>
          <button v-if="!item.encrypted" @click="menu = false; emit('encrypt', item)"><Icon name="lock" :size="16" /> Mã hóa file này</button>
          <button v-if="item.encrypted" @click="menu = false; emit('export', item)"><Icon name="download" :size="16" /> Xuất ra file thường</button>
          <button v-if="item.encrypted" @click="menu = false; emit('remove', item)"><Icon name="trash" :size="16" /> Xóa file mã hóa</button>
        </div>
        </Teleport>
      </div>
    </div>
  </article>
</template>
