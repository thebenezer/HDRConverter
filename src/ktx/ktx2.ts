// Minimal KTX 2.0 container reader/writer.
// Spec: https://registry.khronos.org/KTX/specs/2.0/ktxspec.v2.html
//
// Written here (rather than using a library) so that files with Basis Universal's
// newer supercompression schemes (UASTC HDR 6x6i, XUASTC, XUBC7) keep their
// supercompression global data byte-for-byte when we edit key/value metadata.

const IDENTIFIER = [0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a];

export interface KtxLevel {
  data: Uint8Array;
  uncompressedByteLength: number;
}

export interface KtxSample {
  bitOffset: number;
  bitLength: number;
  channelType: number;
  sampleLower: number;
  sampleUpper: number;
}

export interface KtxDfd {
  colorModel: number;
  colorPrimaries: number;
  transferFunction: number;
  flags: number;
  texelBlockDimension: [number, number, number, number];
  bytesPlane0: number;
  samples: KtxSample[];
}

export interface Ktx2 {
  vkFormat: number;
  typeSize: number;
  pixelWidth: number;
  pixelHeight: number;
  pixelDepth: number;
  layerCount: number;
  faceCount: number;
  levelCount: number;
  supercompressionScheme: number;
  levels: KtxLevel[];
  dfdBytes: Uint8Array;
  dfd: KtxDfd | null;
  /** Key/value pairs in file order. Values are raw bytes (text values usually end with a NUL). */
  kv: [string, Uint8Array][];
  sgd: Uint8Array;
}

export function isKtx2(bytes: Uint8Array): boolean {
  return bytes.length >= 80 && IDENTIFIER.every((b, i) => bytes[i] === b);
}

export function readKtx2(bytes: Uint8Array): Ktx2 {
  if (!isKtx2(bytes)) throw new Error('Not a KTX 2.0 file (bad identifier).');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u32 = (o: number) => dv.getUint32(o, true);
  const u64 = (o: number) => Number(dv.getBigUint64(o, true));
  const h = {
    vkFormat: u32(12),
    typeSize: u32(16),
    pixelWidth: u32(20),
    pixelHeight: u32(24),
    pixelDepth: u32(28),
    layerCount: u32(32),
    faceCount: u32(36),
    levelCount: u32(40),
    supercompressionScheme: u32(44),
  };
  const dfdOff = u32(48);
  const dfdLen = u32(52);
  const kvdOff = u32(56);
  const kvdLen = u32(60);
  const sgdOff = u64(64);
  const sgdLen = u64(72);
  const nLevels = Math.max(1, h.levelCount);
  const check = (off: number, len: number, what: string) => {
    if (off + len > bytes.length) throw new Error(`Truncated file: ${what} runs past the end.`);
  };
  check(80, nLevels * 24, 'level index');
  const levels: KtxLevel[] = [];
  for (let i = 0; i < nLevels; i++) {
    const o = 80 + i * 24;
    const off = u64(o);
    const len = u64(o + 8);
    check(off, len, `level ${i}`);
    levels.push({ data: bytes.subarray(off, off + len), uncompressedByteLength: u64(o + 16) });
  }
  check(dfdOff, dfdLen, 'data format descriptor');
  check(kvdOff, kvdLen, 'key/value data');
  check(sgdOff, sgdLen, 'supercompression global data');
  const dfdBytes = bytes.slice(dfdOff, dfdOff + dfdLen);
  return {
    ...h,
    levels,
    dfdBytes,
    dfd: parseDfd(dfdBytes),
    kv: parseKvd(bytes.subarray(kvdOff, kvdOff + kvdLen)),
    sgd: bytes.slice(sgdOff, sgdOff + sgdLen),
  };
}

function parseDfd(b: Uint8Array): KtxDfd | null {
  if (b.length < 4 + 24) return null;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  // dfdTotalSize (4), then the first descriptor block.
  const o = 4;
  const w1 = dv.getUint32(o + 4, true);
  const descriptorBlockSize = w1 >>> 16;
  const w2 = dv.getUint32(o + 8, true);
  const samples: KtxSample[] = [];
  const n = Math.max(0, (descriptorBlockSize - 24) / 16);
  for (let i = 0; i < n; i++) {
    const s = o + 24 + i * 16;
    if (s + 16 > b.length) break;
    const sw = dv.getUint32(s, true);
    samples.push({
      bitOffset: sw & 0xffff,
      bitLength: ((sw >>> 16) & 0xff) + 1,
      channelType: sw >>> 24,
      sampleLower: dv.getUint32(s + 8, true),
      sampleUpper: dv.getUint32(s + 12, true),
    });
  }
  return {
    colorModel: w2 & 0xff,
    colorPrimaries: (w2 >>> 8) & 0xff,
    transferFunction: (w2 >>> 16) & 0xff,
    flags: w2 >>> 24,
    texelBlockDimension: [b[o + 12] + 1, b[o + 13] + 1, b[o + 14] + 1, b[o + 15] + 1],
    bytesPlane0: b[o + 16],
    samples,
  };
}

function parseKvd(b: Uint8Array): [string, Uint8Array][] {
  const out: [string, Uint8Array][] = [];
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let o = 0;
  while (o + 4 <= b.length) {
    const len = dv.getUint32(o, true);
    if (len === 0 || o + 4 + len > b.length) break;
    const entry = b.subarray(o + 4, o + 4 + len);
    const nul = entry.indexOf(0);
    const keyEnd = nul < 0 ? entry.length : nul;
    out.push([new TextDecoder().decode(entry.subarray(0, keyEnd)), entry.slice(Math.min(entry.length, keyEnd + 1))]);
    o += 4 + len;
    o += (4 - (o % 4)) % 4;
  }
  return out;
}

/** Decodes a key/value value for display: text (without the trailing NUL) when it looks like text, hex otherwise. */
export function kvValueText(v: Uint8Array): string {
  const body = v.length && v[v.length - 1] === 0 ? v.subarray(0, -1) : v;
  const text = new TextDecoder('utf-8', { fatal: false }).decode(body);
  const printable = [...text].every((c) => c >= ' ' || c === '\n' || c === '\t');
  if (printable && !text.includes('�')) return text;
  return [...v].map((x) => x.toString(16).padStart(2, '0')).join(' ');
}

export function textValue(s: string): Uint8Array {
  const t = new TextEncoder().encode(s);
  const out = new Uint8Array(t.length + 1);
  out.set(t);
  return out;
}

function gcd(a: number, b: number): number {
  return b ? gcd(b, a % b) : a;
}

/** Serializes a container. Levels are written smallest-first, as the spec recommends. */
export function writeKtx2(k: Ktx2): Uint8Array {
  const enc = new TextEncoder();
  // Key/value data, sorted by key (the spec requires byte-wise sorting).
  const kv = [...k.kv].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const kvParts: Uint8Array[] = [];
  for (const [key, val] of kv) {
    const kb = enc.encode(key);
    const len = kb.length + 1 + val.length;
    const pad = (4 - ((4 + len) % 4)) % 4;
    const e = new Uint8Array(4 + len + pad);
    new DataView(e.buffer).setUint32(0, len, true);
    e.set(kb, 4);
    e.set(val, 4 + kb.length + 1);
    kvParts.push(e);
  }
  const kvdLen = kvParts.reduce((s, p) => s + p.length, 0);
  const nLevels = k.levels.length;
  const dfdOff = 80 + nLevels * 24;
  const kvdOff = dfdOff + k.dfdBytes.length;
  let end = kvdOff + kvdLen;
  let sgdOff = 0;
  if (k.sgd.length) {
    sgdOff = end + ((8 - (end % 8)) % 8);
    end = sgdOff + k.sgd.length;
  }
  // Level alignment: lcm(texel block size, 4) without supercompression, 1 otherwise.
  let align = 1;
  if (k.supercompressionScheme === 0) {
    const block = k.dfd?.bytesPlane0 || k.typeSize || 1;
    align = (block * 4) / gcd(block, 4);
  }
  const offsets = new Array<number>(nLevels);
  for (let i = nLevels - 1; i >= 0; i--) {
    end += (align - (end % align)) % align;
    offsets[i] = end;
    end += k.levels[i].data.length;
  }
  const out = new Uint8Array(end);
  const dv = new DataView(out.buffer);
  out.set(IDENTIFIER, 0);
  const hdr = [
    k.vkFormat,
    k.typeSize,
    k.pixelWidth,
    k.pixelHeight,
    k.pixelDepth,
    k.layerCount,
    k.faceCount,
    k.levelCount,
    k.supercompressionScheme,
    dfdOff,
    k.dfdBytes.length,
    kvdLen ? kvdOff : 0,
    kvdLen,
  ];
  hdr.forEach((v, i) => dv.setUint32(12 + i * 4, v, true));
  dv.setBigUint64(64, BigInt(sgdOff), true);
  dv.setBigUint64(72, BigInt(k.sgd.length), true);
  for (let i = 0; i < nLevels; i++) {
    const o = 80 + i * 24;
    dv.setBigUint64(o, BigInt(offsets[i]), true);
    dv.setBigUint64(o + 8, BigInt(k.levels[i].data.length), true);
    dv.setBigUint64(o + 16, BigInt(k.levels[i].uncompressedByteLength), true);
    out.set(k.levels[i].data, offsets[i]);
  }
  out.set(k.dfdBytes, dfdOff);
  let o = kvdOff;
  for (const p of kvParts) {
    out.set(p, o);
    o += p.length;
  }
  if (k.sgd.length) out.set(k.sgd, sgdOff);
  return out;
}

/** Replaces/adds key/value entries (a null value removes the key) and re-serializes. */
export function setKeyValues(bytes: Uint8Array, entries: [string, Uint8Array | null][]): Uint8Array {
  const k = readKtx2(bytes);
  for (const [key, val] of entries) {
    k.kv = k.kv.filter(([kk]) => kk !== key);
    if (val) k.kv.push([key, val]);
  }
  return writeKtx2(k);
}

// --- Data format descriptor for plain (uncompressed) RGBA formats -------------------------

const KHR_DF_MODEL_RGBSDA = 1;
const KHR_DF_PRIMARIES_BT709 = 1;
const KHR_DF_TRANSFER_LINEAR = 1;
const KHR_DF_TRANSFER_SRGB = 2;
const KHR_DF_SAMPLE_DATATYPE_LINEAR = 0x10;
const CHANNEL_IDS = [0, 1, 2, 15]; // R, G, B, A

/** A basic DFD for 8- or 16-bit UNORM, 1-4 channels (R, RG, RGB or RGBA). */
export function plainDfd(channels: 1 | 2 | 3 | 4, bytesPerChannel: 1 | 2, srgb: boolean): Uint8Array {
  const nSamples = channels;
  const blockSize = 24 + nSamples * 16;
  const total = 4 + blockSize;
  const b = new Uint8Array(total);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, total, true);
  dv.setUint32(4, 0, true); // vendor Khronos (0), descriptorType basic (0)
  dv.setUint32(8, 2 | (blockSize << 16), true); // version 2
  const transfer = srgb ? KHR_DF_TRANSFER_SRGB : KHR_DF_TRANSFER_LINEAR;
  dv.setUint32(12, KHR_DF_MODEL_RGBSDA | (KHR_DF_PRIMARIES_BT709 << 8) | (transfer << 16) | (0 << 24), true);
  // texelBlockDimension 1x1x1x1 is stored as zeros; bytesPlane0 = bytes per texel.
  b[20] = channels * bytesPerChannel;
  const upper = bytesPerChannel === 2 ? 65535 : 255;
  for (let i = 0; i < nSamples; i++) {
    const s = 28 + i * 16;
    const ch = channels === 4 || i < 3 ? CHANNEL_IDS[i] : 0;
    const isAlpha = ch === 15;
    const type = ch | (isAlpha && srgb ? KHR_DF_SAMPLE_DATATYPE_LINEAR : 0);
    const bitLen = bytesPerChannel * 8;
    dv.setUint32(s, (i * bitLen) | ((bitLen - 1) << 16) | (type << 24), true);
    dv.setUint32(s + 4, 0, true); // sample position 0,0,0,0
    dv.setUint32(s + 8, 0, true);
    dv.setUint32(s + 12, upper, true);
  }
  return b;
}

// --- Names ---------------------------------------------------------------------------------

const ASTC_BLOCKS = ['4x4', '5x4', '5x5', '6x5', '6x6', '8x5', '8x6', '8x8', '10x5', '10x6', '10x8', '10x10', '12x10', '12x12'];

const VK_NAMES: Record<number, string> = {
  0: 'UNDEFINED (Basis Universal)',
  9: 'R8_UNORM', 10: 'R8_SNORM', 13: 'R8_UINT', 15: 'R8_SRGB',
  16: 'R8G8_UNORM', 17: 'R8G8_SNORM', 20: 'R8G8_UINT', 22: 'R8G8_SRGB',
  23: 'R8G8B8_UNORM', 29: 'R8G8B8_SRGB', 30: 'B8G8R8_UNORM', 36: 'B8G8R8_SRGB',
  37: 'R8G8B8A8_UNORM', 38: 'R8G8B8A8_SNORM', 41: 'R8G8B8A8_UINT', 43: 'R8G8B8A8_SRGB',
  44: 'B8G8R8A8_UNORM', 50: 'B8G8R8A8_SRGB', 64: 'A2B10G10R10_UNORM_PACK32',
  70: 'R16_UNORM', 76: 'R16_SFLOAT', 77: 'R16G16_UNORM', 83: 'R16G16_SFLOAT',
  84: 'R16G16B16_UNORM', 90: 'R16G16B16_SFLOAT', 91: 'R16G16B16A16_UNORM', 97: 'R16G16B16A16_SFLOAT',
  100: 'R32_SFLOAT', 103: 'R32G32_SFLOAT', 106: 'R32G32B32_SFLOAT', 109: 'R32G32B32A32_SFLOAT',
  122: 'B10G11R11_UFLOAT_PACK32', 123: 'E5B9G9R9_UFLOAT_PACK32',
  131: 'BC1_RGB_UNORM', 132: 'BC1_RGB_SRGB', 133: 'BC1_RGBA_UNORM', 134: 'BC1_RGBA_SRGB',
  135: 'BC2_UNORM', 136: 'BC2_SRGB', 137: 'BC3_UNORM', 138: 'BC3_SRGB',
  139: 'BC4_UNORM', 140: 'BC4_SNORM', 141: 'BC5_UNORM', 142: 'BC5_SNORM',
  143: 'BC6H_UFLOAT', 144: 'BC6H_SFLOAT', 145: 'BC7_UNORM', 146: 'BC7_SRGB',
  147: 'ETC2_R8G8B8_UNORM', 148: 'ETC2_R8G8B8_SRGB', 149: 'ETC2_R8G8B8A1_UNORM', 150: 'ETC2_R8G8B8A1_SRGB',
  151: 'ETC2_R8G8B8A8_UNORM', 152: 'ETC2_R8G8B8A8_SRGB', 153: 'EAC_R11_UNORM', 154: 'EAC_R11_SNORM',
  155: 'EAC_R11G11_UNORM', 156: 'EAC_R11G11_SNORM',
};

export function vkFormatName(vk: number): string {
  if (VK_NAMES[vk]) return VK_NAMES[vk];
  if (vk >= 157 && vk <= 184) {
    const i = vk - 157;
    return `ASTC_${ASTC_BLOCKS[i >> 1]}_${i & 1 ? 'SRGB' : 'UNORM'}_BLOCK`;
  }
  if (vk >= 1000066000 && vk <= 1000066013) return `ASTC_${ASTC_BLOCKS[vk - 1000066000]}_SFLOAT_BLOCK`;
  if (vk >= 1000054000 && vk <= 1000054007) return `PVRTC (${vk})`;
  return `VkFormat ${vk}`;
}

export const SUPERCOMPRESSION_NAMES: Record<number, string> = {
  0: 'None',
  1: 'BasisLZ (ETC1S)',
  2: 'Zstandard',
  3: 'Zlib',
  4: 'UASTC HDR 6×6i (Basis)',
  5: 'XUASTC LDR (Basis)',
  6: 'XUBC7 (Basis)',
};

export const COLOR_MODEL_NAMES: Record<number, string> = {
  0: 'Unspecified',
  1: 'RGBSDA (uncompressed)',
  128: 'BC1', 129: 'BC2', 130: 'BC3', 131: 'BC4', 132: 'BC5', 133: 'BC6H', 134: 'BC7',
  160: 'ETC1', 161: 'ETC2', 162: 'ASTC', 163: 'ETC1S', 164: 'PVRTC', 165: 'PVRTC2',
  166: 'UASTC LDR 4×4', 167: 'UASTC HDR 4×4', 168: 'UASTC HDR 6×6 intermediate', 169: 'XUASTC LDR', 170: 'XUBC7',
};

export const PRIMARIES_NAMES: Record<number, string> = {
  0: 'Unspecified', 1: 'BT.709 / sRGB', 2: 'BT.601 EBU', 3: 'BT.601 SMPTE', 4: 'BT.2020', 5: 'CIE XYZ',
  6: 'ACES', 7: 'ACEScc', 8: 'NTSC 1953', 9: 'PAL 525', 10: 'Display P3', 11: 'Adobe RGB',
};

export const TRANSFER_NAMES: Record<number, string> = {
  0: 'Unspecified', 1: 'Linear', 2: 'sRGB', 3: 'ITU (BT.601/709)', 4: 'NTSC', 5: 'S-Log', 6: 'S-Log2',
  7: 'BT.1886', 8: 'HLG OETF', 9: 'HLG EOTF', 10: 'PQ EOTF', 11: 'PQ OETF', 12: 'DCI-P3', 13: 'PAL OETF',
  14: 'PAL 625 EOTF', 15: 'ST 240', 16: 'ACEScc', 17: 'ACEScct', 18: 'Adobe RGB',
};

/** Size of a level in GPU memory, in bytes, when uploaded in its native (or transcoded) block format. */
export function blockBytes(width: number, height: number, bw: number, bh: number, bytesPerBlock: number): number {
  return Math.ceil(width / bw) * Math.ceil(height / bh) * bytesPerBlock;
}
