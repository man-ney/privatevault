// PrivateVault encrypted file format (.pvf), one media file per encrypted file.
//
// Layout:
//   header (80 bytes, plaintext, authenticated as metadata AAD)
//   chunk records: nonce(12) || ciphertext || tag(16), CHUNK_SIZE plaintext bytes each (last may be shorter)
//   metadata record: nonce(12) || ciphertext(JSON) || tag(16)
//
// Header:
//   0  magic "PVFILE01"   8
//   8  version u32        4   (1: key from password only; 2: key from username + password)
//   12 scrypt N u32       4
//   16 scrypt r u32       4
//   20 scrypt p u32       4
//   24 salt               16
//   40 file id            16
//   56 chunk size u32     4
//   60 meta length u32    4
//   64 meta offset u64    8
//   72 reserved           8   (bytes 72-75: count of metadata rewrites, see rewriteMeta; ignored when reading)
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const MAGIC = Buffer.from('PVFILE01', 'ascii');
// Files are written as version 2. Version 1 files (key derived from the password alone) can still be read.
const VERSION = 2;
const READABLE_VERSIONS = new Set([1, 2]);
const HEADER_SIZE = 80;
const OVERHEAD = 12 + 16;
const CHUNK_SIZE = 4 * 1024 * 1024;
const MAX_META = 64 * 1024;
// New files are named <fileId>.pmhf; ".pvf" files from earlier versions are still read (and renamed on open).
const EXT = '.pmhf';
const EXTS = Object.freeze([EXT, '.pvf']);
const DEFAULT_KDF = Object.freeze({ N: 1 << 17, r: 8, p: 1 });
const SCRYPT_MAXMEM = 256 * 1024 * 1024;

const META_PREFIX = Buffer.from('PVF-META-v1');
const CHUNK_PREFIX = Buffer.from('PVF-CHUNK-v1');

function buildHeader({ kdf, fileId, chunkSize, metaLength, metaOffset }) {
  const h = Buffer.alloc(HEADER_SIZE);
  MAGIC.copy(h, 0);
  h.writeUInt32LE(VERSION, 8);
  h.writeUInt32LE(kdf.N, 12);
  h.writeUInt32LE(kdf.r, 16);
  h.writeUInt32LE(kdf.p, 20);
  kdf.salt.copy(h, 24);
  fileId.copy(h, 40);
  h.writeUInt32LE(chunkSize, 56);
  h.writeUInt32LE(metaLength, 60);
  h.writeBigUInt64LE(BigInt(metaOffset), 64);
  return h;
}

function parseHeader(h, fileSize) {
  if (h.length !== HEADER_SIZE || !h.subarray(0, 8).equals(MAGIC)) throw new Error('Không phải file PrivateVault.');
  const version = h.readUInt32LE(8);
  if (!READABLE_VERSIONS.has(version)) throw new Error(`Phiên bản file không được hỗ trợ: ${version}`);
  const N = h.readUInt32LE(12), r = h.readUInt32LE(16), p = h.readUInt32LE(20);
  const validKdf = N >= (1 << 14) && N <= (1 << 20) && (N & (N - 1)) === 0
    && r >= 1 && r <= 32 && p >= 1 && p <= 4 && 128 * N * r <= SCRYPT_MAXMEM * 0.75;
  if (!validKdf) throw new Error('Tham số KDF không hợp lệ.');
  const chunkSize = h.readUInt32LE(56);
  const metaLength = h.readUInt32LE(60);
  const metaOffset = Number(h.readBigUInt64LE(64));
  if (chunkSize < 64 * 1024 || chunkSize > 16 * 1024 * 1024) throw new Error('Kích thước chunk không hợp lệ.');
  if (metaLength <= OVERHEAD || metaLength > MAX_META + OVERHEAD) throw new Error('Metadata không hợp lệ.');
  if (!Number.isSafeInteger(metaOffset) || metaOffset < HEADER_SIZE || metaOffset + metaLength !== fileSize) throw new Error('File bị cắt cụt hoặc hỏng.');
  return {
    version,
    kdf: { N, r, p, salt: Buffer.from(h.subarray(24, 40)) },
    fileId: Buffer.from(h.subarray(40, 56)),
    chunkSize, metaLength, metaOffset,
    header: Buffer.from(h),
  };
}

function deriveKey(password, kdf) {
  return new Promise((resolve, reject) => crypto.scrypt(password, kdf.salt, 32,
    { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: SCRYPT_MAXMEM },
    (err, key) => (err ? reject(err) : resolve(key))));
}

function encryptGcm(key, plaintext, aad) {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]);
}

function decryptGcm(key, record, aad) {
  if (record.length < OVERHEAD) throw new Error('Bản ghi mã hóa không hợp lệ.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, record.subarray(0, 12));
  decipher.setAAD(aad);
  decipher.setAuthTag(record.subarray(record.length - 16));
  return Buffer.concat([decipher.update(record.subarray(12, record.length - 16)), decipher.final()]);
}

const metaAAD = (header) => Buffer.concat([META_PREFIX, header]);
function chunkAAD(fileId, index) {
  const i = Buffer.alloc(4);
  i.writeUInt32LE(index);
  return Buffer.concat([CHUNK_PREFIX, fileId, i]);
}

// Where the metadata record must start for a file of `size` plaintext bytes.
const payloadEnd = (size, chunkSize) => HEADER_SIZE + size + Math.ceil(size / chunkSize) * OVERHEAD;

// Reads and validates the plaintext header and loads the (still encrypted) metadata record.
async function readInfo(filePath) {
  const handle = await fsp.open(filePath, 'r');
  try {
    const { size } = await handle.stat();
    const h = Buffer.alloc(HEADER_SIZE);
    const { bytesRead } = await handle.read(h, 0, HEADER_SIZE, 0);
    if (bytesRead !== HEADER_SIZE) throw new Error('File quá ngắn.');
    const info = parseHeader(h, size);
    const metaRecord = Buffer.alloc(info.metaLength);
    const r = await handle.read(metaRecord, 0, metaRecord.length, info.metaOffset);
    if (r.bytesRead !== metaRecord.length) throw new Error('Không đọc được metadata.');
    return { ...info, metaRecord };
  } finally {
    await handle.close();
  }
}

// Returns null when the key does not authenticate the metadata (wrong password or tampered file).
// Throws when the metadata decrypts but is inconsistent with the file layout.
function openMeta(key, info) {
  let plain;
  try { plain = decryptGcm(key, info.metaRecord, metaAAD(info.header)); } catch { return null; }
  const meta = JSON.parse(plain.toString('utf8'));
  if (!meta || typeof meta.name !== 'string' || typeof meta.mime !== 'string' || !Number.isSafeInteger(meta.size) || meta.size < 0) {
    throw new Error('Metadata không hợp lệ.');
  }
  if (payloadEnd(meta.size, info.chunkSize) !== info.metaOffset) throw new Error('Kích thước dữ liệu không khớp metadata.');
  const src = meta.source;
  const source = src && typeof src.name === 'string' && Number.isSafeInteger(src.size) && Number.isFinite(src.mtimeMs)
    ? { name: src.name, size: src.size, mtimeMs: src.mtimeMs } : null;
  return {
    name: meta.name, mime: meta.mime, size: meta.size, addedAt: String(meta.addedAt || ''),
    album: typeof meta.album === 'string' ? meta.album : '', source,
  };
}

// Encrypts `readable` (any async iterable of Buffers) into a new .pvf file inside `dir`.
// `key` is a function returning the key Buffer; it throws once the session is locked, so a
// lock in the middle of an import aborts it instead of encrypting with a wiped key.
// `extra` is stored in the encrypted metadata: { album?: string, source?: { name, size, mtimeMs } }.
async function encryptToFolder(readable, { dir, kdf, key, name, mime, extra = {} }) {
  const fileId = crypto.randomBytes(16);
  const fileName = fileId.toString('hex') + EXT;
  const finalPath = path.join(dir, fileName);
  const tmpPath = finalPath + '.part';
  const handle = await fsp.open(tmpPath, 'wx');
  let closed = false;
  let position = HEADER_SIZE, index = 0, total = 0;
  let parts = [], buffered = 0;

  const take = (n) => {
    const out = Buffer.allocUnsafe(n);
    let off = 0;
    while (off < n) {
      const part = parts[0], need = n - off;
      if (part.length <= need) { part.copy(out, off); off += part.length; parts.shift(); }
      else { part.copy(out, off, 0, need); parts[0] = part.subarray(need); off += need; }
    }
    buffered -= n;
    return out;
  };
  const writeChunk = async (plain) => {
    const record = encryptGcm(key(), plain, chunkAAD(fileId, index));
    await handle.write(record, 0, record.length, position);
    position += record.length; total += plain.length; index++;
  };

  try {
    for await (const data of readable) {
      parts.push(data); buffered += data.length;
      while (buffered >= CHUNK_SIZE) await writeChunk(take(CHUNK_SIZE));
    }
    if (buffered) await writeChunk(take(buffered));

    const meta = { name, mime, size: total, addedAt: new Date().toISOString(), ...extra };
    const plain = Buffer.from(JSON.stringify(meta), 'utf8');
    if (plain.length > MAX_META) throw new Error('Metadata quá lớn.');
    const metaLength = plain.length + OVERHEAD;
    const header = buildHeader({ kdf, fileId, chunkSize: CHUNK_SIZE, metaLength, metaOffset: position });
    const record = encryptGcm(key(), plain, metaAAD(header));
    await handle.write(record, 0, record.length, position);
    await handle.write(header, 0, header.length, 0);
    await handle.sync();
    await handle.close(); closed = true;
    await fsp.rename(tmpPath, finalPath);
    return {
      id: fileName,
      path: finalPath,
      info: { version: VERSION, kdf, fileId, chunkSize: CHUNK_SIZE, metaLength, metaOffset: position, header },
      meta: { name, mime, size: total, addedAt: meta.addedAt, album: extra.album || '', source: extra.source || null },
    };
  } catch (e) {
    if (!closed) await handle.close().catch(() => {});
    await fsp.unlink(tmpPath).catch(() => {});
    throw e;
  }
}

// Yields decrypted plaintext for bytes [start, end] (inclusive), decrypting only the chunks that overlap.
async function* streamRange(filePath, info, size, key, start, end) {
  const cs = info.chunkSize;
  const handle = await fsp.open(filePath, 'r');
  try {
    for (let i = Math.floor(start / cs), last = Math.floor(end / cs); i <= last; i++) {
      const chunkStart = i * cs;
      const plainSize = Math.min(cs, size - chunkStart);
      const record = Buffer.allocUnsafe(plainSize + OVERHEAD);
      const { bytesRead } = await handle.read(record, 0, record.length, HEADER_SIZE + i * (cs + OVERHEAD));
      if (bytesRead !== record.length) throw new Error('Chunk bị thiếu hoặc file đã hỏng.');
      const plain = decryptGcm(key(), record, chunkAAD(info.fileId, i));
      yield plain.subarray(Math.max(0, start - chunkStart), Math.min(plain.length, end - chunkStart + 1));
    }
  } finally {
    await handle.close();
  }
}

// ---------- replacing the metadata of an existing file (rename) ----------
// The media chunks never change; only the metadata record at the end and the meta length in the header do.
// Before touching the file, the old header + old record are saved (with a checksum) to "<file>.pvmeta" and synced.
// The new record is synced before the header that authenticates it is written, so after a crash either:
//   - the header on disk is still the old one: the old record is put back from the journal, or
//   - the header is the new one: the new record is already complete, and the journal is just removed.
const JOURNAL_EXT = '.pvmeta';
const journalSum = (data) => crypto.createHash('sha256').update(data).digest();

async function rewriteMeta(filePath, info, key, meta) {
  const plain = Buffer.from(JSON.stringify(meta), 'utf8');
  if (plain.length > MAX_META) throw new Error('Metadata quá lớn.');
  const metaLength = plain.length + OVERHEAD;
  // Same header (version, KDF, salt, id…), only the metadata length changes, plus a rewrite counter in the
  // reserved bytes (ignored by readers) so the new header always differs from the old one, even for a name of
  // the same length: recovery tells them apart by the header alone.
  const header = Buffer.from(info.header);
  header.writeUInt32LE(metaLength, 60);
  header.writeUInt32LE((header.readUInt32LE(72) + 1) >>> 0, 72);
  const record = encryptGcm(key, plain, metaAAD(header));
  const journal = filePath + JOURNAL_EXT;

  const handle = await fsp.open(filePath, 'r+');
  let journalWritten = false;
  try {
    const cur = Buffer.alloc(HEADER_SIZE);
    await handle.read(cur, 0, HEADER_SIZE, 0);
    if (!cur.equals(info.header)) throw new Error('File đã bị thay đổi. Hãy quét lại thư mục.');
    const old = Buffer.alloc(info.metaLength);
    const { bytesRead } = await handle.read(old, 0, old.length, info.metaOffset);
    if (bytesRead !== old.length) throw new Error('Không đọc được metadata.');

    const saved = Buffer.concat([info.header, old]);
    const j = await fsp.open(journal, 'wx'); // exists: another rename of this file is in progress
    try { await j.write(Buffer.concat([saved, journalSum(saved)])); await j.sync(); } finally { await j.close(); }
    journalWritten = true;

    await handle.truncate(info.metaOffset);
    await handle.write(record, 0, record.length, info.metaOffset);
    await handle.sync();
    await handle.write(header, 0, HEADER_SIZE, 0);
    await handle.sync();
  } catch (e) {
    await handle.close().catch(() => {});
    if (journalWritten) await recoverMeta(filePath).catch(() => {});
    if (e.code === 'EEXIST') throw new Error('File này đang được đổi tên. Hãy thử lại sau.');
    throw e;
  }
  await handle.close();
  await fsp.unlink(journal).catch(() => {});
  return { ...info, metaLength, header };
}

// Finishes or undoes an interrupted rewriteMeta() using "<file>.pvmeta". Needs no key.
async function recoverMeta(filePath) {
  const journal = filePath + JOURNAL_EXT;
  let data;
  try { data = await fsp.readFile(journal); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
  const saved = data.subarray(0, data.length - 32);
  // Incomplete or damaged journal: it was being written, so the file itself was not touched yet.
  if (data.length <= HEADER_SIZE + 32 || !journalSum(saved).equals(data.subarray(data.length - 32))) {
    await fsp.unlink(journal);
    return;
  }
  const oldHeader = saved.subarray(0, HEADER_SIZE), oldRecord = saved.subarray(HEADER_SIZE);
  const metaOffset = Number(oldHeader.readBigUInt64LE(64));
  let handle;
  try { handle = await fsp.open(filePath, 'r+'); } catch (e) {
    if (e.code === 'ENOENT') { await fsp.unlink(journal); return; } // file deleted since
    throw e;
  }
  try {
    const cur = Buffer.alloc(HEADER_SIZE);
    await handle.read(cur, 0, HEADER_SIZE, 0);
    if (cur.equals(oldHeader)) { // the new header never made it: put the old record back
      await handle.truncate(metaOffset);
      await handle.write(oldRecord, 0, oldRecord.length, metaOffset);
      await handle.sync();
    }
  } finally { await handle.close(); }
  await fsp.unlink(journal);
}

// True when the file starts with the PrivateVault header, whatever its name.
async function hasMagic(file) {
  let handle;
  try {
    handle = await fsp.open(file, 'r');
    const b = Buffer.alloc(MAGIC.length);
    const { bytesRead } = await handle.read(b, 0, b.length, 0);
    return bytesRead === b.length && b.equals(MAGIC);
  } catch { return false; } finally { await handle?.close().catch(() => {}); }
}

module.exports = {
  EXT, EXTS, JOURNAL_EXT, hasMagic, VERSION, DEFAULT_KDF, deriveKey, readInfo, openMeta, encryptToFolder, streamRange,
  rewriteMeta, recoverMeta,
};
