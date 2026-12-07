// Builds grid thumbnails off the main thread: fetch, decode, scale/crop to W x H and JPEG-encode, so filling a page
// of thumbnails in the background does not make scrolling stutter.
//   { op: 'url', url, mime, embedded } -> fetch an image (or its embedded EXIF preview when `embedded`) and cover it
//   { op: 'bitmap', bitmap }           -> cover an ImageBitmap decoded elsewhere (HEIC, a video frame)
// Answers { id, blob, width, animated } or { id, error, status?, animated? }.
const W = 480, H = 270;

// Draws `bmp` (stored with EXIF `orientation`) to cover W x H; resolves to a JPEG Blob.
function cover(bmp, orientation = 1) {
  const canvas = new OffscreenCanvas(W, H);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
  const sw = bmp.width, sh = bmp.height, swap = orientation >= 5; // 5-8 are rotated by 90 degrees
  const scale = Math.max(W / (swap ? sh : sw), H / (swap ? sw : sh));
  ctx.translate(W / 2, H / 2);
  ctx.scale(scale, scale);
  const [rot, flip] = [[0, 1], [0, -1], [180, 1], [180, -1], [90, -1], [90, 1], [270, -1], [270, 1]][orientation - 1] || [0, 1];
  ctx.rotate((rot * Math.PI) / 180);
  ctx.scale(flip, 1);
  ctx.drawImage(bmp, -sw / 2, -sh / 2, sw, sh);
  return canvas.convertToBlob({ type: 'image/jpeg', quality: 0.82 });
}

// Formats that can hold an animation. GIF is assumed animated when the browser cannot tell.
const ANIMATABLE = new Set(['image/gif', 'image/webp', 'image/png', 'image/apng', 'image/avif']);
async function isAnimated(blob, mime) {
  if (!ANIMATABLE.has(mime)) return false;
  if (typeof ImageDecoder === 'function') {
    let d;
    try {
      d = new ImageDecoder({ data: await blob.arrayBuffer(), type: mime });
      await d.tracks.ready;
      const t = d.tracks.selectedTrack;
      return !!t && (t.animated || t.frameCount > 1);
    } catch { /* fall through */ } finally { try { d?.close(); } catch { /* ignore */ } }
  }
  return mime === 'image/gif';
}

self.onmessage = async ({ data }) => {
  const { id } = data;
  let animated = false;
  try {
    if (data.op === 'bitmap') {
      try { self.postMessage({ id, blob: await cover(data.bitmap) }); } finally { data.bitmap.close(); }
      return;
    }
    const res = await fetch(data.url);
    if (!res.ok) { self.postMessage({ id, error: 'http', status: res.status }); return; }
    const orientation = data.embedded ? Number(res.headers.get('X-Orientation')) || 1 : 1;
    const blob = await res.blob();
    if (!data.embedded) animated = await isAnimated(blob, data.mime);
    // The embedded preview carries no EXIF of its own: its orientation comes from the header and is applied here.
    const bmp = await createImageBitmap(blob, data.embedded ? { imageOrientation: 'none' } : {});
    try {
      const width = orientation >= 5 ? bmp.height : bmp.width;
      self.postMessage({ id, blob: await cover(bmp, orientation), width, animated });
    } finally { bmp.close(); }
  } catch (e) {
    self.postMessage({ id, error: String(e?.message || e), animated });
  }
};
