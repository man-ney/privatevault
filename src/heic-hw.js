// Hardware HEVC decoding of HEIF images with WebCodecs (Chrome/Edge 107+ on a GPU with HEVC support).
// Each tile of the image is an independent HEVC key frame: they are decoded by a VideoDecoder and drawn into place
// on a canvas, then the HEIF transforms (crop, rotation, mirror) are applied. Much faster than libheif in WASM.

const supported = new Map(); // codec string -> Promise<boolean>
let failures = 0; // consecutive decode failures; after a few, hardware decoding is not tried again

export function hwSupported(img) {
  if (failures >= 3 || typeof VideoDecoder !== 'function' || typeof OffscreenCanvas !== 'function') return Promise.resolve(false);
  let p = supported.get(img.codec);
  if (!p) {
    p = VideoDecoder.isConfigSupported({ codec: img.codec, description: img.hvcC })
      .then((r) => !!r.supported, () => false);
    supported.set(img.codec, p);
  }
  return p;
}

// The HEIF colr box (e.g. iPhone: full-range BT.601) overrides what the HEVC bitstream says. When they differ,
// the frame is re-wrapped with the right colour space so the YUV->RGB conversion matches libheif's.
async function withColor(frame, cs) {
  const fc = frame.colorSpace;
  const want = { primaries: cs.primaries ?? fc.primaries, transfer: cs.transfer ?? fc.transfer, matrix: cs.matrix ?? fc.matrix, fullRange: cs.fullRange };
  if (!frame.format || (want.primaries === fc.primaries && want.transfer === fc.transfer && want.matrix === fc.matrix && want.fullRange === fc.fullRange)) return frame;
  try {
    const buf = new Uint8Array(frame.allocationSize());
    const layout = await frame.copyTo(buf);
    return new VideoFrame(buf, {
      format: frame.format, codedWidth: frame.codedWidth, codedHeight: frame.codedHeight, visibleRect: frame.visibleRect,
      displayWidth: frame.displayWidth, displayHeight: frame.displayHeight, timestamp: frame.timestamp, layout, colorSpace: want,
    });
  } finally { frame.close(); }
}

function transform(src, t) {
  const w = src.width, h = src.height;
  if (t.type === 'clap') {
    const cw = Math.round(t.width), ch = Math.round(t.height);
    const left = Math.round(t.offX + (w - cw) / 2), top = Math.round(t.offY + (h - ch) / 2);
    if (cw <= 0 || ch <= 0 || left < 0 || top < 0 || left + cw > w || top + ch > h) return src;
    const c = new OffscreenCanvas(cw, ch);
    c.getContext('2d').drawImage(src, -left, -top);
    return c;
  }
  if (t.type === 'irot' && !t.angle) return src;
  const odd = t.type === 'irot' && t.angle & 1;
  const c = new OffscreenCanvas(odd ? h : w, odd ? w : h);
  const ctx = c.getContext('2d');
  if (t.type === 'irot') { // anti-clockwise by 90° * angle
    if (t.angle === 1) { ctx.translate(0, w); ctx.rotate(-Math.PI / 2); }
    else if (t.angle === 2) { ctx.translate(w, h); ctx.rotate(Math.PI); }
    else { ctx.translate(h, 0); ctx.rotate(Math.PI / 2); }
  // imir (as libheif and current HEIF read it): axis 0 = flip top<->bottom, 1 = flip left<->right
  } else if (t.axis === 0) { ctx.translate(0, h); ctx.scale(1, -1); }
  else { ctx.translate(w, 0); ctx.scale(-1, 1); }
  ctx.drawImage(src, 0, 0);
  return c;
}

// img: an image from parseHeif(). Returns an ImageBitmap, scaled so its longest side is at most maxSide (0 = full).
export async function hwDecode(img, maxSide = 0) {
  let canvas = new OffscreenCanvas(img.width, img.height);
  const ctx = canvas.getContext('2d');
  const draws = [];
  let error = null;
  const dec = new VideoDecoder({
    output(frame) {
      const i = frame.timestamp;
      draws.push((img.color ? withColor(frame, img.color) : Promise.resolve(frame)).then((f) => {
        try { ctx.drawImage(f, (i % img.cols) * img.tileW, Math.floor(i / img.cols) * img.tileH); } finally { f.close(); }
      }));
    },
    error(e) { error = e; },
  });
  try {
    dec.configure({ codec: img.codec, description: img.hvcC, optimizeForLatency: true });
    img.tiles.forEach((data, i) => dec.decode(new EncodedVideoChunk({ type: 'key', timestamp: i, data })));
    await dec.flush();
    await Promise.all(draws);
    if (error) throw error;
    if (draws.length !== img.tiles.length) throw new Error('HEVC decoder returned too few tiles');
    failures = 0;
  } catch (e) {
    failures++;
    throw e;
  } finally {
    if (dec.state !== 'closed') dec.close();
  }
  for (const t of img.transforms) canvas = transform(canvas, t);
  const scale = maxSide ? Math.min(1, maxSide / Math.max(canvas.width, canvas.height)) : 1;
  return createImageBitmap(canvas, scale < 1
    ? { resizeWidth: Math.round(canvas.width * scale), resizeHeight: Math.round(canvas.height * scale), resizeQuality: 'medium' }
    : {});
}
