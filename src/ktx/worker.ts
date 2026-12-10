/// <reference lib="webworker" />
// Runs the Basis Universal encoder/transcoder (WebAssembly) and Zstandard off the main thread.
// The Basis module is copied from the ktx2-encoder package into public/basis/<version>/ by
// scripts/copy-wasm.mjs and loaded from there at runtime.

import { compress as zstdCompress, decompress as zstdDecompress, init as zstdInit } from '@bokuweb/zstd-wasm';

declare const __BASIS_VERSION__: string;

/* eslint-disable @typescript-eslint/no-explicit-any */
type BasisModule = any;

let basisPromise: Promise<BasisModule> | null = null;
let zstdReady: Promise<void> | null = null;

function basis(): Promise<BasisModule> {
  if (!basisPromise) {
    basisPromise = (async () => {
      const url = new URL(`${import.meta.env.BASE_URL}basis/${__BASIS_VERSION__}/basis_encoder.js`, self.location.origin).href;
      const mod = await import(/* @vite-ignore */ url);
      const M = await mod.default();
      M.initializeBasis();
      return M;
    })();
    basisPromise.catch(() => (basisPromise = null));
  }
  return basisPromise;
}

function zstd(): Promise<void> {
  if (!zstdReady) {
    // The browser build finds zstd.wasm next to itself (new URL(..., import.meta.url)), which Vite
    // bundles as an asset. The package is excluded from dependency pre-bundling for that reason.
    zstdReady = zstdInit();
    zstdReady.catch(() => (zstdReady = null));
  }
  return zstdReady;
}

export type Call = [method: string, ...args: (number | boolean | string)[]];

export type Req =
  | { type: 'init' }
  | {
      type: 'encode';
      /** RGBA8 for LDR formats, linear RGBA float32 for HDR formats. */
      pixels: Uint8Array | Float32Array;
      width: number;
      height: number;
      hdr: boolean;
      /** Encoder setters, applied in order. A string argument "fmt:<name>" is resolved to Module.basis_tex_format[name]. */
      calls: Call[];
    }
  | { type: 'inspect'; bytes: Uint8Array }
  | { type: 'transcode'; bytes: Uint8Array; level: number; layer: number; face: number }
  | { type: 'zstd'; data: Uint8Array; level: number }
  | { type: 'unzstd'; data: Uint8Array };

export interface BasisInfo {
  ok: boolean;
  texFormat: string;
  width: number;
  height: number;
  levels: number;
  layers: number;
  faces: number;
  blockWidth: number;
  blockHeight: number;
  hasAlpha: boolean;
  isHDR: boolean;
  isSRGB: boolean;
  isVideo: boolean;
  levelInfo: { level: number; width: number; height: number; origWidth: number; origHeight: number }[];
}

const post = (msg: unknown, transfer: Transferable[] = []) => (self as DedicatedWorkerGlobalScope).postMessage(msg, transfer);

self.onmessage = async (e: MessageEvent<Req & { id: number }>) => {
  const { id } = e.data;
  try {
    const result = await handle(e.data);
    post({ id, ok: true, ...result.msg }, result.transfer ?? []);
  } catch (err) {
    post({ id, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
};

async function handle(req: Req): Promise<{ msg: Record<string, unknown>; transfer?: Transferable[] }> {
  switch (req.type) {
    case 'init': {
      await basis();
      return { msg: {} };
    }
    case 'encode':
      return encode(req);
    case 'inspect': {
      const M = await basis();
      const k = openKtx2(M, req.bytes);
      try {
        return { msg: { info: describe(M, k) } };
      } finally {
        closeKtx2(k);
      }
    }
    case 'transcode':
      return transcode(req);
    case 'zstd': {
      await zstd();
      const out = zstdCompress(req.data, req.level);
      return { msg: { data: out }, transfer: [out.buffer] };
    }
    case 'unzstd': {
      await zstd();
      const out = zstdDecompress(req.data);
      return { msg: { data: out }, transfer: [out.buffer] };
    }
  }
}

async function encode(req: Extract<Req, { type: 'encode' }>) {
  const M = await basis();
  const enc = new M.BasisEncoder();
  try {
    enc.setCreateKTX2File(true);
    enc.setDebug(false);
    enc.setComputeStats(false);
    enc.setStatusOutput(false);
    enc.setPrintStats(false);
    for (const [method, ...args] of req.calls) {
      if (typeof enc[method] !== 'function') throw new Error(`Encoder option ${method} is not available in this build.`);
      const resolved = args.map((a) => {
        if (typeof a === 'string' && a.startsWith('fmt:')) {
          const v = M.basis_tex_format[a.slice(4)];
          if (!v) throw new Error(`Unknown texture format ${a.slice(4)}`);
          return v.value;
        }
        return a;
      });
      enc[method](...resolved);
    }
    const bytes = new Uint8Array(req.pixels.buffer, req.pixels.byteOffset, req.pixels.byteLength);
    const ok = req.hdr
      ? enc.setSliceSourceImageHDR(0, bytes, req.width, req.height, M.hdr_image_type.cHITRGBAFloat.value, false, 1)
      : enc.setSliceSourceImage(0, bytes, req.width, req.height, M.ldr_image_type.cRGBA32.value);
    if (!ok) throw new Error('The encoder could not read the image data.');
    // Worst case is roughly the uncompressed size plus mipmaps; add headroom for headers.
    const out = new Uint8Array(Math.ceil(req.width * req.height * (req.hdr ? 8 : 4) * 1.4) + (1 << 20));
    const t0 = performance.now();
    const n = enc.encode(out);
    const ms = performance.now() - t0;
    if (!n) {
      throw new Error(
        'Encoding failed. The settings may not be valid for this format, or the image is too large for the ' +
          'WebAssembly encoder (try a smaller Max size).',
      );
    }
    const file = out.slice(0, n);
    return { msg: { bytes: file, ms }, transfer: [file.buffer] };
  } finally {
    enc.delete();
  }
}

function openKtx2(M: BasisModule, bytes: Uint8Array) {
  const k = new M.KTX2File(bytes);
  if (!k.isValid()) {
    k.close();
    k.delete();
    throw new Error('The Basis transcoder does not support this KTX2 file.');
  }
  return k;
}

function closeKtx2(k: BasisModule) {
  k.close();
  k.delete();
}

function describe(M: BasisModule, k: BasisModule): BasisInfo {
  const names = Object.keys(M.basis_tex_format).filter((n) => n.startsWith('c'));
  const fmt = k.getBasisTexFormat();
  const texFormat = names.find((n) => M.basis_tex_format[n].value === fmt) ?? String(fmt);
  const levels = k.getLevels();
  const levelInfo = [];
  for (let l = 0; l < levels; l++) {
    const li = k.getImageLevelInfo(l, 0, 0);
    levelInfo.push({ level: l, width: li.width, height: li.height, origWidth: li.origWidth, origHeight: li.origHeight });
  }
  return {
    ok: true,
    texFormat: texFormat.replace(/^c/, ''),
    width: k.getWidth(),
    height: k.getHeight(),
    levels,
    layers: k.getLayers(),
    faces: k.getFaces(),
    blockWidth: k.getBlockWidth(),
    blockHeight: k.getBlockHeight(),
    hasAlpha: !!k.getHasAlpha(),
    isHDR: !!k.isHDR(),
    isSRGB: !!k.isSRGB(),
    isVideo: !!k.isVideo?.(),
    levelInfo,
  };
}

async function transcode(req: Extract<Req, { type: 'transcode' }>) {
  const M = await basis();
  const k = openKtx2(M, req.bytes);
  try {
    if (!k.startTranscoding()) throw new Error('The transcoder could not start on this file.');
    const info = describe(M, k);
    const hdr = info.isHDR;
    const fmt = hdr ? M.transcoder_texture_format.cTFRGBA_HALF.value : M.transcoder_texture_format.cTFRGBA32.value;
    const layer = Math.min(req.layer, Math.max(0, info.layers - 1));
    const li = k.getImageLevelInfo(req.level, layer, req.face);
    const size = k.getImageTranscodedSizeInBytes(req.level, layer, req.face, fmt);
    const dst = new Uint8Array(size);
    const ok = k.transcodeImage(dst, req.level, layer, req.face, fmt, 0, -1, -1);
    if (!ok) throw new Error('Transcoding this image failed.');
    let pixels: Uint8Array | Float32Array = dst;
    if (hdr) {
      const half = new Uint16Array(dst.buffer, 0, dst.byteLength / 2);
      const f = new Float32Array(half.length);
      for (let i = 0; i < half.length; i++) f[i] = halfToFloat(half[i]);
      pixels = f;
    }
    return {
      msg: { pixels, width: li.origWidth, height: li.origHeight, hdr, info },
      transfer: [pixels.buffer],
    };
  } finally {
    closeKtx2(k);
  }
}

function halfToFloat(h: number): number {
  const s = h & 0x8000 ? -1 : 1;
  const e = (h >> 10) & 0x1f;
  const m = h & 0x3ff;
  if (e === 0) return s * m * 2 ** -24;
  if (e === 31) return m ? NaN : s * Infinity;
  return s * (1 + m / 1024) * 2 ** (e - 15);
}
