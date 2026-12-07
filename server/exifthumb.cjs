// Finds the small preview JPEG that cameras and phones embed in a JPEG's EXIF block (IFD1), so a grid thumbnail
// needs only the first few KB of the file instead of decoding the whole photo.
// Only the head of the file is needed: the EXIF APP1 segment is at most 64 KB and comes right after SOI.
const HEAD_BYTES = 128 * 1024;

// Returns { data: Buffer, orientation } or null.
function exifThumbnail(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let p = 2;
  while (p + 4 <= buf.length) {
    if (buf[p] !== 0xff) return null;
    const marker = buf[p + 1];
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01 || marker === 0xff) { p += marker === 0xff ? 1 : 2; continue; }
    if (marker === 0xda || marker === 0xd9) return null; // image data reached: no EXIF
    const len = buf.readUInt16BE(p + 2);
    if (len < 2) return null;
    const start = p + 4, end = Math.min(buf.length, p + 2 + len);
    if (marker === 0xe1 && end - start > 14 && buf.toString('latin1', start, start + 6) === 'Exif\0\0') {
      return parseTiff(buf.subarray(start + 6, end));
    }
    p += 2 + len;
  }
  return null;
}

function parseTiff(t) {
  if (t.length < 8) return null;
  const order = t.toString('latin1', 0, 2);
  if (order !== 'II' && order !== 'MM') return null;
  const le = order === 'II';
  const u16 = (o) => (o + 2 <= t.length ? (le ? t.readUInt16LE(o) : t.readUInt16BE(o)) : NaN);
  const u32 = (o) => (o + 4 <= t.length ? (le ? t.readUInt32LE(o) : t.readUInt32BE(o)) : NaN);
  // Entries of the IFD at `off` as Map(tag -> value of a SHORT/LONG entry), plus the next IFD's offset.
  const ifd = (off) => {
    const n = u16(off);
    if (!(n >= 0) || n > 1000) return null;
    const tags = new Map();
    for (let i = 0; i < n; i++) {
      const e = off + 2 + i * 12;
      const type = u16(e + 2);
      tags.set(u16(e), type === 3 ? u16(e + 8) : u32(e + 8));
    }
    return { tags, next: u32(off + 2 + n * 12) };
  };
  const ifd0 = ifd(u32(4));
  if (!ifd0 || !ifd0.next) return null;
  const ifd1 = ifd(ifd0.next);
  if (!ifd1) return null;
  const off = ifd1.tags.get(0x0201), len = ifd1.tags.get(0x0202);
  if (!(off > 0) || !(len > 0) || off + len > t.length) return null;
  const data = t.subarray(off, off + len);
  if (data[0] !== 0xff || data[1] !== 0xd8) return null;
  const o = ifd0.tags.get(0x0112);
  return { data: Buffer.from(data), orientation: o >= 1 && o <= 8 ? o : 1 };
}

module.exports = { HEAD_BYTES, exifThumbnail };
