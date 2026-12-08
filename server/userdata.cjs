// Per-user library data (likes, views, playlists), stored encrypted in one file per user.
//
// Key:      scrypt(secret(username, password), salt = SHA-256("PVU-SALT-v1" || username)[0..16])
// File:     <DATA_DIR>/<HMAC(key, "PVU-FILE-v1") first 32 hex>.pvu
//           so neither the username nor the number of files per user can be read from the folder,
//           and a wrong password simply finds no file (no oracle about which users exist).
// Content:  "PVU1" || nonce(12) || AES-256-GCM(JSON) || tag(16), AAD = "PVU-DATA-v1"
// Writes go to a temp file, are fsynced, then renamed over the old file.
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const MAGIC = Buffer.from('PVU1');
const AAD = Buffer.from('PVU-DATA-v1');
const KDF = Object.freeze({ N: 1 << 17, r: 8, p: 1 });
const LIMITS = Object.freeze({ key: 600, name: 100, playlists: 300, items: 10000, views: 100000, likes: 100000 });

// Open user data by file, shared by every session of that user: file → { ready: Promise<UserData>, refs }.
const shared = new Map();

const empty = () => ({ v: 1, likes: {}, views: {}, playlists: [], settings: {} });

function hmac(key, label) {
  return crypto.createHmac('sha256', key).update(label).digest();
}

function deriveKey(secret, username) {
  const salt = crypto.createHash('sha256').update('PVU-SALT-v1').update(username, 'utf8').digest().subarray(0, 16);
  return new Promise((resolve, reject) => crypto.scrypt(secret, salt, 32, { ...KDF, maxmem: 256 * 1024 * 1024 },
    (err, k) => (err ? reject(err) : resolve(k))));
}

// Keeps only well-formed values, so a hand-edited or partially valid file cannot break the app.
function sanitize(raw) {
  const d = empty();
  if (!raw || typeof raw !== 'object') return d;
  const okKey = (k) => typeof k === 'string' && k.length > 0 && k.length <= LIMITS.key;
  for (const [k, t] of Object.entries(raw.likes || {})) if (okKey(k) && Number.isFinite(t)) d.likes[k] = t;
  for (const [k, v] of Object.entries(raw.views || {})) {
    if (okKey(k) && v && Number.isSafeInteger(v.c) && v.c > 0 && Number.isFinite(v.t)) d.views[k] = { c: v.c, t: v.t };
  }
  const idle = raw.settings?.idleMinutes;
  if (Number.isInteger(idle) && idle >= 0 && idle <= 24 * 60) d.settings.idleMinutes = idle;
  if (raw.settings?.theme === 'light' || raw.settings?.theme === 'dark') d.settings.theme = raw.settings.theme;
  // Name of the vault subfolder in every library (validated when set).
  const vn = raw.settings?.vaultName;
  if (typeof vn === 'string' && vn.length > 0 && vn.length <= 64) d.settings.vaultName = vn;
  for (const p of Array.isArray(raw.playlists) ? raw.playlists : []) {
    if (!p || typeof p.id !== 'string' || typeof p.name !== 'string') continue;
    d.playlists.push({
      id: p.id.slice(0, 40), name: p.name.slice(0, LIMITS.name), createdAt: Number(p.createdAt) || Date.now(),
      items: [...new Set((Array.isArray(p.items) ? p.items : []).filter(okKey))].slice(0, LIMITS.items),
    });
  }
  return d;
}

class UserData {
  constructor(dir, key) {
    this.dir = dir;
    this.encKey = hmac(key, 'PVU-ENC-v1');
    this.file = path.join(dir, hmac(key, 'PVU-FILE-v1').toString('hex').slice(0, 32) + '.pvu');
    key.fill(0);
    this.data = empty();
    this.chain = Promise.resolve();
    this.closed = false;
  }

  // Opens this user's data, or shares the copy another session already has open (the same user logged in on
  // this PC and on a phone): both then read and write one copy, so neither overwrites the other's changes.
  // Returns a handle; each one must be closed once, and the data is closed with the last handle.
  static async open(dir, secret, username) {
    const key = await deriveKey(secret, username);
    const file = path.join(dir, hmac(key, 'PVU-FILE-v1').toString('hex').slice(0, 32) + '.pvu');
    let entry = shared.get(file);
    if (entry) {
      key.fill(0);
    } else {
      const store = new UserData(dir, key);
      entry = { refs: 0, ready: store.load().then(() => store) };
      shared.set(file, entry);
      entry.ready.catch(() => { if (shared.get(file) === entry) shared.delete(file); });
    }
    const store = await entry.ready;
    entry.refs++;
    let open = true;
    return {
      get data() { return store.data; },
      update: (fn) => (open ? store.update(fn) : Promise.reject(new Error('closed'))),
      close() {
        if (!open) return;
        open = false;
        if (--entry.refs > 0) return;
        if (shared.get(file) === entry) shared.delete(file);
        store.close();
      },
    };
  }

  async load() {
    let buf;
    try { buf = await fsp.readFile(this.file); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
    try {
      if (!buf.subarray(0, 4).equals(MAGIC) || buf.length < 4 + 12 + 16) throw new Error('bad header');
      const d = crypto.createDecipheriv('aes-256-gcm', this.encKey, buf.subarray(4, 16));
      d.setAAD(AAD);
      d.setAuthTag(buf.subarray(buf.length - 16));
      const plain = Buffer.concat([d.update(buf.subarray(16, buf.length - 16)), d.final()]);
      this.data = sanitize(JSON.parse(plain.toString('utf8')));
    } catch {
      // The name is derived from this user's key, so a failure here means the file is damaged.
      // Keep it aside instead of overwriting it, and start empty.
      await fsp.rename(this.file, `${this.file}.damaged-${Date.now()}`).catch(() => {});
      this.data = empty();
    }
  }

  // Applies `fn` to the data and persists the result; calls are serialized.
  update(fn) {
    const run = this.chain.then(async () => {
      if (this.closed) throw new Error('closed');
      fn(this.data);
      await this.save();
      return this.data;
    });
    this.chain = run.catch(() => {});
    return run;
  }

  async save() {
    await fsp.mkdir(this.dir, { recursive: true });
    const nonce = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', this.encKey, nonce);
    c.setAAD(AAD);
    const body = Buffer.concat([c.update(Buffer.from(JSON.stringify(this.data), 'utf8')), c.final()]);
    const out = Buffer.concat([MAGIC, nonce, body, c.getAuthTag()]);
    const tmp = `${this.file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const h = await fsp.open(tmp, 'wx');
    try { await h.write(out); await h.sync(); } finally { await h.close(); }
    await fsp.rename(tmp, this.file);
  }

  close() {
    this.closed = true;
    this.encKey.fill(0);
    this.data = empty();
  }
}

// Library data for people who are not logged in: same shape, stored as plain JSON (not encrypted),
// shared by every view-only session on this computer. It only ever references unencrypted media.
class GuestData {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'guest.json');
    this.data = empty();
    this.chain = Promise.resolve();
  }

  static async open(dir) {
    const store = new GuestData(dir);
    try {
      store.data = sanitize(JSON.parse(await fsp.readFile(store.file, 'utf8')));
    } catch (e) {
      if (e.code !== 'ENOENT') await fsp.rename(store.file, `${store.file}.damaged-${Date.now()}`).catch(() => {});
    }
    return store;
  }

  update(fn) {
    const run = this.chain.then(async () => {
      fn(this.data);
      await fsp.mkdir(this.dir, { recursive: true });
      const tmp = `${this.file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      const h = await fsp.open(tmp, 'wx');
      try { await h.write(JSON.stringify(this.data)); await h.sync(); } finally { await h.close(); }
      await fsp.rename(tmp, this.file);
      return this.data;
    });
    this.chain = run.catch(() => {});
    return run;
  }
}

module.exports = { UserData, GuestData, LIMITS };
