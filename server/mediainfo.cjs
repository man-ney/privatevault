// Reads descriptive metadata from a media file without decoding it: EXIF of photos (camera, lens, exposure, date
// taken, GPS), the container of videos/audio (duration, resolution, codecs, frame rate, creation date) and their
// tags (title, artist, album, comment…). Supported: JPEG, HEIC/HEIF/AVIF, PNG, WebP, GIF, BMP, MP4/MOV/M4A,
// Matroska/WebM, MP3, FLAC, Ogg (Vorbis/Opus) and WAV.
//
// Everything goes through `reader.read(position, length)`, so only the few parts of the file that hold metadata
// are read (and, for an encrypted file, decrypted). Nothing here throws on a malformed file: a parser that meets
// something it does not understand just stops and returns what it has found so far.

const LIMIT_BOX = 32 * 1024 * 1024; // largest metadata structure read in one piece (an MP4 'moov', a HEIF 'meta')
const MAX_STEPS = 20000; // most boxes/chunks/segments walked in one file

// ---------- small helpers ----------
const fourcc = (b, o) => b.toString('latin1', o, o + 4);
const clean = (s) => (typeof s === 'string' ? s.replace(/\0+$/g, '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '').trim() : s);
function utf8OrLatin1(b) {
  const s = b.toString('utf8');
  return s.includes('�') ? b.toString('latin1') : s;
}
function utf16(b, bigEndian) {
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) { b = b.subarray(2); bigEndian = false; }
  else if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) { b = b.subarray(2); bigEndian = true; }
  const n = b.length & ~1;
  if (!bigEndian) return b.toString('utf16le', 0, n);
  const sw = Buffer.from(b.subarray(0, n));
  sw.swap16();
  return sw.toString('utf16le');
}
// "YYYY:MM:DD HH:MM:SS" (EXIF) → "YYYY-MM-DDTHH:MM:SS" without a time zone: the clock time of the camera where
// the photo was taken, which is what is shown (a trip abroad keeps its local times).
function exifDate(s) {
  const m = /^(\d{4})[:\-](\d{2})[:\-](\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(s || '');
  if (!m || m[1] === '0000') return undefined;
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] || '00'}`;
}
// Seconds since 1904-01-01 UTC (QuickTime/MP4) → ISO string; 0 or absurd values mean "not set".
function macDate(sec) {
  if (!(sec > 0)) return undefined;
  const ms = (sec - 2082844800) * 1000;
  if (ms < Date.UTC(1971, 0, 1) || ms > Date.now() + 366 * 86400000) return undefined;
  return new Date(ms).toISOString();
}
// ISO 6709 "+10.7769+106.7009+012.345/" → { lat, lon, alt }
function iso6709(s) {
  const m = /^([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)?/.exec(clean(s) || '');
  if (!m) return undefined;
  const lat = Number(m[1]), lon = Number(m[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180 || (lat === 0 && lon === 0)) return undefined;
  return { lat, lon, ...(m[3] ? { alt: Number(m[3]) } : {}) };
}
// Fields that a later source should not overwrite once set.
function put(info, key, value) {
  if (value === undefined || value === null || value === '' || Number.isNaN(value)) return;
  if (typeof value === 'string') { value = clean(value); if (!value) return; }
  if (info[key] === undefined) info[key] = value;
}

// ---------- TIFF / EXIF ----------
const TIFF_SIZES = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8 };
function parseTiff(t, info) {
  if (!t || t.length < 8) return;
  const order = t.toString('latin1', 0, 2);
  if (order !== 'II' && order !== 'MM') return;
  const le = order === 'II';
  const ok = (o, n) => o >= 0 && o + n <= t.length;
  const u16 = (o) => (ok(o, 2) ? (le ? t.readUInt16LE(o) : t.readUInt16BE(o)) : NaN);
  const u32 = (o) => (ok(o, 4) ? (le ? t.readUInt32LE(o) : t.readUInt32BE(o)) : NaN);
  const i32 = (o) => (ok(o, 4) ? (le ? t.readInt32LE(o) : t.readInt32BE(o)) : NaN);
  const readIfd = (off) => {
    const tags = new Map();
    const n = u16(off);
    if (!(n > 0) || n > 1000) return tags;
    for (let i = 0; i < n; i++) {
      const e = off + 2 + i * 12;
      const tag = u16(e), type = u16(e + 2), count = u32(e + 4);
      const size = TIFF_SIZES[type];
      if (!size || !(count >= 0) || count > 65536) continue;
      const bytes = size * count;
      const at = bytes <= 4 ? e + 8 : u32(e + 8);
      if (!ok(at, bytes)) continue;
      let v;
      if (type === 2) v = utf8OrLatin1(t.subarray(at, at + bytes));
      else if (type === 1 || type === 6 || type === 7) v = t.subarray(at, at + bytes);
      else if (type === 3 || type === 8) v = Array.from({ length: count }, (_, k) => u16(at + k * 2));
      else if (type === 4) v = Array.from({ length: count }, (_, k) => u32(at + k * 4));
      else if (type === 9) v = Array.from({ length: count }, (_, k) => i32(at + k * 4));
      else if (type === 5) v = Array.from({ length: count }, (_, k) => [u32(at + k * 8), u32(at + k * 8 + 4)]);
      else if (type === 10) v = Array.from({ length: count }, (_, k) => [i32(at + k * 8), i32(at + k * 8 + 4)]);
      tags.set(tag, v);
    }
    return tags;
  };
  const first = (v) => (Array.isArray(v) ? v[0] : v);
  const rat = (v) => { const r = first(v); return Array.isArray(r) && r[1] ? r[0] / r[1] : undefined; };
  const ifd0 = readIfd(u32(4));
  const exifIfd = ifd0.has(0x8769) ? readIfd(first(ifd0.get(0x8769))) : new Map();
  const gps = ifd0.has(0x8825) ? readIfd(first(ifd0.get(0x8825))) : new Map();
  const xp = (tag) => { const b = ifd0.get(tag); return Buffer.isBuffer(b) ? utf16(b, false) : undefined; };
  const str = (m, tag) => (typeof m.get(tag) === 'string' ? clean(m.get(tag)) : undefined);

  put(info, 'make', str(ifd0, 0x010f));
  put(info, 'model', str(ifd0, 0x0110));
  put(info, 'software', str(ifd0, 0x0131));
  put(info, 'description', str(ifd0, 0x010e));
  put(info, 'artist', str(ifd0, 0x013b) || xp(0x9c9d));
  put(info, 'copyright', str(ifd0, 0x8298));
  put(info, 'title', xp(0x9c9b));
  put(info, 'comment', xp(0x9c9c));
  put(info, 'keywords', xp(0x9c9e));
  put(info, 'subject', xp(0x9c9f));
  const orientation = first(ifd0.get(0x0112));
  if (orientation >= 1 && orientation <= 8) put(info, 'orientation', orientation);
  put(info, 'taken', exifDate(str(exifIfd, 0x9003)) || exifDate(str(exifIfd, 0x9004)) || exifDate(str(ifd0, 0x0132)));

  const exposure = rat(exifIfd.get(0x829a));
  if (exposure > 0) put(info, 'exposure', exposure);
  const fNumber = rat(exifIfd.get(0x829d));
  if (fNumber > 0) put(info, 'fNumber', Math.round(fNumber * 10) / 10);
  const iso = first(exifIfd.get(0x8827));
  if (iso > 0) put(info, 'iso', iso);
  const focal = rat(exifIfd.get(0x920a));
  if (focal > 0) put(info, 'focalLength', Math.round(focal * 10) / 10);
  const focal35 = first(exifIfd.get(0xa405));
  if (focal35 > 0) put(info, 'focal35', focal35);
  const bias = rat(exifIfd.get(0x9204));
  if (Number.isFinite(bias) && bias !== 0) put(info, 'exposureBias', Math.round(bias * 100) / 100);
  const flash = first(exifIfd.get(0x9209));
  if (Number.isFinite(flash)) put(info, 'flash', (flash & 1) === 1);
  put(info, 'lens', str(exifIfd, 0xa434));
  put(info, 'lensMake', str(exifIfd, 0xa433));
  const w = first(exifIfd.get(0xa002)), h = first(exifIfd.get(0xa003));
  if (w > 0 && h > 0) { put(info, 'width', w); put(info, 'height', h); }
  const uc = exifIfd.get(0x9286); // UserComment: 8-byte character code, then the text
  if (Buffer.isBuffer(uc) && uc.length > 8) {
    const code = uc.toString('latin1', 0, 8).replace(/\0/g, '');
    const body = uc.subarray(8);
    const text = code === 'UNICODE' ? utf16(body, !le) : code === 'ASCII' || code === '' ? utf8OrLatin1(body) : '';
    if (text && !/^\s*$/.test(text)) put(info, 'comment', text);
  }

  const dms = (v) => (Array.isArray(v) && v.length === 3 && v.every((r) => r[1]) ? v[0][0] / v[0][1] + v[1][0] / v[1][1] / 60 + v[2][0] / v[2][1] / 3600 : undefined);
  let lat = dms(gps.get(2)), lon = dms(gps.get(4));
  if (Number.isFinite(lat) && Number.isFinite(lon) && !(lat === 0 && lon === 0)) {
    if (/S/i.test(str(gps, 1) || '')) lat = -lat;
    if (/W/i.test(str(gps, 3) || '')) lon = -lon;
    const loc = { lat: Math.round(lat * 1e6) / 1e6, lon: Math.round(lon * 1e6) / 1e6 };
    let alt = rat(gps.get(6));
    if (Number.isFinite(alt)) { const ref = gps.get(5); if (Buffer.isBuffer(ref) && ref[0] === 1) alt = -alt; loc.alt = Math.round(alt * 10) / 10; }
    put(info, 'gps', loc);
  }
}

// XMP packet (XML): Dublin Core title/description/creator/subject, as written by Lightroom, Photoshop, Windows…
function parseXmp(xml, info) {
  const decode = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, '&');
  const items = (tag) => {
    const m = new RegExp(`<dc:${tag}[^>]*>([\\s\\S]*?)</dc:${tag}>`).exec(xml);
    if (!m) return [];
    return [...m[1].matchAll(/<rdf:li[^>]*>([\s\S]*?)<\/rdf:li>/g)].map((x) => decode(x[1]).trim()).filter(Boolean);
  };
  put(info, 'title', items('title')[0]);
  put(info, 'description', items('description')[0]);
  put(info, 'artist', items('creator').join(', '));
  put(info, 'keywords', items('subject').join('; '));
  put(info, 'copyright', items('rights')[0]);
}

// ---------- images ----------
async function parseJpeg(r, info) {
  info.format = 'JPEG';
  let p = 2;
  for (let step = 0; step < 200 && p + 4 <= r.size; step++) {
    const h = await r.read(p, 4);
    if (h.length < 4 || h[0] !== 0xff) return;
    const marker = h[1];
    if (marker === 0xff) { p += 1; continue; }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { p += 2; continue; }
    if (marker === 0xda || marker === 0xd9) return;
    const len = h.readUInt16BE(2);
    if (len < 2) return;
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      const s = await r.read(p + 4, 6);
      if (s.length === 6) { info.height = s.readUInt16BE(1); info.width = s.readUInt16BE(3); }
    } else if (marker === 0xe1) {
      const seg = await r.read(p + 4, len - 2);
      if (seg.toString('latin1', 0, 6) === 'Exif\0\0') parseTiff(seg.subarray(6), info);
      else if (seg.toString('latin1', 0, 29) === 'http://ns.adobe.com/xap/1.0/\0') parseXmp(seg.toString('utf8', 29), info);
    }
    p += 2 + len;
  }
}

async function parsePng(r, info) {
  info.format = 'PNG';
  const zlib = require('node:zlib');
  let p = 8;
  for (let step = 0; step < MAX_STEPS && p + 8 <= r.size; step++) {
    const h = await r.read(p, 8);
    if (h.length < 8) return;
    const len = h.readUInt32BE(0), type = fourcc(h, 4);
    if (type === 'IHDR') {
      const d = await r.read(p + 8, 8);
      info.width = d.readUInt32BE(0); info.height = d.readUInt32BE(4);
    } else if (type === 'eXIf' && len < LIMIT_BOX) {
      parseTiff(await r.read(p + 8, len), info);
    } else if ((type === 'tEXt' || type === 'iTXt' || type === 'zTXt') && len < 1024 * 1024) {
      const d = await r.read(p + 8, len);
      const z = d.indexOf(0);
      if (z > 0) {
        const key = d.toString('latin1', 0, z);
        let text;
        try {
          if (type === 'tEXt') text = d.toString('latin1', z + 1);
          else if (type === 'zTXt') text = zlib.inflateSync(d.subarray(z + 2)).toString('latin1');
          else {
            const compressed = d[z + 1] === 1;
            const lang = d.indexOf(0, z + 3), tk = lang >= 0 ? d.indexOf(0, lang + 1) : -1;
            if (tk >= 0) { const body = d.subarray(tk + 1); text = (compressed ? zlib.inflateSync(body) : body).toString('utf8'); }
          }
        } catch { text = undefined; }
        if (text) {
          if (key === 'XML:com.adobe.xmp') parseXmp(text, info);
          else if (key === 'Raw profile type exif' || key === 'Raw profile type APP1') {
            const hex = text.split('\n').slice(3).join('').replace(/\s/g, '');
            const raw = Buffer.from(hex, 'hex');
            const at = raw.indexOf('Exif\0\0', 0, 'latin1');
            parseTiff(raw.subarray(at >= 0 ? at + 6 : 0), info);
          } else {
            const k = { Title: 'title', Description: 'description', Author: 'artist', Comment: 'comment', Software: 'software', Copyright: 'copyright' }[key];
            if (k) put(info, k, text);
            else if (key === 'Creation Time') { const t = Date.parse(text); if (Number.isFinite(t)) put(info, 'taken', new Date(t).toISOString()); }
          }
        }
      }
    } else if (type === 'IEND') return;
    p += 12 + len;
  }
}

async function parseRiffWebp(r, info) {
  info.format = 'WebP';
  let p = 12;
  for (let step = 0; step < 100 && p + 8 <= r.size; step++) {
    const h = await r.read(p, 8);
    if (h.length < 8) return;
    const type = fourcc(h, 0), len = h.readUInt32LE(4);
    if (type === 'VP8X') {
      const d = await r.read(p + 8, 10);
      info.width = 1 + d.readUIntLE(4, 3); info.height = 1 + d.readUIntLE(7, 3);
    } else if (type === 'VP8 ' && info.width === undefined) {
      const d = await r.read(p + 8, 10);
      info.width = d.readUInt16LE(6) & 0x3fff; info.height = d.readUInt16LE(8) & 0x3fff;
    } else if (type === 'VP8L' && info.width === undefined) {
      const d = await r.read(p + 8, 5);
      const bits = d.readUInt32LE(1);
      info.width = (bits & 0x3fff) + 1; info.height = ((bits >> 14) & 0x3fff) + 1;
    } else if (type === 'EXIF' && len < LIMIT_BOX) {
      const d = await r.read(p + 8, len);
      parseTiff(d.toString('latin1', 0, 6) === 'Exif\0\0' ? d.subarray(6) : d, info);
    } else if (type === 'XMP ' && len < LIMIT_BOX) {
      parseXmp((await r.read(p + 8, len)).toString('utf8'), info);
    }
    p += 8 + len + (len & 1);
  }
}

// ---------- ISO base media (MP4, MOV, M4A, HEIF, AVIF) ----------
function* boxes(b, start = 0, end = b.length) {
  let o = start;
  while (o + 8 <= end) {
    let size = b.readUInt32BE(o), hdr = 8;
    const type = fourcc(b, o + 4);
    if (size === 1) { if (o + 16 > end) return; size = Number(b.readBigUInt64BE(o + 8)); hdr = 16; } else if (size === 0) size = end - o;
    if (size < hdr || o + size > end) return;
    yield { type, start: o + hdr, end: o + size };
    o += size;
  }
}
const child = (b, box, type) => { for (const c of boxes(b, box.start, box.end)) if (c.type === type) return c; return null; };
const path = (b, box, ...types) => { let c = box; for (const t of types) { c = c && child(b, c, t); } return c; };

// Top-level boxes of the file, read header by header (the 'mdat' between them is never read).
async function topBoxes(r) {
  const out = [];
  let p = 0;
  for (let step = 0; step < 1000 && p + 8 <= r.size; step++) {
    const h = await r.read(p, 16);
    if (h.length < 8) break;
    let size = h.readUInt32BE(0), hdr = 8;
    if (size === 1 && h.length >= 16) { size = Number(h.readBigUInt64BE(8)); hdr = 16; } else if (size === 0) size = r.size - p;
    if (size < hdr) break;
    out.push({ type: fourcc(h, 4), pos: p, hdr, size });
    p += size;
  }
  return out;
}
async function loadBox(r, top) {
  if (top.size > LIMIT_BOX) return null;
  const b = await r.read(top.pos, top.size);
  return b.length === top.size ? { buf: b, box: { type: top.type, start: top.hdr, end: top.size } } : null;
}

const CODECS = {
  avc1: 'H.264', avc3: 'H.264', hvc1: 'H.265 (HEVC)', hev1: 'H.265 (HEVC)', dvh1: 'Dolby Vision (HEVC)', dvhe: 'Dolby Vision (HEVC)',
  av01: 'AV1', vp08: 'VP8', vp09: 'VP9', mp4v: 'MPEG-4 Visual', s263: 'H.263', jpeg: 'Motion JPEG', mjpa: 'Motion JPEG',
  apch: 'ProRes 422 HQ', apcn: 'ProRes 422', apcs: 'ProRes 422 LT', apco: 'ProRes 422 Proxy', ap4h: 'ProRes 4444', ap4x: 'ProRes 4444 XQ',
  mp4a: 'AAC', 'ac-3': 'AC-3', 'ec-3': 'E-AC-3', Opus: 'Opus', fLaC: 'FLAC', alac: 'ALAC', '.mp3': 'MP3', samr: 'AMR', sowt: 'PCM', twos: 'PCM',
  lpcm: 'PCM', ipcm: 'PCM', 'ac-4': 'AC-4',
};

// iTunes-style metadata list ('ilst'): items named by four-character code or, with a 'keys' box, by index.
function parseIlst(b, ilst, info, keys) {
  for (const item of boxes(b, ilst.start, ilst.end)) {
    const data = child(b, item, 'data');
    if (!data || data.end - data.start < 8) continue;
    const kind = b.readUInt32BE(data.start) & 0xffffff;
    const v = b.subarray(data.start + 8, data.end);
    const text = kind === 1 ? v.toString('utf8') : kind === 2 ? utf16(v, true) : undefined;
    let name = item.type;
    if (keys) { const idx = b.readUInt32BE(item.start - 4); name = keys[idx - 1] || name; }
    switch (name) {
      case '©nam': case 'com.apple.quicktime.title': put(info, 'title', text); break;
      case '©ART': case 'com.apple.quicktime.artist': put(info, 'artist', text); break;
      case 'aART': put(info, 'albumArtist', text); break;
      case '©alb': case 'com.apple.quicktime.album': put(info, 'album', text); break;
      case '©gen': case 'com.apple.quicktime.genre': put(info, 'genre', text); break;
      case '©wrt': put(info, 'composer', text); break;
      case '©cmt': case 'com.apple.quicktime.comment': put(info, 'comment', text); break;
      case 'desc': case 'ldes': case 'com.apple.quicktime.description': put(info, 'description', text); break;
      case 'cprt': case 'com.apple.quicktime.copyright': put(info, 'copyright', text); break;
      case '©too': case 'com.apple.quicktime.software': put(info, 'software', text); break;
      case 'com.apple.quicktime.make': put(info, 'make', text); break;
      case 'com.apple.quicktime.model': put(info, 'model', text); break;
      case 'com.apple.quicktime.keywords': put(info, 'keywords', text); break;
      case 'com.apple.quicktime.location.ISO6709': put(info, 'gps', iso6709(text)); break;
      case 'com.apple.quicktime.creationdate': { const t = Date.parse(text); if (Number.isFinite(t)) put(info, 'taken', /[zZ]|[+-]\d{2}:?\d{2}$/.test(text) ? new Date(t).toISOString() : text); break; }
      case '©day': put(info, 'year', text); break;
      case 'trkn': if (v.length >= 6) { const n = v.readUInt16BE(2), of = v.readUInt16BE(4); if (n) put(info, 'track', of ? `${n}/${of}` : String(n)); } break;
      default:
    }
  }
}
// 'meta' is a full box in MP4/HEIF (4 bytes of version/flags first) but not in QuickTime files.
function metaBox(b, m) {
  if (!m) return null;
  if (m.end - m.start < 8) return null;
  return fourcc(b, m.start + 4) === 'hdlr' ? m : { ...m, start: m.start + 4 };
}
function parseItemMeta(b, meta, info) {
  if (!meta) return;
  let keys = null;
  const k = child(b, meta, 'keys');
  if (k) {
    keys = [];
    let o = k.start + 8;
    for (let i = 0, n = b.readUInt32BE(k.start + 4); i < n && o + 8 <= k.end; i++) {
      const size = b.readUInt32BE(o);
      if (size < 8) break;
      keys.push(b.toString('utf8', o + 8, o + size));
      o += size;
    }
  }
  const ilst = child(b, meta, 'ilst');
  if (ilst) parseIlst(b, ilst, info, keys);
}

function parseMoov(b, moov, info, fileSize) {
  const mvhd = child(b, moov, 'mvhd');
  if (mvhd) {
    const v = b[mvhd.start], o = mvhd.start + 4;
    const created = v === 1 ? Number(b.readBigUInt64BE(o)) : b.readUInt32BE(o);
    const scale = b.readUInt32BE(o + (v === 1 ? 16 : 8));
    const dur = v === 1 ? Number(b.readBigUInt64BE(o + 20)) : b.readUInt32BE(o + 12);
    if (scale && dur && dur !== 0xffffffff) info.duration = dur / scale;
    put(info, 'created', macDate(created));
  }
  for (const trak of boxes(b, moov.start, moov.end)) {
    if (trak.type !== 'trak') continue;
    const hdlr = path(b, trak, 'mdia', 'hdlr');
    const handler = hdlr ? fourcc(b, hdlr.start + 8) : '';
    const mdhd = path(b, trak, 'mdia', 'mdhd');
    let trackSec;
    if (mdhd) {
      const v = b[mdhd.start];
      const scale = b.readUInt32BE(mdhd.start + (v === 1 ? 20 : 12));
      const dur = v === 1 ? Number(b.readBigUInt64BE(mdhd.start + 24)) : b.readUInt32BE(mdhd.start + 16);
      if (scale && dur) trackSec = dur / scale;
      if (handler === 'soun' && scale) put(info, 'sampleRate', scale);
    }
    const stbl = path(b, trak, 'mdia', 'minf', 'stbl');
    const stsd = stbl && child(b, stbl, 'stsd');
    const entry = stsd && stsd.end - stsd.start >= 16 ? stsd.start + 8 : -1;
    const format = entry >= 0 ? fourcc(b, entry + 4) : '';
    if (handler === 'vide' && info.videoCodec === undefined) {
      info.videoCodec = CODECS[format] || format.trim() || undefined;
      const tkhd = child(b, trak, 'tkhd');
      let w = entry >= 0 && entry + 36 <= stsd.end ? b.readUInt16BE(entry + 32) : 0;
      let h = entry >= 0 && entry + 36 <= stsd.end ? b.readUInt16BE(entry + 34) : 0;
      if (tkhd) {
        const v = b[tkhd.start], mx = tkhd.start + (v === 1 ? 52 : 40);
        if (mx + 44 <= tkhd.end) {
          const tw = b.readUInt32BE(mx + 36) / 65536, th = b.readUInt32BE(mx + 40) / 65536;
          if (tw && th) { w = Math.round(tw); h = Math.round(th); }
          const a = b.readInt32BE(mx), c = b.readInt32BE(mx + 4);
          const deg = (Math.round(Math.atan2(c, a) * 180 / Math.PI) + 360) % 360;
          if (deg) info.rotation = deg;
          if (deg === 90 || deg === 270) [w, h] = [h, w];
        }
      }
      if (w && h) { info.width = w; info.height = h; }
      const stts = child(b, stbl, 'stts');
      if (stts && trackSec) {
        let frames = 0;
        for (let i = 0, n = b.readUInt32BE(stts.start + 4), o = stts.start + 8; i < n && o + 8 <= stts.end; i++, o += 8) frames += b.readUInt32BE(o);
        if (frames > 1) info.fps = Math.round(frames / trackSec * 100) / 100;
      }
    } else if (handler === 'soun' && info.audioCodec === undefined) {
      info.audioCodec = CODECS[format] || format.trim() || undefined;
      if (entry >= 0 && entry + 36 <= stsd.end && b.readUInt16BE(entry + 16) < 2) {
        const ch = b.readUInt16BE(entry + 24), rate = b.readUInt32BE(entry + 32) >>> 16;
        if (ch) info.channels = ch;
        if (rate) info.sampleRate = rate;
      }
    }
  }
  const udta = child(b, moov, 'udta');
  if (udta) {
    for (const c of boxes(b, udta.start, udta.end)) {
      if (c.type === 'meta') parseItemMeta(b, metaBox(b, c), info);
      else if (c.type.charCodeAt(0) === 0xa9 && c.end - c.start > 4) { // QuickTime text atom: u16 length, u16 language, text
        const len = b.readUInt16BE(c.start);
        const text = b.toString('utf8', c.start + 4, Math.min(c.end, c.start + 4 + len));
        if (c.type === '©xyz') put(info, 'gps', iso6709(text));
        else if (c.type === '©mak') put(info, 'make', text);
        else if (c.type === '©mod') put(info, 'model', text);
        else if (c.type === '©swr') put(info, 'software', text);
        else if (c.type === '©day') put(info, 'year', text);
        else if (c.type === '©nam') put(info, 'title', text);
        else if (c.type === '©cmt') put(info, 'comment', text);
        else if (c.type === '©des' || c.type === '©inf') put(info, 'description', text);
      }
    }
  }
  parseItemMeta(b, metaBox(b, child(b, moov, 'meta')), info);
  if (info.duration > 0 && fileSize) info.bitrate = Math.round(fileSize * 8 / info.duration);
}

// HEIF/AVIF: the primary image's size and rotation from its properties, and its 'Exif' item.
async function parseHeifMeta(r, b, meta, info) {
  const pitm = child(b, meta, 'pitm');
  const primary = pitm ? (b[pitm.start] === 0 ? b.readUInt16BE(pitm.start + 4) : b.readUInt32BE(pitm.start + 4)) : 1;
  // properties of the primary item
  const ipco = path(b, meta, 'iprp', 'ipco'), ipma = path(b, meta, 'iprp', 'ipma');
  if (ipco && ipma) {
    const props = [...boxes(b, ipco.start, ipco.end)];
    const v = b[ipma.start], flags = b.readUIntBE(ipma.start + 1, 3);
    let o = ipma.start + 8;
    for (let i = 0, n = b.readUInt32BE(ipma.start + 4); i < n && o < ipma.end; i++) {
      const id = v < 1 ? b.readUInt16BE(o) : b.readUInt32BE(o);
      o += v < 1 ? 2 : 4;
      const count = b[o++];
      for (let k = 0; k < count; k++) {
        const idx = flags & 1 ? b.readUInt16BE(o) & 0x7fff : b[o] & 0x7f;
        o += flags & 1 ? 2 : 1;
        const p = props[idx - 1];
        if (id !== primary || !p) continue;
        if (p.type === 'ispe') { info.width = b.readUInt32BE(p.start + 4); info.height = b.readUInt32BE(p.start + 8); }
        else if (p.type === 'irot') info.rotation = (b[p.start] & 3) * 90;
      }
    }
    if (info.rotation === 90 || info.rotation === 270) [info.width, info.height] = [info.height, info.width];
  }
  await heifItems(r, b, meta, info);
}

// The Exif and XMP items of a HEIF file: found in 'iinf', located through 'iloc' (in the file or in 'idat',
// in one or several extents).
async function heifItems(r, b, meta, info) {
  const iinf = child(b, meta, 'iinf'), iloc = child(b, meta, 'iloc');
  if (!iinf || !iloc) return;
  const wanted = new Map(); // item id → 'exif' | 'xmp'
  const iinfStart = iinf.start + (b[iinf.start] === 0 ? 6 : 8);
  for (const infe of boxes(b, iinfStart, iinf.end)) {
    const v = b[infe.start];
    if (infe.type !== 'infe' || v < 2) continue;
    const id = v === 2 ? b.readUInt16BE(infe.start + 4) : b.readUInt32BE(infe.start + 4);
    const typeAt = infe.start + (v === 2 ? 8 : 10);
    const type = fourcc(b, typeAt);
    if (type === 'Exif') wanted.set(id, 'exif');
    else if (type === 'mime') { // item_name\0 content_type\0
      const nameEnd = b.indexOf(0, typeAt + 4);
      const ctEnd = nameEnd >= 0 ? b.indexOf(0, nameEnd + 1) : -1;
      if (ctEnd > 0 && ctEnd <= infe.end && /rdf\+xml|xmp/i.test(b.toString('latin1', nameEnd + 1, ctEnd))) wanted.set(id, 'xmp');
    }
  }
  if (!wanted.size) return;
  const idat = child(b, meta, 'idat');
  const v = b[iloc.start];
  let o = iloc.start + 4;
  const offSize = b[o] >> 4, lenSize = b[o] & 15, baseSize = b[o + 1] >> 4, idxSize = v > 0 ? b[o + 1] & 15 : 0;
  o += 2;
  const readN = (n) => {
    if (o + n > iloc.end) throw new Error('iloc truncated');
    const x = n === 8 ? Number(b.readBigUInt64BE(o)) : n ? b.readUIntBE(o, n) : 0;
    o += n;
    return x;
  };
  const found = [];
  const count = v < 2 ? readN(2) : readN(4);
  for (let i = 0; i < count && o < iloc.end; i++) {
    const id = v < 2 ? readN(2) : readN(4);
    const method = v > 0 ? readN(2) & 15 : 0;
    readN(2); // data reference index
    const base = readN(baseSize);
    const extents = readN(2);
    const parts = [];
    for (let e = 0; e < extents; e++) { readN(idxSize); parts.push([base + readN(offSize), readN(lenSize)]); }
    if (wanted.has(id) && (method === 0 || (method === 1 && idat))) found.push({ kind: wanted.get(id), method, parts });
  }
  for (const { kind, method, parts } of found) {
    if (parts.reduce((t, [, len]) => t + len, 0) > LIMIT_BOX) continue;
    const chunks = [];
    for (const [off, len] of parts) {
      chunks.push(method === 1 ? b.subarray(idat.start + off, Math.min(idat.end, idat.start + off + len)) : await r.read(off, len));
    }
    const d = Buffer.concat(chunks);
    if (kind === 'xmp') { parseXmp(d.toString('utf8'), info); continue; }
    if (d.length < 8) continue;
    // Normally: u32 offset to the TIFF header, then (usually "Exif\0\0") and the TIFF data. Some writers get the
    // offset wrong, so the TIFF header is searched for near the start when it is not where it should be.
    let at = 4 + d.readUInt32BE(0);
    const isTiff = (x) => x + 4 <= d.length && (d.toString('latin1', x, x + 4) === 'MM\0*' || d.toString('latin1', x, x + 4) === 'II*\0');
    if (!isTiff(at)) { at = -1; for (let x = 0; x < Math.min(d.length - 4, 64); x++) if (isTiff(x)) { at = x; break; } }
    if (at >= 0) parseTiff(d.subarray(at), info);
  }
}

async function parseIsoBmff(r, info) {
  const tops = await topBoxes(r);
  const ftyp = tops.find((t) => t.type === 'ftyp');
  let brand = '';
  if (ftyp) { const h = await r.read(ftyp.pos + ftyp.hdr, 4); brand = h.toString('latin1'); }
  const isHeif = /^(heic|heix|heim|heis|hevc|hevx|mif1|msf1|avif|avis)$/.test(brand);
  if (isHeif) {
    info.format = brand.startsWith('avi') ? 'AVIF' : 'HEIF';
    const metaTop = tops.find((t) => t.type === 'meta');
    const m = metaTop && await loadBox(r, metaTop);
    if (m) await parseHeifMeta(r, m.buf, { ...m.box, start: m.box.start + 4 }, info);
    delete info.orientation; // the decoder applies 'irot' (already counted above), not the EXIF orientation
    return;
  }
  info.format = brand.trim() === 'qt' ? 'QuickTime' : /^M4[ABP]/.test(brand) ? 'MPEG-4 Audio' : 'MPEG-4';
  const moovTop = tops.find((t) => t.type === 'moov');
  const m = moovTop && await loadBox(r, moovTop);
  if (m) parseMoov(m.buf, m.box, info, r.size);
}

// ---------- Matroska / WebM ----------
const EBML = {
  segment: 0x18538067, seekHead: 0x114d9b74, seek: 0x4dbb, seekId: 0x53ab, seekPos: 0x53ac, info: 0x1549a966,
  tracks: 0x1654ae6b, tags: 0x1254c367, cluster: 0x1f43b675,
};
const MKV_CODECS = {
  'V_MPEG4/ISO/AVC': 'H.264', 'V_MPEGH/ISO/HEVC': 'H.265 (HEVC)', V_VP8: 'VP8', V_VP9: 'VP9', V_AV1: 'AV1', 'V_MPEG4/ISO/ASP': 'MPEG-4 Visual',
  V_MPEG2: 'MPEG-2', V_THEORA: 'Theora', 'V_MS/VFW/FOURCC': 'VfW', A_OPUS: 'Opus', A_VORBIS: 'Vorbis', A_FLAC: 'FLAC', A_AC3: 'AC-3',
  A_EAC3: 'E-AC-3', A_AAC: 'AAC', 'A_AAC/MPEG4/LC': 'AAC', 'A_AAC/MPEG2/LC': 'AAC', A_DTS: 'DTS', 'A_MPEG/L3': 'MP3', 'A_MPEG/L2': 'MP2', A_TRUEHD: 'TrueHD', 'A_PCM/INT/LIT': 'PCM',
};
function vint(b, o, keepMarker) {
  if (o >= b.length) return null;
  const first = b[o];
  let len = 1;
  while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++;
  if (len > 8 || o + len > b.length) return null;
  let v = keepMarker ? first : first & (0xff >> len);
  let allOnes = v === (0xff >> len);
  for (let i = 1; i < len; i++) { v = v * 256 + b[o + i]; if (b[o + i] !== 0xff) allOnes = false; }
  return { value: v, len, unknown: !keepMarker && allOnes };
}
function* ebml(b, start, end) {
  let o = start;
  while (o < end) {
    const id = vint(b, o, true); if (!id) return;
    const sz = vint(b, o + id.len, false); if (!sz) return;
    const dataStart = o + id.len + sz.len;
    const dataEnd = sz.unknown ? end : dataStart + sz.value;
    if (dataEnd > end) return;
    yield { id: id.value, start: dataStart, end: dataEnd };
    o = dataEnd;
  }
}
const ebUint = (b, e) => { let v = 0; for (let i = e.start; i < e.end; i++) v = v * 256 + b[i]; return v; };
const ebFloat = (b, e) => (e.end - e.start === 4 ? b.readFloatBE(e.start) : e.end - e.start === 8 ? b.readDoubleBE(e.start) : NaN);
const ebStr = (b, e) => b.toString('utf8', e.start, e.end);

async function parseMatroska(r, info) {
  const head = await r.read(0, Math.min(r.size, 1024));
  const hdr = [...ebml(head, 0, head.length)][0];
  if (!hdr) return;
  // DocType tells WebM from Matroska
  for (const e of ebml(head, hdr.start, hdr.end)) if (e.id === 0x4282) info.format = ebStr(head, e) === 'webm' ? 'WebM' : 'Matroska';
  info.format ||= 'Matroska';
  // Segment header
  const sh = await r.read(hdr.end, 16);
  const sid = vint(sh, 0, true), ssz = sid && vint(sh, sid.len, false);
  if (!sid || sid.value !== EBML.segment || !ssz) return;
  const segStart = hdr.end + sid.len + ssz.len;
  // Walk the segment's children up to the first cluster; follow the SeekHead to Info/Tracks/Tags that come later.
  const wanted = new Map(); // position → id
  const seen = new Set();
  const visit = async (pos) => {
    if (seen.has(pos)) return null;
    seen.add(pos);
    const h = await r.read(pos, 16);
    const id = vint(h, 0, true), sz = id && vint(h, id.len, false);
    if (!id || !sz || sz.unknown) return null;
    return { id: id.value, pos, dataPos: pos + id.len + sz.len, size: sz.value };
  };
  const handle = async (el) => {
    if (![EBML.seekHead, EBML.info, EBML.tracks, EBML.tags].includes(el.id) || el.size > LIMIT_BOX) return;
    const b = await r.read(el.dataPos, el.size);
    if (el.id === EBML.seekHead) {
      for (const s of ebml(b, 0, b.length)) {
        if (s.id !== EBML.seek) continue;
        let sidv = 0, spos = -1;
        for (const f of ebml(b, s.start, s.end)) {
          if (f.id === EBML.seekId) sidv = b.readUIntBE(f.start, Math.min(6, f.end - f.start));
          else if (f.id === EBML.seekPos) spos = ebUint(b, f);
        }
        if (spos >= 0 && [EBML.info, EBML.tracks, EBML.tags].includes(sidv)) wanted.set(segStart + spos, sidv);
      }
    } else if (el.id === EBML.info) {
      let scale = 1e6, dur;
      for (const f of ebml(b, 0, b.length)) {
        if (f.id === 0x2ad7b1) scale = ebUint(b, f) || 1e6;
        else if (f.id === 0x4489) dur = ebFloat(b, f);
        else if (f.id === 0x7ba9) put(info, 'title', ebStr(b, f));
        else if (f.id === 0x5741) put(info, 'software', ebStr(b, f));
        else if (f.id === 0x4461 && f.end - f.start === 8) {
          const ms = Date.UTC(2001, 0, 1) + Number(b.readBigInt64BE(f.start) / 1000000n);
          if (ms > Date.UTC(2001, 0, 2) && ms < Date.now() + 366 * 86400000) put(info, 'created', new Date(ms).toISOString());
        }
      }
      if (dur > 0) info.duration = dur * scale / 1e9;
    } else if (el.id === EBML.tracks) {
      for (const t of ebml(b, 0, b.length)) {
        if (t.id !== 0xae) continue;
        let type = 0, codec = '', frameNs = 0;
        const sub = {};
        for (const f of ebml(b, t.start, t.end)) {
          if (f.id === 0x83) type = ebUint(b, f);
          else if (f.id === 0x86) codec = ebStr(b, f);
          else if (f.id === 0x23e383) frameNs = ebUint(b, f);
          else if (f.id === 0xe0 || f.id === 0xe1) for (const g of ebml(b, f.start, f.end)) sub[g.id] = g;
        }
        if (type === 1 && info.videoCodec === undefined) {
          info.videoCodec = MKV_CODECS[codec] || codec || undefined;
          if (sub[0xb0] && sub[0xba]) { info.width = ebUint(b, sub[0xb0]); info.height = ebUint(b, sub[0xba]); }
          if (frameNs) info.fps = Math.round(1e9 / frameNs * 100) / 100;
        } else if (type === 2 && info.audioCodec === undefined) {
          info.audioCodec = MKV_CODECS[codec] || codec || undefined;
          if (sub[0xb5]) info.sampleRate = Math.round(ebFloat(b, sub[0xb5]));
          if (sub[0x9f]) info.channels = ebUint(b, sub[0x9f]);
        }
      }
    } else if (el.id === EBML.tags) {
      const simple = (s) => {
        let name = '', value = '';
        for (const f of ebml(b, s.start, s.end)) { if (f.id === 0x45a3) name = ebStr(b, f).toUpperCase(); else if (f.id === 0x4487) value = ebStr(b, f); }
        const k = { TITLE: 'title', ARTIST: 'artist', ALBUM: 'album', GENRE: 'genre', COMMENT: 'comment', DESCRIPTION: 'description',
          COPYRIGHT: 'copyright', ENCODER: 'software', DATE_RECORDED: 'year', DATE_RELEASED: 'year', COMPOSER: 'composer' }[name];
        if (k) put(info, k, value);
      };
      for (const tag of ebml(b, 0, b.length)) if (tag.id === 0x7373) for (const s of ebml(b, tag.start, tag.end)) if (s.id === 0x67c8) simple(s);
    }
  };
  let pos = segStart;
  const segEnd = ssz.unknown ? r.size : Math.min(r.size, segStart + ssz.value);
  for (let step = 0; step < 200 && pos < segEnd; step++) {
    const el = await visit(pos);
    if (!el || el.id === EBML.cluster) break;
    await handle(el);
    pos = el.dataPos + el.size;
  }
  for (const p of wanted.keys()) { const el = await visit(p); if (el) await handle(el); }
  if (info.duration > 0) info.bitrate = Math.round(r.size * 8 / info.duration);
}

// ---------- audio ----------
function vorbisComments(b, o, info) {
  try {
    const vendorLen = b.readUInt32LE(o); o += 4 + vendorLen;
    const n = b.readUInt32LE(o); o += 4;
    for (let i = 0; i < n && i < 1000 && o + 4 <= b.length; i++) {
      const len = b.readUInt32LE(o); o += 4;
      if (o + len > b.length) break;
      const s = b.toString('utf8', o, o + len); o += len;
      const eq = s.indexOf('=');
      if (eq < 0) continue;
      const key = s.slice(0, eq).toUpperCase(), value = s.slice(eq + 1);
      const k = { TITLE: 'title', ARTIST: 'artist', ALBUM: 'album', ALBUMARTIST: 'albumArtist', 'ALBUM ARTIST': 'albumArtist', GENRE: 'genre',
        DATE: 'year', YEAR: 'year', COMMENT: 'comment', DESCRIPTION: 'description', COMPOSER: 'composer', COPYRIGHT: 'copyright', ENCODER: 'software' }[key];
      if (k) put(info, k, value);
      else if (key === 'TRACKNUMBER') put(info, 'track', value);
    }
  } catch { /* truncated */ }
}

async function parseFlac(r, info) {
  info.format = 'FLAC'; info.audioCodec = 'FLAC';
  let p = 4;
  for (let step = 0; step < 128 && p + 4 <= r.size; step++) {
    const h = await r.read(p, 4);
    if (h.length < 4) return;
    const last = h[0] & 0x80, type = h[0] & 0x7f, len = h.readUIntBE(1, 3);
    if (type === 0) {
      const d = await r.read(p + 4, 18);
      if (d.length === 18) {
        const sr = (d[10] << 12) | (d[11] << 4) | (d[12] >> 4);
        const total = (d[13] & 15) * 2 ** 32 + d.readUInt32BE(14);
        info.sampleRate = sr; info.channels = ((d[12] >> 1) & 7) + 1; info.bitsPerSample = (((d[12] & 1) << 4) | (d[13] >> 4)) + 1;
        if (sr && total) { info.duration = total / sr; info.bitrate = Math.round(r.size * 8 / info.duration); }
      }
    } else if (type === 4 && len < LIMIT_BOX) {
      vorbisComments(await r.read(p + 4, len), 0, info);
    }
    if (last) return;
    p += 4 + len;
  }
}

async function parseOgg(r, info) {
  info.format = 'Ogg';
  // The identification and comment headers are in the first pages. Page headers are stripped so that a comment
  // packet spanning several pages is read whole.
  const raw = await r.read(0, Math.min(r.size, 512 * 1024));
  const parts = [];
  for (let o = 0; o + 27 <= raw.length && raw.toString('latin1', o, o + 4) === 'OggS';) {
    const segs = raw[o + 26];
    let len = 0;
    for (let i = 0; i < segs; i++) len += raw[o + 27 + i] ?? 0;
    const body = o + 27 + segs;
    parts.push(raw.subarray(body, Math.min(raw.length, body + len)));
    o = body + len;
  }
  const b = Buffer.concat(parts);
  let rate = 0, preSkip = 0;
  let at = b.indexOf('OpusHead', 0, 'latin1');
  if (at >= 0) {
    info.audioCodec = 'Opus'; info.channels = b[at + 9]; preSkip = b.readUInt16LE(at + 10); rate = 48000;
    info.sampleRate = b.readUInt32LE(at + 12) || 48000;
    const tags = b.indexOf('OpusTags', at, 'latin1');
    if (tags >= 0) vorbisComments(b, tags + 8, info);
  } else if ((at = b.indexOf('\x01vorbis', 0, 'latin1')) >= 0) {
    info.audioCodec = 'Vorbis'; info.channels = b[at + 11]; rate = b.readUInt32LE(at + 12); info.sampleRate = rate;
    const tags = b.indexOf('\x03vorbis', at, 'latin1');
    if (tags >= 0) vorbisComments(b, tags + 7, info);
  } else if ((at = b.indexOf('\x80theora', 0, 'latin1')) >= 0) {
    info.videoCodec = 'Theora';
  }
  // Duration: the granule position of the last page.
  if (rate) {
    const tailLen = Math.min(r.size, 64 * 1024);
    const tail = await r.read(r.size - tailLen, tailLen);
    const last = tail.lastIndexOf('OggS', tail.length - 4, 'latin1');
    if (last >= 0 && last + 14 <= tail.length) {
      const g = Number(tail.readBigInt64LE(last + 6));
      if (g > 0) { info.duration = (g - preSkip) / rate; info.bitrate = Math.round(r.size * 8 / info.duration); }
    }
  }
}

async function parseWav(r, info) {
  info.format = 'WAV';
  let p = 12, byteRate = 0;
  for (let step = 0; step < 200 && p + 8 <= r.size; step++) {
    const h = await r.read(p, 8);
    if (h.length < 8) return;
    const type = fourcc(h, 0), len = h.readUInt32LE(4);
    if (type === 'fmt ') {
      const d = await r.read(p + 8, 16);
      const fmt = d.readUInt16LE(0);
      info.audioCodec = fmt === 1 || fmt === 0xfffe ? 'PCM' : fmt === 3 ? 'PCM (float)' : fmt === 0x55 ? 'MP3' : fmt === 2 ? 'ADPCM' : `0x${fmt.toString(16)}`;
      info.channels = d.readUInt16LE(2); info.sampleRate = d.readUInt32LE(4); byteRate = d.readUInt32LE(8); info.bitsPerSample = d.readUInt16LE(14);
    } else if (type === 'data') {
      if (byteRate) { info.duration = Math.min(len, r.size - p - 8) / byteRate; info.bitrate = byteRate * 8; }
    } else if (type === 'LIST' && len < 1024 * 1024) {
      const d = await r.read(p + 8, len);
      if (d.toString('latin1', 0, 4) === 'INFO') {
        let o = 4;
        while (o + 8 <= d.length) {
          const id = fourcc(d, o), n = d.readUInt32LE(o + 4);
          const text = utf8OrLatin1(d.subarray(o + 8, Math.min(d.length, o + 8 + n)));
          const k = { INAM: 'title', IART: 'artist', IPRD: 'album', ICMT: 'comment', IGNR: 'genre', ICRD: 'year', ISFT: 'software', ICOP: 'copyright', ITRK: 'track' }[id];
          if (k) put(info, k, text);
          o += 8 + n + (n & 1);
        }
      }
    }
    p += 8 + len + (len & 1);
  }
}

// MP3: ID3v2 at the start (or ID3v1 at the end), then the first MPEG frame for bitrate/sample rate and,
// through its Xing/VBRI header, the exact duration of a VBR file.
const MP3_BITRATES = {
  '1-3': [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  '1-2': [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  '2-3': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
function id3Text(d) {
  const enc = d[0], body = d.subarray(1);
  let s = enc === 1 ? utf16(body, false) : enc === 2 ? utf16(body, true) : enc === 3 ? body.toString('utf8') : body.toString('latin1');
  s = s.split('\0').filter(Boolean)[0] || '';
  return s;
}
function id3Comment(d) {
  const enc = d[0], body = d.subarray(4); // encoding, language (3), short description \0 text
  const wide = enc === 1 || enc === 2;
  let i = 0;
  if (wide) { while (i + 1 < body.length && (body[i] || body[i + 1])) i += 2; i += 2; } else { while (i < body.length && body[i]) i++; i += 1; }
  const text = body.subarray(i);
  return enc === 1 ? utf16(text, false) : enc === 2 ? utf16(text, true) : enc === 3 ? text.toString('utf8') : text.toString('latin1');
}
async function parseMp3(r, info) {
  info.format = 'MP3'; info.audioCodec = 'MP3';
  let audioStart = 0;
  const h = await r.read(0, 10);
  if (h.toString('latin1', 0, 3) === 'ID3') {
    const ver = h[3], flags = h[5];
    const size = ((h[6] & 0x7f) << 21) | ((h[7] & 0x7f) << 14) | ((h[8] & 0x7f) << 7) | (h[9] & 0x7f);
    audioStart = 10 + size + (flags & 0x10 ? 10 : 0);
    // Frames are read one by one so a large cover picture is skipped, not read.
    let p = 10;
    if (flags & 0x40 && ver >= 3) { // extended header: its size includes itself in v2.4, not in v2.3
      const e = await r.read(p, 4);
      p += ver === 4 ? ((e[0] & 0x7f) << 21) | ((e[1] & 0x7f) << 14) | ((e[2] & 0x7f) << 7) | (e[3] & 0x7f) : 4 + e.readUInt32BE(0);
    }
    const hdrLen = ver === 2 ? 6 : 10;
    for (let step = 0; step < 500 && p + hdrLen <= 10 + size; step++) {
      const fh = await r.read(p, hdrLen);
      if (fh.length < hdrLen || fh[0] === 0) break;
      const id = fh.toString('latin1', 0, ver === 2 ? 3 : 4);
      const len = ver === 2 ? fh.readUIntBE(3, 3)
        : ver === 4 ? ((fh[4] & 0x7f) << 21) | ((fh[5] & 0x7f) << 14) | ((fh[6] & 0x7f) << 7) | (fh[7] & 0x7f) : fh.readUInt32BE(4);
      if (!/^[A-Z0-9]{3,4}$/.test(id) || len <= 0) break;
      const fflags = ver === 2 ? 0 : fh.readUInt16BE(8);
      const k = {
        TIT2: 'title', TT2: 'title', TPE1: 'artist', TP1: 'artist', TPE2: 'albumArtist', TP2: 'albumArtist', TALB: 'album', TAL: 'album',
        TCON: 'genre', TCO: 'genre', TRCK: 'track', TRK: 'track', TYER: 'year', TYE: 'year', TDRC: 'year', TCOM: 'composer', TCM: 'composer',
        TCOP: 'copyright', TCR: 'copyright', TSSE: 'software', TSS: 'software', TENC: 'software', TEN: 'software', COMM: 'comment', COM: 'comment',
      }[id];
      // compressed/encrypted frames (v2.3 flags 0x0080/0x0040, v2.4 0x0008/0x0004) are skipped
      const unreadable = ver === 3 ? fflags & 0xc0 : ver === 4 ? fflags & 0x0c : 0;
      if (k && !unreadable && len < 64 * 1024) {
        const d = await r.read(p + hdrLen, len);
        let v = k === 'comment' ? id3Comment(d) : id3Text(d);
        if (k === 'genre') v = v.replace(/^\((\d+)\)/, '').trim() || v;
        put(info, k, v);
      }
      p += hdrLen + len;
    }
  } else if (r.size > 128) {
    const t = await r.read(r.size - 128, 128);
    if (t.toString('latin1', 0, 3) === 'TAG') {
      const f = (a, b) => utf8OrLatin1(t.subarray(a, b)).replace(/\0.*$/s, '');
      put(info, 'title', f(3, 33)); put(info, 'artist', f(33, 63)); put(info, 'album', f(63, 93)); put(info, 'year', f(93, 97));
      put(info, 'comment', f(97, t[125] === 0 ? 125 : 127));
    }
  }
  // First frame header after the tag.
  const buf = await r.read(audioStart, Math.min(64 * 1024, Math.max(0, r.size - audioStart)));
  for (let i = 0; i + 4 <= buf.length; i++) {
    if (buf[i] !== 0xff || (buf[i + 1] & 0xe0) !== 0xe0) continue;
    const verBits = (buf[i + 1] >> 3) & 3, layerBits = (buf[i + 1] >> 1) & 3;
    const brIdx = buf[i + 2] >> 4, srIdx = (buf[i + 2] >> 2) & 3, mode = buf[i + 3] >> 6;
    if (verBits === 1 || layerBits === 0 || brIdx === 0 || brIdx === 15 || srIdx === 3) continue;
    const mpeg1 = verBits === 3, layer = 4 - layerBits;
    const sr = [44100, 48000, 32000][srIdx] / (mpeg1 ? 1 : verBits === 2 ? 2 : 4);
    const table = MP3_BITRATES[mpeg1 ? `1-${layer}` : '2-3'];
    if (!table) break;
    if (layer !== 3) info.audioCodec = layer === 2 ? 'MP2' : 'MP1';
    info.sampleRate = sr; info.channels = mode === 3 ? 1 : 2;
    const spf = layer === 1 ? 384 : layer === 3 && !mpeg1 ? 576 : 1152;
    const side = layer !== 3 ? 0 : mpeg1 ? (mode === 3 ? 17 : 32) : (mode === 3 ? 9 : 17);
    const x = i + 4 + side;
    let frames = 0;
    if (x + 12 <= buf.length && /^(Xing|Info)$/.test(buf.toString('latin1', x, x + 4)) && buf.readUInt32BE(x + 4) & 1) frames = buf.readUInt32BE(x + 8);
    else if (i + 36 + 18 <= buf.length && buf.toString('latin1', i + 36, i + 40) === 'VBRI') frames = buf.readUInt32BE(i + 36 + 14);
    const audioBytes = r.size - audioStart - i;
    if (frames) { info.duration = frames * spf / sr; info.bitrate = Math.round(audioBytes * 8 / info.duration); }
    else { info.bitrate = table[brIdx] * 1000; info.duration = audioBytes * 8 / info.bitrate; }
    break;
  }
}

// ---------- entry point ----------
async function readMediaInfo(r, mime) {
  const info = {};
  if (!r.size) return info;
  const h = await r.read(0, Math.min(r.size, 16));
  const s4 = h.toString('latin1', 0, 4), s8 = h.toString('latin1', 4, 8);
  try {
    if (h[0] === 0xff && h[1] === 0xd8) await parseJpeg(r, info);
    else if (h.toString('latin1', 1, 4) === 'PNG') await parsePng(r, info);
    else if (s4 === 'RIFF' && h.toString('latin1', 8, 12) === 'WEBP') await parseRiffWebp(r, info);
    else if (s4 === 'RIFF' && h.toString('latin1', 8, 12) === 'WAVE') await parseWav(r, info);
    else if (s4 === 'GIF8') { info.format = 'GIF'; info.width = h.readUInt16LE(6); info.height = h.readUInt16LE(8); }
    else if (h[0] === 0x42 && h[1] === 0x4d && r.size > 26) {
      const d = await r.read(0, 26);
      info.format = 'BMP'; info.width = d.readInt32LE(18); info.height = Math.abs(d.readInt32LE(22));
    } else if (['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot'].includes(s8)) await parseIsoBmff(r, info);
    else if (h.readUInt32BE(0) === 0x1a45dfa3) await parseMatroska(r, info);
    else if (s4 === 'fLaC') await parseFlac(r, info);
    else if (s4 === 'OggS') await parseOgg(r, info);
    else if (s4.startsWith('ID3') || mime === 'audio/mpeg') await parseMp3(r, info);
  } catch {
    // Malformed or truncated metadata: keep whatever was found before it.
  }
  if (info.orientation >= 5 && info.width && info.height) [info.width, info.height] = [info.height, info.width];
  delete info.orientation;
  if (!(info.duration > 0) || !Number.isFinite(info.duration)) delete info.duration;
  if (!(info.bitrate > 0) || !Number.isFinite(info.bitrate)) delete info.bitrate;
  if (!(info.width > 0 && info.height > 0)) { delete info.width; delete info.height; }
  if (info.lensMake && info.lens && info.lens.startsWith(info.lensMake)) delete info.lensMake;
  return info;
}

module.exports = { readMediaInfo };
