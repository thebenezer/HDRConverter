// Prepares a decoded image for encoding: resize, swizzle, alpha handling, and (for uncompressed
// output) mipmaps, quantization and the final KTX2 container.

import type { Img } from '../combine/decode';
import { plainDfd, textValue, writeKtx2, type Ktx2 } from './ktx2';
import type { Settings, Src } from './settings';

export const srgbToLinear = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
export const linearToSrgb = (v: number) => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);

/** Straight-alpha float RGBA image. */
export interface FImg {
  width: number;
  height: number;
  data: Float32Array;
}

export function targetSize(w: number, h: number, s: Settings): [number, number] {
  const max = Number(s.maxSize);
  if (max && Math.max(w, h) > max) {
    const k = max / Math.max(w, h);
    w = Math.max(1, Math.round(w * k));
    h = Math.max(1, Math.round(h * k));
  }
  const pot = (v: number, mode: string) => {
    const lo = 2 ** Math.floor(Math.log2(v));
    if (lo === v) return v;
    if (mode === 'pot-up') return lo * 2;
    if (mode === 'pot-down') return lo;
    return v - lo < lo * 2 - v ? lo : lo * 2;
  };
  switch (s.resize) {
    case 'mult4':
      return [Math.max(4, Math.round(w / 4) * 4), Math.max(4, Math.round(h / 4) * 4)];
    case 'pot-nearest':
    case 'pot-up':
    case 'pot-down':
      return [pot(w, s.resize), pot(h, s.resize)];
    default:
      return [w, h];
  }
}

/**
 * Resamples with an area (box) filter when shrinking and bilinear when enlarging, in linear light
 * for sRGB color and with alpha-weighted color so transparent pixels don't bleed dark fringes.
 */
export function resample(src: FImg, w2: number, h2: number, srgb: boolean): FImg {
  if (w2 === src.width && h2 === src.height) return src;
  const lin = toWorking(src, srgb);
  const tmp = resample1D(lin, src.width, src.height, w2, true);
  const out = resample1D(tmp, w2, src.height, h2, false);
  return fromWorking({ width: w2, height: h2, data: out }, srgb);
}

/** Converts to premultiplied linear working space. */
function toWorking(src: FImg, srgb: boolean): Float32Array {
  const d = src.data;
  const out = new Float32Array(d.length);
  for (let i = 0; i < d.length; i += 4) {
    const a = d[i + 3];
    for (let c = 0; c < 3; c++) out[i + c] = (srgb ? srgbToLinear(d[i + c]) : d[i + c]) * a;
    out[i + 3] = a;
  }
  return out;
}

function fromWorking(img: FImg, srgb: boolean): FImg {
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const a = d[i + 3];
    for (let c = 0; c < 3; c++) {
      let v = a > 1e-6 ? d[i + c] / a : 0;
      v = Math.min(1, Math.max(0, v));
      d[i + c] = srgb ? linearToSrgb(v) : v;
    }
    d[i + 3] = Math.min(1, Math.max(0, a));
  }
  return img;
}

function resample1D(d: Float32Array, w: number, h: number, n: number, horizontal: boolean): Float32Array {
  const len = horizontal ? w : h;
  const outW = horizontal ? n : w;
  const outH = horizontal ? h : n;
  const out = new Float32Array(outW * outH * 4);
  const scale = len / n;
  // Precompute taps for each output coordinate.
  const taps: { i: number[]; w: number[] }[] = [];
  for (let o = 0; o < n; o++) {
    const ii: number[] = [];
    const ww: number[] = [];
    if (scale >= 1) {
      const a = o * scale;
      const b = a + scale;
      for (let s = Math.floor(a); s < Math.ceil(b); s++) {
        const cov = Math.min(b, s + 1) - Math.max(a, s);
        if (cov > 0) {
          ii.push(Math.min(len - 1, s));
          ww.push(cov / scale);
        }
      }
    } else {
      const x = (o + 0.5) * scale - 0.5;
      const x0 = Math.floor(x);
      const f = x - x0;
      ii.push(Math.max(0, Math.min(len - 1, x0)), Math.max(0, Math.min(len - 1, x0 + 1)));
      ww.push(1 - f, f);
    }
    taps.push({ i: ii, w: ww });
  }
  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      const t = taps[horizontal ? x : y];
      const o = (y * outW + x) * 4;
      let r = 0,
        g = 0,
        b = 0,
        a = 0;
      for (let k = 0; k < t.i.length; k++) {
        const si = horizontal ? (y * w + t.i[k]) * 4 : (t.i[k] * w + x) * 4;
        const wt = t.w[k];
        r += d[si] * wt;
        g += d[si + 1] * wt;
        b += d[si + 2] * wt;
        a += d[si + 3] * wt;
      }
      out[o] = r;
      out[o + 1] = g;
      out[o + 2] = b;
      out[o + 3] = a;
    }
  }
  return out;
}

const SRC_INDEX: Record<Src, number> = { r: 0, g: 1, b: 2, a: 3, '0': -1, '1': -2 };

/** Resize + swizzle + alpha drop. Returns a new image; the input is not modified. */
export function prepareImage(img: Img, s: Settings): FImg & { hasAlpha: boolean } {
  const [w, h] = targetSize(img.width, img.height, s);
  const srgb = s.colorSpace === 'srgb' && !s.normalMap;
  const sized = resample({ width: img.width, height: img.height, data: img.data }, w, h, srgb);
  const sw = [s.swizR, s.swizG, s.swizB, s.swizA].map((k) => SRC_INDEX[k]);
  const identity = sw.every((v, i) => v === i);
  const d = sized.data;
  // Never write into the caller's pixels.
  const out = identity && sized.data !== img.data ? d : new Float32Array(d.length);
  let hasAlpha = false;
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i],
      g = d[i + 1],
      b = d[i + 2],
      a = d[i + 3];
    const px = [r, g, b, a];
    for (let c = 0; c < 4; c++) {
      const k = sw[c];
      out[i + c] = k >= 0 ? px[k] : k === -1 ? 0 : 1;
    }
    if (s.alpha === 'drop') out[i + 3] = 1;
    if (out[i + 3] < 1) hasAlpha = true;
  }
  return { width: w, height: h, data: out, hasAlpha };
}

export function toRgba8(img: FImg): Uint8Array {
  const out = new Uint8Array(img.data.length);
  for (let i = 0; i < out.length; i++) out[i] = Math.round(Math.min(1, Math.max(0, img.data[i])) * 255);
  return out;
}

/** Linear-light RGBA float for the HDR encoders: white = `nits`. */
export function toHdrFloat(img: FImg, nits: number, srgbToLin: boolean): Float32Array {
  const out = new Float32Array(img.data.length);
  for (let i = 0; i < out.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      const v = img.data[i + c];
      out[i + c] = (srgbToLin ? srgbToLinear(v) : v) * nits;
    }
    out[i + 3] = img.data[i + 3];
  }
  return out;
}

export function flipY(img: FImg): FImg {
  const { width: w, height: h, data } = img;
  const out = new Float32Array(data.length);
  const row = w * 4;
  for (let y = 0; y < h; y++) out.set(data.subarray(y * row, (y + 1) * row), (h - 1 - y) * row);
  return { width: w, height: h, data: out };
}

/** Half-size box-filtered mip chain (sRGB aware, alpha weighted). */
export function mipChain(base: FImg, srgb: boolean): FImg[] {
  const levels = [base];
  let cur = base;
  while (cur.width > 1 || cur.height > 1) {
    const w = Math.max(1, cur.width >> 1);
    const h = Math.max(1, cur.height >> 1);
    cur = resample(cur, w, h, srgb);
    levels.push(cur);
  }
  return levels;
}

const RAW_VK: Record<string, [number, number]> = {
  // channels: [UNORM, SRGB] for 8-bit
  'r-8': [9, 15],
  'rg-8': [16, 22],
  'rgb-8': [23, 29],
  'rgba-8': [37, 43],
  'r-16': [70, 70],
  'rg-16': [77, 77],
  'rgb-16': [84, 84],
  'rgba-16': [91, 91],
};

export interface RawLevelSource {
  data: Uint8Array;
}

/** Builds the uncompressed level payloads (before supercompression) and the container template. */
export function buildRaw(img: FImg, s: Settings): { template: Omit<Ktx2, 'levels'>; levels: Uint8Array[] } {
  const channels = ({ rgba: 4, rgb: 3, rg: 2, r: 1 } as const)[s.rawChannels];
  const depth = Number(s.rawDepth) as 8 | 16;
  const srgbIn = s.colorSpace === 'srgb';
  // 16-bit has no sRGB VkFormat: store linear light instead.
  const srgbOut = srgbIn && depth === 8;
  const base = s.yFlip ? flipY(img) : img;
  const chain = s.mipmaps ? mipChain(base, srgbIn) : [base];
  const bytesPer = depth / 8;
  const levels = chain.map((lv) => {
    const n = lv.width * lv.height;
    const buf = new Uint8Array(n * channels * bytesPer);
    const dv = new DataView(buf.buffer);
    for (let p = 0; p < n; p++) {
      for (let c = 0; c < channels; c++) {
        let v = lv.data[p * 4 + c];
        if (srgbIn && !srgbOut && c < 3) v = srgbToLinear(v);
        v = Math.min(1, Math.max(0, v));
        const o = (p * channels + c) * bytesPer;
        if (depth === 8) buf[o] = Math.round(v * 255);
        else dv.setUint16(o, Math.round(v * 65535), true);
      }
    }
    return buf;
  });
  const [unorm, srgbVk] = RAW_VK[`${s.rawChannels}-${depth}`];
  const kv: [string, Uint8Array][] = [
    ['KTXorientation', textValue(s.yFlip ? 'ru' : 'rd')],
    ['KTXwriter', textValue('HDR Tools · KTX2 page')],
  ];
  return {
    template: {
      vkFormat: srgbOut ? srgbVk : unorm,
      typeSize: bytesPer,
      pixelWidth: img.width,
      pixelHeight: img.height,
      pixelDepth: 0,
      layerCount: 0,
      faceCount: 1,
      levelCount: chain.length,
      supercompressionScheme: s.rawCompression === 'zstd' ? 2 : s.rawCompression === 'zlib' ? 3 : 0,
      dfdBytes: plainDfd(channels as 1 | 2 | 3 | 4, bytesPer as 1 | 2, srgbOut),
      dfd: null,
      kv,
      sgd: new Uint8Array(0),
    },
    levels,
  };
}

export async function zlibCompress(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function zlibDecompress(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function finishRaw(
  template: Omit<Ktx2, 'levels'>,
  levels: Uint8Array[],
  compress: (d: Uint8Array) => Promise<Uint8Array>,
): Promise<Uint8Array> {
  const out: Ktx2 = {
    ...template,
    levels: await Promise.all(
      levels.map(async (raw) => ({
        data: template.supercompressionScheme ? await compress(raw) : raw,
        uncompressedByteLength: raw.length,
      })),
    ),
  };
  return writeKtx2(out);
}
