// heic-to bundles libheif (~3 MB), so it is only loaded when a HEIC needs it.
const loadHeicTo = () => import('heic-to');

export interface ImageOptions {
  type: 'image/jpeg' | 'image/png';
  quality: number; // 0..1
  p3ToSrgb: boolean;
}

export interface ImageResult {
  blob: Blob;
  width: number;
  height: number;
}

/**
 * Converts an HDR photo to an 8-bit SDR image.
 *
 * iPhone HDR photos are an SDR base image plus a gain map that HDR screens use to
 * brighten highlights. Decoding to a canvas yields the SDR base image, which is
 * the correct SDR rendition. Browsers that can decode the file themselves
 * (Safari for HEIC, all browsers for JPEG/PNG/AVIF) also color-manage it into
 * sRGB. Other browsers decode HEIC with libheif (WebAssembly), which returns the
 * raw Display P3 pixel values, so those are converted to sRGB here.
 */
export async function convertImage(file: File, opts: ImageOptions): Promise<ImageResult> {
  let bitmap: ImageBitmap | null = null;
  let needsP3Conversion = false;

  // The browser's own decoder applies color management and EXIF orientation.
  try {
    bitmap = await createImageBitmap(file, { colorSpaceConversion: 'default', imageOrientation: 'from-image' });
  } catch {
    bitmap = null;
  }

  if (!bitmap) {
    if (!(await isHeicFile(file))) throw new Error('This browser cannot decode this image format.');
    const { heicTo } = await loadHeicTo();
    bitmap = await heicTo({ blob: file, type: 'bitmap' });
    needsP3Conversion = opts.p3ToSrgb;
  }

  const { width, height } = bitmap;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { colorSpace: 'srgb', willReadFrequently: needsP3Conversion });
  if (!ctx) throw new Error('Canvas 2D is not available.');

  if (opts.type === 'image/jpeg') {
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);
  }
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();

  if (needsP3Conversion) {
    const data = ctx.getImageData(0, 0, width, height);
    displayP3ToSrgb(data.data);
    ctx.putImageData(data, 0, 0);
  }

  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, opts.type, opts.type === 'image/jpeg' ? opts.quality : undefined),
  );
  // Release the canvas backing store right away; photos can be 48 MP.
  canvas.width = canvas.height = 0;
  if (!blob) throw new Error('Encoding the image failed (it may be too large for this browser).');
  return { blob, width, height };
}

async function isHeicFile(file: File): Promise<boolean> {
  if (/\.(heic|heif)$/i.test(file.name) || /image\/hei[cf]/.test(file.type)) return true;
  try {
    const { isHeic } = await loadHeicTo();
    return await isHeic(file);
  } catch {
    return false;
  }
}

// --- Display P3 -> sRGB -----------------------------------------------------
// Both spaces share the sRGB transfer curve and the D65 white point, so the
// conversion is: decode curve -> 3x3 matrix in linear light -> clip -> encode.

const P3_TO_SRGB = [
  1.2249401, -0.2249404, 0.0,
  -0.0420569, 1.0420571, 0.0,
  -0.0196376, -0.0786361, 1.0982735,
];

const LINEAR_SIZE = 4096;
let decodeLut: Float32Array | null = null;
let encodeLut: Uint8ClampedArray | null = null;

function buildLuts() {
  decodeLut = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    decodeLut[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }
  encodeLut = new Uint8ClampedArray(LINEAR_SIZE + 1);
  for (let i = 0; i <= LINEAR_SIZE; i++) {
    const l = i / LINEAR_SIZE;
    const c = l <= 0.0031308 ? l * 12.92 : 1.055 * Math.pow(l, 1 / 2.4) - 0.055;
    encodeLut[i] = Math.round(c * 255);
  }
}

export function displayP3ToSrgb(px: Uint8ClampedArray) {
  if (!decodeLut || !encodeLut) buildLuts();
  const dec = decodeLut!;
  const enc = encodeLut!;
  const [m0, m1, m2, m3, m4, m5, m6, m7, m8] = P3_TO_SRGB;
  const n = LINEAR_SIZE;
  for (let i = 0; i < px.length; i += 4) {
    const r = dec[px[i]];
    const g = dec[px[i + 1]];
    const b = dec[px[i + 2]];
    const sr = m0 * r + m1 * g + m2 * b;
    const sg = m3 * r + m4 * g + m5 * b;
    const sb = m6 * r + m7 * g + m8 * b;
    px[i] = enc[sr <= 0 ? 0 : sr >= 1 ? n : (sr * n + 0.5) | 0];
    px[i + 1] = enc[sg <= 0 ? 0 : sg >= 1 ? n : (sg * n + 0.5) | 0];
    px[i + 2] = enc[sb <= 0 ? 0 : sb >= 1 ? n : (sb * n + 0.5) | 0];
  }
}
