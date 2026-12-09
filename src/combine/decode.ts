import { convertIndexedToRgb, decode as decodePng, hasPngSignature } from 'fast-png';

/** An image as straight (non-premultiplied) RGBA floats in 0..1. */
export interface Img {
  width: number;
  height: number;
  data: Float32Array; // RGBA, length = width * height * 4
  /** True when the file has an alpha channel that is not fully opaque. */
  hasAlpha: boolean;
  /** Bits per channel in the source file. */
  depth: number;
  format: string;
}

/**
 * Decodes an image exactly, with no color management and no alpha
 * premultiplication. PNGs are decoded in JS (fast-png) because a canvas would
 * premultiply alpha and change color values; other formats go through the
 * browser's decoder with color conversion turned off.
 */
export async function decodeImage(file: Blob): Promise<Img> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (hasPngSignature(bytes)) {
    try {
      return fromPng(bytes);
    } catch (err) {
      console.warn('fast-png could not decode, falling back to the browser:', err);
    }
  }
  return fromBrowser(file);
}

function fromPng(bytes: Uint8Array): Img {
  const png = decodePng(bytes);
  let src: ArrayLike<number> = png.data;
  let channels = png.channels;
  let depth: number = png.depth;
  if (png.palette) {
    src = convertIndexedToRgb(png);
    channels = png.transparency ? 4 : 3;
    depth = 8;
  }
  if (depth !== 8 && depth !== 16) throw new Error(`Unsupported PNG bit depth ${depth}`);
  const max = depth === 16 ? 65535 : 255;
  const n = png.width * png.height;
  const data = new Float32Array(n * 4);
  let hasAlpha = false;
  for (let i = 0; i < n; i++) {
    const s = i * channels;
    let r: number, g: number, b: number, a: number;
    if (channels === 1 || channels === 2) {
      r = g = b = src[s];
      a = channels === 2 ? src[s + 1] : max;
    } else {
      r = src[s];
      g = src[s + 1];
      b = src[s + 2];
      a = channels === 4 ? src[s + 3] : max;
    }
    if (a !== max) hasAlpha = true;
    const o = i * 4;
    data[o] = r / max;
    data[o + 1] = g / max;
    data[o + 2] = b / max;
    data[o + 3] = a / max;
  }
  return { width: png.width, height: png.height, data, hasAlpha, depth, format: `PNG ${depth}-bit` };
}

async function fromBrowser(file: Blob): Promise<Img> {
  const bitmap = await createImageBitmap(file, {
    premultiplyAlpha: 'none',
    colorSpaceConversion: 'none',
    imageOrientation: 'none',
  });
  const { width, height } = bitmap;
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const px = ctx.getImageData(0, 0, width, height).data;
  const data = new Float32Array(px.length);
  let hasAlpha = false;
  for (let i = 0; i < px.length; i++) {
    data[i] = px[i] / 255;
    if ((i & 3) === 3 && px[i] !== 255) hasAlpha = true;
  }
  const format = (file.type.split('/')[1] ?? 'image').toUpperCase();
  return { width, height, data, hasAlpha, depth: 8, format: `${format} 8-bit` };
}
