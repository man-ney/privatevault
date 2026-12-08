<script setup>
// Account button + menu (like YouTube's avatar menu): encryption tools, theme, auto logout, log out.
// Without a logged-in user it shows only a theme toggle (saved in this browser).
import { onBeforeUnmount, onMounted, ref } from 'vue';
import Icon from './Icon.vue';
import { isPhone } from '../phone.js';

const props = defineProps({
  username: { type: String, default: '' }, // '' = not logged in
  theme: { type: String, default: 'light' },
  idleMinutes: { type: Number, default: 15 },
  idleOptions: { type: Array, required: true }, // [[minutes, label], …]
  tools: Boolean, // show the encryption tools (library only)
  plainCount: { type: Number, default: 0 },
  jobRunning: Boolean,
  busy: Boolean,
  vaultName: { type: String, default: '' }, // name of the vault subfolder (tools only)
});
const emit = defineEmits(['set-theme', 'set-idle', 'encrypt-all', 'add-files', 'vault', 'logout']);

const open = ref(false);
const close = () => { open.value = false; };
const onKey = (e) => { if (e.key === 'Escape' && open.value) { open.value = false; e.preventDefault(); } };
onMounted(() => { document.addEventListener('click', close); window.addEventListener('keydown', onKey); });
onBeforeUnmount(() => { document.removeEventListener('click', close); window.removeEventListener('keydown', onKey); });
const pick = (event, ...args) => { open.value = false; emit(event, ...args); };
const initial = () => (props.username || '?').slice(0, 1).toUpperCase();
</script>

<template>
  <button
    v-if="!username"
    class="icon-btn"
    :title="theme === 'dark' ? 'Chuyển sang giao diện sáng' : 'Chuyển sang giao diện tối'"
    @click="emit('set-theme', theme === 'dark' ? 'light' : 'dark')"
  ><Icon :name="theme === 'dark' ? 'sun' : 'moon'" /></button>

  <div v-else class="user-wrap" @click.stop>
    <button :class="['user-chip', { open }]" :title="`Đang đăng nhập: ${username}`" @click="open = !open">
      <span class="user-avatar">{{ initial() }}</span>
      <span class="hide-sm">{{ username }}</span>
      <span v-if="jobRunning" class="user-dot" title="Đang có tác vụ chạy"></span>
    </button>
    <!-- On a phone: a bottom sheet over everything -->
    <Teleport to="body" :disabled="!isPhone">
    <div v-if="open && isPhone" class="sheet-scrim" @click.stop="open = false"></div>
    <div v-if="open" :class="['menu-pop', 'user-menu', { sheet: isPhone }]" @click.stop>
      <div class="user-head"><span class="user-avatar big">{{ initial() }}</span><strong>{{ username }}</strong></div>
      <template v-if="tools">
        <hr />
        <button :disabled="!plainCount || jobRunning" @click="pick('encrypt-all')">
          <Icon name="lock" :size="16" /> Mã hóa tất cả file thường <b v-if="plainCount" class="muted">{{ plainCount }}</b>
        </button>
        <button :disabled="busy" @click="pick('add-files')"><Icon name="plus" :size="16" /> Thêm file từ máy và mã hóa</button>
        <button :disabled="busy || jobRunning" @click="pick('vault')">
          <Icon name="folder" :size="16" /> Thư mục kho <b class="muted vault-name">{{ vaultName }}</b>
        </button>
      </template>
      <hr />
      <label>Giao diện
        <div class="theme-switch">
          <button :class="{ on: theme === 'light' }" @click="emit('set-theme', 'light')"><Icon name="sun" :size="15" /> Sáng</button>
          <button :class="{ on: theme === 'dark' }" @click="emit('set-theme', 'dark')"><Icon name="moon" :size="15" /> Tối</button>
        </div>
      </label>
      <label>Tự đăng xuất khi không dùng
        <select class="sort" :value="idleMinutes" @change="emit('set-idle', Number($event.target.value))">
          <option v-for="[m, label] in idleOptions" :key="m" :value="m">{{ label }}</option>
        </select>
      </label>
      <small class="muted">Cũng tự đăng xuất khoảng 3 phút sau khi đóng hết tab PrivateVault.</small>
      <hr />
      <button @click="pick('logout')"><Icon name="unlock" :size="16" /> Đăng xuất</button>
    </div>
    </Teleport>
  </div>
</template>
