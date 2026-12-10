// Main-thread side of the KTX worker, plus decoding any KTX2 file to displayable RGBA8.

import { readKtx2, kvValueText, type Ktx2 } from './ktx2';
import { linearToSrgb, srgbToLinear, zlibDecompress } from './prepare';
import type { BasisInfo, Req } from './worker';

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void }; // eslint-disable-line @typescript-eslint/no-explicit-any

export class KtxWorker {
  private worker: Worker | null = null;
  private pending = new Map<number, Pending>();
  private nextId = 1;

  private get w(): Worker {
    if (!this.worker) {
      this.worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
      this.worker.onmessage = (e) => {
        const p = this.pending.get(e.data.id);
        if (!p) return;
        this.pending.delete(e.data.id);
        if (e.data.ok) p.resolve(e.data);
        else p.reject(new Error(e.data.error));
      };
      this.worker.onerror = (e) => {
        const err = new Error(e.message || 'The KTX worker crashed.');
        for (const p of this.pending.values()) p.reject(err);
        this.pending.clear();
        this.worker?.terminate();
        this.worker = null;
      };
    }
    return this.worker;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  call<T = any>(req: Req, transfer: Transferable[] = []): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.w.postMessage({ ...req, id }, transfer);
    });
  }

  /** Stops whatever is running (the next call starts a fresh worker). */
  cancel() {
    if (!this.worker) return;
    this.worker.terminate();
    this.worker = null;
    for (const p of this.pending.values()) p.reject(new Error('Cancelled'));
    this.pending.clear();
  }

  get busy() {
    return this.pending.size > 0;
  }
}

export const worker = new KtxWorker();

export interface Decoded {
  image: ImageData;
  hdr: boolean;
  /** Linear float RGBA for HDR images (before exposure), so exposure can change without re-decoding. */
  hdrPixels?: Float32Array;
  container: Ktx2;
  basis?: BasisInfo;
  /** Upconversion multiplier (nits) stored by the encoder, used to normalize HDR display. */
  nits: number;
  flippedForDisplay: boolean;
}

interface RawFormat {
  channels: number;
  bytes: 1 | 2 | 4;
  float: boolean;
  srgb: boolean;
  bgr?: boolean;
}

const RAW: Record<number, RawFormat> = {
  9: { channels: 1, bytes: 1, float: false, srgb: false },
  15: { channels: 1, bytes: 1, float: false, srgb: true },
  16: { channels: 2, bytes: 1, float: false, srgb: false },
  22: { channels: 2, bytes: 1, float: false, srgb: true },
  23: { channels: 3, bytes: 1, float: false, srgb: false },
  29: { channels: 3, bytes: 1, float: false, srgb: true },
  30: { channels: 3, bytes: 1, float: false, srgb: false, bgr: true },
  36: { channels: 3, bytes: 1, float: false, srgb: true, bgr: true },
  37: { channels: 4, bytes: 1, float: false, srgb: false },
  43: { channels: 4, bytes: 1, float: false, srgb: true },
  44: { channels: 4, bytes: 1, float: false, srgb: false, bgr: true },
  50: { channels: 4, bytes: 1, float: false, srgb: true, bgr: true },
  70: { channels: 1, bytes: 2, float: false, srgb: false },
  77: { channels: 2, bytes: 2, float: false, srgb: false },
  84: { channels: 3, bytes: 2, float: false, srgb: false },
  91: { channels: 4, bytes: 2, float: false, srgb: false },
  76: { channels: 1, bytes: 2, float: true, srgb: false },
  83: { channels: 2, bytes: 2, float: true, srgb: false },
  90: { channels: 3, bytes: 2, float: true, srgb: false },
  97: { channels: 4, bytes: 2, float: true, srgb: false },
  100: { channels: 1, bytes: 4, float: true, srgb: false },
  103: { channels: 2, bytes: 4, float: true, srgb: false },
  106: { channels: 3, bytes: 4, float: true, srgb: false },
  109: { channels: 4, bytes: 4, float: true, srgb: false },
};

export const isRawVk = (vk: number) => vk in RAW;

function halfToFloat(h: number): number {
  const s = h & 0x8000 ? -1 : 1;
  const e = (h >> 10) & 0x1f;
  const m = h & 0x3ff;
  if (e === 0) return s * m * 2 ** -24;
  if (e === 31) return m ? NaN : s * Infinity;
  return s * (1 + m / 1024) * 2 ** (e - 15);
}

export function kvString(k: Ktx2, key: string): string | undefined {
  const e = k.kv.find(([kk]) => kk === key);
  return e ? kvValueText(e[1]) : undefined;
}

/** Number of faces*layers images in a level, and the byte size of one image for raw formats. */
function levelDims(k: Ktx2, level: number) {
  return { w: Math.max(1, k.pixelWidth >> level), h: Math.max(1, (k.pixelHeight || 1) >> level) };
}

async function decodeRaw(k: Ktx2, level: number, layer: number, face: number, kw: KtxWorker): Promise<{ rgba: Float32Array; w: number; h: number; hdr: boolean; srgb: boolean }> {
  const f = RAW[k.vkFormat];
  let data = k.levels[level].data;
  if (k.supercompressionScheme === 2) data = (await kw.call<{ data: Uint8Array }>({ type: 'unzstd', data: data.slice() })).data;
  else if (k.supercompressionScheme === 3) data = await zlibDecompress(data);
  else if (k.supercompressionScheme !== 0) throw new Error(`Supercompression scheme ${k.supercompressionScheme} is not supported for this format.`);
  const { w, h } = levelDims(k, level);
  const texel = f.channels * f.bytes;
  const imageBytes = w * h * Math.max(1, k.pixelDepth >> level) * texel;
  const faces = Math.max(1, k.faceCount);
  const index = Math.min(layer, Math.max(0, k.layerCount - 1)) * faces + Math.min(face, faces - 1);
  const base = index * imageBytes;
  if (base + w * h * texel > data.length) throw new Error('Level data is shorter than expected.');
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const out = new Float32Array(w * h * 4);
  const max = f.bytes === 2 ? 65535 : 255;
  for (let p = 0; p < w * h; p++) {
    const px = [0, 0, 0, 1];
    for (let c = 0; c < f.channels; c++) {
      const o = base + (p * f.channels + c) * f.bytes;
      let v: number;
      if (f.float) v = f.bytes === 2 ? halfToFloat(dv.getUint16(o, true)) : dv.getFloat32(o, true);
      else v = (f.bytes === 2 ? dv.getUint16(o, true) : data[o]) / max;
      px[c] = v;
    }
    if (f.bgr) [px[0], px[2]] = [px[2], px[0]];
    // Show single-channel data as grey, as most viewers do.
    if (f.channels === 1) px[1] = px[2] = px[0];
    out.set(px, p * 4);
  }
  return { rgba: out, w, h, hdr: f.float, srgb: f.srgb };
}

/** Linear HDR float → display sRGB 8-bit with exposure (in stops). */
export function hdrToImage(px: Float32Array, w: number, h: number, nits: number, exposure: number): ImageData {
  const img = new ImageData(w, h);
  const d = img.data;
  const k = 2 ** exposure / nits;
  for (let i = 0; i < px.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      const v = Math.max(0, px[i + c] * k);
      d[i + c] = Math.round(Math.min(1, linearToSrgb(Math.min(1, v))) * 255);
    }
    d[i + 3] = Math.round(Math.min(1, Math.max(0, px[i + 3])) * 255);
  }
  return img;
}

function flipImage(img: ImageData): ImageData {
  const out = new ImageData(img.width, img.height);
  const row = img.width * 4;
  for (let y = 0; y < img.height; y++) out.data.set(img.data.subarray(y * row, (y + 1) * row), (img.height - 1 - y) * row);
  return out;
}

function flipFloat(px: Float32Array, w: number, h: number): Float32Array {
  const out = new Float32Array(px.length);
  const row = w * 4;
  for (let y = 0; y < h; y++) out.set(px.subarray(y * row, (y + 1) * row), (h - 1 - y) * row);
  return out;
}

/**
 * Decodes one image of a KTX2 file for display. Values are shown as stored (sRGB data looks right;
 * linear data such as normal maps shows its raw values). HDR data is exposed and tone-clamped.
 */
export async function decodeKtx2(
  bytes: Uint8Array,
  opts: { level?: number; layer?: number; face?: number; exposure?: number; honorOrientation?: boolean } = {},
  kw: KtxWorker = worker,
): Promise<Decoded> {
  const container = readKtx2(bytes);
  const level = Math.min(opts.level ?? 0, container.levels.length - 1);
  const layer = opts.layer ?? 0;
  const face = opts.face ?? 0;
  const nitsKey = Number(kvString(container, 'LDRUpconversionMultiplier'));
  const nits = Number.isFinite(nitsKey) && nitsKey > 0 ? nitsKey : 1;
  const orientation = kvString(container, 'KTXorientation') ?? 'rd';
  const flip = (opts.honorOrientation ?? true) && orientation[1] === 'u';
  let image: ImageData;
  let hdr = false;
  let hdrPixels: Float32Array | undefined;
  let basis: BasisInfo | undefined;

  if (isRawVk(container.vkFormat)) {
    const r = await decodeRaw(container, level, layer, face, kw);
    if (r.hdr) {
      hdr = true;
      hdrPixels = flip ? flipFloat(r.rgba, r.w, r.h) : r.rgba;
      image = hdrToImage(hdrPixels, r.w, r.h, 1, opts.exposure ?? 0);
    } else {
      image = new ImageData(r.w, r.h);
      for (let i = 0; i < r.rgba.length; i++) image.data[i] = Math.round(Math.min(1, Math.max(0, r.rgba[i])) * 255);
      if (flip) image = flipImage(image);
    }
  } else {
    const res = await kw.call<{ pixels: Uint8Array | Float32Array; width: number; height: number; hdr: boolean; info: BasisInfo }>(
      { type: 'transcode', bytes: bytes.slice(), level, layer, face },
    );
    basis = res.info;
    const { width: w, height: h } = res;
    if (res.hdr) {
      hdr = true;
      // The transcoder returns padded block dimensions; crop to the real size.
      const full = res.pixels as Float32Array;
      const stride = (full.length / 4 / h) | 0;
      let px = full;
      if (stride !== w) {
        px = new Float32Array(w * h * 4);
        for (let y = 0; y < h; y++) px.set(full.subarray(y * stride * 4, y * stride * 4 + w * 4), y * w * 4);
      }
      hdrPixels = flip ? flipFloat(px, w, h) : px;
      image = hdrToImage(hdrPixels, w, h, nits, opts.exposure ?? 0);
    } else {
      const px = res.pixels as Uint8Array;
      image = new ImageData(new Uint8ClampedArray(px.buffer as ArrayBuffer, px.byteOffset, w * h * 4), w, h);
      if (flip) image = flipImage(image);
    }
  }
  return { image, hdr, hdrPixels, container, basis, nits, flippedForDisplay: flip };
}

/** Peak signal-to-noise ratio between two RGBA8 images, for RGB and alpha separately. */
export function psnr(a: ImageData, b: ImageData): { rgb: number; a: number; maxErr: number } {
  let se = 0;
  let sa = 0;
  let maxErr = 0;
  const n = a.width * a.height;
  for (let i = 0; i < a.data.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      const d = a.data[i + c] - b.data[i + c];
      se += d * d;
      if (Math.abs(d) > maxErr) maxErr = Math.abs(d);
    }
    const d = a.data[i + 3] - b.data[i + 3];
    sa += d * d;
    if (Math.abs(d) > maxErr) maxErr = Math.abs(d);
  }
  const p = (mse: number) => (mse === 0 ? Infinity : 10 * Math.log10((255 * 255) / mse));
  return { rgb: p(se / (n * 3)), a: p(sa / n), maxErr };
}

export { srgbToLinear };
