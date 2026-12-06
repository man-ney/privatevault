// Decodes HEIC/HEIF with libheif compiled to WebAssembly (the .wasm is inlined in the bundle).
// Message in:  { id, buffer: ArrayBuffer, maxSide?: number }
// Message out: { id, bitmap: ImageBitmap } (transferred) or { id, error }
import buildLibheif from 'libheif-js/libheif-wasm/libheif-bundle.mjs';

const libheif = buildLibheif();

async function decode(buffer) {
  const decoder = new libheif.HeifDecoder();
  let images = [];
  try {
    images = decoder.decode(new Uint8Array(buffer));
    if (!images.length) throw new Error('HEIF image not found');
    // Grid tiles that are not marked hidden can come before the primary image.
    const image = images.find((img) => img.is_primary()) || images[0];
    const width = image.get_width(), height = image.get_height();
    const out = new ImageData(width, height);
    new Uint32Array(out.data.buffer).fill(0xff000000); // opaque black under any alpha
    // display() decodes later (in a setTimeout), so the images must not be freed until it has called back.
    return await new Promise((resolve, reject) => {
      image.display(out, (d) => (d ? resolve(d) : reject(new Error('HEIF processing error'))));
    });
  } finally {
    for (const img of images) img.free();
    if (decoder.decoder) libheif.heif_context_free(decoder.decoder);
  }
}

onmessage = async ({ data: { id, buffer, maxSide } }) => {
  try {
    const img = await decode(buffer);
    const scale = maxSide ? Math.min(1, maxSide / Math.max(img.width, img.height)) : 1;
    const bitmap = await createImageBitmap(img, scale < 1
      ? { resizeWidth: Math.round(img.width * scale), resizeHeight: Math.round(img.height * scale), resizeQuality: 'medium' }
      : {});
    postMessage({ id, bitmap }, [bitmap]);
  } catch (e) {
    postMessage({ id, error: String(e?.message || e) });
  }
};
