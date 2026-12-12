// Turns the metadata from /api/info (EXIF, container, tags) into what the watch page's description box shows:
// a one-line summary, the free text written into the file (description/comment), and a list of detail rows.
import { formatDuration, formatSize, kindOf } from './format.js';

const num = (n, digits = 1) => new Intl.NumberFormat('vi', { maximumFractionDigits: digits }).format(n);

// A date without a time zone is the camera's clock time and is shown as is; one with a zone is shown in local time.
export function formatTaken(s) {
  const t = Date.parse(s);
  if (!Number.isFinite(t)) return '';
  const d = new Date(t);
  return `${d.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })}, ${d.toLocaleDateString('vi-VN', { day: 'numeric', month: 'long', year: 'numeric' })}`;
}
const exposure = (e) => (e >= 1 ? `${num(e)} giây` : `1/${Math.round(1 / e)} giây`);
const bitrate = (b) => (b >= 1e6 ? `${num(b / 1e6)} Mb/s` : `${Math.round(b / 1000)} kb/s`);
const channels = (c) => (c === 1 ? 'Mono' : c === 2 ? 'Stereo' : `${c} kênh`);
function resolution(w, h) {
  const p = Math.min(w, h);
  const tag = p >= 4320 ? '8K' : p >= 2160 ? '4K' : p >= 1440 ? '1440p' : p >= 1080 ? '1080p' : p >= 720 ? '720p' : p >= 480 ? '480p' : '';
  return tag ? `${w} × ${h} (${tag})` : `${w} × ${h}`;
}
function camera(i) {
  if (!i.model) return i.make || '';
  return i.make && !i.model.toLowerCase().startsWith(i.make.toLowerCase().split(' ')[0]) ? `${i.make} ${i.model}` : i.model;
}
function shot(i) {
  const parts = [];
  if (i.fNumber) parts.push(`f/${num(i.fNumber)}`);
  if (i.exposure) parts.push(exposure(i.exposure));
  if (i.iso) parts.push(`ISO ${i.iso}`);
  if (i.focalLength) parts.push(`${num(i.focalLength)} mm${i.focal35 && i.focal35 !== Math.round(i.focalLength) ? ` (tương đương ${i.focal35} mm)` : ''}`);
  if (i.exposureBias) parts.push(`${i.exposureBias > 0 ? '+' : ''}${num(i.exposureBias, 2)} EV`);
  if (i.flash) parts.push('có đèn flash');
  return parts.join(' · ');
}
// Coordinates keep a decimal point (as maps expect them), so they can be copied as is.
const gps = (g) => `${g.lat.toFixed(6)}, ${g.lon.toFixed(6)}${Number.isFinite(g.alt) ? ` · độ cao ${num(g.alt, 0)} m` : ''}`;

export function describe(item, info) {
  const i = info || {};
  const kind = kindOf(item);
  const baseName = item.name.replace(/\.[^.]+$/, '');

  // Summary line: what matters most for the kind of file.
  const summary = [];
  if (kind === 'image') {
    if (camera(i)) summary.push(camera(i));
    if (i.width) summary.push(`${i.width} × ${i.height}`);
    if (shot(i)) summary.push(shot(i));
  } else if (kind === 'video') {
    if (i.width) summary.push(resolution(i.width, i.height));
    if (i.fps) summary.push(`${num(i.fps, 2)} fps`);
    if (i.videoCodec) summary.push(i.videoCodec);
    if (camera(i)) summary.push(camera(i));
  } else if (kind === 'audio') {
    const who = i.artist || i.albumArtist;
    if (who) summary.push(who);
    if (i.album) summary.push(i.year ? `${i.album} (${i.year})` : i.album);
    if (i.audioCodec) summary.push(i.audioCodec);
  }

  // Free text written into the file by the camera owner or a tagging tool, without repeats.
  const texts = [];
  for (const t of [i.description, i.comment, i.subject]) {
    if (t && t !== i.title && t !== i.software && !texts.includes(t)) texts.push(t);
  }

  const rows = [];
  const row = (label, value) => { if (value !== undefined && value !== null && value !== '') rows.push({ label, value: String(value) }); };
  if (i.title && i.title !== baseName) row('Tiêu đề', i.title);
  row('Nghệ sĩ', i.artist);
  if (i.albumArtist !== i.artist) row('Nghệ sĩ album', i.albumArtist);
  row('Album', i.album);
  row('Bài số', i.track);
  row('Năm', i.year);
  row('Thể loại', i.genre);
  row('Soạn nhạc', i.composer);
  const when = i.taken || i.created;
  if (when) row(kind === 'image' ? 'Chụp lúc' : kind === 'video' ? 'Quay lúc' : 'Tạo lúc', formatTaken(when));
  row('Máy ảnh', camera(i));
  row('Ống kính', [i.lensMake, i.lens].filter(Boolean).join(' '));
  row('Thông số chụp', shot(i));
  if (i.gps) row('Vị trí (GPS)', gps(i.gps));
  if (i.width) row('Kích thước', kind === 'image' ? `${i.width} × ${i.height} (${num(i.width * i.height / 1e6)} MP)` : resolution(i.width, i.height));
  if (i.rotation) row('Xoay', `${i.rotation}°`);
  if (i.duration) row('Thời lượng', formatDuration(i.duration));
  if (i.fps) row('Tốc độ khung hình', `${num(i.fps, 2)} fps`);
  row('Mã hóa video', i.videoCodec);
  if (i.audioCodec || i.sampleRate) {
    row('Âm thanh', [i.audioCodec, i.sampleRate && `${num(i.sampleRate / 1000)} kHz`, i.channels && channels(i.channels), i.bitsPerSample && `${i.bitsPerSample} bit`]
      .filter(Boolean).join(' · '));
  }
  if (i.bitrate) row('Bitrate', bitrate(i.bitrate));
  row('Từ khóa', i.keywords);
  row('Bản quyền', i.copyright);
  row('Phần mềm', i.software);
  row('Định dạng', [i.format, item.mime].filter(Boolean).join(' · '));
  row('Tên file', item.name);
  row('Dung lượng', formatSize(item.size));
  row('Thư mục', item.album || '(gốc)');
  row('Lưu trữ', item.encrypted ? 'Đã mã hóa' : 'File thường (chưa mã hóa)');

  return { summary: summary.join(' · '), texts, rows };
}
