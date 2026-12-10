// KTX2 encoder settings: the model, presets, the setting definitions shown in the panel (with
// their help text and links), and the translation into Basis Universal encoder calls.

import type { Call } from './worker';

export type FormatId = 'etc1s' | 'uastc' | 'xuastc' | 'astc' | 'xubc7' | 'hdr4x4' | 'hdr6x6' | 'hdr6x6i' | 'raw';
export type Src = 'r' | 'g' | 'b' | 'a' | '0' | '1';

export interface Settings {
  format: FormatId;
  block: string;
  quality: number;
  effort: number;
  uastcZstd: boolean;
  rawChannels: 'rgba' | 'rgb' | 'rg' | 'r';
  rawDepth: '8' | '16';
  rawCompression: 'none' | 'zstd' | 'zlib';
  zstdLevel: number;
  colorSpace: 'srgb' | 'linear';
  normalMap: boolean;
  mipmaps: boolean;
  mipFilter: string;
  mipWrap: boolean;
  mipSmallest: number;
  yFlip: boolean;
  resize: 'none' | 'mult4' | 'pot-nearest' | 'pot-up' | 'pot-down';
  maxSize: string;
  alpha: 'auto' | 'force' | 'drop';
  swizR: Src;
  swizG: Src;
  swizB: Src;
  swizA: Src;
  // Expert options. null = let the encoder decide.
  etc1sEndpoints: number | null;
  etc1sSelectors: number | null;
  etc1sEndpointRdo: number | null;
  etc1sSelectorRdo: number | null;
  etc1sNoEndpointRdo: boolean;
  etc1sNoSelectorRdo: boolean;
  uastcLambda: number | null;
  uastcDict: number | null;
  uastcMaxRms: number | null;
  uastcSkipRms: number | null;
  xuSyntax: string;
  xuDeblock: string;
  xuSharpen: string;
  xuNoSubsets: boolean;
  xuNoDualPlane: boolean;
  xuBlur: boolean;
  hdrNits: number;
  hdrSrgbToLinear: boolean;
  hdrRec2020: boolean;
  hdrLambda: number | null;
}

export const DEFAULTS: Settings = {
  format: 'uastc',
  block: '6x6',
  quality: 80,
  effort: 3,
  uastcZstd: true,
  rawChannels: 'rgba',
  rawDepth: '8',
  rawCompression: 'zstd',
  zstdLevel: 9,
  colorSpace: 'srgb',
  normalMap: false,
  mipmaps: true,
  mipFilter: '10',
  mipWrap: false,
  mipSmallest: 1,
  yFlip: false,
  resize: 'none',
  maxSize: '0',
  alpha: 'auto',
  swizR: 'r',
  swizG: 'g',
  swizB: 'b',
  swizA: 'a',
  etc1sEndpoints: null,
  etc1sSelectors: null,
  etc1sEndpointRdo: null,
  etc1sSelectorRdo: null,
  etc1sNoEndpointRdo: false,
  etc1sNoSelectorRdo: false,
  uastcLambda: null,
  uastcDict: 1024,
  uastcMaxRms: null,
  uastcSkipRms: null,
  xuSyntax: 'default',
  xuDeblock: 'default',
  xuSharpen: 'default',
  xuNoSubsets: false,
  xuNoDualPlane: false,
  xuBlur: false,
  hdrNits: 100,
  hdrSrgbToLinear: true,
  hdrRec2020: false,
  hdrLambda: null,
};

export interface Preset {
  id: string;
  label: string;
  hint: string;
  values: Partial<Settings>;
}

export const PRESETS: Preset[] = [
  {
    id: 'web-color',
    label: 'Color texture · high quality',
    hint: 'UASTC + RDO + Zstd, sRGB, mipmaps. A good default for albedo/base color on the web.',
    values: { format: 'uastc', quality: 80, effort: 3, uastcZstd: true, uastcDict: 1024, colorSpace: 'srgb', normalMap: false, mipmaps: true },
  },
  {
    id: 'small-color',
    label: 'Color texture · smallest file',
    hint: 'ETC1S. Tiny downloads, lower quality. Fine for backgrounds, UI and secondary textures.',
    values: { format: 'etc1s', quality: 50, effort: 3, colorSpace: 'srgb', normalMap: false, mipmaps: true },
  },
  {
    id: 'normal',
    label: 'Normal map',
    hint: 'UASTC, linear, normal-map tuning and re-normalized mipmaps.',
    values: { format: 'uastc', quality: 90, effort: 3, uastcZstd: true, uastcDict: 1024, colorSpace: 'linear', normalMap: true, mipmaps: true },
  },
  {
    id: 'data',
    label: 'Masks & data (roughness, AO…)',
    hint: 'UASTC without RDO, linear. Keeps values as accurate as block compression allows.',
    values: { format: 'uastc', quality: 100, effort: 5, uastcZstd: true, colorSpace: 'linear', normalMap: false, mipmaps: true },
  },
  {
    id: 'lossless',
    label: 'Lossless · packed textures',
    hint: 'Uncompressed RGBA8 + Zstd, linear, no mipmaps. Every value is stored exactly (e.g. Texture Packer output).',
    values: {
      format: 'raw',
      rawChannels: 'rgba',
      rawDepth: '8',
      rawCompression: 'zstd',
      zstdLevel: 9,
      colorSpace: 'linear',
      normalMap: false,
      mipmaps: false,
      alpha: 'auto',
    },
  },
  {
    id: 'photo',
    label: 'Photo · XUASTC 6×6 (experimental)',
    hint: 'Basis Universal 2.x latent codec. Very small files; needs a v2 transcoder.',
    values: { format: 'xuastc', block: '6x6', quality: 75, effort: 1, colorSpace: 'srgb', normalMap: false, mipmaps: true },
  },
  {
    id: 'hdr',
    label: 'HDR · UASTC HDR 4×4',
    hint: 'Standard ASTC HDR 4×4 data that transcodes quickly to BC6H.',
    values: { format: 'hdr4x4', effort: 3, uastcZstd: true, colorSpace: 'srgb', mipmaps: true },
  },
];

// --- Formats -----------------------------------------------------------------------------------

export const ASTC_BLOCKS = ['4x4', '5x4', '5x5', '6x5', '6x6', '8x5', '8x6', '8x8', '10x5', '10x6', '10x8', '10x10', '12x10', '12x12'];

export const blockBpp = (block: string) => {
  const [w, h] = block.split('x').map(Number);
  return 128 / (w * h);
};

export interface FormatInfo {
  label: string;
  group: string;
  short: string;
  /** One-line support/compatibility note shown under the format picker. */
  note: string;
  links: Link[];
}

export interface Link {
  label: string;
  href: string;
}

export const L = {
  basis: { label: 'Basis Universal', href: 'https://github.com/BinomialLLC/basis_universal#readme' },
  etc1s: {
    label: 'ETC1S specification',
    href: 'https://github.com/BinomialLLC/basis_universal/wiki/.basis-File-Format-and-ETC1S-Texture-Video-Specification',
  },
  uastc: { label: 'UASTC LDR 4×4 specification', href: 'https://github.com/BinomialLLC/basis_universal/wiki/UASTC-LDR-4x4-Texture-Specification' },
  uastcRdo: { label: 'UASTC RDO details', href: 'https://github.com/BinomialLLC/basis_universal/wiki/UASTC-implementation-details' },
  xuastc: { label: 'XUASTC LDR overview', href: 'https://github.com/BinomialLLC/basis_universal/wiki/XUASTC-LDR' },
  astcGuide: { label: 'ASTC & XUASTC usage guide', href: 'https://github.com/BinomialLLC/basis_universal/wiki/ASTC-and-XUASTC-LDR-Usage-Guide' },
  jpegForAstc: { label: 'JPEG for ASTC (block sizes compared)', href: 'https://github.com/BinomialLLC/basis_universal/wiki/JPEG-for-ASTC' },
  xubc7: { label: 'XUBC7 format', href: 'https://github.com/BinomialLLC/basis_universal/wiki/XUBC7-File-Format' },
  hdr4x4: { label: 'UASTC HDR 4×4 specification', href: 'https://github.com/BinomialLLC/basis_universal/wiki/UASTC-HDR-4x4-Texture-Specification' },
  hdr6x6: { label: 'ASTC HDR 6×6 notes', href: 'https://github.com/BinomialLLC/basis_universal/wiki/UASTC-HDR-6x6-Support-Notes' },
  hdr6x6i: {
    label: 'UASTC HDR 6×6 intermediate',
    href: 'https://github.com/BinomialLLC/basis_universal/wiki/UASTC-HDR-6x6-Intermediate-File-Format-(Basis-GPU-Photo-6x6)',
  },
  ktx2Tech: { label: 'Basis KTX2 support details', href: 'https://github.com/BinomialLLC/basis_universal/wiki/KTX2-File-Format-Support-Technical-Details' },
  ktxSpec: { label: 'KTX 2.0 specification', href: 'https://registry.khronos.org/KTX/specs/2.0/ktxspec.v2.html' },
  ktxOrientation: { label: 'KTXorientation key', href: 'https://registry.khronos.org/KTX/specs/2.0/ktxspec.v2.html#_ktxorientation' },
  ktxArtist: { label: 'KTX artist guide (Khronos)', href: 'https://github.com/KhronosGroup/3D-Formats-Guidelines/blob/main/KTXArtistGuide.md' },
  gltfBasisu: {
    label: 'glTF KHR_texture_basisu',
    href: 'https://github.com/KhronosGroup/glTF/blob/main/extensions/2.0/Khronos/KHR_texture_basisu/README.md',
  },
  dfd: { label: 'Khronos Data Format spec', href: 'https://registry.khronos.org/DataFormat/specs/1.3/dataformat.1.3.html' },
  astc: { label: 'ASTC format overview (Arm)', href: 'https://github.com/ARM-software/astc-encoder/blob/main/Docs/FormatOverview.md' },
  rdo: { label: 'Rate–distortion optimization', href: 'https://en.wikipedia.org/wiki/Rate%E2%80%93distortion_optimization' },
  mipmap: { label: 'Mipmaps', href: 'https://en.wikipedia.org/wiki/Mipmap' },
  srgb: { label: 'Gamma & sRGB textures', href: 'https://learnopengl.com/Advanced-Lighting/Gamma-Correction' },
  normal: { label: 'Normal mapping', href: 'https://learnopengl.com/Advanced-Lighting/Normal-Mapping' },
  psnr: { label: 'PSNR', href: 'https://en.wikipedia.org/wiki/Peak_signal-to-noise_ratio' },
  zstd: { label: 'Zstandard', href: 'https://facebook.github.io/zstd/' },
  zlib: { label: 'zlib', href: 'https://en.wikipedia.org/wiki/Zlib' },
  npot: { label: 'Non-power-of-two textures', href: 'https://www.khronos.org/opengl/wiki/NPOT_Texture' },
  swizzle: { label: 'Texture swizzling', href: 'https://www.khronos.org/opengl/wiki/Texture#Swizzle_mask' },
  resample: { label: 'Image resampling filters', href: 'https://en.wikipedia.org/wiki/Image_scaling' },
  alpha: { label: 'Alpha channels', href: 'https://en.wikipedia.org/wiki/Alpha_compositing' },
  hdrUpconv: { label: 'LDR → HDR upconversion', href: 'https://github.com/BinomialLLC/basis_universal#readme' },
  three: { label: 'three.js KTX2Loader', href: 'https://threejs.org/docs/#examples/en/loaders/KTX2Loader' },
} satisfies Record<string, Link>;

export const FORMATS: Record<FormatId, FormatInfo> = {
  etc1s: {
    label: 'ETC1S',
    group: 'Basis Universal · transcoded on load',
    short: 'ETC1S',
    note: 'Smallest files, low–medium quality. Transcodes to every GPU format; supported by three.js, Babylon.js and glTF (KHR_texture_basisu).',
    links: [L.etc1s, L.gltfBasisu, L.ktxArtist],
  },
  uastc: {
    label: 'UASTC LDR 4×4',
    group: 'Basis Universal · transcoded on load',
    short: 'UASTC',
    note: 'High quality, 8 bits/pixel on the GPU. Widely supported (three.js, Babylon.js, glTF). RDO + Zstd make the download much smaller.',
    links: [L.uastc, L.uastcRdo, L.gltfBasisu],
  },
  xuastc: {
    label: 'XUASTC LDR (any ASTC block size)',
    group: 'Basis Universal · transcoded on load',
    short: 'XUASTC',
    note: 'New in Basis Universal 2.x: supercompressed ASTC with very small files. Needs a v2 transcoder, and its KTX2 encoding is not standardised by Khronos yet.',
    links: [L.xuastc, L.astcGuide, L.jpegForAstc],
  },
  xubc7: {
    label: 'XUBC7',
    group: 'Basis Universal · transcoded on load',
    short: 'XUBC7',
    note: 'New in Basis Universal 2.x: supercompressed BC7 (desktop quality). Needs a v2 transcoder; not standardised in KTX2 yet.',
    links: [L.xubc7, L.ktx2Tech],
  },
  astc: {
    label: 'ASTC LDR (native)',
    group: 'Native GPU data',
    short: 'ASTC',
    note: 'Plain ASTC blocks with a standard VkFormat. Loads directly on GPUs with ASTC (phones, tablets, Apple silicon); others need a transcoder that reads ASTC.',
    links: [L.astc, L.astcGuide],
  },
  hdr4x4: {
    label: 'UASTC HDR 4×4',
    group: 'HDR',
    short: 'HDR 4×4',
    note: 'Standard ASTC HDR 4×4 data (8 bpp) that transcodes quickly to BC6H. LDR images are converted to linear light first.',
    links: [L.hdr4x4, L.hdrUpconv],
  },
  hdr6x6: {
    label: 'ASTC HDR 6×6',
    group: 'HDR',
    short: 'HDR 6×6',
    note: 'Standard ASTC HDR 6×6 data (3.56 bpp). Optional RDO + Zstd for smaller files.',
    links: [L.hdr6x6, L.hdrUpconv],
  },
  hdr6x6i: {
    label: 'UASTC HDR 6×6 intermediate',
    group: 'HDR',
    short: 'HDR 6×6i',
    note: 'Supercompressed intermediate that transcodes to ASTC HDR 6×6 or BC6H. Needs Basis Universal 1.60+ transcoder.',
    links: [L.hdr6x6i, L.hdrUpconv],
  },
  raw: {
    label: 'Uncompressed (lossless)',
    group: 'Uncompressed',
    short: 'Raw',
    note: 'Exact pixel values, readable by any KTX2 loader. Uses the most GPU memory (no block compression); Zstd/Zlib only shrink the download.',
    links: [L.ktxSpec, L.zstd],
  },
};

/**
 * Effort to start from when switching codec. The browser encoder is single-threaded, and effort
 * costs very different amounts of time per codec (XUASTC effort 3 is ~20× slower than effort 0).
 */
export const DEFAULT_EFFORT: Record<FormatId, number> = {
  etc1s: 3,
  uastc: 3,
  xuastc: 1,
  astc: 1,
  xubc7: 2,
  hdr4x4: 3,
  hdr6x6: 2,
  hdr6x6i: 2,
  raw: 0,
};

export const isHdr = (f: FormatId) => f === 'hdr4x4' || f === 'hdr6x6' || f === 'hdr6x6i';
const usesBlock = (s: Settings) => s.format === 'xuastc' || s.format === 'astc';
const hasQuality = (s: Settings) => ['etc1s', 'uastc', 'xuastc', 'xubc7', 'hdr6x6', 'hdr6x6i'].includes(s.format);
const isBasis = (s: Settings) => s.format !== 'raw';

// --- Setting definitions ---------------------------------------------------------------------

interface FieldBase {
  key: keyof Settings;
  label: string;
  help: string;
  links?: Link[];
  show?: (s: Settings) => boolean;
}

export type Field =
  | (FieldBase & { kind: 'select'; options: [string, string][] | ((s: Settings) => [string, string][]) })
  | (FieldBase & { kind: 'range'; min: number; max: number; step?: number; describe?: (s: Settings) => string })
  | (FieldBase & { kind: 'toggle' })
  | (FieldBase & { kind: 'number'; min: number; max: number; step?: number; placeholder?: string });

export interface Section {
  id: string;
  title: string;
  expert?: boolean;
  show?: (s: Settings) => boolean;
  fields: Field[];
}

const MIP_FILTERS: [string, string][] = [
  ['0', 'Box'],
  ['1', 'Tent (bilinear)'],
  ['2', 'Bell'],
  ['3', 'B-spline'],
  ['4', 'Mitchell'],
  ['5', 'Blackman'],
  ['6', 'Lanczos 3'],
  ['7', 'Lanczos 4'],
  ['8', 'Lanczos 6'],
  ['9', 'Lanczos 12'],
  ['10', 'Kaiser (default)'],
  ['11', 'Gaussian'],
  ['12', 'Catmull-Rom'],
  ['13', 'Quadratic interp'],
  ['14', 'Quadratic approx'],
  ['15', 'Quadratic mix'],
];

const SRC: [string, string][] = [
  ['r', 'R'],
  ['g', 'G'],
  ['b', 'B'],
  ['a', 'A'],
  ['0', '0'],
  ['1', '1'],
];

function qualityMeaning(s: Settings): string {
  const q = s.quality;
  switch (s.format) {
    case 'etc1s':
      return `ETC1S quality level ${Math.round((q / 100) * 255)} of 255`;
    case 'uastc':
      return q >= 100 ? 'No RDO: best quality, largest file' : `RDO on, λ ≈ ${(20 * (1 - q / 100) ** 1.3).toFixed(2)}`;
    case 'xuastc':
      return q >= 100 ? 'DCT off: best quality' : `DCT quality ${q} + lossy supercompression`;
    case 'xubc7':
      return `XUBC7 quality ${Math.max(1, q)}`;
    case 'hdr6x6':
    case 'hdr6x6i':
      return q >= 100 ? 'No RDO' : `RDO λ ≈ ${Math.round(50000 * (1 - q / 100) ** 1.5)}`;
    default:
      return '';
  }
}

function effortMeaning(s: Settings): string {
  const e = s.effort;
  switch (s.format) {
    case 'etc1s':
      return `ETC1S compression level ${Math.round((e / 10) * 6)} of 6`;
    case 'uastc':
      return `Pack level: ${['fastest', 'faster', 'default', 'slower', 'very slow'][Math.round((e / 10) * 4)]}`;
    case 'hdr4x4':
      return `UASTC HDR level ${Math.round((e / 10) * 4)} of 4`;
    case 'raw':
      return '';
    case 'xuastc':
    case 'astc':
      return `Effort ${e} of 10${e >= 3 ? ' · slow in the browser' : ''}`;
    default:
      return `Effort ${e} of 10`;
  }
}

export const SECTIONS: Section[] = [
  {
    id: 'format',
    title: 'Format',
    fields: [
      {
        key: 'format',
        kind: 'select',
        label: 'Codec',
        help:
          'How the pixels are compressed. Basis Universal formats are stored once and transcoded at load time to whatever ' +
          'the GPU supports (BC7 on desktop, ASTC/ETC2 on mobile). Native ASTC is used as-is. Uncompressed keeps exact values.',
        links: [L.basis, L.ktxArtist, L.ktxSpec],
        options: () => (Object.keys(FORMATS) as FormatId[]).map((id) => [id, FORMATS[id].label]),
      },
      {
        key: 'block',
        kind: 'select',
        label: 'Block size',
        help:
          'ASTC compresses each block of pixels into 128 bits, so bigger blocks mean fewer bits per pixel: 4×4 = 8 bpp ' +
          '(best quality), 6×6 = 3.56 bpp, 8×8 = 2 bpp, 12×12 = 0.89 bpp (blurriest). This also sets the GPU memory on ASTC devices.',
        links: [L.astc, L.jpegForAstc],
        show: usesBlock,
        options: () => ASTC_BLOCKS.map((b) => [b, `${b.replace('x', '×')} · ${blockBpp(b).toFixed(2)} bpp`]),
      },
      {
        key: 'rawChannels',
        kind: 'select',
        label: 'Channels',
        help:
          'Which channels to store. R or RG halve or quarter the size for masks and two-channel data. Many GPUs pad RGB ' +
          'to RGBA in memory, so RGB rarely saves GPU memory.',
        links: [L.ktxSpec],
        show: (s) => s.format === 'raw',
        options: [
          ['rgba', 'RGBA'],
          ['rgb', 'RGB'],
          ['rg', 'RG'],
          ['r', 'R (single channel)'],
        ],
      },
      {
        key: 'rawDepth',
        kind: 'select',
        label: 'Bit depth',
        help:
          '8 bits per channel (256 levels) or 16 bits (65,536 levels). 16-bit is only worth it for 16-bit PNG sources ' +
          'such as height maps. There is no 16-bit sRGB format, so with 16-bit the values are stored as linear light.',
        show: (s) => s.format === 'raw',
        options: [
          ['8', '8-bit'],
          ['16', '16-bit'],
        ],
      },
      {
        key: 'rawCompression',
        kind: 'select',
        label: 'Supercompression',
        help:
          'Lossless compression of the whole file, undone by the loader before upload. Zstd is fast to decode and is what ' +
          'three.js and KTX-Software expect; Zlib is more widely available but less supported by KTX2 loaders.',
        links: [L.zstd, L.zlib],
        show: (s) => s.format === 'raw',
        options: [
          ['zstd', 'Zstandard'],
          ['zlib', 'Zlib'],
          ['none', 'None'],
        ],
      },
      {
        key: 'zstdLevel',
        kind: 'range',
        label: 'Zstd level',
        min: 1,
        max: 22,
        help: 'Higher levels make smaller files but encode more slowly. Decoding speed barely changes. 19–22 are very slow on large images.',
        links: [L.zstd],
        show: (s) => s.format === 'raw' && s.rawCompression === 'zstd',
      },
    ],
  },
  {
    id: 'quality',
    title: 'Quality',
    show: isBasis,
    fields: [
      {
        key: 'quality',
        kind: 'range',
        label: 'Quality',
        min: 0,
        max: 100,
        help:
          'Basis Universal’s unified quality scale (0–100). It trades file size for quality, and means something different ' +
          'per codec: the ETC1S codebook size; for UASTC and HDR 6×6 the strength of rate–distortion optimization (100 = off); ' +
          'for XUASTC the DCT quality. GPU memory does not change.',
        links: [L.rdo, L.basis],
        show: hasQuality,
        describe: qualityMeaning,
      },
      {
        key: 'effort',
        kind: 'range',
        label: 'Effort',
        min: 0,
        max: 10,
        help:
          'How hard the encoder searches for a good encoding (0–10). Higher is slower but can improve quality at the same ' +
          'size. It does not change how fast the texture loads. The in-browser encoder uses one CPU core, so high effort ' +
          'can take minutes on large images, especially for XUASTC and ASTC; switching codec resets it to a fast default.',
        links: [L.basis],
        describe: effortMeaning,
      },
      {
        key: 'uastcZstd',
        kind: 'toggle',
        label: 'Zstd supercompression',
        help:
          'Losslessly compresses the UASTC/ASTC HDR blocks with Zstandard. Combined with RDO (quality below 100) this often ' +
          'halves the download. Loaders decompress it before upload, so GPU memory is unchanged.',
        links: [L.zstd, L.uastcRdo],
        show: (s) => s.format === 'uastc' || s.format === 'hdr4x4' || s.format === 'hdr6x6',
      },
    ],
  },
  {
    id: 'color',
    title: 'Color',
    fields: [
      {
        key: 'colorSpace',
        kind: 'select',
        label: 'Color space',
        help:
          'sRGB for anything people look at directly (albedo, base color, UI, photos): the GPU converts to linear when ' +
          'sampling, and the encoder spends bits where the eye notices. Linear for data such as normal, roughness, ' +
          'metalness, masks and packed textures, where values must not be gamma-converted.',
        links: [L.srgb, L.ktxArtist],
        options: [
          ['srgb', 'sRGB (color)'],
          ['linear', 'Linear (data)'],
        ],
      },
      {
        key: 'normalMap',
        kind: 'toggle',
        label: 'Normal map',
        help:
          'Tunes the encoder for tangent-space normal maps: linear color, equal channel weights, no RDO shortcuts that ' +
          'bend normals, and every pixel (and mipmap) re-normalized to unit length.',
        links: [L.normal],
        show: (s) => isBasis(s) && !isHdr(s.format),
      },
    ],
  },
  {
    id: 'mips',
    title: 'Mipmaps',
    fields: [
      {
        key: 'mipmaps',
        kind: 'toggle',
        label: 'Generate mipmaps',
        help:
          'Pre-shrunk copies at ½, ¼, … size that the GPU uses when the texture is small on screen. They prevent shimmering ' +
          'and speed up rendering, at about +33% size. Turn off for UI, sprites, lookup tables and packed data.',
        links: [L.mipmap],
      },
      {
        key: 'mipFilter',
        kind: 'select',
        label: 'Filter',
        help:
          'The resampling filter used to shrink each level. Kaiser (default) and Lanczos stay sharp; Box and Tent are ' +
          'softer; Gaussian is the blurriest. Uncompressed output always uses a box filter.',
        links: [L.resample],
        show: (s) => s.mipmaps && isBasis(s),
        options: MIP_FILTERS,
      },
      {
        key: 'mipWrap',
        kind: 'toggle',
        label: 'Wrap edges',
        help:
          'Sample across the opposite edge when filtering, for textures that tile/repeat. Leave off (clamp) for textures ' +
          'that are not tiled, or the edges pick up colors from the other side.',
        show: (s) => s.mipmaps && isBasis(s),
      },
      {
        key: 'mipSmallest',
        kind: 'number',
        label: 'Smallest level',
        min: 1,
        max: 16384,
        help: 'Stop generating mipmaps when a side reaches this size (1 = a full chain down to 1×1).',
        show: (s) => s.mipmaps && isBasis(s),
      },
    ],
  },
  {
    id: 'size',
    title: 'Size & orientation',
    fields: [
      {
        key: 'maxSize',
        kind: 'select',
        label: 'Max size',
        help: 'Downscales images whose longest side is bigger, keeping the aspect ratio. Most GPUs cap textures at 4096–16384 px.',
        options: [
          ['0', 'Original'],
          ['8192', '8192'],
          ['4096', '4096'],
          ['2048', '2048'],
          ['1024', '1024'],
          ['512', '512'],
          ['256', '256'],
        ],
      },
      {
        key: 'resize',
        kind: 'select',
        label: 'Dimensions',
        help:
          'WebGL 1 needs power-of-two sizes for mipmaps and repeat wrapping, and some APIs need compressed textures to be a ' +
          'multiple of 4. WebGL 2, WebGPU and native APIs accept any size.',
        links: [L.npot],
        options: [
          ['none', 'Keep'],
          ['mult4', 'Multiple of 4'],
          ['pot-nearest', 'Power of two · nearest'],
          ['pot-up', 'Power of two · up'],
          ['pot-down', 'Power of two · down'],
        ],
      },
      {
        key: 'yFlip',
        kind: 'toggle',
        label: 'Flip vertically',
        help:
          'Stores the image bottom-up. Only needed for renderers that expect OpenGL-style texture coordinates and cannot ' +
          'flip compressed textures on upload. glTF and three.js expect top-down (off). Sets the KTXorientation key.',
        links: [L.ktxOrientation],
      },
    ],
  },
  {
    id: 'channels',
    title: 'Alpha & channels',
    fields: [
      {
        key: 'alpha',
        kind: 'select',
        label: 'Alpha',
        help:
          'Auto keeps alpha only if some pixel is not fully opaque. Force always stores alpha. Drop sets alpha to 255, which ' +
          'saves space in ETC1S and lets transcoders pick formats without alpha.',
        links: [L.alpha],
        options: [
          ['auto', 'Auto (detect)'],
          ['force', 'Always keep'],
          ['drop', 'Remove'],
        ],
      },
      {
        key: 'swizR',
        kind: 'select',
        label: 'Swizzle',
        help:
          'Rearranges channels before encoding: each output channel takes its value from the chosen input channel, or a ' +
          'constant 0 or 1. For example, A ← R turns a greyscale mask into alpha.',
        links: [L.swizzle],
        options: SRC,
      },
      { key: 'swizG', kind: 'select', label: '', help: '', options: SRC },
      { key: 'swizB', kind: 'select', label: '', help: '', options: SRC },
      { key: 'swizA', kind: 'select', label: '', help: '', options: SRC },
    ],
  },
  {
    id: 'etc1s-expert',
    title: 'ETC1S · expert',
    expert: true,
    show: (s) => s.format === 'etc1s',
    fields: [
      {
        key: 'etc1sEndpoints',
        kind: 'number',
        label: 'Endpoint clusters',
        min: 1,
        max: 16128,
        placeholder: 'auto',
        help:
          'Size of the color-endpoint codebook (max 16128). Overrides the quality slider together with selector clusters: ' +
          'more clusters means better color accuracy and a bigger file.',
        links: [L.etc1s],
      },
      {
        key: 'etc1sSelectors',
        kind: 'number',
        label: 'Selector clusters',
        min: 1,
        max: 16128,
        placeholder: 'auto',
        help: 'Size of the selector (pixel pattern) codebook. More clusters keep more detail and make the file bigger.',
        links: [L.etc1s],
      },
      {
        key: 'etc1sEndpointRdo',
        kind: 'number',
        label: 'Endpoint RDO threshold',
        min: 0,
        max: 100,
        step: 0.05,
        placeholder: '1.5',
        help: 'How much extra error the endpoint RDO pass may add to save bits. Higher = smaller and blockier. Default 1.5.',
        links: [L.rdo],
      },
      {
        key: 'etc1sSelectorRdo',
        kind: 'number',
        label: 'Selector RDO threshold',
        min: 0,
        max: 100,
        step: 0.05,
        placeholder: '1.25',
        help: 'How much extra error the selector RDO pass may add to save bits. Default 1.25.',
        links: [L.rdo],
      },
      {
        key: 'etc1sNoEndpointRdo',
        kind: 'toggle',
        label: 'Disable endpoint RDO',
        help: 'Turns off endpoint rate–distortion optimization: slightly better quality, slightly bigger file.',
      },
      {
        key: 'etc1sNoSelectorRdo',
        kind: 'toggle',
        label: 'Disable selector RDO',
        help: 'Turns off selector rate–distortion optimization: slightly better quality, slightly bigger file.',
      },
    ],
  },
  {
    id: 'uastc-expert',
    title: 'UASTC RDO · expert',
    expert: true,
    show: (s) => s.format === 'uastc',
    fields: [
      {
        key: 'uastcLambda',
        kind: 'number',
        label: 'RDO λ (lambda)',
        min: 0.001,
        max: 10,
        step: 0.05,
        placeholder: 'from quality',
        help:
          'Directly sets the RDO strength, enabling RDO even at quality 100. Lower = higher quality and larger file. ' +
          'Good values are 0.2–3; the command-line default is 1.',
        links: [L.uastcRdo, L.rdo],
      },
      {
        key: 'uastcDict',
        kind: 'number',
        label: 'Dictionary size',
        min: 64,
        max: 65536,
        placeholder: '4096',
        help:
          'How far back RDO looks for repeated byte patterns. Bigger finds more matches (slightly smaller file) but encodes ' +
          'much more slowly: 1024 (this page’s default) is about twice as fast as the encoder’s own default of 4096.',
        links: [L.uastcRdo],
      },
      {
        key: 'uastcMaxRms',
        kind: 'number',
        label: 'Max RMS increase',
        min: 0.01,
        max: 100,
        step: 0.5,
        placeholder: '10',
        help: 'Upper limit on how much RDO may increase a block’s error, as a ratio. Lower protects detail.',
        links: [L.uastcRdo],
      },
      {
        key: 'uastcSkipRms',
        kind: 'number',
        label: 'Skip block RMS',
        min: 0.01,
        max: 100,
        step: 0.5,
        placeholder: '8',
        help: 'Blocks with more error than this are left alone by RDO, which protects busy/high-detail areas.',
        links: [L.uastcRdo],
      },
    ],
  },
  {
    id: 'xuastc-expert',
    title: 'XUASTC / ASTC · expert',
    expert: true,
    show: (s) => s.format === 'xuastc' || s.format === 'astc',
    fields: [
      {
        key: 'xuSyntax',
        kind: 'select',
        label: 'Entropy coding',
        help:
          'How XUASTC data is packed. Arithmetic gives the smallest files; Zstd transcodes fastest; Hybrid is in between.',
        links: [L.xuastc, L.astcGuide],
        show: (s) => s.format === 'xuastc',
        options: [
          ['default', 'Default'],
          ['0', 'Arithmetic (smallest)'],
          ['1', 'Hybrid'],
          ['2', 'Zstd (fastest decode)'],
        ],
      },
      {
        key: 'xuDeblock',
        kind: 'select',
        label: 'Deblocking',
        help:
          'Large ASTC blocks can show block edges. The encoder can optimize blocks with a deblocking filter in mind (SCD) ' +
          'and mark the file so the transcoder or a shader smooths edges.',
        links: [L.astcGuide],
        options: [
          ['default', 'Default (≥10×8 blocks)'],
          ['0', 'Off'],
          ['1', 'SCD + filter on ≥10×8 blocks'],
          ['2', 'SCD + filter on all blocks'],
          ['3', 'SCD only, no filter'],
          ['4', 'Filter only on ≥10×8 blocks'],
          ['5', 'Filter only on all blocks'],
        ],
      },
      {
        key: 'xuSharpen',
        kind: 'select',
        label: 'Sharpen mipmaps',
        help: 'Sharpens mipmap levels before compression to counter the softness of large blocks.',
        links: [L.astcGuide],
        options: [
          ['default', 'Default (off)'],
          ['0', 'Off'],
          ['1', 'Only ≥10×8 blocks'],
          ['2', 'All block sizes'],
        ],
      },
      {
        key: 'xuNoSubsets',
        kind: 'toggle',
        label: 'Disable 2–3 subsets',
        help: 'Lower quality, but faster transcoding to BC7 on desktop GPUs.',
        links: [L.astcGuide],
      },
      {
        key: 'xuNoDualPlane',
        kind: 'toggle',
        label: 'Disable RGB dual plane',
        help: 'Lower quality, but faster transcoding to BC7 on desktop GPUs.',
        links: [L.astcGuide],
      },
      {
        key: 'xuBlur',
        kind: 'toggle',
        label: 'Blur candidates',
        help: 'Lets the encoder try slightly blurred blocks that compress better. Very slow.',
      },
    ],
  },
  {
    id: 'hdr',
    title: 'HDR',
    show: (s) => isHdr(s.format),
    fields: [
      {
        key: 'hdrNits',
        kind: 'number',
        label: 'LDR white (nits)',
        min: 1,
        max: 10000,
        help:
          'PNG/JPEG/WebP are standard dynamic range. To store them in an HDR format, white is mapped to this brightness ' +
          'in nits (cd/m²). 100 matches a typical SDR display. Stored in the file as LDRUpconversionMultiplier.',
        links: [L.hdrUpconv],
      },
      {
        key: 'hdrSrgbToLinear',
        kind: 'toggle',
        label: 'sRGB → linear',
        help: 'Undo the sRGB curve before upconverting, so the HDR data is linear light. Leave on for normal images.',
        links: [L.srgb],
      },
      {
        key: 'hdrRec2020',
        kind: 'toggle',
        label: 'Rec. 2020 primaries',
        help: 'Mark the data as Rec. 2020 wide gamut instead of Rec. 709/sRGB (it does not convert colors).',
        links: [L.dfd],
        show: (s) => s.format === 'hdr6x6' || s.format === 'hdr6x6i',
      },
    ],
  },
];

// --- Settings → encoder calls -----------------------------------------------------------------

const BASIS_FORMAT: Record<Exclude<FormatId, 'raw'>, (s: Settings) => string> = {
  etc1s: () => 'cETC1S',
  uastc: () => 'cUASTC_LDR_4x4',
  xuastc: (s) => `cXUASTC_LDR_${s.block}`,
  astc: (s) => `cASTC_LDR_${s.block}`,
  xubc7: () => 'cXUBC7',
  hdr4x4: () => 'cUASTC_HDR_4x4',
  hdr6x6: () => 'cASTC_HDR_6x6',
  hdr6x6i: () => 'cUASTC_HDR_6x6_INTERMEDIATE',
};

export function encoderCalls(s: Settings): Call[] {
  if (s.format === 'raw') throw new Error('Uncompressed output does not use the Basis encoder.');
  const calls: Call[] = [];
  const quality = hasQuality(s) ? Math.max(s.format === 'etc1s' ? 1 : 0, s.quality) : -1;
  calls.push(['setFormatModeAndQualityEffort', `fmt:${BASIS_FORMAT[s.format](s)}`, quality, s.effort, true]);
  const hdr = isHdr(s.format);
  const srgb = s.colorSpace === 'srgb' && !s.normalMap;
  if (!hdr) {
    if (s.normalMap) {
      calls.push(['setNormalMapPreset'], ['setRenormalize', true], ['setMipRenormalize', true]);
    } else {
      calls.push([srgb ? 'setSRGBPreset' : 'setLinearPreset']);
    }
  } else {
    calls.push(['setKTX2AndBasisSRGBTransferFunc', false], ['setMipSRGB', false]);
    if (s.hdrRec2020 && s.format !== 'hdr4x4') calls.push(['setRec2020', true]);
  }
  calls.push(['setYFlip', s.yFlip]);
  calls.push(['setCheckForAlpha', s.alpha !== 'drop']);
  calls.push(['setForceAlpha', s.alpha === 'force']);
  calls.push(['setMipGen', s.mipmaps]);
  if (s.mipmaps) {
    calls.push(['setMipFilter', Number(s.mipFilter)], ['setMipWrapping', s.mipWrap], ['setMipSmallestDimension', s.mipSmallest]);
    if (!hdr) calls.push(['setMipSRGB', srgb]);
  }
  if (s.format === 'uastc' || s.format === 'hdr4x4' || s.format === 'hdr6x6') {
    calls.push(['setKTX2UASTCSupercompression', s.uastcZstd]);
  }
  if (s.format === 'etc1s') {
    if (s.etc1sEndpoints != null || s.etc1sSelectors != null) {
      // Explicit codebook sizes replace the quality level.
      calls.push(['setQualityLevel', -1]);
      calls.push(['setMaxEndpointClusters', s.etc1sEndpoints ?? 512], ['setMaxSelectorClusters', s.etc1sSelectors ?? 512]);
    }
    if (s.etc1sEndpointRdo != null) calls.push(['setEndpointRDOThresh', s.etc1sEndpointRdo]);
    if (s.etc1sSelectorRdo != null) calls.push(['setSelectorRDOThresh', s.etc1sSelectorRdo]);
    if (s.etc1sNoEndpointRdo) calls.push(['setNoEndpointRDO', true]);
    if (s.etc1sNoSelectorRdo) calls.push(['setNoSelectorRDO', true]);
  }
  if (s.format === 'uastc') {
    if (s.uastcLambda != null) calls.push(['setRDOUASTC', true], ['setRDOUASTCQualityScalar', s.uastcLambda]);
    if (s.uastcDict != null) calls.push(['setRDOUASTCDictSize', s.uastcDict]);
    if (s.uastcMaxRms != null) calls.push(['setRDOUASTCMaxAllowedRMSIncreaseRatio', s.uastcMaxRms]);
    if (s.uastcSkipRms != null) calls.push(['setRDOUASTCSkipBlockRMSThresh', s.uastcSkipRms]);
  }
  if (s.format === 'xuastc' || s.format === 'astc') {
    if (s.format === 'xuastc' && s.xuSyntax !== 'default') calls.push(['setXUASTCLDRSyntax', Number(s.xuSyntax)]);
    if (s.xuDeblock !== 'default') calls.push(['setXUASTCLDRDeblockingMode', Number(s.xuDeblock)]);
    if (s.xuSharpen !== 'default') calls.push(['setXUASTCLDRSharpenMode', Number(s.xuSharpen)]);
    if (s.xuNoSubsets) calls.push(['setXUASTCLDRForceDisableSubsets', true]);
    if (s.xuNoDualPlane) calls.push(['setXUASTCLDRForceDisableRGBDualPlane', true]);
    if (s.xuBlur) calls.push(['setXUASTCLDRUseBlurring', true]);
  }
  return calls;
}

// --- GPU memory estimate -------------------------------------------------------------------

/** Bits per pixel in GPU memory once loaded, per likely target. */
export function gpuTargets(s: Settings, hasAlpha: boolean): { label: string; bpp: number }[] {
  switch (s.format) {
    case 'etc1s':
      return hasAlpha
        ? [{ label: 'BC7 / ASTC 4×4 / ETC2', bpp: 8 }]
        : [
            { label: 'BC7 / ASTC 4×4', bpp: 8 },
            { label: 'BC1 / ETC1 (no alpha)', bpp: 4 },
          ];
    case 'uastc':
    case 'xubc7':
      return [{ label: 'BC7 / ASTC 4×4', bpp: 8 }];
    case 'xuastc':
    case 'astc':
      return [
        { label: `ASTC ${s.block.replace('x', '×')}`, bpp: blockBpp(s.block) },
        { label: 'BC7 (desktop)', bpp: 8 },
      ];
    case 'hdr4x4':
      return [{ label: 'ASTC HDR 4×4 / BC6H', bpp: 8 }];
    case 'hdr6x6':
    case 'hdr6x6i':
      return [
        { label: 'ASTC HDR 6×6', bpp: blockBpp('6x6') },
        { label: 'BC6H (desktop)', bpp: 8 },
      ];
    case 'raw': {
      const ch = { rgba: 4, rgb: 3, rg: 2, r: 1 }[s.rawChannels];
      return [{ label: `${s.rawChannels.toUpperCase()}${s.rawDepth}`, bpp: ch * Number(s.rawDepth) }];
    }
  }
}

export function matchPreset(s: Settings): string {
  for (const p of PRESETS) {
    const all = { ...DEFAULTS, ...p.values };
    if ((Object.keys(p.values) as (keyof Settings)[]).every((k) => all[k] === s[k])) return p.id;
  }
  return 'custom';
}
