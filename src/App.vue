<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import MediaCard from './components/MediaCard.vue';
import WatchPage from './components/WatchPage.vue';
import Icon from './components/Icon.vue';
import FolderTree from './components/FolderTree.vue';
import AccountMenu from './components/AccountMenu.vue';
import { currentTheme, applyTheme } from './theme.js';
import { clearThumbs } from './thumbs.js';
import { folderAvatar, formatSize, kindOf } from './format.js';
import { isPhone } from './phone.js';

const token = ref('');
const stage = ref('loading'); // loading | folder | library (logging in is an optional dialog)
const hasPassword = ref(false); // false = view-only session: only unencrypted media is shown
const unlockOpen = ref(false);
const unlockPassword = ref('');
const unlockUsername = ref('');
const username = ref(''); // shown in the top bar while logged in
const folder = ref(null);
const files = ref([]);
const folderInput = ref('');
const busy = ref(false);
const progress = ref('');
const error = ref('');
const notice = ref('');
const fileInput = ref(null);

// Library view state
const search = ref('');
const searchInput = ref(null);
const kindFilter = ref('all'); // all | video | image | audio
const statusFilter = ref('all'); // all | encrypted | plain
const album = ref(null); // null = all albums
// Chip filter built from the user's own data: all | liked | recent | unwatched | popular | pl:<playlist id>
const collection = ref('all');
const me = ref({ likes: {}, views: {}, playlists: [] }); // this user's likes/views/playlists (decrypted by the server)
const playlistDialog = ref(null); // { item } while choosing playlists for an item
const newPlaylistName = ref('');
const sort = ref('newest');
// Group the home grid under date headers (Today, Yesterday, ...), like File Explorer. Remembered per browser.
// Group the home grid under headers: 'none' | 'date' (Today, Yesterday, ... like File Explorer) | 'folder'.
// Remembered per browser.
const groupBy = ref((() => {
  try { const v = localStorage.getItem('pv-group'); return ['date', 'folder'].includes(v) ? v : 'none'; } catch { return 'none'; }
})());
watch(groupBy, (v) => { try { localStorage.setItem('pv-group', v); } catch { /* storage unavailable */ } });
const watchingId = ref(null);
// ---------- sidebar, like YouTube ----------
// Home on a wide screen: docked full sidebar, or (collapsed) a narrow icon rail.
// Watch page or narrow screen: no docked sidebar; the menu button opens it as an overlay drawer.
const readSidebarPref = () => { try { return localStorage.getItem('pv-sidebar') !== '0'; } catch { return true; } };
const sidebarOpen = ref(readSidebarPref()); // docked vs rail on the home page (remembered)
watch(sidebarOpen, (v) => { try { localStorage.setItem('pv-sidebar', v ? '1' : '0'); } catch { /* storage unavailable */ } });
const drawerOpen = ref(false);
const viewportW = ref(window.innerWidth);
const onResize = () => { viewportW.value = window.innerWidth; };
const sideMode = computed(() => (watchingId.value || viewportW.value < 1000 ? 'overlay' : sidebarOpen.value ? 'docked' : 'rail'));
const showRail = computed(() => !watchingId.value && viewportW.value > 640 && sideMode.value !== 'docked');
const toggleMenu = () => {
  if (sideMode.value === 'overlay') drawerOpen.value = !drawerOpen.value;
  else sidebarOpen.value = !sidebarOpen.value;
};
const closeDrawer = () => { drawerOpen.value = false; };
const onDrawerKey = (e) => { if (e.key === 'Escape' && drawerOpen.value) { drawerOpen.value = false; e.preventDefault(); } };
watch(sideMode, (m) => { if (m !== 'overlay') drawerOpen.value = false; });
watch(() => watchingId.value, closeDrawer); // opening/closing a video closes the drawer

// ---------- phone top bar (like YouTube's mobile site) ----------
// The search field only opens on demand (it then fills the bar), and the bar slides away while scrolling down
// the home page and comes back on the slightest scroll up.
const searchOpen = ref(false);
const openSearch = () => { searchOpen.value = true; nextTick(() => searchInput.value?.focus()); };
const closeSearch = () => { search.value = ''; searchOpen.value = false; };
watch(isPhone, (p) => { if (!p) searchOpen.value = false; });
const submitSearch = (e) => {
  if (watchingId.value) closeWatch();
  if (isPhone.value) e?.target?.blur?.(); // hide the on-screen keyboard to show the results
};
const topHidden = ref(false);
let lastScrollY = 0;
const onScroll = () => {
  const y = window.scrollY, dy = y - lastScrollY;
  lastScrollY = y;
  if (!isPhone.value || watchingId.value || searchOpen.value || y < 60) topHidden.value = false;
  else if (dy > 4) topHidden.value = true;
  else if (dy < -4) topHidden.value = false;
};
watch([watchingId, searchOpen], () => { topHidden.value = false; });
// Bottom navigation: tapping the tab that is already open scrolls back to the top.
const bottomNav = (fn) => {
  const before = window.scrollY;
  selectNav(fn);
  if (before) window.scrollTo({ top: 0, behavior: 'smooth' });
};

// Dialogs
const picker = ref(null);
const newFolderName = ref('');
const confirmOpen = ref(false);
const confirmPassword = ref('');
const afterConfirm = ref(null); // function to run once the password is confirmed
const encryptDialog = ref(null); // { ids: string[] | null, count, bytes }
const deleteOriginals = ref(false);
const exportDialog = ref(null); // { ids, count, bytes, name }
const deleteEncrypted = ref(false);
const renameDialog = ref(null); // { item, base, ext }
const renameInput = ref(null);

// Bulk job
const job = ref(null);
const jobDismissed = ref(false);
let pollTimer = null;
const jobRunning = computed(() => job.value?.state === 'running');
const jobPercent = computed(() => {
  const j = job.value;
  if (!j) return 0;
  if (!j.bytesTotal) return j.state === 'running' ? 0 : 100;
  return Math.min(100, Math.round((j.bytesDone / j.bytesTotal) * 100));
});

// ---------- derived lists ----------
const counts = computed(() => {
  const c = { all: files.value.length, video: 0, image: 0, audio: 0, encrypted: 0, plain: 0 };
  for (const f of files.value) {
    const k = kindOf(f);
    if (k in c && k !== 'all') c[k]++;
    if (f.encrypted) c.encrypted++; else c.plain++;
  }
  return c;
});
// ---------- likes / views / playlists (per user, stored encrypted by the server) ----------
const isLiked = (f) => !!me.value.likes[f.key];
const viewsOf = (f) => me.value.views[f.key]?.c || 0;
const lastViewed = (f) => me.value.views[f.key]?.t || 0;
const currentPlaylist = computed(() => (collection.value.startsWith('pl:') ? me.value.playlists.find((p) => p.id === collection.value.slice(3)) || null : null));
const collections = {
  all: () => true,
  liked: (f) => isLiked(f),
  recent: (f) => lastViewed(f) > 0,
  unwatched: (f) => viewsOf(f) === 0,
  popular: (f) => viewsOf(f) > 0,
};
const inCollection = (f) => {
  if (currentPlaylist.value) return currentPlaylist.value.items.includes(f.key);
  return (collections[collection.value] || collections.all)(f);
};
// Collections with their own natural order ignore the sort menu.
const collectionOrder = computed(() => {
  if (currentPlaylist.value) {
    const pos = new Map(currentPlaylist.value.items.map((k, i) => [k, i]));
    return (a, b) => pos.get(a.key) - pos.get(b.key);
  }
  if (collection.value === 'recent') return (a, b) => lastViewed(b) - lastViewed(a);
  if (collection.value === 'popular') return (a, b) => viewsOf(b) - viewsOf(a) || lastViewed(b) - lastViewed(a);
  if (collection.value === 'liked') return (a, b) => me.value.likes[b.key] - me.value.likes[a.key];
  return null;
});
// Chip counts follow the current view (folder, type/status filters, search), i.e. what clicking the chip would show.
const chipCount = (fn) => scopedFiles.value.filter(fn).length;
const chipCounts = computed(() => ({
  liked: chipCount(collections.liked), recent: chipCount(collections.recent), popular: chipCount(collections.popular),
  unwatched: chipCount(collections.unwatched),
}));
const playlistCount = (p) => { const keys = new Set(p.items); return scopedFiles.value.filter((f) => keys.has(f.key)).length; };
const setCollection = (value) => {
  collection.value = collection.value === value && value !== 'all' ? 'all' : value;
  navigate('push');
};

const loadMe = async () => {
  me.value = await api('/api/me'); // logged in: this user's encrypted data; otherwise the shared guest data
};
const meCall = (url, body, method = 'POST') => api(url, method === 'DELETE' ? { method } : { method, json: body || {} })
  .then((d) => { me.value = d; return d; })
  .catch((e) => { error.value = e.message; return null; });
const toggleLike = (item) => meCall('/api/me/like', { key: item.key, liked: !isLiked(item) });
const recordView = (item) => { if (item?.key) meCall('/api/me/view', { key: item.key }); };
const clearHistory = () => {
  if (confirm('Xóa toàn bộ lịch sử xem của tài khoản này?')) meCall('/api/me/views/clear');
};
const openPlaylistDialog = (item) => { newPlaylistName.value = ''; playlistDialog.value = { item }; };
const togglePlaylistItem = (p, item) => meCall(`/api/me/playlists/${p.id}/items`, { key: item.key, add: !p.items.includes(item.key) });
const createPlaylist = async (item) => {
  const name = newPlaylistName.value.trim();
  if (!name) return;
  if (await meCall('/api/me/playlists', item ? { name, key: item.key } : { name })) newPlaylistName.value = '';
};
const removeFromPlaylist = (item) => currentPlaylist.value && meCall(`/api/me/playlists/${currentPlaylist.value.id}/items`, { key: item.key, add: false });
const renamePlaylist = () => {
  const p = currentPlaylist.value;
  const name = p && prompt('Tên mới cho playlist:', p.name);
  if (name && name.trim() && name.trim() !== p.name) meCall(`/api/me/playlists/${p.id}`, { name }, 'PATCH');
};
const deletePlaylist = async () => {
  const p = currentPlaylist.value;
  if (!p || !confirm(`Xóa playlist "${p.name}"? Các video trong đó không bị xóa.`)) return;
  if (await meCall(`/api/me/playlists/${p.id}`, null, 'DELETE')) { collection.value = 'all'; navigate('replace'); }
};
// An album (subfolder path) matches itself and everything below it; '' (root) matches only files directly in the folder.
const inAlbum = (fileAlbum, a) => a === null || fileAlbum === a || (a !== '' && fileAlbum.startsWith(a + '/'));

// ---------- sidebar folder tree (built from the subfolders that hold media) ----------
const folderName = computed(() => (folder.value?.path || '').split(/[\\/]/).filter(Boolean).pop() || folder.value?.path || '');
const libDirs = ref([]); // every subfolder of the library on disk, empty ones included
const folderTree = computed(() => {
  const root = { children: new Map() };
  const add = (album, n) => {
    let node = root, p = '';
    for (const part of album.split('/')) {
      p = p ? p + '/' + part : part;
      if (!node.children.has(part)) node.children.set(part, { name: part, path: p, count: 0, children: new Map() });
      node = node.children.get(part);
      node.count += n;
    }
  };
  for (const d of libDirs.value) add(d, 0);
  for (const f of files.value) if (f.album) add(f.album, 1);
  const toArray = (m) => [...m.values()]
    .sort((a, b) => a.name.localeCompare(b.name, 'vi', { numeric: true }))
    .map((n) => ({ ...n, children: toArray(n.children) }));
  return toArray(root.children);
});
const expanded = ref(new Set());
const toggleTree = (p) => { const s = new Set(expanded.value); if (s.has(p)) s.delete(p); else s.add(p); expanded.value = s; };
// Keep the selected folder visible: open all of its ancestors.
watch(album, (a) => {
  if (!a) return;
  const s = new Set(expanded.value), parts = a.split('/');
  for (let i = 1; i < parts.length; i++) s.add(parts.slice(0, i).join('/'));
  expanded.value = s;
});
const selectFolderNode = (p) => selectNav(() => { album.value = p; });
// A folder's page, like a YouTube channel: every file of the folder (and its subfolders), no other filter.
// Opened from the folder of the watch page or of a card; a playing video continues in the mini player.
const openFolderPage = (p) => selectNav(() => {
  album.value = p; kindFilter.value = 'all'; statusFilter.value = 'all'; collection.value = 'all'; search.value = '';
  window.scrollTo({ top: 0 });
});
// Header of the folder page: avatar, name, the path above it, counts, and its subfolders.
const albumPage = computed(() => {
  const a = album.value;
  if (a === null || !folder.value) return null;
  const c = { video: 0, image: 0, audio: 0, size: 0, direct: 0, all: 0 };
  for (const f of files.value) {
    if (!inAlbum(f.album, a)) continue;
    const k = kindOf(f);
    if (k in c) c[k]++;
    c.size += f.size; c.all++;
    if (f.album === a) c.direct++;
  }
  let children = folderTree.value;
  if (a) for (const part of a.split('/')) children = children.find((n) => n.name === part)?.children || [];
  const parts = a ? a.split('/') : [];
  const stats = [c.video && `${c.video} video`, c.image && `${c.image} ảnh`, c.audio && `${c.audio} âm thanh`, c.all && formatSize(c.size)].filter(Boolean);
  return {
    name: parts.length ? parts[parts.length - 1] : 'Thư mục gốc',
    crumbs: parts.slice(0, -1).map((name, i) => ({ name, path: parts.slice(0, i + 1).join('/') })),
    avatar: folderAvatar(a),
    stats: stats.length ? stats.join(' · ') : 'Chưa có file nào',
    // Root ('') shows only its own files: say so when the subfolders hold more.
    note: a === '' && files.value.length > c.all ? 'Chỉ các file nằm trực tiếp trong thư mục gốc' : '',
    children,
  };
});

const plainFiles = computed(() => files.value.filter((f) => !f.encrypted));
const sorters = {
  newest: (a, b) => b.date.localeCompare(a.date),
  oldest: (a, b) => a.date.localeCompare(b.date),
  name: (a, b) => a.name.localeCompare(b.name, 'vi', { numeric: true }),
  size: (a, b) => b.size - a.size,
  // Stable shuffle: each file gets a pseudo-random key from (id, seed), so the
  // order doesn't jump around on re-render; reshuffling just changes the seed.
  random: (a, b) => shuffleKey(a.id) - shuffleKey(b.id),
};
const shuffleSeed = ref(Math.random() * 2 ** 32 >>> 0);
function shuffleKey(id) {
  let h = shuffleSeed.value ^ 0x9e3779b9;
  const s = String(id);
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x5bd1e995);
  h ^= h >>> 15; h = Math.imul(h, 0x27d4eb2d); h ^= h >>> 13;
  return h >>> 0;
}
const reshuffle = () => { shuffleSeed.value = Math.random() * 2 ** 32 >>> 0; };
watch(sort, (s) => { if (s === 'random') reshuffle(); });
// Files of the current view before the chip (collection / playlist) is applied.
const scopedFiles = computed(() => {
  const q = search.value.trim().toLowerCase();
  return files.value.filter((f) => (kindFilter.value === 'all' || kindOf(f) === kindFilter.value)
    && (statusFilter.value === 'all' || (statusFilter.value === 'encrypted') === f.encrypted)
    && inAlbum(f.album, album.value)
    && (!q || f.name.toLowerCase().includes(q) || f.album.toLowerCase().includes(q)));
});
const visibleFiles = computed(() => {
  const list = scopedFiles.value
    .filter(inCollection)
    .sort(collectionOrder.value || sorters[sort.value]);
  if (!grouping.value) return list;
  // Groups are ordered first; inside a group the chosen sort applies. visibleFiles keeps that display
  // order, so shift-click ranges and prev/next follow what is on screen.
  const now = new Date();
  const key = new Map(list.map((f) => [f.id, groupOf(f, now).order]));
  const cmp = grouping.value === 'date'
    ? ((d) => (a, b) => d * (a - b))(sort.value === 'oldest' ? 1 : -1) // newest first; "Cũ nhất": oldest first
    : (a, b) => (a === b ? 0 : !a ? -1 : !b ? 1 : a.localeCompare(b, 'vi', { numeric: true })); // root, then A–Z
  return list.sort((a, b) => cmp(key.get(a.id), key.get(b.id)));
});
const grouping = computed(() => (collectionOrder.value || groupBy.value === 'none' ? null : groupBy.value));
// { id, label, order } of the group a file falls in for the current grouping.
function groupOf(file, now) {
  if (grouping.value === 'folder') {
    return { id: `f:${file.album}`, label: file.album ? file.album.split('/').join(' / ') : 'Thư mục gốc', order: file.album };
  }
  const g = timeGroup(file.date, now);
  return { id: `d:${g.start}`, label: g.label, order: g.start };
}

// File Explorer-style date buckets: recent ones relative to today (weeks start on Monday),
// then each earlier month of this year, then whole years.
function timeGroup(iso, now) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return { start: -8.64e15, label: 'Không rõ ngày' };
  const day = (y, m, dd) => new Date(y, m, dd).getTime();
  const Y = now.getFullYear(), M = now.getMonth(), D = now.getDate();
  const today = day(Y, M, D), yesterday = day(Y, M, D - 1);
  const weekStart = day(Y, M, D - ((now.getDay() + 6) % 7)), lastWeek = day(Y, M, D - ((now.getDay() + 6) % 7) - 7);
  const monthStart = day(Y, M, 1), lastMonth = day(Y, M - 1, 1);
  const t = d.getTime();
  if (t >= today) return { start: today, label: 'Hôm nay' };
  if (t >= yesterday) return { start: yesterday, label: 'Hôm qua' };
  if (t >= weekStart) return { start: weekStart, label: 'Đầu tuần này' };
  if (t >= lastWeek) return { start: lastWeek, label: 'Tuần trước' };
  if (t >= monthStart) return { start: monthStart, label: 'Đầu tháng này' };
  if (t >= lastMonth) return { start: lastMonth, label: 'Tháng trước' };
  if (d.getFullYear() === Y) return { start: day(Y, d.getMonth(), 1), label: `Tháng ${d.getMonth() + 1}` };
  return { start: day(d.getFullYear(), 0, 1), label: `Năm ${d.getFullYear()}` };
}
// The grid as rows: a full-width header before each group, then its cards. Cards keep their id keys, so
// toggling grouping only moves them instead of re-creating them (and re-loading their thumbnails).
// Only the first `renderLimit` files are rendered; more are added as the end of the grid nears the screen
// (mounting thousands of cards at once froze the page for seconds on a phone). Group counts are still exact.
const gridRows = computed(() => {
  const all = visibleFiles.value, list = all.slice(0, renderLimit.value);
  if (!grouping.value) return list.map((file) => ({ key: file.id, file }));
  const rows = [], now = new Date(), counts = new Map();
  for (const file of all) { const id = groupOf(file, now).id; counts.set(id, (counts.get(id) || 0) + 1); }
  let current = null;
  for (const file of list) {
    const g = groupOf(file, now);
    if (!current || current.id !== g.id) {
      current = { key: `group:${g.id}`, header: g.label, id: g.id, count: counts.get(g.id) };
      rows.push(current);
    }
    rows.push({ key: file.id, file });
  }
  return rows;
});
const hasMore = computed(() => renderLimit.value < visibleFiles.value.length);

// ---------- instant view switches ----------
// A new view (filter, chip, folder, sort…) first paints a light skeleton right away, then the real first page
// of cards on the next frame, so the click shows at once even when building the cards takes a while.
const PAGE = 24;
const renderLimit = ref(PAGE);
const switching = ref(false);
const skeletonCount = computed(() => Math.min(isPhone.value ? 4 : 12, Math.max(1, visibleFiles.value.length)));
const viewKey = computed(() => [folder.value?.path, kindFilter.value, statusFilter.value, album.value, collection.value, sort.value, groupBy.value, shuffleSeed.value].join('|'));
let restoreLimit = 0, switchFrame = 0, pendingScroll = null;
watch(viewKey, () => {
  renderLimit.value = restoreLimit || PAGE;
  restoreLimit = 0;
  switching.value = true;
  cancelAnimationFrame(switchFrame);
  // 1st frame callback runs before the skeleton is painted, the 2nd one after it.
  switchFrame = requestAnimationFrame(() => { switchFrame = requestAnimationFrame(() => { switching.value = false; }); });
});
// Typing a search does not flash the skeleton; it only starts again from the first page.
watch(search, () => { renderLimit.value = PAGE; });
// Back/Forward to a scrolled page: scroll once the real cards are there.
watch(switching, (v) => {
  if (v || pendingScroll === null) return;
  const y = pendingScroll;
  pendingScroll = null;
  nextTick(() => window.scrollTo({ top: y }));
});
const gridEnd = ref(null); // sentinel after the grid: adds a page when it comes near the screen
let gridObserver = null;
watch(gridEnd, (el) => {
  gridObserver?.disconnect();
  if (!el) return;
  gridObserver = new IntersectionObserver((entries) => {
    if (!entries.some((e) => e.isIntersecting)) return;
    renderLimit.value += PAGE;
    // Observe again after the new cards render: if the end is still near, the initial callback adds another page.
    gridObserver.unobserve(el);
    requestAnimationFrame(() => requestAnimationFrame(() => gridObserver?.observe(el)));
  }, { rootMargin: '1200px' });
  gridObserver.observe(el);
});
const watching = computed(() => files.value.find((f) => f.id === watchingId.value) || null);

// ---------- mini player (like YouTube) ----------
// Leaving the watch page while a video/audio is playing keeps it playing in a small window in the corner of the
// home page. The watch page itself stays mounted in "mini" mode, so it is the same <video> element.
const miniId = ref(null);
const playerPlaying = ref(false); // reported by the player on the watch page
let forceMini = false; // the player was dragged down: keep it in the mini player even when paused (like YouTube)
const miniItem = computed(() => (miniId.value && files.value.find((f) => f.id === miniId.value)) || null);
const playerItem = computed(() => watching.value || miniItem.value);
// Sync: decided at the moment the watch page is left, before anything else (e.g. resetView) runs.
watch(watchingId, (now, before) => {
  const keep = forceMini;
  forceMini = false;
  if (now) { miniId.value = null; return; }
  const left = before && files.value.find((f) => f.id === before);
  const kind = left && kindOf(left);
  miniId.value = left && (playerPlaying.value || keep) && (kind === 'video' || kind === 'audio') ? left.id : null;
}, { flush: 'sync' });
const minimizeWatch = () => { forceMini = true; closeWatch(); };
// Phone: the watch page is a layer over the home page, which stays in place (and scrolled) underneath.
watch([watchingId, isPhone], ([w, phone]) => document.documentElement.classList.toggle('watch-open', !!w && phone), { immediate: true });
const closeMini = () => { miniId.value = null; };
// Back to the full watch page (not counted as a new view).
const expandMini = () => {
  if (!miniId.value) return;
  watchingId.value = miniId.value;
  navigate('push', { from: 'grid' });
};
// "Next" (or auto-next at the end) inside the mini player stays in the mini player.
const onWatchOpen = (item) => {
  const kind = kindOf(item);
  if (!watchingId.value && miniId.value && (kind === 'video' || kind === 'audio')) { miniId.value = item.id; recordView(item); return; }
  openItem(item);
};

// ---------- multi-select (encrypt only some unencrypted files) ----------
const selectedIds = ref(new Set());
const selecting = ref(false);
let lastSelectedIndex = -1;
const selectableVisible = computed(() => (hasPassword.value ? visibleFiles.value : []));
const selectedItems = computed(() => files.value.filter((f) => selectedIds.value.has(f.id)));
const selectedPlain = computed(() => selectedItems.value.filter((f) => !f.encrypted));
const selectedEncrypted = computed(() => selectedItems.value.filter((f) => f.encrypted));
const selectedBytes = computed(() => selectedItems.value.reduce((n, f) => n + f.size, 0));
const allVisibleSelected = computed(() => selectableVisible.value.length > 0 && selectableVisible.value.every((f) => selectedIds.value.has(f.id)));
const toggleSelect = (item, ev) => {
  if (!hasPassword.value) return;
  const list = visibleFiles.value;
  const idx = list.findIndex((f) => f.id === item.id);
  const set = new Set(selectedIds.value);
  if (ev?.shiftKey && lastSelectedIndex >= 0 && lastSelectedIndex < list.length) {
    // Shift+click selects the whole range between the last clicked card and this one.
    const [a, b] = [Math.min(lastSelectedIndex, idx), Math.max(lastSelectedIndex, idx)];
    for (let i = a; i <= b; i++) set.add(list[i].id);
  } else if (set.has(item.id)) set.delete(item.id);
  else set.add(item.id);
  lastSelectedIndex = idx;
  selectedIds.value = set;
  selecting.value = true;
};
// "Chọn" in a card's ⋮ menu: enter selection mode with that card already ticked.
const startSelect = (item) => {
  if (!hasPassword.value) return;
  selectedIds.value = new Set([...selectedIds.value, item.id]);
  lastSelectedIndex = visibleFiles.value.findIndex((f) => f.id === item.id);
  selecting.value = true;
};
const clearSelection = () => { selectedIds.value = new Set(); selecting.value = false; lastSelectedIndex = -1; };
const selectAllVisible = () => { selectedIds.value = new Set([...selectedIds.value, ...selectableVisible.value.map((f) => f.id)]); selecting.value = true; };
const deselectVisible = () => {
  const visible = new Set(selectableVisible.value.map((f) => f.id));
  selectedIds.value = new Set([...selectedIds.value].filter((id) => !visible.has(id)));
};
const onSelectionKey = (e) => {
  if (e.key === 'Escape' && selecting.value && !watchingId.value && !document.querySelector('.modal-backdrop')) clearSelection();
};
const mediaUrl = (f) => `/api/media/${encodeURIComponent(f.id)}?token=${encodeURIComponent(token.value)}`;
// Metadata (EXIF, tags, codecs…) shown in the watch page's description box.
const loadInfo = (f) => api(`/api/info/${encodeURIComponent(f.id)}`);

// ---------- API ----------
const api = async (url, options = {}) => {
  const headers = new Headers(options.headers || {});
  headers.set('X-PVault-Token', token.value);
  let body = options.body;
  if (options.json !== undefined) { headers.set('Content-Type', 'application/json'); body = JSON.stringify(options.json); }
  const response = await fetch(url, { method: options.method || (body ? 'POST' : 'GET'), headers, body });
  const type = response.headers.get('content-type') || '';
  const data = type.includes('application/json') ? await response.json() : await response.text();
  if (!response.ok) {
    const err = new Error(data?.error || data || `HTTP ${response.status}`);
    err.status = response.status; err.data = data;
    throw err;
  }
  return data;
};

let noticeTimer = null;
watch(notice, (v) => { clearTimeout(noticeTimer); if (v) noticeTimer = setTimeout(() => { notice.value = ''; }, 4000); });

const resetView = () => {
  files.value = []; folder.value = null; picker.value = null; confirmOpen.value = false; encryptDialog.value = null; exportDialog.value = null; vaultDialog.value = null; renameDialog.value = null; folderDialog.value = null; moveDialog.value = null;
  libDirs.value = [];
  unlockOpen.value = false; unlockPassword.value = ''; unlockUsername.value = '';
  job.value = null; deleteOriginals.value = false; watchingId.value = null; album.value = null; search.value = '';
  collection.value = 'all'; playlistDialog.value = null;
  stopPolling(); clearThumbs(); clearSelection();
  miniId.value = null;
};
const run = async (fn) => {
  error.value = ''; busy.value = true;
  try { await fn(); return true; }
  catch (e) {
    error.value = e.message;
    if (e.status === 401) await recoverSession(e.message);
    else if (e.data?.needsPassword) { error.value = ''; openUnlock(); }
    return false;
  } finally { busy.value = false; progress.value = ''; }
};

onMounted(async () => {
  window.addEventListener('resize', onResize);
  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('keydown', onDrawerKey, true); // capture: Esc closes the drawer before anything else
  window.addEventListener('popstate', onPopState);
  window.addEventListener('keydown', onSelectionKey);
  startHeartbeat();
  try {
    const data = await fetch('/api/bootstrap').then((r) => r.json());
    token.value = data.token;
    hasPassword.value = !!data.hasPassword;
    username.value = data.username || '';
    if (data.loggedIn) await loadMe().catch(() => {});
    if (data.autoLocked) notice.value = autoLockMessage(data.autoLocked);
    if (!data.loggedIn) { await startGuest(); stage.value = 'folder'; }
    else if (data.folder) {
      folder.value = data.folder; stage.value = 'library';
      await refreshFiles();
      if (data.job?.state === 'running') { job.value = data.job; jobDismissed.value = false; startPolling(); }
      // After a page reload, history.state still holds the view the user was on.
      if (history.state?.pv) await applyState(history.state);
    } else stage.value = 'folder';
  } catch {
    stage.value = 'folder';
    error.value = 'Không kết nối được PrivateVault Server. Hãy khởi chạy ứng dụng trước.';
  }
  navigate('replace');
});
onUnmounted(() => { gridObserver?.disconnect(); window.removeEventListener('resize', onResize); window.removeEventListener('scroll', onScroll); window.removeEventListener('keydown', onDrawerKey, true); stopPolling(); stopHeartbeat(); window.removeEventListener('popstate', onPopState); window.removeEventListener('keydown', onSelectionKey); });

// The server always works inside a session. Without a password it is view-only:
// only unencrypted images/videos are shown. Logging in is an optional step on top of that.
const startGuest = async () => {
  const data = await api('/api/login', { json: { password: '' } });
  hasPassword.value = data.hasPassword;
  username.value = '';
  await loadMe().catch(() => { me.value = { likes: {}, views: {}, playlists: [] }; }); // shared guest data
};
const recoverSession = async (message) => {
  resetView(); hasPassword.value = false; stage.value = 'folder';
  navigate('replace');
  try { await startGuest(); } catch { /* server unreachable; error is shown below */ }
  if (message) error.value = message;
};
const openUnlock = () => { unlockPassword.value = ''; unlockUsername.value = ''; error.value = ''; unlockOpen.value = true; };
const submitUnlock = () => run(async () => {
  progress.value = 'Đang đăng nhập…';
  const data = await api('/api/login', { json: { username: unlockUsername.value, password: unlockPassword.value } });
  unlockPassword.value = ''; unlockUsername.value = '';
  username.value = data.username || '';
  unlockOpen.value = false;
  hasPassword.value = true;
  await loadMe();
  if (data.folder) {
    folder.value = data.folder;
    await refreshFiles();
  }
  notice.value = `Đã đăng nhập: ${username.value}.`;
});
// Log out: wipe the password/keys on the server, then keep browsing the same folder view-only.
// ---------- auto logout ----------
// The server logs out after the chosen idle time, or ~3 minutes after the last open page stops pinging.
// Pages ping every 30 s and say whether the user did anything (or a video is playing) since the last ping.
const IDLE_OPTIONS = [[5, '5 phút'], [15, '15 phút'], [30, '30 phút'], [60, '1 giờ'], [120, '2 giờ'], [0, 'Không bao giờ']];
const idleMinutes = computed(() => me.value.settings?.idleMinutes ?? 15);
const setIdleMinutes = (m) => meCall('/api/me/settings', { idleMinutes: Number(m) });

// ---------- theme: light by default; saved per user (encrypted) and, as a fallback, in this browser ----------
const theme = ref(currentTheme());
const setTheme = (t) => {
  theme.value = applyTheme(t);
  meCall('/api/me/settings', { theme: theme.value });
};
// When a user's data loads (login / reload), switch to that user's saved theme.
watch(() => me.value.settings?.theme, (t) => { if (t) theme.value = applyTheme(t); });
const autoLockMessage = (reason) => (reason === 'closed'
  ? 'Đã tự đăng xuất vì ứng dụng đã được đóng.'
  : 'Đã tự đăng xuất vì không có thao tác trong một thời gian.');
let activeSinceLastPing = true;
let heartbeat = null;
const markActive = () => { activeSinceLastPing = true; };
const ACTIVITY_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'scroll'];
const ping = async () => {
  if (!token.value) return;
  const playing = [...document.querySelectorAll('video:not(.preview)')].some((v) => !v.paused && !v.ended);
  const active = activeSinceLastPing || playing;
  activeSinceLastPing = false;
  try {
    const r = await api('/api/ping', { json: { active } });
    if (hasPassword.value && !r.hasPassword) await onAutoLocked(r.autoLocked);
  } catch { /* server gone or session missing: handled by the next real request */ }
};
const onVisible = () => { if (document.visibilityState === 'visible') ping(); };
function startHeartbeat() {
  ACTIVITY_EVENTS.forEach((e) => window.addEventListener(e, markActive, { passive: true }));
  document.addEventListener('visibilitychange', onVisible);
  heartbeat = setInterval(ping, 30000);
}
function stopHeartbeat() {
  ACTIVITY_EVENTS.forEach((e) => window.removeEventListener(e, markActive));
  document.removeEventListener('visibilitychange', onVisible);
  clearInterval(heartbeat);
}
// The server already locked the session and keeps the folder open view-only; mirror that here.
const onAutoLocked = async (reason) => {
  const path = stage.value === 'library' ? folder.value?.path : '';
  resetView(); confirmPassword.value = ''; hasPassword.value = false; username.value = '';
  await loadMe().catch(() => { me.value = { likes: {}, views: {}, playlists: [] }; }); // now the guest data
  stage.value = 'folder';
  if (path) await openFolder(path, 'replace');
  else navigate('replace');
  notice.value = autoLockMessage(reason);
};

const lock = async () => {
  const path = stage.value === 'library' ? folder.value?.path : '';
  try { await api('/api/lock', { method: 'POST' }); } catch { /* already gone */ }
  resetView(); confirmPassword.value = ''; hasPassword.value = false; username.value = ''; stage.value = 'folder';
  try { await startGuest(); } catch (e) { error.value = e.message; navigate('replace'); return; }
  if (path) await openFolder(path, 'replace');
  else navigate('replace');
  notice.value = 'Đã đăng xuất.';
};

// Keeps the open item when its id changes (a plain file that was just encrypted gets a new id).
const refreshFiles = async () => {
  const before = watching.value;
  const data = await api('/api/files');
  files.value = data.files;
  libDirs.value = data.dirs || [];
  folder.value = data.folder;
  if (data.folder) hasPassword.value = data.folder.hasPassword;
  // Drop selections whose files are gone (e.g. after a job finished).
  if (selectedIds.value.size) {
    const ids = new Set(files.value.map((f) => f.id));
    selectedIds.value = new Set([...selectedIds.value].filter((id) => ids.has(id)));
  }
  if (before && !files.value.some((f) => f.id === before.id)) {
    const twin = files.value.find((f) => f.name === before.name && f.album === before.album && f.size === before.size);
    watchingId.value = twin ? twin.id : null;
    navigate('replace');
  }
};

// mode: 'push' adds a history entry, 'replace' rewrites the current one, 'none' leaves history alone
// (used while restoring a history entry).
const openFolder = (path, mode = 'push') => run(async () => {
  progress.value = 'Đang quét thư mục…';
  const summary = await api('/api/folder', { json: { path } });
  clearThumbs();
  picker.value = null;
  folderInput.value = summary.path;
  folder.value = summary;
  album.value = null; watchingId.value = null; kindFilter.value = 'all'; statusFilter.value = 'all';
  miniId.value = null; // ids belong to the previous folder
  await refreshFiles();
  stage.value = 'library';
  if (mode !== 'none') navigate(mode);
});
const rescanning = ref(false);
const rescan = async () => {
  rescanning.value = true;
  await run(async () => {
    progress.value = 'Đang quét lại…';
    folder.value = await api('/api/folder/rescan', { method: 'POST' });
    await refreshFiles();
    notice.value = 'Đã quét lại thư mục.';
  });
  rescanning.value = false;
};
// Going to the folder screen keeps the current folder loaded, so browser Back returns to it instantly.
const changeFolder = () => {
  error.value = '';
  watchingId.value = null;
  miniId.value = null;
  stage.value = 'folder';
  navigate('push');
};

// ---------- navigation history (browser Back / Forward) ----------
// Every view is a history entry holding { folder, stage, watch, kind, status, album, sort }.
// The URL itself never changes, so no file or folder names end up in the browser's global history.
let applying = false;
const VIEW_KEYS = ['folder', 'stage', 'watch', 'kind', 'status', 'album', 'sort', 'collection'];
const snapshot = (extra = {}) => ({
  pv: 1,
  folder: folder.value?.path ?? null,
  stage: stage.value === 'library' ? 'library' : 'folder',
  watch: watchingId.value,
  kind: kindFilter.value,
  status: statusFilter.value,
  album: album.value,
  sort: sort.value,
  collection: collection.value,
  ...extra,
});
const sameView = (a, b) => !!a && !!b && VIEW_KEYS.every((k) => (a[k] ?? null) === (b[k] ?? null));
function navigate(mode = 'push', extra) {
  if (applying) return;
  const s = snapshot(extra);
  if (mode === 'push' && sameView(history.state, s)) return; // no duplicate entries for the same view
  if (mode === 'push') {
    // Remember how far the page we are leaving was scrolled, so Back returns to the same spot.
    if (history.state?.pv) history.replaceState({ ...history.state, scrollY: window.scrollY, limit: renderLimit.value, pageFs: undefined }, ''); // Back from the new view leaves the image viewer's page fullscreen
    const overHome = isPhone.value && (s.watch || history.state?.watch); // phone: the watch page is a layer, home keeps its place
    history.pushState(s, '');
    // A new view starts at the top (Back/Forward restore the saved position instead, in applyState).
    if (!overHome) nextTick(() => window.scrollTo({ top: 0 }));
  } else {
    history.replaceState({ ...s, scrollY: history.state?.scrollY ?? 0, limit: history.state?.limit }, '');
  }
}
if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
async function applyState(s) {
  applying = true;
  try {
    picker.value = null; encryptDialog.value = null; exportDialog.value = null; renameDialog.value = null;
    // An entry from another folder: reopen that folder first (not while a bulk job is running).
    if (s.stage === 'library' && s.folder && s.folder !== folder.value?.path) {
      const ok = !jobRunning.value && await openFolder(s.folder, 'none');
      if (!ok) { history.replaceState(snapshot(), ''); return; }
    }
    if (s.stage === 'library' && !folder.value) {
      stage.value = 'folder'; watchingId.value = null; miniId.value = null;
      history.replaceState(snapshot(), '');
      return;
    }
    stage.value = s.stage === 'library' ? 'library' : 'folder';
    kindFilter.value = s.kind || 'all';
    statusFilter.value = s.status || 'all';
    album.value = s.album === undefined ? null : s.album;
    sort.value = s.sort || 'newest';
    const c = s.collection || 'all';
    collection.value = c.startsWith('pl:') && !me.value.playlists.some((p) => 'pl:' + p.id === c) ? 'all' : c;
    const exists = !!s.watch && files.value.some((f) => f.id === s.watch);
    watchingId.value = exists ? s.watch : null;
    if (s.watch && !exists) history.replaceState(snapshot(), ''); // that file was deleted or renamed
    const y = watchingId.value ? (isPhone.value ? null : 0) : s.scrollY || 0; // phone: home stays put under the watch page
    // Render as many cards as were shown before, so the saved scroll position exists again.
    restoreLimit = s.limit || 0;
    if (restoreLimit > renderLimit.value) renderLimit.value = restoreLimit;
    nextTick(() => {
      restoreLimit = 0;
      if (y === null) return;
      if (switching.value) pendingScroll = y; // the skeleton is up: scroll after the cards replace it
      else window.scrollTo({ top: y });
    });
  } finally {
    applying = false;
  }
}
function onPopState(e) { if (e.state?.pv) applyState(e.state); }
watch(sort, () => navigate('replace'));

const openItem = (item) => {
  const from = watchingId.value ? 'watch' : 'grid';
  watchingId.value = item.id;
  navigate('push', { from });
  recordView(item);
};
// "Close" goes back when the player was opened straight from the grid; otherwise it opens the grid as a new entry.
const closeWatch = () => {
  if (history.state?.pv && history.state.watch && history.state.from === 'grid') history.back();
  else { watchingId.value = null; navigate('push'); }
};
const selectNav = (fn) => {
  fn();
  watchingId.value = null;
  navigate('push');
  closeDrawer();
};
const setAlbum = (value) => { album.value = value; navigate('push'); };

// ---------- folder picker ----------
const browse = async (path = '') => {
  picker.value = { ...(picker.value || { dirs: [] }), loading: true, error: '' };
  try {
    const data = await api(`/api/fs?path=${encodeURIComponent(path)}`);
    picker.value = { ...data, loading: false, error: '' };
  } catch (e) {
    if (e.status === 401) { await recoverSession(e.message); return; }
    picker.value = { ...picker.value, loading: false, error: e.message };
  }
};
const openPicker = () => { newFolderName.value = ''; browse(folderInput.value.trim()).then(() => { if (picker.value?.error && !picker.value.path) browse(''); }); };
const createFolder = async () => {
  const name = newFolderName.value.trim();
  if (!name || !picker.value?.path) return;
  try {
    const data = await api('/api/fs/mkdir', { json: { parent: picker.value.path, name } });
    newFolderName.value = '';
    await browse(data.path);
  } catch (e) { picker.value = { ...picker.value, error: e.message }; }
};

// ---------- password confirmation (typo guard before first encryption) ----------
const withConfirmedPassword = (fn) => {
  if (!folder.value?.needsConfirm) return fn();
  afterConfirm.value = fn; confirmPassword.value = ''; error.value = ''; confirmOpen.value = true;
};
const submitConfirm = async () => {
  const ok = await run(async () => {
    const data = await api('/api/confirm', { json: { password: confirmPassword.value } });
    confirmPassword.value = '';
    folder.value = data.folder;
  });
  if (!ok) return;
  confirmOpen.value = false;
  const fn = afterConfirm.value; afterConfirm.value = null;
  fn?.();
};

// ---------- import (upload from computer) ----------
const chooseFiles = () => withConfirmedPassword(() => fileInput.value?.click());
const importFiles = (event) => {
  const chosen = [...(event.target.files || [])];
  event.target.value = '';
  if (!chosen.length) return;
  run(async () => {
    let done = 0;
    try {
      for (const file of chosen) {
        progress.value = `Đang mã hóa ${done + 1}/${chosen.length}: ${file.name}`;
        try {
          await api('/api/files', {
            method: 'POST',
            headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) },
            body: file,
          });
        } catch (e) {
          e.message = `Đã nhập ${done}/${chosen.length} file. Lỗi với "${file.name}": ${e.message}`;
          throw e;
        }
        done++;
      }
      notice.value = `Đã mã hóa và thêm ${done} file.`;
    } finally {
      await refreshFiles().catch(() => {});
    }
  });
};

// ---------- encrypt plaintext files in the folder ----------
const openEncryptDialog = (items) => {
  const list = items || plainFiles.value;
  if (!list.length) return;
  deleteOriginals.value = false;
  encryptDialog.value = { ids: items ? items.map((i) => i.id) : null, count: list.length, bytes: list.reduce((n, i) => n + i.size, 0), name: items?.length === 1 ? items[0].name : '' };
};
const startEncrypt = () => {
  const dlg = encryptDialog.value;
  if (!dlg) return;
  withConfirmedPassword(() => run(async () => {
    job.value = await api('/api/encrypt-all', { json: { deleteOriginals: deleteOriginals.value, ...(dlg.ids ? { ids: dlg.ids } : {}) } });
    encryptDialog.value = null;
    clearSelection();
    jobDismissed.value = false;
    startPolling();
  }));
};
// ---------- export encrypted files back to ordinary files ----------
const openExportDialog = (items) => {
  const list = items || files.value.filter((f) => f.encrypted);
  if (!list.length) return;
  deleteEncrypted.value = false;
  exportDialog.value = { ids: list.map((i) => i.id), count: list.length, bytes: list.reduce((n, i) => n + i.size, 0), name: list.length === 1 ? list[0].name : '' };
};
// ---------- vault folder name (same for every library; files inside are named <id>.pmhf) ----------
const VAULT_SUGGESTIONS = ['partbak_0412', 'dgbackup_pool', 'imgstore_7c', 'vdisk_pool_3c'];
const vaultDialog = ref(null); // { name }
const vaultName = computed(() => me.value.settings?.vaultName || folder.value?.vault?.name || 'hfdata');
const openVaultDialog = () => { error.value = ''; vaultDialog.value = { name: me.value.settings?.vaultName || folder.value?.vault?.name || '' }; };
const saveVault = () => {
  const name = vaultDialog.value?.name.trim();
  if (!name) return;
  run(async () => {
    progress.value = 'Đang đổi tên thư mục kho…';
    const r = await api('/api/vault', { json: { name } });
    me.value = r.me;
    await refreshFiles(); // ids contain the folder name
    vaultDialog.value = null;
    if (r.folder.vault.error) error.value = r.folder.vault.error;
    else notice.value = `Thư mục kho: ${name}`;
  });
};
// A library whose vault could not be renamed when it was opened (name taken, folder in use…).
watch(() => folder.value?.vault?.error, (e) => { if (e && !vaultDialog.value) error.value = e; });

const startExport = () => {
  const dlg = exportDialog.value;
  if (!dlg) return;
  run(async () => {
    job.value = await api('/api/export', { json: { ids: dlg.ids, deleteEncrypted: deleteEncrypted.value } });
    exportDialog.value = null;
    clearSelection();
    jobDismissed.value = false;
    startPolling();
  });
};
const stopPolling = () => { if (pollTimer) clearInterval(pollTimer); pollTimer = null; };
const startPolling = () => {
  stopPolling();
  let ticks = 0;
  pollTimer = setInterval(async () => {
    try {
      job.value = await api('/api/job');
      ticks++;
      if (!jobRunning.value) { stopPolling(); await refreshFiles(); }
      else if (ticks % 4 === 0) await refreshFiles();
    } catch (e) {
      stopPolling();
      if (e.status === 401) await recoverSession(e.message);
    }
  }, 800);
};
const cancelJob = async () => { try { job.value = await api('/api/job/cancel', { method: 'POST' }); } catch (e) { error.value = e.message; } };

// ---------- rename (only the part before the extension; the extension stays) ----------
const splitName = (name) => {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? { base: name.slice(0, dot), ext: name.slice(dot) } : { base: name, ext: '' };
};
const openRenameDialog = (item) => {
  error.value = '';
  renameDialog.value = { item, ...splitName(item.name) };
  nextTick(() => renameInput.value?.select());
};
const submitRename = () => {
  const dlg = renameDialog.value;
  const base = dlg?.base.trim();
  if (!base) return;
  const old = dlg.item;
  if (base + dlg.ext === old.name) { renameDialog.value = null; return; }
  run(async () => {
    const r = await api('/api/files/rename', { json: { id: old.id, name: base } });
    if (r.me) me.value = r.me;
    // A plain file gets a new id (its path): keep it open and selected under the new one.
    if (r.file.id !== old.id) {
      if (watchingId.value === old.id) watchingId.value = r.file.id;
      if (miniId.value === old.id) miniId.value = r.file.id;
      if (selectedIds.value.has(old.id)) selectedIds.value = new Set([...selectedIds.value].map((id) => (id === old.id ? r.file.id : id)));
    }
    await refreshFiles();
    if (watchingId.value === r.file.id) navigate('replace');
    renameDialog.value = null;
    notice.value = `Đã đổi tên thành "${r.file.name}".`;
  });
};

// ---------- library folders: create / rename / delete (logged in) ----------
const folderDialog = ref(null); // { mode: 'create' | 'rename', path (parent for create), name }
const folderInputEl = ref(null);
const openFolderDialog = (mode, p) => {
  error.value = '';
  folderDialog.value = { mode, path: p, name: mode === 'rename' ? p.split('/').pop() : '' };
  nextTick(() => folderInputEl.value?.select());
};
// Rewrites a folder path (and anything below it) after a rename.
const movePath = (p, from, to) => (p === from ? to : p?.startsWith(from + '/') ? to + p.slice(from.length) : p);
const submitFolder = () => {
  const dlg = folderDialog.value;
  const name = dlg?.name.trim();
  if (!name) return;
  run(async () => {
    if (dlg.mode === 'create') {
      const r = await api('/api/folders', { json: { parent: dlg.path, name } });
      if (dlg.path) expanded.value = new Set([...expanded.value, dlg.path]);
      notice.value = `Đã tạo thư mục "${r.path}".`;
    } else {
      const r = await api('/api/folders/rename', { json: { path: dlg.path, name } });
      expanded.value = new Set([...expanded.value].map((p) => movePath(p, dlg.path, r.path)));
      if (album.value !== null) { album.value = movePath(album.value, dlg.path, r.path); navigate('replace'); }
      if (r.failed.length) error.value = `Đã đổi tên thư mục, nhưng ${r.failed.length} file mã hóa chưa cập nhật được: ${r.failed.map((f) => `${f.name} (${f.error})`).join('; ')}`;
      else notice.value = `Đã đổi tên thư mục thành "${name}".`;
    }
    folderDialog.value = null;
    await refreshFiles();
  });
};
const deleteFolder = (p) => {
  if (!confirm(`Xóa thư mục "${p}"? Chỉ xóa được khi thư mục không còn file nào.`)) return;
  run(async () => {
    await api('/api/folders/delete', { json: { path: p } });
    if (album.value !== null && (album.value === p || album.value.startsWith(p + '/'))) { album.value = null; navigate('replace'); }
    await refreshFiles();
    notice.value = `Đã xóa thư mục "${p}".`;
  });
};

// ---------- move files to another folder ----------
// { items, dest, conflicts: null | [{ id, name, suggestion, base, ext }], mode: 'suffix' | 'rename' }
const moveDialog = ref(null);
// Every folder of the library for the destination list, indented like the tree.
const folderOptions = computed(() => {
  const out = [{ path: '', label: folderName.value || 'Thư mục gốc' }];
  const walk = (nodes, depth) => nodes.forEach((n) => { out.push({ path: n.path, label: '\u00a0\u00a0\u00a0'.repeat(depth) + n.name }); walk(n.children, depth + 1); });
  walk(folderTree.value, 1);
  return out;
});
const openMoveDialog = (items) => {
  if (!items.length) return;
  error.value = '';
  const here = new Set(items.map((i) => i.album || ''));
  // Start on the folder being viewed when it differs from where the files are.
  const dest = album.value !== null && !here.has(album.value) ? album.value : '';
  moveDialog.value = { items, dest, conflicts: null, mode: 'suffix' };
};
const moveDestChanged = () => { if (moveDialog.value) moveDialog.value.conflicts = null; };
const submitMove = () => {
  const dlg = moveDialog.value;
  if (!dlg) return;
  const body = { ids: dlg.items.map((i) => i.id), dest: dlg.dest };
  if (dlg.conflicts) {
    if (dlg.mode === 'suffix') body.onConflict = 'suffix';
    else {
      if (dlg.conflicts.some((c) => !c.base.trim())) { error.value = 'Hãy nhập tên mới cho mọi file trùng.'; return; }
      body.names = Object.fromEntries(dlg.conflicts.map((c) => [c.id, c.base.trim()]));
    }
  }
  run(async () => {
    let r;
    try {
      r = await api('/api/files/move', { json: body });
    } catch (e) {
      if (e.status !== 409 || !e.data?.conflicts) throw e;
      // Name clashes: nothing was moved. Show them and let the user pick suffix or new names.
      dlg.conflicts = e.data.conflicts.map((c) => {
        const { ext } = splitName(c.name);
        return { ...c, ext, base: splitName(c.suggestion).base };
      });
      return;
    }
    if (r.me) me.value = r.me;
    if (watchingId.value && r.moved[watchingId.value]) watchingId.value = r.moved[watchingId.value];
    if (miniId.value && r.moved[miniId.value]) miniId.value = r.moved[miniId.value];
    clearSelection();
    moveDialog.value = null;
    await refreshFiles();
    if (watchingId.value) navigate('replace');
    const n = Object.keys(r.moved).length;
    const where = folderOptions.value.find((o) => o.path === dlg.dest)?.label.trim() || dlg.dest;
    if (r.failed.length) error.value = `Đã chuyển ${n} file. ${r.failed.length} file lỗi: ${r.failed.map((f) => `${f.name} (${f.error})`).join('; ')}`;
    else notice.value = `Đã chuyển ${n} file đến "${where}".${r.skipped ? ` ${r.skipped} file đã ở sẵn đó.` : ''}`;
  });
};

// Bulk delete of the selected encrypted files (plain files are left alone; delete those in File Explorer).
const removeSelected = () => {
  const items = selectedEncrypted.value;
  if (!items.length) return;
  const plain = selectedPlain.value.length;
  const msg = `Xóa vĩnh viễn ${items.length} file mã hóa (${formatSize(items.reduce((n, f) => n + f.size, 0))})? Không thể hoàn tác.`
    + (plain ? `\n\n${plain} file thường đã chọn sẽ không bị xóa (hãy xóa bằng File Explorer).` : '');
  if (!confirm(msg)) return;
  run(async () => {
    const r = await api('/api/files/delete', { json: { ids: items.map((f) => f.id) } });
    const gone = new Set(r.deleted);
    if (watchingId.value && gone.has(watchingId.value)) { watchingId.value = null; navigate('replace'); }
    if (miniId.value && gone.has(miniId.value)) miniId.value = null;
    clearSelection();
    await refreshFiles();
    if (r.failed.length) error.value = `Đã xóa ${r.deleted.length} file. ${r.failed.length} file lỗi: ${r.failed.map((f) => `${f.name} (${f.error})`).join('; ')}`;
    else notice.value = `Đã xóa ${r.deleted.length} file.`;
  });
};

const removeFile = (file) => {
  if (!confirm(`Xóa vĩnh viễn file mã hóa của "${file.name}"? Không thể hoàn tác.`)) return;
  run(async () => {
    await api(`/api/files/${encodeURIComponent(file.id)}`, { method: 'DELETE' });
    if (watchingId.value === file.id) { watchingId.value = null; navigate('replace'); }
    if (miniId.value === file.id) miniId.value = null;
    await refreshFiles();
    notice.value = 'Đã xóa file.';
  });
};
</script>

<template>
  <!-- ============ Home: choose a folder ============ -->
  <div v-if="stage !== 'library'" class="gate">
    <header class="gate-top">
      <div class="brand"><div class="brand-mark"><Icon name="shield" :size="18" /></div><strong>PrivateVault</strong></div>
      <template v-if="stage === 'folder'">
        <button v-if="!hasPassword" class="btn" title="Đăng nhập" @click="openUnlock"><Icon name="unlock" :size="16" /> Đăng nhập</button>
        <AccountMenu
          :username="hasPassword ? username : ''"
          :theme="theme"
          :idle-minutes="idleMinutes"
          :idle-options="IDLE_OPTIONS"
          @set-theme="setTheme"
          @set-idle="setIdleMinutes"
          @logout="lock"
        />
      </template>
    </header>

    <main v-if="stage === 'loading'" class="gate-main"><p class="muted">Đang kết nối…</p></main>

    <main v-else class="gate-main">
      <section class="gate-card">
        <div class="gate-icon"><Icon name="folder" :size="26" /></div>
        <h1>Chọn thư mục</h1>
        <p class="muted">App hiện mọi ảnh và video trong thư mục, kể cả các thư mục con.</p>
        <div class="field-row">
          <input v-model="folderInput" class="field" placeholder="E:\Anh" spellcheck="false" @keyup.enter="folderInput.trim() && openFolder(folderInput.trim())" />
          <button class="btn" :disabled="busy" @click="openPicker">Duyệt…</button>
        </div>
        <button class="btn primary wide" :disabled="busy || !folderInput.trim()" @click="openFolder(folderInput.trim())">{{ busy ? (progress || 'Vui lòng chờ…') : 'Mở thư mục' }}</button>
        <p v-if="error" class="alert error">{{ error }}</p>
      </section>
    </main>
  </div>

  <!-- ============ Library ============ -->
  <div v-else :class="['app', { 'side-docked': sideMode === 'docked', 'side-rail': showRail, 'drawer-open': drawerOpen && sideMode === 'overlay', watching: !!watching, 'top-hidden': topHidden }]">
    <header :class="['topbar', { 'search-open': searchOpen }]">
      <div class="top-left">
        <button class="icon-btn menu-btn" title="Menu" @click="toggleMenu"><Icon name="menu" /></button>
        <div class="brand" role="button" @click="selectNav(() => { kindFilter = 'all'; statusFilter = 'all'; album = null; })">
          <div class="brand-mark"><Icon name="shield" :size="18" /></div><strong>PrivateVault</strong>
        </div>
      </div>
      <button class="icon-btn search-back" title="Đóng tìm kiếm" @click="closeSearch"><Icon name="arrow-left" /></button>
      <div class="searchbar">
        <div class="search-field">
          <input ref="searchInput" v-model="search" type="search" enterkeyhint="search" placeholder="Tìm kiếm theo tên file hoặc thư mục" @keyup.enter="submitSearch" />
          <button v-if="search" class="search-clear" type="button" title="Xóa tìm kiếm" @click="search = ''; searchInput?.focus()"><Icon name="close" :size="20" /></button>
        </div>
        <button class="search-btn" title="Tìm kiếm" @click="submitSearch()"><Icon name="search" /></button>
      </div>
      <div class="top-right">
        <button :class="['icon-btn', 'search-toggle', { on: search }]" title="Tìm kiếm" @click="openSearch"><Icon name="search" /></button>
        <button v-if="!hasPassword" class="btn" title="Đăng nhập" @click="openUnlock"><Icon name="unlock" :size="16" /> <span class="hide-sm">Đăng nhập</span></button>
        <AccountMenu
          :username="hasPassword ? username : ''"
          :theme="theme"
          :idle-minutes="idleMinutes"
          :idle-options="IDLE_OPTIONS"
          tools
          :plain-count="plainFiles.length"
          :job-running="jobRunning"
          :busy="busy"
          @encrypt-all="openEncryptDialog()"
          @add-files="chooseFiles"
          :vault-name="vaultName"
          @vault="openVaultDialog"
          @set-theme="setTheme"
          @set-idle="setIdleMinutes"
          @logout="lock"
        />
        <input ref="fileInput" type="file" multiple hidden accept="image/*,video/*,.heic,.heif,.mkv,.mov" @change="importFiles" />
      </div>
    </header>

    <!-- Collapsed home page: narrow icon rail -->
    <nav v-if="showRail" class="rail" aria-label="Điều hướng thu gọn">
      <button :class="['rail-item', { on: kindFilter === 'all' && statusFilter === 'all' && album === null }]" @click="selectNav(() => { kindFilter = 'all'; statusFilter = 'all'; album = null; })"><Icon name="home" /><span>Tất cả</span></button>
      <button :class="['rail-item', { on: kindFilter === 'video' }]" @click="selectNav(() => { kindFilter = 'video'; })"><Icon name="video" /><span>Video</span></button>
      <button :class="['rail-item', { on: kindFilter === 'image' }]" @click="selectNav(() => { kindFilter = 'image'; })"><Icon name="image" /><span>Ảnh</span></button>
      <button :class="['rail-item', { on: kindFilter === 'audio' }]" @click="selectNav(() => { kindFilter = 'audio'; })"><Icon name="music" /><span>Âm thanh</span></button>
      <button v-if="hasPassword" :class="['rail-item', { on: statusFilter === 'encrypted' }]" @click="selectNav(() => { statusFilter = statusFilter === 'encrypted' ? 'all' : 'encrypted'; })"><Icon name="lock" /><span>Mã hóa</span></button>
      <button :class="['rail-item', { on: album !== null }]" title="Cây thư mục" @click="drawerOpen = true; sideMode === 'rail' && (sidebarOpen = true)"><Icon name="folder" /><span>Thư mục</span></button>
    </nav>

    <div v-if="drawerOpen && sideMode === 'overlay'" class="scrim" @click="closeDrawer"></div>
    <aside v-if="sideMode === 'docked' || (drawerOpen && sideMode === 'overlay')" class="sidebar">
      <!-- As an overlay drawer it covers the header too, so it repeats the menu button + logo in the same spot -->
      <div v-if="sideMode === 'overlay'" class="drawer-head">
        <button class="icon-btn" title="Đóng menu" @click="closeDrawer"><Icon name="menu" /></button>
        <div class="brand" role="button" @click="selectNav(() => { kindFilter = 'all'; statusFilter = 'all'; album = null; })">
          <div class="brand-mark"><Icon name="shield" :size="18" /></div><strong>PrivateVault</strong>
        </div>
      </div>
      <nav>
        <button :class="['nav', { on: kindFilter === 'all' && statusFilter === 'all' && album === null }]" @click="selectNav(() => { kindFilter = 'all'; statusFilter = 'all'; album = null; })"><Icon name="home" /> <span>Tất cả</span> <b>{{ counts.all }}</b></button>
        <button :class="['nav', { on: kindFilter === 'video' }]" @click="selectNav(() => { kindFilter = 'video'; })"><Icon name="video" /> <span>Video</span> <b>{{ counts.video }}</b></button>
        <button :class="['nav', { on: kindFilter === 'image' }]" @click="selectNav(() => { kindFilter = 'image'; })"><Icon name="image" /> <span>Ảnh</span> <b>{{ counts.image }}</b></button>
        <button :class="['nav', { on: kindFilter === 'audio' }]" @click="selectNav(() => { kindFilter = 'audio'; })"><Icon name="music" /> <span>Âm thanh</span> <b>{{ counts.audio }}</b></button>
      </nav>
      <template v-if="hasPassword">
        <hr />
        <!-- Compact encryption status: one bar; each segment still toggles its filter -->
        <div class="enc-status" :title="`Đã mã hóa ${counts.encrypted} · Chưa mã hóa ${counts.plain}`">
          <div class="enc-head">
            <span><Icon name="lock" :size="13" /></span>
            <b>{{ counts.encrypted }}/{{ counts.encrypted + counts.plain }}</b>
          </div>
          <div class="enc-bar">
            <button v-if="counts.encrypted" :class="['enc-seg', 'done', { on: statusFilter === 'encrypted' }]" :style="{ flexGrow: counts.encrypted }" aria-label="Lọc file đã mã hóa" @click="selectNav(() => { statusFilter = statusFilter === 'encrypted' ? 'all' : 'encrypted'; })"></button>
            <button v-if="counts.plain" :class="['enc-seg', 'todo', { on: statusFilter === 'plain' }]" :style="{ flexGrow: counts.plain }" aria-label="Lọc file chưa mã hóa" @click="selectNav(() => { statusFilter = statusFilter === 'plain' ? 'all' : 'plain'; })"></button>
          </div>
        </div>
      </template>
      <hr />
      <!-- Folder actions sit in the section header, which stays visible while a long tree scrolls -->
      <div class="tree-head">
        <span class="nav-title">Thư mục</span>
        <button v-if="hasPassword" class="icon-btn small" :disabled="busy || jobRunning" title="Tạo thư mục mới" @click="openFolderDialog('create', '')">
          <Icon name="plus" :size="17" />
        </button>
        <button class="icon-btn small" :disabled="busy" title="Quét lại thư mục" @click="rescan">
          <Icon name="refresh" :size="17" :class="{ spin: rescanning }" />
        </button>
        <button class="icon-btn small" :disabled="busy || jobRunning" :title="jobRunning ? 'Đang có tác vụ chạy' : 'Đổi thư mục khác'" @click="changeFolder">
          <Icon name="swap" :size="17" />
        </button>
      </div>
      <div class="tree-wrap" role="tree">
        <div :class="['tree-row', 'tree-root', { on: album === null }]" :title="folder?.path" @click="selectFolderNode(null)">
          <Icon name="folder" :size="16" />
          <span class="tree-name">{{ folderName }}</span>
          <b>{{ files.length }}</b>
        </div>
        <FolderTree
          :nodes="folderTree" :selected="album" :expanded="expanded" :depth="1" :editable="hasPassword && !jobRunning"
          @select="selectFolderNode" @toggle="toggleTree"
          @create="(p) => openFolderDialog('create', p)" @rename="(p) => openFolderDialog('rename', p)" @delete="deleteFolder"
        />
      </div>
    </aside>

    <main :class="['content', { 'has-mini': miniItem && !watching }]">
      <div v-if="progress" class="alert info">{{ progress }}</div>
      <div v-if="error" class="alert error">{{ error }} <button class="x" @click="error = ''"><Icon name="close" :size="14" /></button></div>
      <div v-if="notice" class="alert ok">{{ notice }}</div>

      <WatchPage
        v-if="playerItem"
        :item="playerItem"
        :mini="!watching"
        :items="visibleFiles.length && visibleFiles.some((f) => f.id === playerItem.id) ? visibleFiles : files"
        :all="files"
        :media-url="mediaUrl"
        :load-info="loadInfo"
        :can-encrypt="hasPassword"
        :me="me"
        @back="closeWatch"
        @minimize="minimizeWatch"
        @open="onWatchOpen"
        @playing="(p) => { playerPlaying = p; }"
        @expand="expandMini"
        @close-mini="closeMini"
        @encrypt="(it) => openEncryptDialog([it])"
        @export="(it) => openExportDialog([it])"
        @like="toggleLike"
        @save="openPlaylistDialog"
        @remove="removeFile"
        @rename="openRenameDialog"
        @move="(it) => openMoveDialog([it])"
        @folder="openFolderPage"
      />

      <template v-if="!watching || isPhone">
        <!-- Folder page header, like a YouTube channel page -->
        <section v-if="albumPage && !selecting" class="channel-head">
          <div class="channel-avatar" :style="albumPage.avatar ? { background: albumPage.avatar.color } : null">
            <template v-if="albumPage.avatar">{{ albumPage.avatar.letter }}</template><Icon v-else name="folder" :size="40" />
          </div>
          <div class="channel-info">
            <nav class="channel-crumbs">
              <a href="#" @click.prevent="openFolderPage(null)">{{ folderName }}</a>
              <template v-for="c in albumPage.crumbs" :key="c.path"> / <a href="#" @click.prevent="openFolderPage(c.path)">{{ c.name }}</a></template>
            </nav>
            <h1>{{ albumPage.name }}</h1>
            <div class="muted">{{ albumPage.stats }}<template v-if="albumPage.note"> · {{ albumPage.note }}</template></div>
            <div v-if="albumPage.children.length" class="channel-subs">
              <button v-for="n in albumPage.children" :key="n.path" class="chip" @click="openFolderPage(n.path)">
                <Icon name="folder" :size="15" /> <span class="chip-name">{{ n.name }}</span> <small>{{ n.count }}</small>
              </button>
            </div>
          </div>
        </section>
        <div v-if="selecting" class="selbar">
          <button class="icon-btn" title="Thoát chế độ chọn (Esc)" @click="clearSelection"><Icon name="close" /></button>
          <div class="selbar-text">
            <strong>{{ selectedIds.size ? `Đã chọn ${selectedIds.size} file` : 'Chọn ảnh/video' }}</strong>
            <small>{{ selectedIds.size ? formatSize(selectedBytes) + ' · ' : '' }}Giữ Shift để chọn một dãy</small>
          </div>
          <span class="spacer"></span>
          <button class="btn" :disabled="!selectableVisible.length" @click="allVisibleSelected ? deselectVisible() : selectAllVisible()">
            {{ allVisibleSelected ? 'Bỏ chọn tất cả' : `Chọn tất cả (${selectableVisible.length})` }}
          </button>
          <button v-if="selectedItems.length" class="btn" :disabled="jobRunning" title="Chuyển sang thư mục khác" @click="openMoveDialog(selectedItems)">
            <Icon name="folder" :size="16" /> Di chuyển {{ selectedItems.length }} file
          </button>
          <button v-if="selectedEncrypted.length" class="btn" :disabled="jobRunning" title="Giải mã và lưu thành file thường" @click="openExportDialog(selectedEncrypted)">
            <Icon name="download" :size="16" /> Xuất {{ selectedEncrypted.length }} file
          </button>
          <button v-if="selectedEncrypted.length" class="btn danger" :disabled="jobRunning" title="Xóa vĩnh viễn các file mã hóa đã chọn" @click="removeSelected">
            <Icon name="trash" :size="16" /> Xóa {{ selectedEncrypted.length }} file
          </button>
          <button class="btn primary" :disabled="!selectedPlain.length || jobRunning" @click="openEncryptDialog(selectedPlain)">
            <Icon name="lock" :size="16" /> Mã hóa{{ selectedPlain.length ? ` ${selectedPlain.length} file` : '' }}
          </button>
        </div>
        <div v-else class="chips">
          <template v-if="me">
            <button :class="['chip', { on: collection === 'all' }]" @click="setCollection('all')">Tất cả</button>
            <button :class="['chip', { on: collection === 'liked' }]" @click="setCollection('liked')"><Icon name="heart" :size="15" /> Đã thích <small>{{ chipCounts.liked }}</small></button>
            <button :class="['chip', { on: collection === 'recent' }]" @click="setCollection('recent')"><Icon name="history" :size="15" /> Xem gần đây <small>{{ chipCounts.recent }}</small></button>
            <button :class="['chip', { on: collection === 'unwatched' }]" @click="setCollection('unwatched')">Chưa xem <small>{{ chipCounts.unwatched }}</small></button>
            <button :class="['chip', { on: collection === 'popular' }]" @click="setCollection('popular')"><Icon name="flame" :size="15" /> Xem nhiều</button>
            <span class="chip-sep"></span>
            <button v-for="p in me.playlists" :key="p.id" :class="['chip', { on: collection === 'pl:' + p.id }]" :title="p.name" @click="setCollection('pl:' + p.id)">
              <Icon name="playlist" :size="15" /> <span class="chip-name">{{ p.name }}</span> <small>{{ playlistCount(p) }}</small>
            </button>
            <button class="chip chip-add" title="Tạo playlist mới" @click="openPlaylistDialog(null)"><Icon name="plus" :size="15" /> Playlist</button>
            <template v-if="currentPlaylist">
              <button class="icon-btn small" title="Đổi tên playlist" @click="renamePlaylist"><Icon name="edit" :size="16" /></button>
              <button class="icon-btn small" title="Xóa playlist" @click="deletePlaylist"><Icon name="trash" :size="16" /></button>
            </template>
            <button v-if="collection === 'recent' && chipCounts.recent" class="btn small" @click="clearHistory">Xóa lịch sử xem</button>
          </template>
          <select v-if="!collectionOrder" v-model="sort" class="sort" title="Sắp xếp">
            <option value="newest">Mới nhất</option>
            <option value="oldest">Cũ nhất</option>
            <option value="name">Tên A–Z</option>
            <option value="size">Dung lượng lớn</option>
            <option value="random">Ngẫu nhiên</option>
          </select>
          <button v-if="!collectionOrder && sort === 'random'" class="icon-btn small" title="Trộn lại" @click="reshuffle"><Icon name="refresh" :size="16" /></button>
          <select v-if="!collectionOrder" v-model="groupBy" class="sort sort-group" title="Nhóm">
            <option value="none">Không nhóm</option>
            <option value="date">Nhóm theo ngày</option>
            <option value="folder">Nhóm theo thư mục</option>
          </select>
        </div>

        <div v-if="switching" class="grid" aria-busy="true">
          <div v-for="i in skeletonCount" :key="i" class="card skel">
            <div class="thumb"><div class="thumb-ph shimmer"></div></div>
            <div class="card-body"><div class="card-avatar"></div><div class="card-text"><div class="skel-line"></div><div class="skel-line short"></div></div></div>
          </div>
        </div>
        <div v-else-if="!visibleFiles.length" class="empty">
          <div class="empty-icon"><Icon :name="collection === 'liked' ? 'heart' : currentPlaylist ? 'playlist' : 'video'" :size="34" /></div>
          <h2>{{ !files.length ? 'Thư mục chưa có ảnh hoặc video'
            : collection === 'liked' ? 'Chưa thích video nào ở đây'
            : (collection === 'recent' || collection === 'popular') ? 'Chưa xem video nào ở đây'
            : currentPlaylist ? `Playlist "${currentPlaylist.name}" chưa có video nào ở đây`
            : 'Không có kết quả phù hợp' }}</h2>
          <p class="muted">{{ files.length && collection === 'liked' ? 'Bấm ♥ Thích trong trang xem để thêm vào đây.'
            : files.length && currentPlaylist ? 'Dùng ⋮ → Lưu vào playlist trên một video, hoặc nút Lưu trong trang xem.'
            : files.length ? 'Thử bỏ bộ lọc hoặc đổi từ khóa tìm kiếm.' : hasPassword ? 'Thêm ảnh/video vào thư mục rồi bấm Quét lại, hoặc thêm file từ máy (sẽ được mã hóa ngay).' : 'Thêm ảnh hoặc video vào thư mục rồi bấm Quét lại.' }}</p>
          <button v-if="!files.length && hasPassword" class="btn primary" @click="chooseFiles"><Icon name="plus" :size="16" /> Thêm file</button>
        </div>
        <div v-else class="grid">
          <template v-for="{ key, header, count, file } in gridRows" :key="key">
          <h3 v-if="header" class="grid-group">{{ header }} <small>{{ count }}</small></h3>
          <MediaCard
            v-else
            :item="file"
            :src="mediaUrl(file)"
            :can-encrypt="hasPassword"
            :selectable="hasPassword"
            :selected="selectedIds.has(file.id)"
            :selecting="selecting"
            :views="viewsOf(file)"
            :liked="isLiked(file)"
            :in-playlist="!!currentPlaylist"
            @select="(ev) => toggleSelect(file, ev)"
            @select-start="startSelect"
            @open="openItem"
            @encrypt="(it) => openEncryptDialog([it])"
            @export="(it) => openExportDialog([it])"
            @save="openPlaylistDialog"
            @unlist="removeFromPlaylist"
            @remove="removeFile"
            @rename="openRenameDialog"
            @move="(it) => openMoveDialog([it])"
            @folder="openFolderPage"
          />
          </template>
        </div>
        <div v-if="!switching && hasMore" ref="gridEnd" class="grid-end"></div>
      </template>
    </main>

    <!-- Phone: bottom navigation bar, like YouTube's app -->
    <nav class="bottom-nav" aria-label="Điều hướng">
      <button :class="{ on: kindFilter === 'all' && statusFilter === 'all' && album === null }" @click="bottomNav(() => { kindFilter = 'all'; statusFilter = 'all'; album = null; })"><Icon name="home" :size="22" /><span>Trang chủ</span></button>
      <button :class="{ on: kindFilter === 'video' }" @click="bottomNav(() => { kindFilter = 'video'; })"><Icon name="video" :size="22" /><span>Video</span></button>
      <button :class="{ on: kindFilter === 'image' }" @click="bottomNav(() => { kindFilter = 'image'; })"><Icon name="image" :size="22" /><span>Ảnh</span></button>
      <button :class="{ on: kindFilter === 'audio' }" @click="bottomNav(() => { kindFilter = 'audio'; })"><Icon name="music" :size="22" /><span>Âm thanh</span></button>
      <button :class="{ on: album !== null || statusFilter !== 'all' }" @click="drawerOpen = true"><Icon name="folder" :size="22" /><span>Thư mục</span></button>
    </nav>

    <!-- Bulk job progress -->
    <div v-if="job && (jobRunning || !jobDismissed)" :class="['job-toast', { 'above-mini': miniItem && !watching }]">
      <div class="job-head">
        <strong>{{ jobRunning ? (job.kind === 'export' ? 'Đang xuất file…' : 'Đang mã hóa…') : job.state === 'done' ? (job.kind === 'export' ? 'Đã xuất xong' : 'Đã mã hóa xong') : job.state === 'cancelled' ? 'Đã dừng' : 'Có lỗi' }}</strong>
        <button v-if="jobRunning" class="btn small" @click="cancelJob">Hủy</button>
        <button v-else class="icon-btn" @click="jobDismissed = true"><Icon name="close" :size="16" /></button>
      </div>
      <div class="bar"><span :style="{ width: jobPercent + '%' }"></span></div>
      <p class="job-line">
        {{ job.done ?? job.encrypted }}/{{ job.total }} file · {{ formatSize(job.bytesDone) }} / {{ formatSize(job.bytesTotal) }}
        <template v-if="job.deleteOriginals"> · đã xóa {{ job.deleted }} file gốc</template>
        <template v-if="job.deleteEncrypted"> · đã xóa {{ job.deleted }} file mã hóa</template>
        <template v-if="job.skipped"> · {{ job.skipped }} file đã có sẵn</template>
        <template v-if="job.failed"> · <span class="bad">{{ job.failed }} lỗi</span></template>
      </p>
      <p v-if="job.current" class="job-line muted">{{ job.current }}</p>
      <details v-if="job.errors.length" class="job-errors">
        <summary>{{ job.errors.length }} thông báo lỗi</summary>
        <p v-for="(e, i) in job.errors" :key="i"><b>{{ e.name }}</b> — {{ e.error }}</p>
      </details>
    </div>
  </div>

  <!-- ============ Dialogs ============ -->
  <div v-if="encryptDialog" class="modal-backdrop" @click.self="encryptDialog = null">
    <div class="modal small">
      <h2 class="modal-title">{{ encryptDialog.name ? 'Mã hóa file' : `Mã hóa ${encryptDialog.count} file` }}</h2>
      <p class="muted">
        <template v-if="encryptDialog.name"><b>{{ encryptDialog.name }}</b> ({{ formatSize(encryptDialog.bytes) }})</template>
        <template v-else-if="encryptDialog.ids">{{ encryptDialog.count }} file đã chọn, tổng {{ formatSize(encryptDialog.bytes) }}.</template>
        <template v-else>{{ encryptDialog.count }} ảnh/video chưa mã hóa, tổng {{ formatSize(encryptDialog.bytes) }}, trong thư mục và các thư mục con.</template>
      </p>
      <p class="muted">Lưu vào: <code>{{ folder?.target }}</code></p>
      <label class="check"><input v-model="deleteOriginals" type="checkbox" /> Xóa file gốc sau khi mã hóa. Chỉ xóa khi bản mã hóa đã được giải mã lại và so khớp thành công.</label>
      <p v-if="deleteOriginals" class="alert warn">File gốc sẽ bị xóa. Hãy chắc chắn bạn nhớ mật khẩu, vì không có cách khôi phục.</p>
      <div class="modal-row">
        <button class="btn" @click="encryptDialog = null">Hủy</button>
        <button class="btn primary" :disabled="busy" @click="startEncrypt"><Icon name="lock" :size="16" /> Bắt đầu mã hóa</button>
      </div>
    </div>
  </div>

  <div v-if="playlistDialog" class="modal-backdrop" @click.self="playlistDialog = null">
    <div class="modal small">
      <h2 class="modal-title">{{ playlistDialog.item ? 'Lưu vào playlist' : 'Playlist mới' }}</h2>
      <p v-if="playlistDialog.item" class="muted pl-target">{{ playlistDialog.item.name }}</p>
      <div v-if="playlistDialog.item && me.playlists.length" class="pl-list">
        <label v-for="p in me.playlists" :key="p.id" class="check">
          <input type="checkbox" :checked="p.items.includes(playlistDialog.item.key)" @change="togglePlaylistItem(p, playlistDialog.item)" />
          <span class="chip-name">{{ p.name }}</span>
        </label>
      </div>
      <div class="pl-new">
        <input v-model="newPlaylistName" class="field" maxlength="100" placeholder="Tên playlist mới" autofocus @keyup.enter="createPlaylist(playlistDialog.item)" />
        <button class="btn primary" :disabled="!newPlaylistName.trim()" @click="createPlaylist(playlistDialog.item).then(() => { if (!playlistDialog?.item) playlistDialog = null; })"><Icon name="plus" :size="16" /> Tạo</button>
      </div>
      <div class="modal-row">
        <button class="btn" @click="playlistDialog = null">Xong</button>
      </div>
    </div>
  </div>

  <div v-if="vaultDialog" class="modal-backdrop" @click.self="vaultDialog = null">
    <div class="modal small">
      <h2 class="modal-title">Thư mục kho</h2>
      <p class="muted">File mã hóa nằm trong một thư mục con của mỗi thư viện, tên dạng <code>1f3a…9c.pmhf</code>. Hãy đặt cho thư mục này một tên trông bình thường để không gây chú ý.</p>
      <input v-model="vaultDialog.name" class="field" maxlength="64" placeholder="Tên thư mục, ví dụ partbak_0412" spellcheck="false" autocapitalize="off" autofocus @keyup.enter="saveVault" />
      <div class="vault-suggest">
        <span class="hint">Gợi ý:</span>
        <button v-for="s in VAULT_SUGGESTIONS" :key="s" :class="['chip', { on: vaultDialog.name === s }]" @click="vaultDialog.name = s">{{ s }}</button>
      </div>
      <p class="hint">Dùng chung cho mọi thư viện: thư mục kho của thư viện đang mở được đổi tên ngay; các thư viện khác được đổi khi bạn mở chúng. Tên không được trùng thư mục hay file nào đã có trong thư viện. Nếu đang phát video, hãy dừng trước khi đổi.</p>
      <p v-if="error" class="alert error">{{ error }}</p>
      <div class="modal-row">
        <button class="btn" @click="vaultDialog = null">Hủy</button>
        <button class="btn primary" :disabled="busy || !vaultDialog.name.trim()" @click="saveVault"><Icon name="folder" :size="16" /> {{ busy ? 'Đang đổi…' : 'Lưu' }}</button>
      </div>
    </div>
  </div>

  <div v-if="moveDialog" class="modal-backdrop" @click.self="moveDialog = null">
    <div class="modal small">
      <h2 class="modal-title">{{ moveDialog.items.length === 1 ? 'Di chuyển file' : `Di chuyển ${moveDialog.items.length} file` }}</h2>
      <p v-if="moveDialog.items.length === 1" class="muted pl-target">{{ moveDialog.items[0].name }}</p>
      <label class="move-label">Đến thư mục</label>
      <select v-model="moveDialog.dest" class="field" @change="moveDestChanged">
        <option v-for="o in folderOptions" :key="o.path" :value="o.path">{{ o.label }}</option>
      </select>
      <template v-if="moveDialog.conflicts">
        <p class="alert warn">{{ moveDialog.conflicts.length }} file trùng tên với file đã có trong thư mục đích. Chưa file nào được chuyển. Chọn cách xử lý:</p>
        <label class="check"><input v-model="moveDialog.mode" type="radio" value="suffix" /> Thêm hậu tố vào tên, ví dụ "ảnh (1).jpg"</label>
        <label class="check"><input v-model="moveDialog.mode" type="radio" value="rename" /> Tự đặt tên mới</label>
        <div class="move-conflicts">
          <div v-for="c in moveDialog.conflicts" :key="c.id" class="move-conflict">
            <span class="muted" :title="c.name">{{ c.name }} →</span>
            <b v-if="moveDialog.mode === 'suffix'" :title="c.suggestion">{{ c.suggestion }}</b>
            <span v-else class="rename-row">
              <input v-model="c.base" class="field small-field" maxlength="200" spellcheck="false" @keyup.enter="submitMove" />
              <span v-if="c.ext" class="rename-ext">{{ c.ext }}</span>
            </span>
          </div>
        </div>
      </template>
      <p class="hint">File thường được chuyển trên ổ đĩa. File mã hóa vẫn nằm trong thư mục kho, chỉ đổi thư mục hiển thị (và thư mục nhận file khi xuất ra).</p>
      <p v-if="error" class="alert error">{{ error }}</p>
      <div class="modal-row">
        <button class="btn" @click="moveDialog = null">Hủy</button>
        <button class="btn primary" :disabled="busy" @click="submitMove"><Icon name="folder" :size="16" /> {{ busy ? 'Đang chuyển…' : 'Di chuyển' }}</button>
      </div>
    </div>
  </div>

  <div v-if="folderDialog" class="modal-backdrop" @click.self="folderDialog = null">
    <div class="modal small">
      <h2 class="modal-title">{{ folderDialog.mode === 'create' ? 'Tạo thư mục' : 'Đổi tên thư mục' }}</h2>
      <p class="muted pl-target">{{ folderDialog.mode === 'create' ? `Trong: ${folderDialog.path || folderName}` : folderDialog.path }}</p>
      <input ref="folderInputEl" v-model="folderDialog.name" class="field" maxlength="120" spellcheck="false" placeholder="Tên thư mục" @keyup.enter="submitFolder" @keyup.esc="folderDialog = null" />
      <p v-if="folderDialog.mode === 'rename'" class="hint">Thư mục trên ổ đĩa được đổi tên, và các file mã hóa từ thư mục này đi theo tên mới (khi xuất ra sẽ vào thư mục mới). Nếu đang phát video trong thư mục, hãy dừng trước.</p>
      <p v-if="error" class="alert error">{{ error }}</p>
      <div class="modal-row">
        <button class="btn" @click="folderDialog = null">Hủy</button>
        <button class="btn primary" :disabled="busy || !folderDialog.name.trim()" @click="submitFolder">
          <Icon :name="folderDialog.mode === 'create' ? 'plus' : 'edit'" :size="16" /> {{ busy ? 'Đang xử lý…' : folderDialog.mode === 'create' ? 'Tạo' : 'Đổi tên' }}
        </button>
      </div>
    </div>
  </div>

  <div v-if="renameDialog" class="modal-backdrop" @click.self="renameDialog = null">
    <div class="modal small">
      <h2 class="modal-title">Đổi tên</h2>
      <p class="muted pl-target">{{ renameDialog.item.name }}</p>
      <div class="rename-row">
        <input ref="renameInput" v-model="renameDialog.base" class="field" maxlength="200" spellcheck="false" @keyup.enter="submitRename" @keyup.esc="renameDialog = null" />
        <span v-if="renameDialog.ext" class="rename-ext">{{ renameDialog.ext }}</span>
      </div>
      <p class="hint">{{ renameDialog.item.encrypted
        ? 'Chỉ đổi tên hiển thị bên trong file mã hóa (tên file trên ổ đĩa vẫn ngẫu nhiên). Khi xuất ra file thường sẽ dùng tên mới.'
        : 'File trên ổ đĩa được đổi tên ngay, trong cùng thư mục. Lượt thích, lượt xem và playlist được giữ nguyên.' }}</p>
      <p v-if="error" class="alert error">{{ error }}</p>
      <div class="modal-row">
        <button class="btn" @click="renameDialog = null">Hủy</button>
        <button class="btn primary" :disabled="busy || !renameDialog.base.trim()" @click="submitRename"><Icon name="edit" :size="16" /> {{ busy ? 'Đang đổi…' : 'Đổi tên' }}</button>
      </div>
    </div>
  </div>

  <div v-if="exportDialog" class="modal-backdrop" @click.self="exportDialog = null">
    <div class="modal small">
      <h2 class="modal-title">{{ exportDialog.name ? 'Xuất file' : `Xuất ${exportDialog.count} file` }}</h2>
      <p class="muted">
        <template v-if="exportDialog.name"><b>{{ exportDialog.name }}</b> ({{ formatSize(exportDialog.bytes) }})</template>
        <template v-else>{{ exportDialog.count }} file đã mã hóa, tổng {{ formatSize(exportDialog.bytes) }}.</template>
      </p>
      <p class="muted">File được giải mã và lưu lại với tên gốc vào đúng thư mục con ban đầu trong <code>{{ folder?.path }}</code>. Không ghi đè file có sẵn: nếu trùng tên sẽ thêm (1), (2)…; nếu file y hệt đã có thì bỏ qua.</p>
      <p class="alert warn">File xuất ra <b>không được mã hóa</b>: ai mở được thư mục này cũng xem được.</p>
      <label class="check"><input v-model="deleteEncrypted" type="checkbox" /> Xóa file mã hóa sau khi xuất. Chỉ xóa khi file xuất ra đã được đọc lại và so khớp thành công.</label>
      <div class="modal-row">
        <button class="btn" @click="exportDialog = null">Hủy</button>
        <button class="btn primary" :disabled="busy" @click="startExport"><Icon name="download" :size="16" /> Bắt đầu xuất</button>
      </div>
    </div>
  </div>

  <div v-if="unlockOpen" class="modal-backdrop" @click.self="unlockOpen = false">
    <div class="modal small">
      <h2 class="modal-title">Đăng nhập</h2>
      <p class="hint">Lần đầu dùng? Đặt tên người dùng và mật khẩu mới (ít nhất 12 ký tự), ghi nhớ thật kỹ cả hai: không có cách khôi phục.</p>
      <input v-model="unlockUsername" class="field" type="text" placeholder="Tên người dùng" autocomplete="username" autocapitalize="off" spellcheck="false" maxlength="64" autofocus @keyup.enter="$event.target.nextElementSibling.focus()" />
      <input v-model="unlockPassword" class="field" type="password" placeholder="Mật khẩu (ít nhất 12 ký tự)" autocomplete="current-password" @keyup.enter="unlockUsername.trim() && unlockPassword && submitUnlock()" />
      <p v-if="error" class="alert error">{{ error }}</p>
      <div class="modal-row">
        <button class="btn" @click="unlockOpen = false">Hủy</button>
        <button class="btn primary" :disabled="busy || !unlockUsername.trim() || !unlockPassword" @click="submitUnlock"><Icon name="unlock" :size="16" /> {{ busy ? 'Đang đăng nhập…' : 'Đăng nhập' }}</button>
      </div>
    </div>
  </div>

  <div v-if="confirmOpen" class="modal-backdrop" @click.self="confirmOpen = false">
    <div class="modal small">
      <h2 class="modal-title">Nhập lại mật khẩu</h2>
      <p class="muted">Đây là lần mã hóa đầu tiên bằng tài khoản <strong>{{ username }}</strong> trong thư mục. Kiểm tra lại tên người dùng và nhập lại mật khẩu để chắc chắn bạn không gõ nhầm, vì file chỉ mở được bằng đúng tên người dùng và mật khẩu này.</p>
      <input v-model="confirmPassword" class="field" type="password" placeholder="Mật khẩu" autofocus @keyup.enter="confirmPassword && submitConfirm()" />
      <p v-if="error" class="alert error">{{ error }}</p>
      <div class="modal-row">
        <button class="btn" @click="confirmOpen = false">Hủy</button>
        <button class="btn primary" :disabled="busy || !confirmPassword" @click="submitConfirm">Xác nhận</button>
      </div>
    </div>
  </div>

  <div v-if="picker" class="modal-backdrop" @click.self="picker = null">
    <div class="modal">
      <div class="modal-head">
        <div><h2 class="modal-title">Duyệt thư mục</h2><p class="modal-path">{{ picker.path || 'Ổ đĩa và thư mục gốc' }}</p></div>
        <button class="icon-btn" @click="picker = null"><Icon name="close" /></button>
      </div>
      <div class="dir-list">
        <button v-if="picker.parent !== null" class="dir-item up" @click="browse(picker.parent)"><Icon name="back" :size="16" /> Lên một cấp</button>
        <p v-if="picker.loading" class="muted dir-empty">Đang tải…</p>
        <p v-else-if="!picker.dirs.length" class="muted dir-empty">Không có thư mục con.</p>
        <button v-for="d in picker.dirs" :key="d.path" class="dir-item" @click="browse(d.path)"><Icon name="folder" :size="16" /> {{ d.name }}</button>
      </div>
      <p v-if="picker.error" class="alert error">{{ picker.error }}</p>
      <div v-if="picker.path" class="modal-foot">
        <div class="field-row">
          <input v-model="newFolderName" class="field" placeholder="Tên thư mục mới" @keyup.enter="createFolder" />
          <button class="btn" :disabled="!newFolderName.trim()" @click="createFolder">Tạo</button>
        </div>
        <div class="modal-row">
          <span></span>
          <button class="btn primary" :disabled="busy" @click="openFolder(picker.path)">Chọn thư mục này</button>
        </div>
      </div>
    </div>
  </div>
</template>
