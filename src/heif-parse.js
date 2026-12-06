// Minimal HEIF (ISO/IEC 23008-12) container reader: finds the primary image and its embedded thumbnail, their HEVC
// tiles, decoder configuration (hvcC), colour info (colr nclx) and display transforms (clap/irot/imir), without
// decoding anything. Also writes a tiny single-image HEIF so libheif can decode just the embedded thumbnail.
//
// Only what iPhone/Android cameras produce is handled (hvc1 images and grids of hvc1 tiles); anything else returns
// null for that image and the caller falls back to decoding the whole file with libheif.

const fourcc = (v, o) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));

function* boxes(v, start, end) {
  let o = start;
  while (o + 8 <= end) {
    let size = v.getUint32(o), hdr = 8;
    const type = fourcc(v, o + 4);
    if (size === 1) { size = Number(v.getBigUint64(o + 8)); hdr = 16; } else if (size === 0) size = end - o;
    if (size < hdr || o + size > end) throw new Error(`HEIF: bad box ${type}`);
    yield { type, start: o + hdr, end: o + size };
    o += size;
  }
}

// HEVCDecoderConfigurationRecord -> WebCodecs codec string, e.g. "hvc1.1.6.L93.B0".
function hevcCodec(c) {
  const space = c[1] >> 6, tier = (c[1] >> 5) & 1, profile = c[1] & 31;
  let compat = ((c[2] << 24) | (c[3] << 16) | (c[4] << 8) | c[5]) >>> 0, rev = 0;
  for (let i = 0; i < 32; i++) { rev = (rev << 1) | (compat & 1); compat >>>= 1; }
  const cons = [...c.subarray(6, 12)];
  while (cons.length && cons[cons.length - 1] === 0) cons.pop();
  return `hvc1.${['', 'A', 'B', 'C'][space]}${profile}.${(rev >>> 0).toString(16).toUpperCase()}.${tier ? 'H' : 'L'}${c[12]}`
    + cons.map((b) => `.${b.toString(16).toUpperCase()}`).join('');
}

// ISO/IEC 23091-2 code points -> WebCodecs VideoColorSpace names (null = unknown, keep the bitstream's value).
const PRIMARIES = { 1: 'bt709', 5: 'bt470bg', 6: 'smpte170m', 9: 'bt2020', 12: 'smpte432' };
const TRANSFER = { 1: 'bt709', 6: 'smpte170m', 8: 'linear', 13: 'iec61966-2-1', 16: 'pq', 18: 'hlg' };
const MATRIX = { 0: 'rgb', 1: 'bt709', 5: 'bt470bg', 6: 'smpte170m', 9: 'bt2020-ncl' };

export function parseHeif(buffer) {
  const v = new DataView(buffer), u8 = new Uint8Array(buffer);
  let meta = null;
  for (const b of boxes(v, 0, v.byteLength)) if (b.type === 'meta') { meta = b; break; }
  if (!meta) throw new Error('HEIF: no meta box');

  const items = new Map();
  const item = (id) => {
    if (!items.has(id)) items.set(id, { id, type: '', props: [], extents: null, method: 0, dimg: [], thmbFor: [] });
    return items.get(id);
  };
  let primaryId = null, idat = null;
  const ipco = [], ipma = [];
  for (const b of boxes(v, meta.start + 4, meta.end)) {
    const ver = v.getUint8(b.start);
    if (b.type === 'pitm') {
      primaryId = ver ? v.getUint32(b.start + 4) : v.getUint16(b.start + 4);
    } else if (b.type === 'iinf') {
      for (const e of boxes(v, b.start + 4 + (ver ? 4 : 2), b.end)) {
        const ev = v.getUint8(e.start);
        if (e.type !== 'infe' || ev < 2) continue;
        let p = e.start + 4;
        const id = ev === 2 ? v.getUint16(p) : v.getUint32(p);
        p += (ev === 2 ? 2 : 4) + 2; // item_ID, item_protection_index
        item(id).type = fourcc(v, p);
      }
    } else if (b.type === 'iloc') {
      let p = b.start + 4;
      const rd = (n) => { let x = 0; for (let k = 0; k < n; k++) x = x * 256 + v.getUint8(p++); return x; };
      const s1 = rd(1), s2 = rd(1);
      const offSize = s1 >> 4, lenSize = s1 & 15, baseSize = s2 >> 4, idxSize = ver > 0 ? s2 & 15 : 0;
      const count = rd(ver < 2 ? 2 : 4);
      for (let i = 0; i < count; i++) {
        const it = item(rd(ver < 2 ? 2 : 4));
        it.method = ver > 0 ? rd(2) & 15 : 0;
        rd(2); // data_reference_index
        const base = rd(baseSize), n = rd(2);
        it.extents = [];
        for (let j = 0; j < n; j++) { rd(idxSize); const off = rd(offSize); it.extents.push([base + off, rd(lenSize)]); }
      }
    } else if (b.type === 'iref') {
      for (const r of boxes(v, b.start + 4, b.end)) {
        let p = r.start;
        const rd = () => { const x = ver ? v.getUint32(p) : v.getUint16(p); p += ver ? 4 : 2; return x; };
        const from = rd(), n = v.getUint16(p), to = [];
        p += 2;
        for (let j = 0; j < n; j++) to.push(rd());
        if (r.type === 'dimg') item(from).dimg = to;
        else if (r.type === 'thmb') item(from).thmbFor = to;
      }
    } else if (b.type === 'iprp') {
      for (const c of boxes(v, b.start, b.end)) {
        if (c.type === 'ipco') for (const p of boxes(v, c.start, c.end)) ipco.push(p);
        else if (c.type === 'ipma') ipma.push(c);
      }
    } else if (b.type === 'idat') idat = b;
  }
  for (const c of ipma) {
    const ver = v.getUint8(c.start), flags = v.getUint32(c.start) & 0xffffff;
    let p = c.start + 4;
    const n = v.getUint32(p);
    p += 4;
    for (let i = 0; i < n; i++) {
      const id = ver < 1 ? v.getUint16(p) : v.getUint32(p);
      p += ver < 1 ? 2 : 4;
      const cnt = v.getUint8(p++);
      for (let j = 0; j < cnt; j++) {
        let idx;
        if (flags & 1) { idx = v.getUint16(p) & 0x7fff; p += 2; } else { idx = v.getUint8(p) & 0x7f; p += 1; }
        if (idx && ipco[idx - 1]) item(id).props.push(ipco[idx - 1]);
      }
    }
  }

  const prop = (it, type) => it.props.find((p) => p.type === type);
  function itemData(it) {
    if (!it.extents?.length || it.method > 1 || (it.method === 1 && !idat)) throw new Error('HEIF: unsupported item location');
    const origin = it.method === 1 ? idat.start : 0, limit = it.method === 1 ? idat.end : u8.length;
    const parts = it.extents.map(([off, len]) => {
      const s = origin + off, e = len ? s + len : limit;
      if (e > limit) throw new Error('HEIF: item data out of range');
      return u8.subarray(s, e);
    });
    if (parts.length === 1) return parts[0];
    const out = new Uint8Array(parts.reduce((n, x) => n + x.length, 0));
    let o = 0;
    for (const x of parts) { out.set(x, o); o += x.length; }
    return out;
  }
  function ispe(it) {
    const p = prop(it, 'ispe');
    return p ? [v.getUint32(p.start + 4), v.getUint32(p.start + 8)] : null;
  }
  function colorSpace(it) {
    const p = it.props.find((x) => x.type === 'colr' && fourcc(v, x.start) === 'nclx');
    if (!p) return null;
    return {
      primaries: PRIMARIES[v.getUint16(p.start + 4)] ?? null,
      transfer: TRANSFER[v.getUint16(p.start + 6)] ?? null,
      matrix: MATRIX[v.getUint16(p.start + 8)] ?? null,
      fullRange: !!(v.getUint8(p.start + 10) & 0x80),
    };
  }
  function transforms(it) {
    const out = [];
    for (const p of it.props) {
      if (p.type === 'irot') out.push({ type: 'irot', angle: v.getUint8(p.start) & 3 });
      else if (p.type === 'imir') out.push({ type: 'imir', axis: v.getUint8(p.start) & 1 });
      else if (p.type === 'clap') {
        const f = (k) => v.getInt32(p.start + 4 * k) / (v.getInt32(p.start + 4 * k + 4) || 1);
        out.push({ type: 'clap', width: f(0), height: f(2), offX: f(4), offY: f(6) });
      }
    }
    return out;
  }
  // -> { codec, hvcC, tiles: Uint8Array[], cols, rows, tileW, tileH, width, height, color, transforms } or null
  function describe(id) {
    const it = items.get(id);
    if (!it) return null;
    try {
      let tileItems, cols = 1, rows = 1, width, height;
      if (it.type === 'grid') {
        const d = itemData(it), dv = new DataView(d.buffer, d.byteOffset, d.byteLength), big = d[1] & 1;
        rows = d[2] + 1; cols = d[3] + 1;
        width = big ? dv.getUint32(4) : dv.getUint16(4);
        height = big ? dv.getUint32(8) : dv.getUint16(6);
        tileItems = it.dimg.map((t) => items.get(t));
        if (tileItems.length !== rows * cols || tileItems.some((t) => t?.type !== 'hvc1')) return null;
      } else if (it.type === 'hvc1') {
        [width, height] = ispe(it) || [];
        tileItems = [it];
      } else return null;
      const first = tileItems[0], hv = prop(first, 'hvcC'), [tileW, tileH] = ispe(first) || [];
      if (!hv || !width || !height || !tileW) return null;
      const hvcC = u8.slice(hv.start, hv.end);
      return {
        id, codec: hevcCodec(hvcC), hvcC, tiles: tileItems.map(itemData), cols, rows, tileW, tileH, width, height,
        color: colorSpace(first) || colorSpace(it), transforms: transforms(it),
      };
    } catch { return null; }
  }

  if (primaryId == null) throw new Error('HEIF: no primary item');
  const primary = describe(primaryId);
  // The largest thumbnail of the primary image.
  let thumb = null;
  for (const it of items.values()) {
    if (!it.thmbFor.includes(primaryId)) continue;
    const t = describe(it.id);
    if (t && (!thumb || t.width * t.height > thumb.width * thumb.height)) thumb = t;
  }
  // Some writers put irot/imir only on the primary image. If the thumbnail has none and is stored the same way
  // up as the primary (both landscape or both portrait before transforms), it needs the same transforms.
  if (thumb && primary && !thumb.transforms.length && primary.transforms.length
    && (thumb.width >= thumb.height) === (primary.width >= primary.height)) {
    thumb.transforms = primary.transforms.filter((t) => t.type !== 'clap');
  }
  return { primary, thumb };
}

// ---------- writer: a single-tile image (e.g. the embedded thumbnail) as a stand-alone HEIF file ----------
const enc = new TextEncoder();
const cat = (parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const u16 = (x) => Uint8Array.of(x >> 8, x & 255);
const u32 = (x) => Uint8Array.of(x >>> 24, (x >> 16) & 255, (x >> 8) & 255, x & 255);
const box = (type, ...parts) => { const body = cat(parts); return cat([u32(8 + body.length), enc.encode(type), body]); };
const fullBox = (type, ver, flags, ...parts) => box(type, Uint8Array.of(ver, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255), ...parts);

export function singleImageHeif(img) {
  if (img.tiles.length !== 1) throw new Error('HEIF: not a single-tile image');
  const data = img.tiles[0];
  const props = [box('hvcC', img.hvcC), fullBox('ispe', 0, 0, u32(img.width), u32(img.height))];
  for (const t of img.transforms) {
    if (t.type === 'irot') props.push(box('irot', Uint8Array.of(t.angle)));
    else if (t.type === 'imir') props.push(box('imir', Uint8Array.of(t.axis)));
  }
  const ipma = fullBox('ipma', 0, 0, u32(1), u16(1), Uint8Array.of(props.length, ...props.map((_, i) => 0x80 | (i + 1))));
  const ftyp = box('ftyp', enc.encode('heic'), u32(0), enc.encode('mif1'), enc.encode('heic'));
  const metaBox = (offset) => fullBox('meta', 0, 0,
    fullBox('hdlr', 0, 0, u32(0), enc.encode('pict'), u32(0), u32(0), u32(0), Uint8Array.of(0)),
    fullBox('pitm', 0, 0, u16(1)),
    fullBox('iloc', 0, 0, Uint8Array.of(0x44, 0x00), u16(1), u16(1), u16(0), u16(1), u32(offset), u32(data.length)),
    fullBox('iinf', 0, 0, u16(1), fullBox('infe', 2, 0, u16(1), u16(0), enc.encode('hvc1'), Uint8Array.of(0))),
    box('iprp', box('ipco', ...props), ipma));
  const meta = metaBox(ftyp.length + metaBox(0).length + 8);
  return cat([ftyp, meta, box('mdat', data)]).buffer;
}
