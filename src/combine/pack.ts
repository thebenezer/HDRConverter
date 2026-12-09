import { encode as encodePng } from 'fast-png';
import type { Img } from './decode';

export type Channel = 'lum' | 'r' | 'g' | 'b' | 'a';
export type MaskSource = 'auto' | Channel;

export interface PackOptions {
  giChannel: Channel;
  causticsChannel: Channel;
  maskSource: MaskSource;
  /** A pixel belongs to the object when its mask value is greater than this (0..1). */
  threshold: number;
  depth: 8 | 16;
}

export interface Packed {
  width: number;
  height: number;
  depth: 8 | 16;
  /** RGBA, straight alpha. */
  data: Uint8Array | Uint16Array;
  objectPixels: number;
}

function sample(img: Img, i: number, ch: Channel): number {
  const o = i * 4;
  const d = img.data;
  switch (ch) {
    case 'r':
      return d[o];
    case 'g':
      return d[o + 1];
    case 'b':
      return d[o + 2];
    case 'a':
      return d[o + 3];
    default:
      return 0.2126 * d[o] + 0.7152 * d[o + 1] + 0.0722 * d[o + 2];
  }
}

/** Which channel of the mask image holds the mask. */
export function resolveMaskChannel(mask: Img, source: MaskSource): Channel {
  if (source !== 'auto') return source;
  return mask.hasAlpha ? 'a' : 'lum';
}

/**
 * Packs the four inputs into one RGBA texture:
 *   object (mask > threshold):  RGB = reflection RGB,          A = mask
 *   background (otherwise):     R = 0, G = GI, B = caustics,   A = mask
 * Object pixels always get A >= 1 step, so "A > 0 means object" holds after
 * quantization even for very faint mask values.
 */
export function pack(
  reflection: Img,
  gi: Img | null,
  caustics: Img | null,
  mask: Img,
  opts: PackOptions,
): Packed {
  const { width, height } = reflection;
  for (const [name, img] of [
    ['Background GI', gi],
    ['Background caustics', caustics],
    ['Alpha mask', mask],
  ] as const) {
    if (img && (img.width !== width || img.height !== height)) {
      throw new Error(`${name} is ${img.width}×${img.height}, but the reflection is ${width}×${height}. All images must be the same size.`);
    }
  }

  const max = opts.depth === 16 ? 65535 : 255;
  const n = width * height;
  const out = opts.depth === 16 ? new Uint16Array(n * 4) : new Uint8Array(n * 4);
  const maskCh = resolveMaskChannel(mask, opts.maskSource);
  const q = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * max);
  let objectPixels = 0;

  for (let i = 0; i < n; i++) {
    const m = sample(mask, i, maskCh);
    const o = i * 4;
    if (m > opts.threshold) {
      objectPixels++;
      out[o] = q(reflection.data[o]);
      out[o + 1] = q(reflection.data[o + 1]);
      out[o + 2] = q(reflection.data[o + 2]);
      out[o + 3] = Math.max(1, q(m));
    } else {
      out[o] = 0;
      out[o + 1] = gi ? q(sample(gi, i, opts.giChannel)) : 0;
      out[o + 2] = caustics ? q(sample(caustics, i, opts.causticsChannel)) : 0;
      // Below-threshold mask values are background; keep A at 0 so A > 0 always means object.
      out[o + 3] = 0;
    }
  }
  return { width, height, depth: opts.depth, data: out, objectPixels };
}

export function toPng(p: Packed): Blob {
  const bytes = encodePng({ width: p.width, height: p.height, data: p.data, depth: p.depth, channels: 4 });
  return new Blob([bytes as BlobPart], { type: 'image/png' });
}

// --- Previews -------------------------------------------------------------------

export type View = 'rgb' | 'r' | 'g' | 'b' | 'a' | 'object' | 'gi' | 'caustics';

export const VIEW_LABELS: Record<View, string> = {
  rgb: 'Packed RGB',
  r: 'R',
  g: 'G',
  b: 'B',
  a: 'A',
  object: 'Unpacked: object',
  gi: 'Unpacked: GI',
  caustics: 'Unpacked: caustics',
};

/** 8-bit RGBA pixels (alpha 255 except for the object view) for showing one view. */
export function previewPixels(p: Packed, view: View): ImageData {
  const n = p.width * p.height;
  const out = new ImageData(p.width, p.height);
  const px = out.data;
  const s = p.depth === 16 ? 1 / 257 : 1;
  const d = p.data;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const r = d[o] * s;
    const g = d[o + 1] * s;
    const b = d[o + 2] * s;
    const a = d[o + 3];
    const isObj = a > 0;
    let R = 0,
      G = 0,
      B = 0,
      A = 255;
    switch (view) {
      case 'rgb':
        R = r;
        G = g;
        B = b;
        break;
      case 'r':
        R = G = B = r;
        break;
      case 'g':
        R = G = B = g;
        break;
      case 'b':
        R = G = B = b;
        break;
      case 'a':
        R = G = B = a * s;
        break;
      case 'object':
        if (isObj) {
          R = r;
          G = g;
          B = b;
          A = a * s;
        } else A = 0;
        break;
      case 'gi':
        R = G = B = isObj ? 0 : g;
        break;
      case 'caustics':
        R = G = B = isObj ? 0 : b;
        break;
    }
    px[o] = R;
    px[o + 1] = G;
    px[o + 2] = B;
    px[o + 3] = A;
  }
  return out;
}
