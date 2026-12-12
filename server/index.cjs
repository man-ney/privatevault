const express = require('express');
const { createReadStream } = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const pvf = require('./pvfile.cjs');
const exif = require('./exifthumb.cjs');
const { readMediaInfo } = require('./mediainfo.cjs');
const { UserData, GuestData, LIMITS: USER_LIMITS } = require('./userdata.cjs');
const remote = require('./remote.cjs');
let guestStore = null; // Promise<GuestData>, shared by all view-only sessions
function openGuestStore() {
  if (!guestStore) {
    guestStore = GuestData.open(USERDATA_DIR);
    guestStore.catch(() => { guestStore = null; });
  }
  return guestStore;
}
// Encrypted per-user data (likes, views, playlists). One opaque file per user, outside the media folders.
const USERDATA_DIR = process.env.PVAULT_DATA_DIR
  || path.join(process.env.APPDATA || path.join(require('node:os').homedir(), '.config'), 'PrivateVault', 'userdata');

// ---------- auto logout ----------
// Idle: no real request and no activity reported by a page for idleMinutes (per-user setting, 0 = never).
// Closed: a page used to ping, but none has for PAGE_TIMEOUT_MS (background tabs may ping only once a minute).
const IDLE_CHOICES = [0, 5, 15, 30, 60, 120];
const THEMES = ['light', 'dark'];
const IDLE_DEFAULT_MS = Number(process.env.PVAULT_IDLE_MS) || 15 * 60000;
const PAGE_TIMEOUT_MS = Number(process.env.PVAULT_PAGE_TIMEOUT_MS) || 3 * 60000;
const WATCHDOG_MS = Number(process.env.PVAULT_WATCHDOG_MS) || 15000;
const PASSIVE_PATHS = new Set(['/api/ping', '/api/job', '/api/bootstrap']);

const root = path.resolve(__dirname, '..');
const app = express();
const PORT = Number(process.env.PVAULT_PORT || 43127);
const HOST = '127.0.0.1';
const DEV = process.argv.includes('--dev');
const ALLOWED_HOSTS = new Set([`${HOST}:${PORT}`, `localhost:${PORT}`]);
const ALLOWED_ORIGINS = new Set([`http://${HOST}:${PORT}`, `http://localhost:${PORT}`, ...(DEV ? ['http://127.0.0.1:5173'] : [])]);
// Remote access (see server/remote.cjs and README "Xem từ xa"). Hosts come from PVAULT_REMOTE_HOSTS and, with
// --remote, from `tailscale status`. PVAULT_REMOTE_USERS optionally limits remote requests to these tailnet logins.
const REMOTE = process.argv.includes('--remote');
const REMOTE_HOSTS = new Set();
const REMOTE_USERS = new Set(remote.list(process.env.PVAULT_REMOTE_USERS));
function allowRemoteHost(h) {
  if (!h || REMOTE_HOSTS.has(h)) return;
  REMOTE_HOSTS.add(h);
  ALLOWED_HOSTS.add(h).add(`${h}:443`);
  ALLOWED_ORIGINS.add(`https://${h}`);
  console.log(`Truy cập từ xa: https://${h}`);
}
remote.list(process.env.PVAULT_REMOTE_HOSTS).forEach(allowRemoteHost);
const remoteReady = REMOTE
  ? remote.tailscaleDnsName().then((h) => {
    if (h) allowRemoteHost(h);
    else console.warn('Không tìm thấy Tailscale (chưa cài hoặc chưa đăng nhập). Chỉ dùng được trên máy này.');
    return h;
  })
  : Promise.resolve(null);
// A request came through Tailscale Serve: by its Host, or by the headers the proxy adds (in case Host is rewritten).
const isRemoteRequest = (req) => REMOTE_HOSTS.has(String(req.headers.host || '').toLowerCase().replace(/:443$/, ''))
  || req.headers['tailscale-user-login'] != null || req.headers['x-forwarded-for'] != null;
const MEDIA_BY_EXT = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp',
  '.avif': 'image/avif', '.bmp': 'image/bmp', '.heic': 'image/heic', '.heif': 'image/heif', '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm',
  '.ogv': 'video/ogg', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.wav': 'audio/wav', '.flac': 'audio/flac',
  '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg', '.weba': 'audio/webm',
};
const SAFE_MIME = new Set(Object.values(MEDIA_BY_EXT));
// Encrypted files for folder X go to one subfolder of X (unless X is itself a vault folder). Its name is chosen by
// the user (menu → "Thư mục kho", saved encrypted per user); "hfdata" until then. The subfolder is recognised
// by its files' header, not by its name, so renaming it by hand does not lose anything.
// "PrivateVault" was the default name before; such folders are still recognised and renamed to the default
// when a logged-in user who has not chosen a name opens the library.
const VAULT_DIR = 'hfdata';
const DEFAULT_VAULT_NAMES = [VAULT_DIR, 'PrivateVault'].map((n) => n.toLowerCase());
const isVaultExt = (n) => pvf.EXTS.includes(path.extname(n).toLowerCase());
const RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
function vaultNameArg(raw) {
  const name = String(raw ?? '').normalize('NFC').trim();
  if (!name || name.length > 64 || name === '.' || name === '..' || /[<>:"/\\|?*\x00-\x1f]/.test(name) || /[. ]$/.test(name)
    || name.startsWith('$') || RESERVED_NAMES.test(name) || name.toLowerCase() === 'system volume information') {
    throw new HttpError(400, 'Tên thư mục không hợp lệ.');
  }
  return name;
}
const isVaultName = (name) => DEFAULT_VAULT_NAMES.includes(name.toLowerCase());
const isSkippedDir = (name) => name.startsWith('$') || name.startsWith('.') || name === 'System Volume Information';
const FS_ERRORS = {
  ENOENT: 'Không tìm thấy đường dẫn.', EACCES: 'Không có quyền truy cập.', EPERM: 'Không có quyền truy cập.',
  ENOTDIR: 'Đường dẫn không phải thư mục.', EEXIST: 'Đã tồn tại.', EBUSY: 'File đang được sử dụng.', ENOSPC: 'Ổ đĩa đã đầy.',
};

class HttpError extends Error {
  constructor(status, message, extra = {}) { super(message); this.status = status; this.extra = extra; }
}
const lockedError = () => new HttpError(401, 'Phiên đã bị khóa.');
const passwordRequired = () => new HttpError(403, 'Cần mở khóa bằng mật khẩu để dùng chức năng mã hóa.', { needsPassword: true });

// Usernames are case-insensitive: "Nam", " nam " and "NAM" are the same user.
function normalizeUsername(raw) {
  const u = String(raw ?? '').normalize('NFC').trim().toLowerCase();
  if (!u) return '';
  if ([...u].length > 64 || /[\x00-\x1f\x7f]/.test(u)) throw new HttpError(400, 'Tên người dùng không hợp lệ (tối đa 64 ký tự).');
  return u;
}

// Secret fed to scrypt (together with each file's random salt):
//   v2: "PVF-USER-v2" || u32le(len(username)) || username || password   (username acts as a per-user salt)
//   v1: password only (older files, still readable)
// The length prefix keeps ("ab","c…") and ("a","bc…") distinct.
function kdfSecret(version, username, password) {
  if (version === 1) return Buffer.from(password);
  const user = Buffer.from(username, 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32LE(user.length);
  return Buffer.concat([Buffer.from('PVF-USER-v2'), len, user, password]);
}

// One session per device (see "devices" below). The password stays in memory (as a Buffer we can wipe) because
// files encrypted in different sessions use different salts and need their own derived keys.
// A session without a password (password === null) only sees unencrypted media.
class Session {
  constructor(username, password) {
    this.username = password ? username : null;
    this.password = password ? Buffer.from(password, 'utf8') : null;
    this.locked = false;
    this.keys = new Map();
    this.writeKdf = { ...pvf.DEFAULT_KDF, salt: crypto.randomBytes(16) };
    this.confirmed = false;
    this.folder = null;
    this.userData = null; // Promise<UserData>, opened lazily
    // Auto logout: idle timeout (user setting) and "all tabs closed" (no ping from a page).
    this.lastActive = Date.now();
    this.lastSeen = null; // set by the first /api/ping; until then the "tabs closed" rule is off
    this.idleMs = IDLE_DEFAULT_MS;
    this.autoLocked = null; // on the guest session that replaced an auto-locked one: 'idle' | 'closed'
    this.job = null; // this session's last encrypt/export job (see `job` for the one running on the computer)
  }
  key(kdf, version = pvf.VERSION) {
    if (this.locked) return Promise.reject(lockedError());
    if (!this.password) return Promise.reject(passwordRequired());
    const id = `v${version}:${kdf.salt.toString('hex')}:${kdf.N}:${kdf.r}:${kdf.p}`;
    let pending = this.keys.get(id);
    if (!pending) {
      const secret = kdfSecret(version, this.username, this.password);
      pending = pvf.deriveKey(secret, kdf).then((k) => {
        if (this.locked) { k.fill(0); throw lockedError(); }
        return k;
      }).finally(() => secret.fill(0));
      pending.catch(() => this.keys.delete(id));
      this.keys.set(id, pending);
    }
    return pending;
  }
  // Wraps a key so every use re-checks the lock state in the same tick as the cipher call.
  keyFn(key) { return () => { if (this.locked) throw lockedError(); return key; }; }
  // Logs a password-less (view-only) session in, in place.
  setCredentials(username, password) {
    this.username = username;
    this.password = Buffer.from(password, 'utf8');
    this.writeKdf = { ...pvf.DEFAULT_KDF, salt: crypto.randomBytes(16) };
    this.confirmed = false;
    this.userData = null;
  }
  // The logged-in user's encrypted likes/views/playlists, opened on first use.
  // Without a password this is the shared, unencrypted guest data instead.
  store() {
    if (this.locked) return Promise.reject(lockedError());
    if (!this.password) return openGuestStore();
    if (!this.userData) {
      const secret = kdfSecret(pvf.VERSION, this.username, this.password);
      this.userData = UserData.open(USERDATA_DIR, secret, this.username)
        .then((store) => { if (this.locked) { store.close(); throw lockedError(); } return store; })
        .finally(() => secret.fill(0));
      this.userData.catch(() => { this.userData = null; });
    }
    return this.userData;
  }
  matches(password) {
    if (!this.password) return false;
    const a = crypto.createHash('sha256').update(this.password).digest();
    const b = crypto.createHash('sha256').update(String(password), 'utf8').digest();
    return crypto.timingSafeEqual(a, b);
  }
  lock() {
    this.locked = true;
    for (const pending of this.keys.values()) pending.then((k) => k.fill(0), () => {});
    this.keys.clear();
    this.password?.fill(0);
    this.username = null;
    this.folder = null;
    this.userData?.then((store) => store.close(), () => {});
    this.userData = null;
    if (this.job?.state === 'running') this.job.cancel = true;
  }
}

// ---------- devices ----------
// Each browser (this PC, a phone over Tailscale…) is a device with its own session: logging in, logging out,
// auto-lock and the open folder apply to that device only. A device is recognised by an HttpOnly cookie, so the
// tabs of one browser share it and it survives a reload. /api/bootstrap gives the page its device's API token,
// which every other request must carry (header, or ?token= for <img>/<video>) together with the same cookie.
const DEVICE_COOKIE = 'pv_device';
const DEVICE_TTL_MS = Number(process.env.PVAULT_DEVICE_TTL_MS) || 12 * 3600e3; // forgotten after this long unused
const MAX_DEVICES = 200;
const devices = new Map(); // cookie value → { id, token, session, lastRequest }
const byToken = new Map(); // token → device
function readCookie(req) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === DEVICE_COOKIE) return part.slice(i + 1).trim();
  }
  return '';
}
function dropDevice(dev) {
  dev.session?.lock();
  dev.session = null;
  devices.delete(dev.id);
  byToken.delete(dev.token);
}
function deviceFor(req, res) {
  let dev = devices.get(readCookie(req));
  if (!dev) {
    if (devices.size >= MAX_DEVICES) { // forget the least recently used device that is not logged in
      const old = [...devices.values()].filter((d) => !d.session?.password).sort((a, b) => a.lastRequest - b.lastRequest)[0];
      if (!old) throw new HttpError(503, 'Quá nhiều thiết bị đang đăng nhập.');
      dropDevice(old);
    }
    dev = { id: crypto.randomBytes(32).toString('hex'), token: crypto.randomBytes(32).toString('hex'), session: null, lastRequest: Date.now() };
    devices.set(dev.id, dev);
    byToken.set(dev.token, dev);
    // No Max-Age: the browser forgets it when closed. Secure over Tailscale Serve (https).
    res.setHeader('Set-Cookie', `${DEVICE_COOKIE}=${dev.id}; Path=/; HttpOnly; SameSite=Strict${isRemoteRequest(req) ? '; Secure' : ''}`);
  }
  return dev;
}
// Throws when the device's session was locked or replaced while a request was waiting.
function stillCurrent(req, s) { if (req.dev.session !== s) throw lockedError(); }

const route = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((err) => sendError(res, err));
function sendError(res, err) {
  if (res.headersSent) { res.destroy(); return; }
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, ...err.extra });
  if (FS_ERRORS[err.code]) return res.status(400).json({ error: FS_ERRORS[err.code] });
  console.error(err);
  res.status(500).json({ error: err.message || 'Lỗi không xác định.' });
}

async function mapLimit(items, limit, fn) {
  let next = 0;
  const worker = async () => { while (next < items.length) await fn(items[next++]); };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

async function listPvf(dir) {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    // Links included: Windows reports cloud files (OneDrive…) as links. Readers fail on anything that is not a file.
    return entries.filter((e) => (e.isFile() || e.isSymbolicLink()) && isVaultExt(e.name)).map((e) => e.name);
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return [];
    throw e;
  }
}

// Finishes or undoes renames of encrypted files that were interrupted (crash, power loss): see pvf.rewriteMeta.
async function recoverRenames(dir) {
  let names;
  try { names = await fs.readdir(dir); } catch { return; }
  for (const n of names) {
    if (!n.endsWith(pvf.JOURNAL_EXT)) continue;
    await pvf.recoverMeta(path.join(dir, n.slice(0, -pvf.JOURNAL_EXT.length))).catch((e) => console.error(e));
  }
}

// A subfolder holds encrypted files when one of its first few .pmhf/.pvf files has the PrivateVault header.
async function containsPvf(dir) {
  const names = await listPvf(dir).catch(() => []);
  for (const n of names.slice(0, 3)) if (await pvf.hasMagic(path.join(dir, n))) return true;
  return false;
}
// Finds the vault subfolder of a library by content, whatever its name. An existing "PrivateVault" folder is used
// even when still empty.
async function findVaultDir(dir) {
  let entries;
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return null; }
  const subs = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('$') && e.name !== 'System Volume Information')
    .sort((a, b) => (isVaultName(b.name) - isVaultName(a.name)) || a.name.localeCompare(b.name));
  for (const e of subs) if (await containsPvf(path.join(dir, e.name))) return path.join(dir, e.name);
  const named = subs.find((e) => isVaultName(e.name));
  return named ? path.join(dir, named.name) : null;
}

// Vault folders deeper in the library (a subfolder that is itself a library with its own vault, e.g.
// "Du lịch/hfdata"), found by content like findVaultDir. `skip` = folders already handled (the library's own vault).
// Each result: { dir, rel, base, pure }. `base` = the folder (relative to the root) the files' albums are relative
// to: the vault's parent, or the folder itself when encrypted files sit next to other media (0.2.0 layout).
// `pure` = holds nothing but encrypted files: hidden from the folder tree and not searched any further.
async function findNestedVaults(root, skip, limit = 200000) {
  const found = [];
  let visited = 0;
  const walk = async (dir, rel) => {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    if ((visited += entries.length) > limit) return;
    const subs = entries.filter((e) => e.isDirectory() && !isSkippedDir(e.name));
    if (rel && entries.some((e) => (e.isFile() || e.isSymbolicLink()) && isVaultExt(e.name)) && await containsPvf(dir)) {
      const pure = !subs.length && !entries.some((e) => MEDIA_BY_EXT[path.extname(e.name).toLowerCase()]);
      const parent = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
      found.push({ dir, rel, base: pure ? parent : rel, pure });
      if (pure) return;
    }
    for (const e of subs) {
      const full = path.join(dir, e.name);
      if (!skip.has(full)) await walk(full, rel ? `${rel}/${e.name}` : e.name);
    }
  };
  await walk(root, '');
  return found;
}
// The album stored inside a file is relative to the library its vault belongs to (`base`); in memory it is
// relative to the open folder.
const joinAlbum = (base, album) => (base ? (album ? `${base}/${album}` : base) : album || '');
const diskAlbum = (base, album) => {
  if (!base || !album) return album;
  if (album === base) return '';
  return album.startsWith(`${base}/`) ? album.slice(base.length + 1) : album;
};

// Scans folder `dir`, its vault subfolder and any vault folder deeper inside for encrypted files that open with
// this session's password.
async function scanFolder(s, dir) {
  const isVaultDir = isVaultName(path.basename(dir));
  const sub = isVaultDir ? null : await findVaultDir(dir);
  const nested = isVaultDir ? [] : await findNestedVaults(dir, new Set(sub ? [sub] : []));
  await recoverRenames(dir);
  if (sub) await recoverRenames(sub);
  for (const v of nested) await recoverRenames(v.dir);
  const direct = await listPvf(dir);
  const inSub = sub ? await listPvf(sub) : [];
  const inNested = [];
  for (const v of nested) for (const n of await listPvf(v.dir)) inNested.push({ id: `${v.rel}/${n}`, full: path.join(v.dir, n), base: v.base });
  // Folders created by 0.2.0 keep encrypted files directly inside; keep writing there if no subfolder exists yet.
  // Without any vault yet, `target` is provisional: prepareVault() creates it with the user's name on first write.
  const target = isVaultDir || (direct.length > 0 && !sub) ? dir : (sub || path.join(dir, VAULT_DIR));
  const vaultExists = target === dir || !!sub;
  const prefix = target === dir ? '' : `${path.basename(target)}/`;
  // Without a password, encrypted files are not even opened.
  const candidates = !s.password ? [] : [
    ...direct.map((n) => ({ id: n, full: path.join(dir, n) })),
    ...inSub.map((n) => ({ id: prefix + n, full: path.join(sub, n) })),
    ...inNested,
  ];
  const files = new Map();
  let locked = 0, invalid = 0;
  await mapLimit(candidates, 8, async ({ id, full, base = '' }) => {
    let info;
    try { info = await pvf.readInfo(full); } catch { invalid++; return; }
    let key;
    try { key = await s.key(info.kdf, info.version); } catch (e) { if (s.locked) throw e; invalid++; return; }
    try {
      const meta = pvf.openMeta(key, info);
      if (!meta) { locked++; return; }
      delete info.metaRecord;
      if (base) meta.album = joinAlbum(base, meta.album);
      files.set(id, { id, path: full, info, meta, base });
    } catch { invalid++; }
  });
  // Reuse the salt of an existing file for new imports so a folder doesn't accumulate one salt
  // (and one slow scrypt derivation) per session.
  // Only salts of current-format (username + password) files are reused.
  const reusable = [...files.values()].find((f) => f.info.version === pvf.VERSION && f.info.kdf.N >= pvf.DEFAULT_KDF.N && f.info.kdf.r >= pvf.DEFAULT_KDF.r);
  if (reusable) s.writeKdf = reusable.info.kdf;
  const folder = {
    path: dir, target, prefix, vaultExists, vaultError: '', files, locked, invalid, plain: new Map(), already: 0, usedDirs: new Map(), dirs: [],
    hiddenDirs: nested.filter((v) => v.pure).map((v) => v.dir), // vault folders deeper inside: not shown as folders
  };
  applyPlain(folder, await scanPlain(folder));
  return folder;
}

function applyPlain(folder, { items, already, usedDirs, dirs }) {
  folder.plain = new Map(items.map((i) => [i.id, i]));
  folder.already = already;
  folder.usedDirs = usedDirs;
  folder.dirs = dirs;
}

// ---------- vault folder name ----------
const vaultNamePref = async (s) => (s.password ? (await s.store()).data.settings.vaultName : undefined);
const pathExists = (p) => fs.lstat(p).then(() => true, () => false);
// Why `name` cannot be the vault folder of this library (it must not be used by anything else), or null.
// `own` = the current vault folder, which may of course keep (or re-case) its own name.
async function findConflict(folder, name, own) {
  const here = path.join(folder.path, name);
  const isOwn = own && here.toLowerCase() === own.toLowerCase();
  if (!isOwn && await pathExists(here)) return `thư mục gốc đã có mục tên "${name}"`;
  const where = folder.usedDirs.get(name.toLowerCase());
  if (where !== undefined) return `thư viện đã có thư mục "${where}"`;
  return null;
}
const busyMessage = 'Thư mục kho đang được dùng (video đang phát, hoặc File Explorer đang mở nó). Hãy dừng phát/đóng cửa sổ đó rồi thử lại.';
// Brings a library's vault in line with the user's choice: the folder named `name` and every encrypted file
// named <id>.pmhf (older ".pvf" files are renamed, other users' too). Returns { changed, error }.
async function migrateVault(s, folder, name) {
  if (!s.password || jobRunning() || !folder.vaultExists || isVaultName(path.basename(folder.path))) return { changed: false };
  const own = folder.target !== folder.path ? folder.target : null;
  let dest = folder.target, changed = false;
  if (name && (!own || path.basename(own) !== name)) {
    const conflict = await findConflict(folder, name, own);
    if (conflict) return { changed, error: `Chưa đổi được tên thư mục kho thành "${name}": ${conflict}. Hãy chọn tên khác trong menu tài khoản.` };
    dest = path.join(folder.path, name);
    try {
      if (own) await fs.rename(own, dest);
      else { // 0.2.0 layout: files directly in the library folder move into the subfolder
        await fs.mkdir(dest);
        for (const n of await listPvf(folder.path)) {
          if (await pvf.hasMagic(path.join(folder.path, n))) await fs.rename(path.join(folder.path, n), path.join(dest, n));
        }
      }
      changed = true;
    } catch (e) {
      return { changed, error: e.code === 'EBUSY' || e.code === 'EPERM' ? busyMessage : (FS_ERRORS[e.code] || e.message) };
    }
  }
  for (const n of await listPvf(dest)) {
    if (path.extname(n).toLowerCase() === pvf.EXT) continue;
    const from = path.join(dest, n), to = path.join(dest, path.basename(n, path.extname(n)) + pvf.EXT);
    if (!(await pvf.hasMagic(from)) || await pathExists(to)) continue;
    try { await fs.rename(from, to); changed = true; } catch { /* in use: renamed next time */ }
  }
  return { changed };
}
// Opens a library: scan, then (logged in) apply the vault name/extension scheme and rescan if anything moved.
async function loadFolder(s, dir) {
  let folder = await scanFolder(s, dir);
  if (!s.password) return folder;
  // Without a chosen name, an existing vault subfolder gets the default name ("PrivateVault" → "hfdata"), but a
  // 0.2.0 library (files directly in the folder) is left as it is.
  const pref = await vaultNamePref(s).catch(() => undefined);
  const r = await migrateVault(s, folder, pref || (folder.target !== folder.path ? VAULT_DIR : undefined));
  if (r.changed) folder = await scanFolder(s, dir);
  folder.vaultError = r.error || '';
  return folder;
}
// Before the first write: creates the vault folder when there is none yet, with the user's chosen name.
async function prepareVault(s, folder) {
  if (folder.vaultExists) return;
  const name = (await vaultNamePref(s).catch(() => undefined)) || VAULT_DIR;
  const conflict = await findConflict(folder, name, null);
  if (conflict) throw new HttpError(409, `Không tạo được thư mục kho "${name}": ${conflict}. Hãy đổi tên thư mục kho trong menu tài khoản.`);
  const target = path.join(folder.path, name);
  await fs.mkdir(target, { recursive: true });
  Object.assign(folder, { target, prefix: `${name}/`, vaultExists: true });
}

// Finds plaintext images/videos/audio under the folder (recursively), skipping the vault subfolder and
// files that were already encrypted earlier (matched by original name + size + modified time).
const sourceKey = (src) => `${src.name}|${src.size}|${Math.floor(src.mtimeMs)}`;
async function scanPlain(folder, limit = 200000) {
  // Folder names in the library (outside the vault): the vault folder may not take one of them.
  const usedDirs = new Map();
  const dirs = []; // every folder of the library shown in the sidebar tree, empty ones included
  if (isVaultName(path.basename(folder.path))) return { items: [], already: 0, usedDirs, dirs };
  const known = new Set();
  for (const f of folder.files.values()) if (f.meta.source) known.add(sourceKey(f.meta.source));
  const found = [];
  const hidden = new Set((folder.hiddenDirs || []).map((d) => d.toLowerCase()));
  let visited = 0;
  const walk = async (dir, rel) => {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (++visited > limit) throw new HttpError(400, 'Thư mục có quá nhiều file để quét. Hãy chọn thư mục nhỏ hơn.');
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (full === folder.target || hidden.has(full.toLowerCase())) continue;
        if (!usedDirs.has(e.name.toLowerCase())) usedDirs.set(e.name.toLowerCase(), rel ? `${rel}/${e.name}` : e.name);
        if (isSkippedDir(e.name) || isVaultName(e.name)) continue;
        dirs.push(rel ? `${rel}/${e.name}` : e.name);
        await walk(full, rel ? `${rel}/${e.name}` : e.name);
      } else if (e.isFile() || e.isSymbolicLink()) {
        // Windows reports cloud files (OneDrive, iCloud Photos…) and other reparse points as links: the stat below
        // (which follows them) decides whether they are files.
        const mime = MEDIA_BY_EXT[path.extname(e.name).toLowerCase()];
        if (mime) found.push({ name: e.name, full, rel, mime });
      }
    }
  };
  await walk(folder.path, '');
  // Sizes and dates are read in parallel: one stat at a time is slow on hard disks and network drives.
  const stats = new Array(found.length);
  await mapLimit(found.map((f, i) => i), 16, async (i) => {
    try { stats[i] = await fs.stat(found[i].full); } catch { /* vanished: skipped */ }
  });
  const items = [];
  let already = 0;
  found.forEach(({ name, full, rel, mime }, i) => {
    const st = stats[i];
    if (!st?.isFile()) return;
    const source = { name, size: st.size, mtimeMs: Math.floor(st.mtimeMs) };
    if (known.has(sourceKey(source))) { already++; return; }
    items.push({ id: `p:${rel ? rel + '/' : ''}${name}`, full, album: rel, mime, source });
  });
  return { items, already, usedDirs, dirs };
}

// ---------- bulk encryption job (one at a time on this computer, whatever the device) ----------
let job = null; // the most recent job; each session also keeps its own (s.job), which is the one it sees
const jobView = (j) => j && {
  kind: j.kind || 'encrypt', done: j.kind === 'export' ? j.exported : j.encrypted, skipped: j.skipped || 0,
  deleteEncrypted: !!j.deleteEncrypted,
  state: j.state, total: j.total, encrypted: j.encrypted, failed: j.failed, deleted: j.deleted,
  current: j.current, bytesDone: j.bytesDone, bytesTotal: j.bytesTotal, deleteOriginals: j.deleteOriginals,
  target: j.target, errors: j.errors.slice(-100),
};

async function runJob(s, folder, j, items) {
  await prepareVault(s, folder);
  j.target = folder.target;
  const kdf = s.writeKdf;
  const key = await s.key(kdf);
  const keyFn = s.keyFn(key);
  for (const item of items) {
    if (j.cancel || s.locked) break;
    j.current = item.album ? `${item.album}/${item.source.name}` : item.source.name;
    const startBytes = j.bytesDone;
    const hash = crypto.createHash('sha256');
    let entry = null;
    try {
      const src = createReadStream(item.full);
      const tap = async function* () {
        for await (const b of src) {
          if (j.cancel) throw new Error('Đã hủy.');
          hash.update(b); j.bytesDone += b.length;
          yield b;
        }
      };
      entry = await pvf.encryptToFolder(tap(), {
        dir: folder.target, kdf, key: keyFn, name: item.source.name, mime: item.mime,
        extra: { album: item.album, source: item.source },
      });
      entry.id = folder.prefix + entry.id;
      folder.files.set(entry.id, entry);
      folder.plain.delete(item.id); // now shown as the encrypted copy
      j.encrypted++;
    } catch (e) {
      j.bytesDone = startBytes + item.source.size;
      if (j.cancel) break;
      j.failed++;
      j.errors.push({ name: j.current, error: e.message });
      continue;
    }
    j.bytesDone = startBytes + item.source.size;
    if (!j.deleteOriginals) continue;

    // Delete the original only after decrypting the new file and matching its SHA-256.
    try {
      const verify = crypto.createHash('sha256');
      if (entry.meta.size) {
        for await (const part of pvf.streamRange(entry.path, entry.info, entry.meta.size, keyFn, 0, entry.meta.size - 1)) verify.update(part);
      }
      if (!verify.digest().equals(hash.digest())) {
        folder.files.delete(entry.id);
        await fs.unlink(entry.path).catch(() => {});
        j.encrypted--; j.failed++;
        throw new Error('Kiểm tra giải mã không khớp. Đã bỏ bản mã hóa và giữ file gốc.');
      }
      const st = await fs.stat(item.full);
      if (st.size !== entry.meta.size || Math.floor(st.mtimeMs) !== item.source.mtimeMs) {
        throw new Error('File gốc đã thay đổi trong lúc mã hóa nên không xóa.');
      }
      await fs.unlink(item.full);
      j.deleted++;
    } catch (e) {
      j.errors.push({ name: j.current, error: `Không xóa file gốc: ${FS_ERRORS[e.code] || e.message}` });
    }
  }
  j.current = '';
  if (!s.locked) {
    const fresh = await scanPlain(folder).catch(() => null);
    if (fresh) applyPlain(folder, fresh);
  }
  j.state = j.cancel || s.locked ? 'cancelled' : 'done';
}

// ---------- export: decrypt .pvf files back to ordinary files ----------
// Names come from encrypted metadata, so they are sanitized before touching the disk.
const WIN_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;
function safeSegment(raw) {
  let t = String(raw).replace(/[\x00-\x1f<>:"|?*\\/]/g, '_').replace(/[. ]+$/, '').trim().slice(0, 200);
  if (!t || t === '.' || t === '..') t = '_';
  return WIN_RESERVED.test(t) ? `_${t}` : t;
}
// Exported files go back to the subfolder they were encrypted from (metadata "album"), never outside the folder.
function exportDir(folder, album) {
  const parts = String(album || '').split('/').filter(Boolean).map(safeSegment);
  const dir = path.join(folder.path, ...parts);
  const rel = path.relative(folder.path, dir);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('Đường dẫn xuất không hợp lệ.');
  return dir;
}
async function hashFile(p) {
  const h = crypto.createHash('sha256');
  for await (const b of createReadStream(p)) h.update(b);
  return h.digest();
}
const exists = (p) => fs.access(p).then(() => true, () => false);
async function freeName(dir, name) {
  const ext = path.extname(name), base = name.slice(0, name.length - ext.length);
  for (let i = 0; ; i++) {
    const candidate = path.join(dir, i ? `${base} (${i})${ext}` : name);
    if (!(await exists(candidate))) return candidate;
  }
}
// Moves a finished temp file to a name that is free, without ever overwriting an existing file.
async function placeFile(tmp, dir, name) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const target = await freeName(dir, name);
    try {
      await fs.link(tmp, target); // fails with EEXIST instead of overwriting
      await fs.unlink(tmp);
      return target;
    } catch (e) {
      if (e.code === 'EEXIST') continue;
      if (['EPERM', 'ENOTSUP', 'ENOSYS', 'EXDEV', 'EINVAL'].includes(e.code)) {
        // Hard links unsupported (e.g. exFAT): rename right after re-checking the name is free.
        if (await exists(target)) continue;
        await fs.rename(tmp, target);
        return target;
      }
      throw e;
    }
  }
  throw new Error('Không tìm được tên file trống để xuất.');
}

async function runExport(s, folder, j, entries) {
  for (const entry of entries) {
    if (j.cancel || s.locked) break;
    const { meta } = entry;
    j.current = meta.album ? `${meta.album}/${meta.name}` : meta.name;
    const startBytes = j.bytesDone;
    let tmp = null;
    try {
      const key = s.keyFn(await s.key(entry.info.kdf, entry.info.version));
      const decrypt = () => (meta.size ? pvf.streamRange(entry.path, entry.info, meta.size, key, 0, meta.size - 1) : []);
      const dir = exportDir(folder, meta.album);
      await fs.mkdir(dir, { recursive: true });
      const name = safeSegment(meta.name);

      // The same file already sits at the original location (e.g. originals were kept): nothing to write.
      const existing = path.join(dir, name);
      let digest = null, done = false;
      const st = await fs.stat(existing).catch(() => null);
      if (st?.isFile() && st.size === meta.size) {
        const h = crypto.createHash('sha256');
        for await (const part of decrypt()) { if (j.cancel) throw new Error('Đã hủy.'); h.update(part); }
        digest = h.digest();
        if (digest.equals(await hashFile(existing))) { j.skipped++; done = true; }
      }

      if (!done) {
        tmp = path.join(dir, `.${crypto.randomBytes(6).toString('hex')}.pvexport.part`);
        const h = crypto.createHash('sha256');
        const handle = await fs.open(tmp, 'wx');
        try {
          for await (const part of decrypt()) {
            if (j.cancel) throw new Error('Đã hủy.');
            h.update(part);
            await handle.write(part);
            j.bytesDone += part.length;
          }
          await handle.sync();
        } finally {
          await handle.close();
        }
        digest = h.digest();
        // Restore the original modified time, so a later "encrypt" recognizes the file as already encrypted.
        if (meta.source?.mtimeMs) await fs.utimes(tmp, new Date(), new Date(meta.source.mtimeMs)).catch(() => {});
        const placed = await placeFile(tmp, dir, name);
        tmp = null;
        if (j.deleteEncrypted && !(await hashFile(placed)).equals(digest)) {
          throw new Error('File xuất ra không khớp khi kiểm tra lại. Giữ nguyên file mã hóa.');
        }
      }
      j.exported++;
      j.bytesDone = startBytes + meta.size;

      if (j.deleteEncrypted) {
        try {
          await fs.unlink(entry.path);
          folder.files.delete(entry.id);
          j.deleted++;
        } catch (e) {
          j.errors.push({ name: j.current, error: `Không xóa file mã hóa: ${FS_ERRORS[e.code] || e.message}` });
        }
      }
    } catch (e) {
      if (tmp) await fs.unlink(tmp).catch(() => {});
      j.bytesDone = startBytes + meta.size;
      if (j.cancel || s.locked) break;
      j.failed++;
      j.errors.push({ name: j.current, error: FS_ERRORS[e.code] || e.message });
    }
  }
  j.current = '';
  if (!s.locked) {
    const fresh = await scanPlain(folder).catch(() => null);
    if (fresh) applyPlain(folder, fresh);
  }
  j.state = j.cancel || s.locked ? 'cancelled' : 'done';
}

const folderSummary = (s) => {
  const f = s.folder;
  if (!f) return null;
  // Encrypted files that do not open with this password are deliberately not reported at all.
  return {
    path: f.path,
    target: f.target,
    // Current vault subfolder name (null: none yet, or files directly in the folder) and a rename problem, if any.
    vault: { name: f.vaultExists && f.target !== f.path ? path.basename(f.target) : null, error: f.vaultError || '' },
    count: f.files.size,
    plainCount: f.plain.size,
    hasPassword: !!s.password,
    // Before the first file is encrypted with a password that opens nothing here yet, ask to retype it (typo guard).
    needsConfirm: !!s.password && f.files.size === 0 && !s.confirmed,
  };
};
const isoDate = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : '');
// `key` identifies the media for likes/views/playlists. It is based on the original file
// (name + size + modified time), so it survives encrypting a file and exporting it again.
const mediaKey = (source, fileId) => (source ? `s:${sourceKey(source)}` : `f:${fileId.toString('hex')}`);
const publicEntry = (e) => ({
  id: e.id, key: mediaKey(e.meta.source, e.info.fileId), name: e.meta.name, mime: e.meta.mime, size: e.meta.size,
  album: e.meta.album || '', encrypted: true,
  addedAt: e.meta.addedAt, date: e.meta.source ? isoDate(e.meta.source.mtimeMs) : e.meta.addedAt,
});
const plainEntry = (i) => ({
  id: i.id, key: mediaKey(i.source), name: i.source.name, mime: i.mime, size: i.source.size, album: i.album, encrypted: false,
  addedAt: isoDate(i.source.mtimeMs), date: isoDate(i.source.mtimeMs),
});
const plainStats = (items) => ({
  count: items.length,
  images: items.filter((i) => i.mime.startsWith('image/')).length,
  videos: items.filter((i) => i.mime.startsWith('video/')).length,
  audios: items.filter((i) => i.mime.startsWith('audio/')).length,
  bytes: items.reduce((n, i) => n + i.source.size, 0),
});
// Any job on this computer: blocks changes to files and folders on disk from every device.
const jobRunning = () => job?.state === 'running';
// This session's own job: blocks replacing the folder object the job is writing into.
const ownJobRunning = (s) => s.job?.state === 'running';
const busyJob = () => new HttpError(409, 'Đang mã hóa hàng loạt. Hãy chờ xong hoặc hủy trước khi đổi thư mục.');

function parseRange(header, total) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!m || (!m[1] && !m[2])) return null;
  let start, end;
  if (!m[1]) {
    const suffix = Number(m[2]);
    if (!suffix) return null;
    start = Math.max(0, total - suffix); end = total - 1;
  } else {
    start = Number(m[1]);
    end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= total || end < start) return null;
  return { start, end };
}

async function rootDirs() {
  const list = [{ name: 'Thư mục người dùng', path: os.homedir() }];
  if (process.platform === 'win32') {
    const found = await Promise.all('ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(async (l) => {
      const p = `${l}:\\`;
      try { await fs.access(p); return { name: `Ổ ${l}:`, path: p }; } catch { return null; }
    }));
    list.push(...found.filter(Boolean));
  } else {
    list.push({ name: '/', path: '/' });
  }
  return list;
}

function absoluteDir(input) {
  const p = typeof input === 'string' ? input.trim() : '';
  if (!p || !path.isAbsolute(p)) throw new HttpError(400, 'Cần đường dẫn tuyệt đối, ví dụ E:\\Anh-rieng-tu.');
  return path.resolve(p);
}

// ---------- middleware ----------
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
  if (REMOTE_USERS.size && isRemoteRequest(req)
    && !REMOTE_USERS.has(String(req.headers['tailscale-user-login'] || '').toLowerCase())) {
    return res.status(403).end('Forbidden');
  }
  if (req.path.startsWith('/api/')) {
    if (!ALLOWED_HOSTS.has(String(req.headers.host || '').toLowerCase())) return res.status(403).end('Invalid host');
    const origin = req.headers.origin;
    if (origin && !ALLOWED_ORIGINS.has(origin)) return res.status(403).end('Invalid origin');
    if (req.path !== '/api/bootstrap') {
      const t = req.headers['x-pvault-token'] || req.query.token;
      const dev = typeof t === 'string' ? byToken.get(t) : null;
      if (!dev || readCookie(req) !== dev.id) return res.status(403).json({ error: 'Token không hợp lệ. Hãy tải lại trang.' });
      req.dev = dev;
      dev.lastRequest = Date.now();
      if (dev.session) {
        // Lock an overdue session before this request could refresh it: after the PC sleeps, the watchdog
        // may not have run yet when the first request arrives.
        checkAutoLock(dev);
        // Only actions count as activity. GETs (thumbnails, media streams, a looping hover preview…) happen
        // by themselves; a video the user is watching is reported by the page's ping instead.
        if (req.method !== 'GET' && !PASSIVE_PATHS.has(req.path)) dev.session.lastActive = Date.now();
      }
    }
  }
  next();
});
const json = express.json({ limit: '64kb' });
// These put the device's session in req.s.
const requireSession = (req, res, next) => {
  req.s = req.dev.session;
  return req.s ? next() : res.status(401).json({ error: 'Chưa đăng nhập.' });
};
const requireFolder = (req, res, next) => {
  req.s = req.dev.session;
  if (!req.s) return res.status(401).json({ error: 'Chưa đăng nhập.' });
  if (!req.s.folder) return res.status(409).json({ error: 'Chưa chọn thư mục.' });
  next();
};
const requirePassword = (req, res, next) => (req.dev.session?.password ? next() : sendError(res, passwordRequired()));

// ---------- session ----------
app.get('/api/bootstrap', route(async (req, res) => {
  const dev = deviceFor(req, res);
  dev.lastRequest = Date.now();
  if (dev.session) checkAutoLock(dev);
  const s = dev.session;
  res.json({
    token: dev.token, loggedIn: !!s, hasPassword: !!s?.password, username: s?.username || null,
    folder: s ? folderSummary(s) : null, job: s ? jobView(s.job) : null,
    autoLocked: s?.autoLocked || null,
  });
  if (s) s.autoLocked = null; // reported once
}));

// Heartbeat from each open page (every ~30 s). `active`: the user did something or a video is playing.
app.post('/api/ping', requireSession, json, (req, res) => {
  const s = req.s;
  s.lastSeen = Date.now();
  if (req.body?.active === true) s.lastActive = s.lastSeen;
  res.json({ hasPassword: !!s.password, idleMs: s.idleMs, autoLocked: s.autoLocked });
  s.autoLocked = null;
});

// Logging in is optional: no username/password starts a view-only session that shows only unencrypted media.
// Calling this again with credentials on a view-only session logs it in place (and rescans the folder).
app.post('/api/login', json, route(async (req, res) => {
  const rawUser = req.body?.username, raw = req.body?.password;
  if ((rawUser != null && typeof rawUser !== 'string') || (raw != null && typeof raw !== 'string')) {
    throw new HttpError(400, 'Thông tin đăng nhập không hợp lệ.');
  }
  const username = normalizeUsername(rawUser);
  const password = raw || '';
  if (password && !username) throw new HttpError(400, 'Hãy nhập tên người dùng.');
  if (username && !password) throw new HttpError(400, 'Hãy nhập mật khẩu.');
  if (password && [...password].length < 12) throw new HttpError(400, 'Mật khẩu cần ít nhất 12 ký tự.');
  if (password.length > 1024) throw new HttpError(400, 'Mật khẩu quá dài.');

  const dev = req.dev;
  if (!dev.session) {
    const s = dev.session = new Session(username, password || null);
    if (password) loadSettings(dev, s);
    return res.json({ ok: true, hasPassword: !!password, username: s.username });
  }
  if (dev.session.password) throw new HttpError(409, 'Đã đăng nhập. Hãy đăng xuất trước.');
  if (!password) throw new HttpError(400, 'Hãy nhập tên người dùng và mật khẩu.');
  const s = dev.session;
  s.setCredentials(username, password);
  s.lastActive = Date.now();
  loadSettings(dev, s);
  if (s.folder) {
    const folder = await loadFolder(s, s.folder.path);
    stillCurrent(req, s);
    s.folder = folder;
  }
  res.json({ ok: true, hasPassword: true, username: s.username, folder: folderSummary(s) });
}));

app.post('/api/confirm', requireSession, requirePassword, json, route(async (req, res) => {
  if (!req.s.matches(req.body?.password ?? '')) throw new HttpError(400, 'Mật khẩu nhập lại không khớp với mật khẩu đăng nhập.');
  req.s.confirmed = true;
  res.json({ ok: true, folder: folderSummary(req.s) });
}));

// Logs this device out (cancelling its job, if any). Other devices stay as they are.
app.post('/api/lock', (req, res) => {
  req.dev.session?.lock();
  req.dev.session = null;
  res.json({ ok: true });
});

// ---------- folder browsing ----------
app.get('/api/fs', requireSession, route(async (req, res) => {
  if (!req.query.path) return res.json({ path: '', parent: null, dirs: await rootDirs() });
  const dir = absoluteDir(req.query.path);
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const dirs = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('$') && !e.name.startsWith('.') && e.name !== 'System Volume Information')
    .map((e) => ({ name: e.name, path: path.join(dir, e.name) }))
    .sort((a, b) => a.name.localeCompare(b.name, 'vi', { numeric: true }));
  const parent = path.dirname(dir) === dir ? '' : path.dirname(dir);
  res.json({ path: dir, parent, dirs });
}));

app.post('/api/fs/mkdir', requireSession, json, route(async (req, res) => {
  const parent = absoluteDir(req.body?.parent);
  const name = String(req.body?.name || '').trim();
  if (!name || name.length > 120 || name === '.' || name === '..' || /[<>:"/\\|?*\x00-\x1f]/.test(name) || /[. ]$/.test(name)) {
    throw new HttpError(400, 'Tên thư mục không hợp lệ.');
  }
  const created = path.join(parent, name);
  await fs.mkdir(created);
  res.json({ ok: true, path: created });
}));

// ---------- open folder ----------
app.post('/api/folder', requireSession, json, route(async (req, res) => {
  const s = req.s;
  if (ownJobRunning(s)) throw busyJob();
  const dir = absoluteDir(req.body?.path);
  const stat = await fs.stat(dir);
  if (!stat.isDirectory()) throw new HttpError(400, 'Đường dẫn không phải thư mục.');
  const folder = await loadFolder(s, dir);
  stillCurrent(req, s);
  s.folder = folder;
  res.json(folderSummary(s));
}));

app.post('/api/folder/rescan', requireFolder, route(async (req, res) => {
  const s = req.s;
  if (ownJobRunning(s)) throw new HttpError(409, 'Đang có tác vụ chạy. Hãy chờ xong rồi quét lại.');
  const folder = await loadFolder(s, s.folder.path);
  stillCurrent(req, s);
  s.folder = folder;
  res.json(folderSummary(s));
}));

app.post('/api/folder/close', requireSession, (req, res) => {
  if (ownJobRunning(req.s)) return sendError(res, busyJob());
  req.s.folder = null;
  res.json({ ok: true });
});

app.get('/api/folder/plain', requireFolder, (req, res) => {
  const f = req.s.folder;
  res.json({ ...plainStats([...f.plain.values()]), already: f.already, target: f.target });
});

// Sets the vault folder name (for every library of this user) and renames the open library's vault right away.
// A name already used by another folder or file in this library is refused.
app.post('/api/vault', requireFolder, requirePassword, json, route(async (req, res) => {
  if (jobRunning()) throw new HttpError(409, 'Đang có tác vụ chạy. Hãy chờ xong rồi thử lại.');
  const s = req.s, folder = s.folder;
  const name = vaultNameArg(req.body?.name);
  if (!isVaultName(path.basename(folder.path))) {
    const own = folder.vaultExists && folder.target !== folder.path ? folder.target : null;
    const conflict = await findConflict(folder, name, own);
    if (conflict) throw new HttpError(409, `Không dùng được tên "${name}": ${conflict}. Hãy chọn tên khác.`);
  }
  const store = await s.store();
  await store.update((d) => { d.settings.vaultName = name; });
  const fresh = await loadFolder(s, folder.path);
  stillCurrent(req, s);
  s.folder = fresh;
  res.json({ folder: folderSummary(s), me: meView(store.data) });
}));

// Encrypts all plaintext media (or only `ids`, when given) into the vault subfolder as a background job.
app.post('/api/encrypt-all', requireFolder, requirePassword, json, route(async (req, res) => {
  if (jobRunning()) throw new HttpError(409, 'Đang có tác vụ mã hóa chạy.');
  const s = req.s, folder = s.folder;
  if (folderSummary(s).needsConfirm) throw new HttpError(409, 'Cần nhập lại mật khẩu trước khi mã hóa file đầu tiên.', { needsConfirm: true });
  const { items: fresh } = await scanPlain(folder);
  const wanted = Array.isArray(req.body?.ids) ? new Set(req.body.ids.map(String)) : null;
  const items = wanted ? fresh.filter((i) => wanted.has(i.id)) : fresh;
  if (!items.length) throw new HttpError(400, 'Không có ảnh/video nào cần mã hóa.');
  const j = {
    kind: 'encrypt', state: 'running', total: items.length, encrypted: 0, failed: 0, deleted: 0, current: '',
    bytesDone: 0, bytesTotal: items.reduce((n, i) => n + i.source.size, 0),
    deleteOriginals: req.body?.deleteOriginals === true, target: folder.target, errors: [], cancel: false,
  };
  job = s.job = j;
  runJob(s, folder, j, items).catch((e) => { j.state = 'error'; j.current = ''; j.errors.push({ name: '', error: e.message }); });
  res.json(jobView(j));
}));

// Decrypts encrypted files (`ids`, or all of them when omitted) back to ordinary files in their
// original subfolders, as a background job. With deleteEncrypted, each .pvf is removed only after
// the written file has been read back and matches.
app.post('/api/export', requireFolder, requirePassword, json, route(async (req, res) => {
  if (jobRunning()) throw new HttpError(409, 'Đang có tác vụ khác chạy.');
  const s = req.s, folder = s.folder;
  const all = [...folder.files.values()];
  const wanted = Array.isArray(req.body?.ids) ? new Set(req.body.ids.map(String)) : null;
  const entries = wanted ? all.filter((e) => wanted.has(e.id)) : all;
  if (!entries.length) throw new HttpError(400, 'Không có file mã hóa nào để xuất.');
  const j = {
    kind: 'export', state: 'running', total: entries.length, exported: 0, skipped: 0, encrypted: 0, failed: 0, deleted: 0,
    current: '', bytesDone: 0, bytesTotal: entries.reduce((n, e) => n + e.meta.size, 0),
    deleteEncrypted: req.body?.deleteEncrypted === true, deleteOriginals: false, target: folder.path, errors: [], cancel: false,
  };
  job = s.job = j;
  runExport(s, folder, j, entries).catch((e) => { j.state = 'error'; j.current = ''; j.errors.push({ name: '', error: e.message }); });
  res.json(jobView(j));
}));

// ---------- per-user library data: likes, views, playlists (encrypted per user) ----------
const meView = (d) => ({ likes: d.likes, views: d.views, playlists: d.playlists, settings: d.settings });
const mediaKeyArg = (raw) => {
  if (typeof raw !== 'string' || !raw || raw.length > USER_LIMITS.key) throw new HttpError(400, 'Mã file không hợp lệ.');
  return raw;
};
const playlistName = (raw) => {
  const n = String(raw ?? '').normalize('NFC').replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!n) throw new HttpError(400, 'Hãy nhập tên playlist.');
  if ([...n].length > USER_LIMITS.name) throw new HttpError(400, `Tên playlist tối đa ${USER_LIMITS.name} ký tự.`);
  return n;
};
const findPlaylist = (d, id) => {
  const p = d.playlists.find((x) => x.id === id);
  if (!p) throw new HttpError(404, 'Không tìm thấy playlist.');
  return p;
};
// Drops the oldest entries of a { key: number | { t } } map once it grows past `max`.
const trimMap = (map, max, time) => {
  const keys = Object.keys(map);
  if (keys.length <= max) return;
  keys.sort((a, b) => time(map[a]) - time(map[b])).slice(0, keys.length - max).forEach((k) => delete map[k]);
};
const meRoute = (fn) => route(async (req, res) => {
  const store = await req.s.store();
  res.json(meView(await store.update((d) => fn(d, req))));
});

app.get('/api/me', requireSession, route(async (req, res) => {
  res.json(meView((await req.s.store()).data));
}));
app.post('/api/me/like', requireSession, json, meRoute((d, req) => {
  const key = mediaKeyArg(req.body?.key);
  if (req.body?.liked) d.likes[key] = Date.now(); else delete d.likes[key];
  trimMap(d.likes, USER_LIMITS.likes, (t) => t);
}));
app.post('/api/me/view', requireSession, json, meRoute((d, req) => {
  const key = mediaKeyArg(req.body?.key);
  d.views[key] = { c: (d.views[key]?.c || 0) + 1, t: Date.now() };
  trimMap(d.views, USER_LIMITS.views, (v) => v.t);
}));
// Per-user settings: { idleMinutes?, theme? } (only the fields sent are changed).
app.post('/api/me/settings', requireSession, json, meRoute((d, req) => {
  const body = req.body || {};
  if (body.idleMinutes === undefined && body.theme === undefined) throw new HttpError(400, 'Không có thiết lập nào.');
  if (body.theme !== undefined && !THEMES.includes(body.theme)) throw new HttpError(400, 'Giao diện không hợp lệ.');
  if (body.idleMinutes !== undefined && !req.s.password) throw passwordRequired();
  let m;
  if (body.idleMinutes !== undefined) {
    m = Number(body.idleMinutes);
    if (!IDLE_CHOICES.includes(m)) throw new HttpError(400, 'Thời gian không hợp lệ.');
  }
  if (body.theme !== undefined) d.settings.theme = body.theme;
  if (m !== undefined) {
    d.settings.idleMinutes = m;
    req.s.idleMs = m * 60000;
    req.s.lastActive = Date.now();
  }
}));
app.post('/api/me/views/clear', requireSession, meRoute((d) => { d.views = {}; }));
app.post('/api/me/playlists', requireSession, json, meRoute((d, req) => {
  if (d.playlists.length >= USER_LIMITS.playlists) throw new HttpError(400, 'Đã đạt số playlist tối đa.');
  const items = req.body?.key ? [mediaKeyArg(req.body.key)] : [];
  d.playlists.push({ id: crypto.randomBytes(8).toString('hex'), name: playlistName(req.body?.name), createdAt: Date.now(), items });
}));
app.patch('/api/me/playlists/:id', requireSession, json, meRoute((d, req) => {
  findPlaylist(d, req.params.id).name = playlistName(req.body?.name);
}));
app.delete('/api/me/playlists/:id', requireSession, meRoute((d, req) => {
  findPlaylist(d, req.params.id);
  d.playlists = d.playlists.filter((p) => p.id !== req.params.id);
}));
app.post('/api/me/playlists/:id/items', requireSession, json, meRoute((d, req) => {
  const p = findPlaylist(d, req.params.id);
  const key = mediaKeyArg(req.body?.key);
  if (req.body?.add === false) p.items = p.items.filter((k) => k !== key);
  else if (!p.items.includes(key)) {
    if (p.items.length >= USER_LIMITS.items) throw new HttpError(400, 'Playlist đã đầy.');
    p.items.push(key);
  }
}));

app.get('/api/job', requireSession, (req, res) => res.json(jobView(req.s.job)));
app.post('/api/job/cancel', requireSession, (req, res) => {
  if (ownJobRunning(req.s)) req.s.job.cancel = true;
  res.json(jobView(req.s.job));
});

// ---------- files ----------
// Encrypted files that open with this password plus ordinary images/videos/audio, newest first.
app.get('/api/files', requireFolder, (req, res) => {
  const f = req.s.folder;
  const files = [...[...f.files.values()].map(publicEntry), ...[...f.plain.values()].map(plainEntry)]
    .sort((a, b) => b.date.localeCompare(a.date));
  res.json({ files, dirs: f.dirs, folder: folderSummary(req.s) });
});

app.post('/api/files', requireFolder, requirePassword, route(async (req, res) => {
  const s = req.s, folder = s.folder;
  if (folderSummary(s).needsConfirm) throw new HttpError(409, 'Cần nhập lại mật khẩu trước khi mã hóa file đầu tiên.', { needsConfirm: true });

  let name;
  try { name = decodeURIComponent(String(req.headers['x-file-name'] || 'file')); } catch { throw new HttpError(400, 'Tên file không hợp lệ.'); }
  name = name.replace(/[\x00-\x1f\\/]/g, '_').slice(0, 240) || 'file';
  const supplied = String(req.headers['content-type'] || '').toLowerCase().split(';')[0].trim();
  const mime = SAFE_MIME.has(supplied) ? supplied : (MEDIA_BY_EXT[path.extname(name).toLowerCase()] || 'application/octet-stream');

  const key = await s.key(s.writeKdf);
  await prepareVault(s, folder);
  const entry = await pvf.encryptToFolder(req, { dir: folder.target, kdf: s.writeKdf, key: s.keyFn(key), name, mime });
  entry.id = folder.prefix + entry.id;
  if (s.folder === folder) folder.files.set(entry.id, entry);
  res.json({ ok: true, file: publicEntry(entry) });
}));

app.delete('/api/files/:id', requireFolder, route(async (req, res) => {
  const folder = req.s.folder;
  if (folder.plain.has(req.params.id)) throw new HttpError(400, 'App chỉ xóa file đã mã hóa. File thường hãy xóa bằng File Explorer.');
  const entry = folder.files.get(req.params.id);
  if (!entry) throw new HttpError(404, 'Không tìm thấy file.');
  await fs.unlink(entry.path);
  folder.files.delete(entry.id);
  res.json({ ok: true });
}));

// Deletes several encrypted files at once. Plain files are never deleted by the app (same rule as above).
app.post('/api/files/delete', requireFolder, json, route(async (req, res) => {
  if (jobRunning()) throw new HttpError(409, 'Đang có tác vụ chạy. Hãy chờ xong rồi thử lại.');
  const folder = req.s.folder;
  const ids = Array.isArray(req.body?.ids) ? [...new Set(req.body.ids.map(String))] : [];
  if (!ids.length || ids.length > 10000) throw new HttpError(400, 'Hãy chọn file cần xóa.');
  const deleted = [], failed = [];
  let skipped = 0;
  for (const id of ids) {
    const entry = folder.files.get(id);
    if (!entry) { skipped++; continue; } // plain file or already gone
    try {
      await fs.unlink(entry.path);
    } catch (e) {
      if (e.code !== 'ENOENT') { failed.push({ id, name: entry.meta.name, error: e.code === 'EBUSY' || e.code === 'EPERM' ? 'đang được dùng' : e.message }); continue; }
    }
    folder.files.delete(id);
    deleted.push(id);
  }
  res.json({ deleted, failed, skipped });
}));

// New name for a file, without its extension (the extension never changes, so the type stays the same).
function fileBaseArg(raw) {
  const n = String(raw ?? '').normalize('NFC').trim();
  if (!n) throw new HttpError(400, 'Hãy nhập tên file.');
  if ([...n].length > 200) throw new HttpError(400, 'Tên file tối đa 200 ký tự.');
  if (/[<>:"/\\|?*\x00-\x1f]/.test(n)) throw new HttpError(400, 'Tên file không được chứa các ký tự < > : " / \\ | ? *');
  if (/[. ]$/.test(n) || n === '.' || n === '..' || WIN_RESERVED.test(n)) throw new HttpError(400, 'Tên file không hợp lệ.');
  return n;
}
// Moves likes/views/playlist entries from one media key to another (a renamed plain file gets a new key).
function moveKey(d, from, to) {
  let changed = false;
  if (from in d.likes) { d.likes[to] = d.likes[from]; delete d.likes[from]; changed = true; }
  if (from in d.views) { d.views[to] = d.views[from]; delete d.views[from]; changed = true; }
  for (const p of d.playlists) {
    if (!p.items.includes(from)) continue;
    p.items = [...new Set(p.items.map((k) => (k === from ? to : k)))];
    changed = true;
  }
  return changed;
}
const refersTo = (d, k) => k in d.likes || k in d.views || d.playlists.some((p) => p.items.includes(k));
async function moveKeyIn(store, from, to) {
  if (refersTo(store.data, from)) await store.update((d) => { moveKey(d, from, to); });
}
// This user's data and (logged in) the shared guest data, which only ever refers to plain files.
async function moveUserKeys(s, from, to) {
  if (from === to) return;
  await moveKeyIn(await s.store(), from, to).catch((e) => console.error(e));
  if (s.password) await moveKeyIn(await openGuestStore(), from, to).catch((e) => console.error(e));
}

// Changes fields of an encrypted file's metadata ({ name } or { album }); the content is not touched.
async function setMeta(s, entry, changes) {
  const key = s.keyFn(await s.key(entry.info.kdf, entry.info.version));
  const m = { ...entry.meta, ...changes };
  const album = diskAlbum(entry.base, m.album);
  const meta = {
    name: m.name, mime: m.mime, size: m.size, addedAt: m.addedAt,
    ...(album ? { album } : {}), ...(m.source ? { source: m.source } : {}),
  };
  try {
    entry.info = await pvf.rewriteMeta(entry.path, entry.info, key(), meta);
  } catch (e) {
    if (e.code === 'EBUSY' || e.code === 'EPERM') throw new HttpError(409, 'File đang được chương trình khác mở. Hãy đóng nó rồi thử lại.');
    throw e;
  }
  entry.meta = m;
}

// Renames a file; only the part before the extension changes.
// Encrypted: the name inside the encrypted metadata (the file on disk keeps its random name). Its key for
// likes/playlists comes from the original file, so it does not change.
// Plain: the file on disk, in its own folder, never overwriting another file. Its key changes, so this user's
// likes/views/playlists (and the shared guest data's) move to the new key.
app.post('/api/files/rename', requireFolder, json, route(async (req, res) => {
  if (jobRunning()) throw new HttpError(409, 'Đang có tác vụ chạy. Hãy chờ xong rồi thử lại.');
  const s = req.s, folder = s.folder;
  const id = String(req.body?.id ?? '');
  const entry = folder.files.get(id);
  const item = entry ? null : folder.plain.get(id);
  if (!entry && !item) throw new HttpError(404, 'Không tìm thấy file. Hãy quét lại thư mục.');
  const oldName = entry ? entry.meta.name : item.source.name;
  const name = fileBaseArg(req.body?.name) + path.extname(oldName);
  const me = async () => meView((await s.store()).data);
  if (name === oldName) return res.json({ file: entry ? publicEntry(entry) : plainEntry(item), me: await me() });

  if (entry) {
    await setMeta(s, entry, { name });
    return res.json({ file: publicEntry(entry), me: await me() });
  }

  const to = path.join(path.dirname(item.full), name);
  // A change of case only ("a.jpg" → "A.jpg") is the same file on Windows.
  if (name.toLowerCase() !== oldName.toLowerCase() && await pathExists(to)) {
    throw new HttpError(409, `Thư mục đã có file tên "${name}".`);
  }
  try {
    await fs.rename(item.full, to);
  } catch (e) {
    if (e.code === 'EBUSY' || e.code === 'EPERM') throw new HttpError(409, 'File đang được dùng (đang phát, hoặc chương trình khác đang mở). Hãy dừng/đóng nó rồi thử lại.');
    throw e;
  }
  const st = await fs.stat(to);
  const source = { name, size: st.size, mtimeMs: Math.floor(st.mtimeMs) };
  const renamed = { ...item, id: `p:${item.album ? `${item.album}/` : ''}${name}`, full: to, source };
  folder.plain.delete(item.id);
  folder.plain.set(renamed.id, renamed);
  await moveUserKeys(s, mediaKey(item.source), mediaKey(source));
  res.json({ file: plainEntry(renamed), me: await me() });
}));

// ---------- library folders (the sidebar tree): create, rename, delete ----------
// A folder is a subfolder of the library on disk, and/or the "album" stored in the metadata of encrypted files
// that came from it. Renaming changes both; deleting is only allowed when the folder holds nothing at all.
// Logged in only: a guest does not see the encrypted files, so could not keep their albums in step.
const underAlbum = (album, rel) => album === rel || (album || '').startsWith(rel + '/');
function folderNameArg(raw, folder) {
  const n = String(raw ?? '').normalize('NFC').trim();
  if (!n) throw new HttpError(400, 'Hãy nhập tên thư mục.');
  if ([...n].length > 120) throw new HttpError(400, 'Tên thư mục tối đa 120 ký tự.');
  if (/[<>:"/\\|?*\x00-\x1f]/.test(n)) throw new HttpError(400, 'Tên thư mục không được chứa các ký tự < > : " / \\ | ? *');
  if (/[. ]$/.test(n) || WIN_RESERVED.test(n) || isSkippedDir(n)) throw new HttpError(400, 'Tên thư mục không hợp lệ.');
  const vault = folder.target !== folder.path ? path.basename(folder.target).toLowerCase() : null;
  if (isVaultName(n) || n.toLowerCase() === vault) throw new HttpError(400, 'Tên này đang dùng cho thư mục kho. Hãy chọn tên khác.');
  return n;
}
// A folder of the library given by its path relative to the library ("Du lịch/2024"); '' (the root) only when allowed.
function albumArg(folder, raw, { root = false } = {}) {
  const rel = String(raw ?? '').normalize('NFC');
  if (!rel) {
    if (root) return { rel: '', full: folder.path };
    throw new HttpError(400, 'Không đổi/xóa được thư mục gốc của thư viện.');
  }
  const parts = rel.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) throw new HttpError(400, 'Đường dẫn thư mục không hợp lệ.');
  const known = folder.dirs.includes(rel) || [...folder.files.values()].some((e) => underAlbum(e.meta.album, rel));
  if (!known) throw new HttpError(404, 'Không tìm thấy thư mục. Hãy quét lại.');
  const full = path.join(folder.path, ...parts);
  const inside = path.relative(folder.path, full);
  if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) throw new HttpError(400, 'Đường dẫn thư mục không hợp lệ.');
  return { rel, full };
}
const folderBusy = (e) => (e.code === 'EBUSY' || e.code === 'EPERM' || e.code === 'EACCES'
  ? new HttpError(409, 'Thư mục đang được dùng (video trong đó đang phát, hoặc File Explorer/chương trình khác đang mở nó). Hãy dừng/đóng rồi thử lại.')
  : e);
const folderRoute = (fn) => route(async (req, res) => {
  if (jobRunning()) throw new HttpError(409, 'Đang có tác vụ chạy. Hãy chờ xong rồi thử lại.');
  const s = req.s, folder = s.folder;
  const result = await fn(s, folder, req.body || {});
  if (s.folder === folder) applyPlain(folder, await scanPlain(folder)); // plain files' ids contain their folder
  res.json(result);
});

app.post('/api/folders', requireFolder, requirePassword, json, folderRoute(async (s, folder, body) => {
  const parent = albumArg(folder, body.parent, { root: true });
  const name = folderNameArg(body.name, folder);
  const rel = parent.rel ? `${parent.rel}/${name}` : name;
  await fs.mkdir(parent.full, { recursive: true }); // the parent may exist only as an album of encrypted files
  try { await fs.mkdir(path.join(parent.full, name)); } catch (e) {
    if (e.code === 'EEXIST') throw new HttpError(409, `Đã có thư mục hoặc file tên "${name}" ở đây.`);
    throw e;
  }
  return { path: rel };
}));

app.post('/api/folders/rename', requireFolder, requirePassword, json, folderRoute(async (s, folder, body) => {
  const { rel, full } = albumArg(folder, body.path);
  const name = folderNameArg(body.name, folder);
  const parentRel = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
  const newRel = parentRel ? `${parentRel}/${name}` : name;
  if (newRel === rel) return { path: rel, failed: [] };
  const to = path.join(path.dirname(full), name);
  // A change of case only ("anh" → "Anh") is the same folder on Windows.
  if (newRel.toLowerCase() !== rel.toLowerCase() && await pathExists(to)) {
    throw new HttpError(409, `Đã có thư mục hoặc file tên "${name}" ở đây.`);
  }
  if (await pathExists(full)) {
    try { await fs.rename(full, to); } catch (e) { throw folderBusy(e); }
    // Vault folders inside it moved along.
    const moved = (p) => (p.toLowerCase().startsWith(full.toLowerCase() + path.sep) ? to + p.slice(full.length) : p);
    folder.hiddenDirs = (folder.hiddenDirs || []).map(moved);
    for (const entry of folder.files.values()) {
      entry.path = moved(entry.path);
      if (entry.base && underAlbum(entry.base, rel)) entry.base = newRel + entry.base.slice(rel.length);
    }
  }
  // Encrypted files from this folder (and its subfolders) follow it.
  const failed = [];
  for (const entry of folder.files.values()) {
    if (!underAlbum(entry.meta.album, rel)) continue;
    try { await setMeta(s, entry, { album: newRel + entry.meta.album.slice(rel.length) }); } catch (e) {
      failed.push({ name: entry.meta.name, error: e.message });
    }
  }
  return { path: newRel, failed };
}));

app.post('/api/folders/delete', requireFolder, requirePassword, json, folderRoute(async (s, folder, body) => {
  const { rel, full } = albumArg(folder, body.path);
  const media = [...folder.plain.values()].filter((i) => underAlbum(i.album, rel)).length
    + [...folder.files.values()].filter((e) => underAlbum(e.meta.album, rel)).length;
  if (media) throw new HttpError(409, `Thư mục còn ${media} ảnh/video/âm thanh. Chỉ xóa được thư mục rỗng.`);
  if (folder.target.toLowerCase().startsWith(full.toLowerCase() + path.sep)) throw new HttpError(400, 'Thư mục này chứa thư mục kho.');
  // Any other file (documents, hidden files…) also keeps the folder: nothing is ever deleted except empty folders.
  const empties = [];
  const walk = async (dir) => {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (!e.isDirectory()) throw new HttpError(409, `Thư mục còn file "${path.relative(full, p)}". Chỉ xóa được thư mục rỗng.`);
      await walk(p);
    }
    empties.push(dir); // children first
  };
  try { await walk(full); } catch (e) { if (e.code !== 'ENOENT') throw e; return { ok: true }; }
  for (const d of empties) {
    try { await fs.rmdir(d); } catch (e) { throw folderBusy(e); } // rmdir refuses a folder that is not empty
  }
  return { ok: true };
}));

// ---------- move files to another folder of the library ----------
// Plain files are moved on disk; encrypted files get the new folder as their album (the .pmhf stays in the vault).
// Name clashes in the destination (any file there, or an encrypted file already in that album; case-insensitive)
// are checked for every file before anything moves. Unless told how to solve them, nothing moves and the clashes
// come back (409 { conflicts }); the client then sends either onConflict: 'suffix' (" (1)", " (2)"… added) or
// new names: { [id]: name without extension }.
const withSuffix = (name, taken) => {
  const ext = path.extname(name), base = name.slice(0, name.length - ext.length);
  for (let i = 1; ; i++) { const n = `${base} (${i})${ext}`; if (!taken.has(n.toLowerCase())) return n; }
};
app.post('/api/files/move', requireFolder, requirePassword, json, folderRoute(async (s, folder, body) => {
  const dest = albumArg(folder, body.dest, { root: true });
  const ids = Array.isArray(body.ids) ? [...new Set(body.ids.map(String))] : [];
  if (!ids.length || ids.length > 10000) throw new HttpError(400, 'Hãy chọn file cần di chuyển.');
  const names = body.names && typeof body.names === 'object' ? body.names : {};
  const suffix = body.onConflict === 'suffix';

  // Names already used in the destination.
  const taken = new Set();
  try { for (const n of await fs.readdir(dest.full)) taken.add(n.toLowerCase()); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  for (const e of folder.files.values()) if ((e.meta.album || '') === dest.rel) taken.add(e.meta.name.toLowerCase());

  const plan = [], conflicts = [];
  let skipped = 0;
  for (const id of ids) {
    const entry = folder.files.get(id), item = entry ? null : folder.plain.get(id);
    if (!entry && !item) throw new HttpError(404, 'Có file không còn trong thư viện. Hãy quét lại.');
    const album = (entry ? entry.meta.album : item.album) || '';
    const oldName = entry ? entry.meta.name : item.source.name;
    if (album === dest.rel) { skipped++; continue; } // already there
    let name = oldName;
    if (Object.hasOwn(names, id)) name = fileBaseArg(names[id]) + path.extname(oldName);
    if (taken.has(name.toLowerCase())) {
      if (!suffix) { conflicts.push({ id, name, suggestion: withSuffix(name, taken) }); continue; }
      name = withSuffix(name, taken);
    }
    taken.add(name.toLowerCase()); // two moved files may not take the same name either
    plan.push({ entry, item, name });
  }
  if (conflicts.length) {
    throw new HttpError(409, `${conflicts.length} file trùng tên với file đã có trong thư mục đích.`, { conflicts });
  }

  const moved = {}, failed = [];
  for (const { entry, item, name } of plan) {
    try {
      if (entry) {
        await setMeta(s, entry, { album: dest.rel, name });
        moved[entry.id] = entry.id;
        continue;
      }
      await fs.mkdir(dest.full, { recursive: true });
      const to = path.join(dest.full, name);
      if (await pathExists(to)) throw new Error(`Thư mục đích đã có "${name}".`); // appeared meanwhile
      try { await fs.rename(item.full, to); } catch (e) {
        if (e.code === 'EBUSY' || e.code === 'EPERM' || e.code === 'EACCES') throw new Error('File đang được dùng (đang phát, hoặc chương trình khác đang mở).');
        throw e;
      }
      moved[item.id] = `p:${dest.rel ? `${dest.rel}/` : ''}${name}`;
      if (name !== item.source.name) {
        const st = await fs.stat(to);
        await moveUserKeys(s, mediaKey(item.source), mediaKey({ name, size: st.size, mtimeMs: Math.floor(st.mtimeMs) }));
      }
    } catch (e) {
      failed.push({ name: entry ? entry.meta.name : item.source.name, error: FS_ERRORS[e.code] || e.message });
    }
  }
  return { moved, failed, skipped, me: meView((await s.store()).data) };
}));

app.get('/api/media/:id', requireFolder, route(async (req, res) => {
  const s = req.s;
  const entry = s.folder.files.get(req.params.id);
  const plainItem = entry ? null : s.folder.plain.get(req.params.id);
  if (!entry && !plainItem) throw new HttpError(404, 'Không tìm thấy file.');
  const key = entry ? await s.key(entry.info.kdf, entry.info.version) : null;
  const total = entry ? entry.meta.size : (await fs.stat(plainItem.full)).size;
  const mime = entry ? entry.meta.mime : plainItem.mime;
  const name = entry ? entry.meta.name : plainItem.source.name;
  res.setHeader('Content-Type', SAFE_MIME.has(mime) ? mime : 'application/octet-stream');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(name)}`);
  if (total === 0) return res.status(200).set('Content-Length', '0').end();

  let start = 0, end = total - 1;
  if (req.headers.range) {
    const range = parseRange(req.headers.range, total);
    if (!range) return res.status(416).set('Content-Range', `bytes */${total}`).end();
    ({ start, end } = range);
    res.status(206).set('Content-Range', `bytes ${start}-${end}/${total}`);
  } else {
    res.status(200);
  }
  res.setHeader('Content-Length', String(end - start + 1));
  if (req.method === 'HEAD') return res.end();

  try {
    const source = entry
      ? Readable.from(pvf.streamRange(entry.path, entry.info, total, s.keyFn(key), start, end))
      : createReadStream(plainItem.full, { start, end });
    await pipeline(source, res);
  } catch (e) {
    // The browser cancels range requests constantly while seeking; that is not an error.
    if (e.code === 'ERR_STREAM_PREMATURE_CLOSE') return;
    throw e;
  }
}));

// The preview JPEG embedded in a JPEG's EXIF data (reads only the head of the file). 404 when there is none.
// X-Orientation carries the photo's EXIF orientation, which the embedded preview shares but does not apply.
app.get('/api/thumb/:id', requireFolder, route(async (req, res) => {
  const s = req.s;
  const entry = s.folder.files.get(req.params.id);
  const plainItem = entry ? null : s.folder.plain.get(req.params.id);
  if (!entry && !plainItem) throw new HttpError(404, 'Không tìm thấy file.');
  const mime = entry ? entry.meta.mime : plainItem.mime;
  if (mime !== 'image/jpeg') return res.status(404).end();
  let head;
  if (entry) {
    const key = await s.key(entry.info.kdf, entry.info.version);
    const parts = [];
    const end = Math.min(entry.meta.size, exif.HEAD_BYTES) - 1;
    if (end >= 0) for await (const b of pvf.streamRange(entry.path, entry.info, entry.meta.size, s.keyFn(key), 0, end)) parts.push(b);
    head = Buffer.concat(parts);
  } else {
    const handle = await fs.open(plainItem.full, 'r');
    try {
      const b = Buffer.alloc(exif.HEAD_BYTES);
      const { bytesRead } = await handle.read(b, 0, b.length, 0);
      head = b.subarray(0, bytesRead);
    } finally { await handle.close(); }
  }
  const t = exif.exifThumbnail(head);
  if (!t) return res.status(404).end();
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('X-Orientation', String(t.orientation));
  res.end(t.data);
}));

// Descriptive metadata of a file (EXIF, container, tags), read from the few parts of the file that hold it.
// For an encrypted file the 4 MiB chunks are decrypted on demand and the last few are kept for nearby reads.
app.get('/api/info/:id', requireFolder, route(async (req, res) => {
  const s = req.s;
  const entry = s.folder.files.get(req.params.id);
  const plainItem = entry ? null : s.folder.plain.get(req.params.id);
  if (!entry && !plainItem) throw new HttpError(404, 'Không tìm thấy file.');
  let reader, close = async () => {};
  if (entry) {
    const key = await s.key(entry.info.kdf, entry.info.version);
    const size = entry.meta.size, cs = entry.info.chunkSize;
    const chunks = new Map();
    const chunk = async (i) => {
      if (chunks.has(i)) return chunks.get(i);
      const parts = [];
      for await (const b of pvf.streamRange(entry.path, entry.info, size, s.keyFn(key), i * cs, Math.min(size, (i + 1) * cs) - 1)) parts.push(b);
      const data = Buffer.concat(parts);
      if (chunks.size >= 4) chunks.delete(chunks.keys().next().value);
      chunks.set(i, data);
      return data;
    };
    reader = {
      size,
      async read(pos, len) {
        const end = Math.min(size, pos + len);
        if (pos < 0 || pos >= end) return Buffer.alloc(0);
        const out = [];
        for (let i = Math.floor(pos / cs); i * cs < end; i++) {
          const c = await chunk(i);
          out.push(c.subarray(Math.max(0, pos - i * cs), Math.min(c.length, end - i * cs)));
        }
        return out.length === 1 ? out[0] : Buffer.concat(out);
      },
    };
  } else {
    const handle = await fs.open(plainItem.full, 'r');
    const { size } = await handle.stat();
    close = () => handle.close();
    reader = {
      size,
      async read(pos, len) {
        const n = Math.max(0, Math.min(len, size - pos));
        if (pos < 0 || !n) return Buffer.alloc(0);
        const b = Buffer.alloc(n);
        const { bytesRead } = await handle.read(b, 0, n, pos);
        return b.subarray(0, bytesRead);
      },
    };
  }
  try {
    res.json(await readMediaInfo(reader, entry ? entry.meta.mime : plainItem.mime));
  } finally { await close(); }
}));

app.use('/api', (req, res) => res.status(404).json({ error: 'Không tìm thấy API.' }));

// Serve the production UI. In development Vite serves the UI on port 5173.
app.use(express.static(path.join(root, 'dist'), { index: 'index.html' }));
app.get('*', (req, res) => {
  const index = path.join(root, 'dist', 'index.html');
  fs.access(index).then(() => res.sendFile(index)).catch(() => res.status(404).send('Frontend chưa được build. Chạy npm run dev hoặc npm run build.'));
});

const server = app.listen(PORT, HOST, () => {
  console.log(`PrivateVault server listening at http://${HOST}:${PORT}${DEV ? ' (dev)' : ''}`);
  if (process.send) process.send({ type: 'ready', port: PORT });
});
module.exports = { remoteReady };
server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `Cổng ${PORT} đang được dùng. PrivateVault có thể đang chạy rồi.` : e);
  process.exit(1);
});
// Applies the user's saved idle timeout once their encrypted data is open (in the background).
function loadSettings(dev, s) {
  s.store().then((store) => {
    const m = store.data.settings.idleMinutes;
    if (dev.session === s && Number.isInteger(m)) s.idleMs = m * 60000;
  }).catch(() => {});
}

// Locks the device's session like "Đăng xuất" and keeps the same folder open view-only.
function autoLock(dev, reason) {
  const s = dev.session;
  const dir = s.folder?.path;
  s.lock();
  const guest = new Session('', null);
  guest.autoLocked = reason;
  dev.session = guest;
  if (dir) scanFolder(guest, dir).then((f) => { if (dev.session === guest && !guest.folder) guest.folder = f; }).catch(() => {});
}
function checkAutoLock(dev) {
  const s = dev.session;
  if (!s?.password || ownJobRunning(s)) return; // never interrupt a running encrypt/export job
  const now = Date.now();
  if (s.idleMs && now - s.lastActive > s.idleMs) autoLock(dev, 'idle');
  else if (s.lastSeen && now - s.lastSeen > PAGE_TIMEOUT_MS) autoLock(dev, 'closed');
}
setInterval(() => {
  const now = Date.now();
  for (const dev of [...devices.values()]) {
    checkAutoLock(dev);
    // A device unused for long is forgotten (its folder scan is freed); coming back simply starts a new one.
    if (now - dev.lastRequest > DEVICE_TTL_MS && !(dev.session && ownJobRunning(dev.session))) dropDevice(dev);
  }
}, WATCHDOG_MS).unref();

const shutdown = () => {
  for (const dev of [...devices.values()]) dropDevice(dev);
  server.close(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
