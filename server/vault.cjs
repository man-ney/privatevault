const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const MAGIC = Buffer.from('PVAULT01');
const HEADER_SIZE = 64;
const VERSION = 1;
const CHUNK_SIZE = 4 * 1024 * 1024;
const SCRYPT = { N: 1 << 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };

function makeHeader({ salt, manifestOffset, manifestLength }) {
  const h = Buffer.alloc(HEADER_SIZE);
  MAGIC.copy(h, 0);
  h.writeUInt32LE(VERSION, 8);
  h.writeUInt32LE(SCRYPT.N, 12);
  h.writeUInt32LE(SCRYPT.r, 16);
  h.writeUInt32LE(SCRYPT.p, 20);
  salt.copy(h, 24);
  h.writeBigUInt64LE(BigInt(manifestOffset), 40);
  h.writeBigUInt64LE(BigInt(manifestLength), 48);
  return h;
}

function parseHeader(h) {
  if (h.length !== HEADER_SIZE || !h.subarray(0, 8).equals(MAGIC)) throw new Error('Tệp không phải PrivateVault hợp lệ.');
  const version = h.readUInt32LE(8);
  if (version !== VERSION) throw new Error(`Phiên bản vault không được hỗ trợ: ${version}`);
  const N = h.readUInt32LE(12), r = h.readUInt32LE(16), p = h.readUInt32LE(20);
  if (N < 2 || N > (1 << 18) || (N & (N - 1)) !== 0 || r < 1 || r > 32 || p < 1 || p > 16) throw new Error('Tham số KDF không hợp lệ.');
  const manifestOffset = Number(h.readBigUInt64LE(40));
  const manifestLength = Number(h.readBigUInt64LE(48));
  if (!Number.isSafeInteger(manifestOffset) || !Number.isSafeInteger(manifestLength) || manifestOffset < HEADER_SIZE || manifestLength < 28 || manifestLength > 64 * 1024 * 1024) throw new Error('Header vault không hợp lệ.');
  return { version, N, r, p, salt: h.subarray(24, 40), manifestOffset, manifestLength };
}

function deriveKey(password, salt, params = SCRYPT) {
  return new Promise((resolve, reject) => crypto.scrypt(password, salt, 32, { N: params.N, r: params.r, p: params.p, maxmem: params.maxmem ?? 256 * 1024 * 1024 }, (err, key) => err ? reject(err) : resolve(key)));
}
function encryptGcm(key, nonce, plaintext, aad) {
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]);
}
function decryptGcm(key, record, aad) {
  if (record.length < 28) throw new Error('Bản ghi mã hóa không hợp lệ.');
  const nonce = record.subarray(0, 12), tag = record.subarray(record.length - 16), ciphertext = record.subarray(12, record.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAAD(aad); decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}
const manifestAAD = (header) => Buffer.concat([Buffer.from('PVLT-MANIFEST-v1'), header]);
const chunkAAD = (fileId, index) => Buffer.concat([Buffer.from('PVLT-CHUNK-v1:'), Buffer.from(fileId), Buffer.from([index & 255, (index >>> 8) & 255, (index >>> 16) & 255, (index >>> 24) & 255])]);

class Vault {
  constructor(filePath, key, header, manifest) { this.filePath = filePath; this.key = key; this.header = header; this.manifest = manifest; }

  static async create(filePath, password) {
    if (!password || password.length < 12) throw new Error('Mật khẩu cần ít nhất 12 ký tự.');
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    const salt = crypto.randomBytes(16); const key = await deriveKey(password, salt);
    const manifest = { format: VERSION, createdAt: new Date().toISOString(), files: [] };
    const placeholder = makeHeader({ salt, manifestOffset: HEADER_SIZE, manifestLength: 28 });
    const encManifest = encryptGcm(key, crypto.randomBytes(12), Buffer.from(JSON.stringify(manifest)), manifestAAD(placeholder));
    const header = makeHeader({ salt, manifestOffset: HEADER_SIZE, manifestLength: encManifest.length });
    const finalManifest = encryptGcm(key, crypto.randomBytes(12), Buffer.from(JSON.stringify(manifest)), manifestAAD(header));
    await fsp.writeFile(filePath, Buffer.concat([header, finalManifest]), { flag: 'wx' });
    return new Vault(filePath, key, header, manifest);
  }

  static async open(filePath, password) {
    const handle = await fsp.open(filePath, 'r');
    try {
      const stat = await handle.stat(); const h = Buffer.alloc(HEADER_SIZE);
      const { bytesRead } = await handle.read(h, 0, HEADER_SIZE, 0);
      if (bytesRead !== HEADER_SIZE) throw new Error('Vault bị thiếu hoặc hỏng header.');
      const info = parseHeader(h);
      if (info.manifestOffset + info.manifestLength > stat.size) throw new Error('Manifest vượt quá kích thước file.');
      const key = await deriveKey(password, info.salt, { ...info, maxmem: 256 * 1024 * 1024 });
      const record = Buffer.alloc(info.manifestLength);
      await handle.read(record, 0, record.length, info.manifestOffset);
      let manifest;
      try { manifest = JSON.parse(decryptGcm(key, record, manifestAAD(h)).toString('utf8')); }
      catch { key.fill(0); throw new Error('Mật khẩu không đúng hoặc dữ liệu vault đã bị thay đổi.'); }
      if (!manifest || !Array.isArray(manifest.files)) { key.fill(0); throw new Error('Manifest không hợp lệ.'); }
      return new Vault(filePath, key, h, manifest);
    } finally { await handle.close(); }
  }

  async saveManifest() {
    const handle = await fsp.open(this.filePath, 'r+');
    try {
      const stat = await handle.stat(); const offset = stat.size;
      const salt = this.header.subarray(24, 40);
      // The header is authenticated as AAD; offsets are finalized before encryption.
      const plain = Buffer.from(JSON.stringify(this.manifest));
      const manifestLength = plain.length + 28;
      const header = makeHeader({ salt, manifestOffset: offset, manifestLength });
      const encrypted = encryptGcm(this.key, crypto.randomBytes(12), plain, manifestAAD(header));
      await handle.write(encrypted, 0, encrypted.length, offset);
      await handle.write(header, 0, header.length, 0);
      this.header = header;
    } finally { await handle.close(); }
  }

  async importStream(readable, { name, mime = 'application/octet-stream', size }) {
    const safeName = String(name || 'file').replace(/[\\/\0]/g, '_').slice(0, 240);
    const fileId = crypto.randomUUID();
    const entry = { id: fileId, name: safeName, mime, size: Number(size) || 0, addedAt: new Date().toISOString(), chunks: [] };
    const handle = await fsp.open(this.filePath, 'r+');
    let position = (await handle.stat()).size; let index = 0; let pending = Buffer.alloc(0); let total = 0;
    const writeChunk = async (plain) => {
      const encrypted = encryptGcm(this.key, crypto.randomBytes(12), plain, chunkAAD(fileId, index));
      await handle.write(encrypted, 0, encrypted.length, position);
      entry.chunks.push({ offset: position, plainSize: plain.length, recordSize: encrypted.length });
      position += encrypted.length; total += plain.length; index++;
    };
    try {
      for await (const incoming of readable) {
        pending = pending.length ? Buffer.concat([pending, incoming]) : Buffer.from(incoming);
        while (pending.length >= CHUNK_SIZE) { await writeChunk(pending.subarray(0, CHUNK_SIZE)); pending = pending.subarray(CHUNK_SIZE); }
      }
      if (pending.length) await writeChunk(pending);
      entry.size = total;
      this.manifest.files.push(entry);
      await handle.close();
      await this.saveManifest();
      return entry;
    } catch (e) { await handle.close().catch(() => {}); throw e; }
  }

  async readChunk(file, index) {
    const meta = file.chunks[index]; if (!meta) return Buffer.alloc(0);
    const handle = await fsp.open(this.filePath, 'r');
    try {
      const record = Buffer.alloc(meta.recordSize);
      const { bytesRead } = await handle.read(record, 0, record.length, meta.offset);
      if (bytesRead !== record.length) throw new Error('Chunk bị thiếu hoặc vault đã hỏng.');
      return decryptGcm(this.key, record, chunkAAD(file.id, index));
    } finally { await handle.close(); }
  }

  async *streamRange(file, start, end) {
    if (file.size === 0) return;
    start = Math.max(0, start); end = Math.min(file.size - 1, end);
    let cursor = 0;
    for (let i = 0; i < file.chunks.length; i++) {
      const chunk = file.chunks[i], chunkStart = cursor, chunkEnd = cursor + chunk.plainSize - 1;
      if (chunkEnd >= start && chunkStart <= end) {
        const data = await this.readChunk(file, i);
        yield data.subarray(Math.max(0, start - chunkStart), Math.min(data.length, end - chunkStart + 1));
      }
      cursor += chunk.plainSize;
      if (cursor > end) break;
    }
  }

  async readRange(file, start, end) {
    const parts = [];
    for await (const part of this.streamRange(file, start, end)) parts.push(part);
    return Buffer.concat(parts);
  }

  lock() { this.key?.fill(0); this.key = null; this.manifest = null; }
}

module.exports = { Vault };
