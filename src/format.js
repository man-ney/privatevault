export const kindOf = (f) => {
  const m = f?.mime || '';
  return m.startsWith('video/') ? 'video' : m.startsWith('image/') ? 'image' : m.startsWith('audio/') ? 'audio' : 'other';
};

export function formatSize(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** i).toFixed(i ? 1 : 0)} ${units[i]}`;
}

export function formatDuration(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '';
  const s = Math.round(sec);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(r)}` : `${m}:${pad(r)}`;
}

const rtf = new Intl.RelativeTimeFormat('vi', { numeric: 'auto' });
export function timeAgo(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const diff = (t - Date.now()) / 1000;
  const steps = [[60, 'second'], [60, 'minute'], [24, 'hour'], [7, 'day'], [4.345, 'week'], [12, 'month'], [Infinity, 'year']];
  let value = diff;
  for (const [size, unit] of steps) {
    if (Math.abs(value) < size) return rtf.format(Math.round(value), unit);
    value /= size;
  }
  return '';
}

export function formatDate(iso) {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t).toLocaleDateString('vi-VN', { day: 'numeric', month: 'long', year: 'numeric' }) : '';
}

// View counts like YouTube (Vietnamese): cards use the short form ("1,2 N lượt xem"),
// the watch page the exact number ("1.234 lượt xem"). Zero reads "Chưa có lượt xem".
const compactNum = new Intl.NumberFormat('vi', { notation: 'compact', maximumFractionDigits: 1 });
const exactNum = new Intl.NumberFormat('vi');
export function formatViews(n, exact = false) {
  if (!n) return 'Chưa có lượt xem';
  return `${(exact ? exactNum : compactNum).format(n)} lượt xem`;
}

// "Channel" avatar of a folder, like YouTube's: its first letter on a colour picked from its name (null for the root).
export function folderAvatar(album) {
  const name = (album || '').split('/').pop();
  if (!name) return null;
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return { letter: [...name][0].toUpperCase(), color: `hsl(${h % 360} 42% 46%)` };
}
