import { analyze, classify, formatValue, humanize, type GeoPoint, type MetaEntry, type MetaMode, type MetaReport } from './types';

// exifr parses EXIF/GPS/XMP/IPTC/ICC from JPEG, HEIC, AVIF, PNG and TIFF.
const loadExifr = () => import('exifr').then((m) => m.default);

/** EXIF fields the converter can write back into the converted photo. */
export interface ImageKeep {
  make?: string;
  model?: string;
  software?: string;
  lensMake?: string;
  lensModel?: string;
  dateTime?: string; // "YYYY:MM:DD HH:MM:SS"
  dateTimeOriginal?: string;
  dateTimeDigitized?: string;
  offsetTime?: string;
  offsetTimeOriginal?: string;
  exposureTime?: number;
  fNumber?: number;
  iso?: number;
  focalLength?: number;
  focalLength35?: number;
  artist?: string;
  copyright?: string;
  description?: string;
  gps?: GeoPoint;
}

export interface ImageMeta extends MetaReport {
  keep: ImageKeep;
}

const SEGMENT_LABELS: Record<string, string> = {
  ifd0: 'EXIF',
  ifd1: 'EXIF thumbnail',
  exif: 'EXIF',
  gps: 'GPS',
  interop: 'EXIF',
  xmp: 'XMP',
  iptc: 'IPTC',
  icc: 'ICC',
  jfif: 'JFIF',
  ihdr: 'PNG',
};

// Fields that are only structure, not information.
const SKIP_KEYS = /^(ExifIFDPointer|GPSInfo|InteropIFD|ThumbnailOffset|ThumbnailLength|_raw|xmlns|about|GPSVersionID|ExifVersion|FlashpixVersion|ComponentsConfiguration)$/i;

export async function readImageMeta(file: Blob): Promise<ImageMeta> {
  const exifr = await loadExifr();
  let out: Record<string, Record<string, unknown>> | undefined;
  try {
    out = await exifr.parse(file, {
      tiff: true,
      ifd0: {},
      ifd1: false,
      exif: true,
      gps: true,
      interop: false,
      makerNote: false,
      userComment: true,
      xmp: true,
      iptc: true,
      icc: true,
      jfif: false,
      ihdr: true,
      mergeOutput: false,
      translateKeys: true,
      translateValues: true,
      reviveValues: false,
      sanitize: true,
      multiSegment: true,
    } as never);
  } catch (err) {
    console.warn('Could not read metadata:', err);
  }
  let segments: Record<string, Record<string, unknown>> = out ?? {};

  // exifr can miss EXIF in some HEIF files (it ignores the iloc base offset).
  // Fall back to locating the "Exif\0\0" + TIFF header block directly.
  if (!segments.ifd0 && !segments.exif && !segments.gps) {
    const tiff = await findTiffBlock(file);
    if (tiff) {
      try {
        const extra = await exifr.parse(tiff, {
          ifd0: {}, exif: true, gps: true, interop: false, ifd1: false, makerNote: false, userComment: true,
          mergeOutput: false, translateValues: true, reviveValues: false, sanitize: true,
        } as never);
        if (extra) segments = { ...segments, ...extra };
      } catch (err) {
        console.warn('Could not read EXIF block:', err);
      }
    }
  }

  const entries: MetaEntry[] = [];
  const seen = new Set<string>();
  for (const [segment, data] of Object.entries(segments)) {
    if (!data || typeof data !== 'object') continue;
    const source = SEGMENT_LABELS[segment] ?? segment.toUpperCase();
    flatten(data, '', (key, value) => {
      const leaf = key.split('.').pop()!;
      if (SKIP_KEYS.test(leaf)) return;
      const v = formatValue(value);
      if (!v) return;
      const id = `${source}:${key}`;
      if (seen.has(id)) return;
      seen.add(id);
      entries.push({ source, key, label: humanize(key), value: v, group: classify(source, leaf) });
    });
  }

  const ifd0 = segments.ifd0 ?? {};
  const exif = segments.exif ?? {};
  const gpsSeg = segments.gps ?? {};
  const location = readGps(gpsSeg);
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.replace(/\0+$/, '').trim() : undefined);
  const num = (v: unknown) => (typeof v === 'number' && isFinite(v) ? v : undefined);

  const keep: ImageKeep = {
    make: str(ifd0.Make),
    model: str(ifd0.Model),
    software: str(ifd0.Software),
    lensMake: str(exif.LensMake),
    lensModel: str(exif.LensModel),
    dateTime: str(ifd0.ModifyDate ?? ifd0.DateTime),
    dateTimeOriginal: str(exif.DateTimeOriginal),
    dateTimeDigitized: str(exif.CreateDate ?? exif.DateTimeDigitized),
    offsetTime: str(exif.OffsetTime),
    offsetTimeOriginal: str(exif.OffsetTimeOriginal),
    exposureTime: num(exif.ExposureTime),
    fNumber: num(exif.FNumber),
    iso: num(exif.ISO ?? exif.ISOSpeedRatings),
    focalLength: num(exif.FocalLength),
    focalLength35: num(exif.FocalLengthIn35mmFormat ?? exif.FocalLengthIn35mmFilm),
    artist: str(ifd0.Artist),
    copyright: str(ifd0.Copyright),
    description: str(ifd0.ImageDescription),
    gps: location,
  };

  return { entries, findings: analyze(entries, location), location, keep };
}

const SCAN_LIMIT = 64 * 1024 * 1024;

async function findTiffBlock(file: Blob): Promise<Uint8Array | null> {
  const bytes = new Uint8Array(await file.slice(0, SCAN_LIMIT).arrayBuffer());
  // "Exif\0\0" followed by "MM\0*" or "II*\0"
  for (let i = 0; i + 10 < bytes.length; i++) {
    if (bytes[i] !== 0x45 || bytes[i + 1] !== 0x78 || bytes[i + 2] !== 0x69 || bytes[i + 3] !== 0x66) continue;
    if (bytes[i + 4] !== 0 || bytes[i + 5] !== 0) continue;
    const t = i + 6;
    const mm = bytes[t] === 0x4d && bytes[t + 1] === 0x4d && bytes[t + 2] === 0 && bytes[t + 3] === 0x2a;
    const ii = bytes[t] === 0x49 && bytes[t + 1] === 0x49 && bytes[t + 2] === 0x2a && bytes[t + 3] === 0;
    if (mm || ii) return bytes.slice(t, Math.min(bytes.length, t + 1024 * 1024));
  }
  return null;
}

function flatten(obj: unknown, prefix: string, cb: (key: string, value: unknown) => void, depth = 0) {
  if (obj && typeof obj === 'object' && !Array.isArray(obj) && !(obj instanceof Uint8Array) && depth < 6) {
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      flatten(v, prefix ? `${prefix}.${k}` : k, cb, depth + 1);
    }
  } else if (Array.isArray(obj) && obj.some((x) => x && typeof x === 'object') && depth < 6) {
    obj.forEach((v, i) => flatten(v, `${prefix}[${i}]`, cb, depth + 1));
  } else {
    cb(prefix, obj);
  }
}

function readGps(g: Record<string, unknown>): GeoPoint | undefined {
  const dms = (v: unknown) =>
    Array.isArray(v) ? (v[0] ?? 0) + (v[1] ?? 0) / 60 + (v[2] ?? 0) / 3600 : typeof v === 'number' ? v : NaN;
  let lat = typeof g.latitude === 'number' ? g.latitude : dms(g.GPSLatitude);
  let lon = typeof g.longitude === 'number' ? g.longitude : dms(g.GPSLongitude);
  if (!isFinite(lat) || !isFinite(lon)) return undefined;
  if (typeof g.latitude !== 'number' && /^s/i.test(String(g.GPSLatitudeRef ?? ''))) lat = -lat;
  if (typeof g.longitude !== 'number' && /^w/i.test(String(g.GPSLongitudeRef ?? ''))) lon = -lon;
  let alt = typeof g.GPSAltitude === 'number' ? g.GPSAltitude : undefined;
  if (alt != null && (g.GPSAltitudeRef === 1 || /below/i.test(String(g.GPSAltitudeRef ?? '')))) alt = -alt;
  return { lat, lon, alt };
}

/** Picks which fields go into the output for the chosen mode. */
export function keepFor(mode: MetaMode, keep: ImageKeep): ImageKeep | null {
  if (mode === 'strip') return null;
  if (mode === 'all') return keep;
  const { gps: _g, artist: _a, copyright: _c, description: _d, ...safe } = keep;
  return safe;
}

// --- EXIF writer -----------------------------------------------------------------
// Writes a little-endian TIFF structure with IFD0, the Exif IFD and the GPS IFD.

type Tag = { tag: number; type: 1 | 2 | 3 | 4 | 5 | 7; values: number[] | Uint8Array };
const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1 } as const;

const ascii = (tag: number, s: string | undefined): Tag[] =>
  s ? [{ tag, type: 2, values: new Uint8Array([...new TextEncoder().encode(s), 0]) }] : [];
const short = (tag: number, n: number | undefined): Tag[] => (n != null ? [{ tag, type: 3, values: [Math.round(n)] }] : []);
const rational = (tag: number, ...ns: (number | undefined)[]): Tag[] =>
  ns.every((n) => n != null && isFinite(n) && n >= 0) ? [{ tag, type: 5, values: (ns as number[]).flatMap(toRational) }] : [];

function toRational(x: number): [number, number] {
  if (x === 0) return [0, 1];
  if (x < 1) {
    const inv = 1 / x;
    if (Math.abs(inv - Math.round(inv)) < 1e-6) return [1, Math.round(inv)]; // e.g. 1/120 s
  }
  const den = x >= 100000 ? 1 : 10000;
  return [Math.round(x * den), den];
}

function dms(deg: number): number[] {
  const a = Math.abs(deg);
  const d = Math.floor(a);
  const m = Math.floor((a - d) * 60);
  const s = (a - d - m / 60) * 3600;
  return [d, m, s];
}

export function buildExif(k: ImageKeep): Uint8Array | null {
  const exifTags: Tag[] = [
    ...rational(0x829a, k.exposureTime),
    ...rational(0x829d, k.fNumber),
    ...short(0x8827, k.iso),
    { tag: 0x9000, type: 7, values: new TextEncoder().encode('0232') },
    ...ascii(0x9003, k.dateTimeOriginal),
    ...ascii(0x9004, k.dateTimeDigitized),
    ...ascii(0x9010, k.offsetTime),
    ...ascii(0x9011, k.offsetTimeOriginal),
    ...rational(0x920a, k.focalLength),
    ...short(0xa001, 1), // ColorSpace: sRGB
    ...short(0xa405, k.focalLength35),
    ...ascii(0xa433, k.lensMake),
    ...ascii(0xa434, k.lensModel),
  ];
  const gpsTags: Tag[] = k.gps
    ? [
        { tag: 0x0000, type: 1, values: [2, 3, 0, 0] },
        ...ascii(0x0001, k.gps.lat >= 0 ? 'N' : 'S'),
        ...rational(0x0002, ...dms(k.gps.lat)),
        ...ascii(0x0003, k.gps.lon >= 0 ? 'E' : 'W'),
        ...rational(0x0004, ...dms(k.gps.lon)),
        ...(k.gps.alt != null
          ? [{ tag: 0x0005, type: 1 as const, values: [k.gps.alt < 0 ? 1 : 0] }, ...rational(0x0006, Math.abs(k.gps.alt))]
          : []),
      ]
    : [];
  const ifd0: Tag[] = [
    ...ascii(0x010e, k.description),
    ...ascii(0x010f, k.make),
    ...ascii(0x0110, k.model),
    ...short(0x0112, 1), // Orientation: pixels are already upright
    ...ascii(0x0131, k.software),
    ...ascii(0x0132, k.dateTime),
    ...ascii(0x013b, k.artist),
    ...ascii(0x8298, k.copyright),
  ];
  const hasInfo = ifd0.length > 1 || exifTags.length > 2 || gpsTags.length > 0;
  if (!hasInfo) return null;

  const ifds: Tag[][] = [ifd0, exifTags];
  if (gpsTags.length) ifds.push(gpsTags);
  // Pointers to the sub-IFDs; values are filled in once offsets are known.
  ifd0.push({ tag: 0x8769, type: 4, values: [0] });
  if (gpsTags.length) ifd0.push({ tag: 0x8825, type: 4, values: [0] });
  for (const ifd of ifds) ifd.sort((a, b) => a.tag - b.tag);

  const dataSize = (t: Tag) => TYPE_SIZE[t.type] * (t.type === 5 ? t.values.length / 2 : t.values.length);
  const ifdSize = (ifd: Tag[]) =>
    2 + ifd.length * 12 + 4 + ifd.reduce((n, t) => n + (dataSize(t) > 4 ? (dataSize(t) + 1) & ~1 : 0), 0);

  const offsets: number[] = [];
  let pos = 8;
  for (const ifd of ifds) {
    offsets.push(pos);
    pos += ifdSize(ifd);
  }
  (ifd0.find((t) => t.tag === 0x8769)!.values as number[])[0] = offsets[1];
  if (gpsTags.length) (ifd0.find((t) => t.tag === 0x8825)!.values as number[])[0] = offsets[2];

  const buf = new Uint8Array(pos);
  const dv = new DataView(buf.buffer);
  buf.set([0x49, 0x49, 0x2a, 0x00]); // "II*\0"
  dv.setUint32(4, 8, true);

  ifds.forEach((ifd, i) => {
    let p = offsets[i];
    let data = p + 2 + ifd.length * 12 + 4;
    dv.setUint16(p, ifd.length, true);
    p += 2;
    for (const t of ifd) {
      const size = dataSize(t);
      const count = t.type === 5 ? t.values.length / 2 : t.values.length;
      dv.setUint16(p, t.tag, true);
      dv.setUint16(p + 2, t.type, true);
      dv.setUint32(p + 4, count, true);
      let at = p + 8;
      if (size > 4) {
        dv.setUint32(p + 8, data, true);
        at = data;
        data += (size + 1) & ~1;
      }
      writeValues(dv, at, t);
      p += 12;
    }
    dv.setUint32(p, 0, true); // no next IFD
  });
  return buf;
}

function writeValues(dv: DataView, at: number, t: Tag) {
  const vals = Array.from(t.values);
  vals.forEach((v, i) => {
    switch (t.type) {
      case 1:
      case 2:
      case 7:
        dv.setUint8(at + i, v);
        break;
      case 3:
        dv.setUint16(at + i * 2, v, true);
        break;
      case 4:
      case 5:
        dv.setUint32(at + i * 4, Math.min(0xffffffff, Math.max(0, Math.round(v))), true);
        break;
    }
  });
}

/** Inserts a TIFF/EXIF block into a JPEG (APP1) or PNG (eXIf chunk). */
export async function embedExif(blob: Blob, tiff: Uint8Array | null): Promise<Blob> {
  if (!tiff) return blob;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    const len = 2 + 6 + tiff.length;
    if (len > 0xffff) return blob;
    const app1 = new Uint8Array(2 + len);
    app1.set([0xff, 0xe1, len >> 8, len & 0xff, 0x45, 0x78, 0x69, 0x66, 0, 0]); // "Exif\0\0"
    app1.set(tiff, 10);
    return new Blob([bytes.subarray(0, 2), app1, bytes.subarray(2)], { type: blob.type });
  }
  if (bytes[0] === 0x89 && bytes[1] === 0x50) {
    // After the signature (8 bytes) and IHDR (8 + 13 + 4 bytes).
    const at = 8 + 25;
    const chunk = new Uint8Array(12 + tiff.length);
    const dv = new DataView(chunk.buffer);
    dv.setUint32(0, tiff.length);
    chunk.set([0x65, 0x58, 0x49, 0x66], 4); // "eXIf"
    chunk.set(tiff, 8);
    dv.setUint32(8 + tiff.length, crc32(chunk.subarray(4, 8 + tiff.length)));
    return new Blob([bytes.subarray(0, at), chunk, bytes.subarray(at)], { type: blob.type });
  }
  return blob;
}

let crcTable: Uint32Array | null = null;
function crc32(data: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = crcTable[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
