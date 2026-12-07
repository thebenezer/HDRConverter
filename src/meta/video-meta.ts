import { analyze, classify, formatValue, humanize, type GeoPoint, type MetaEntry, type MetaReport } from './types';

/**
 * Reads container metadata from QuickTime (.mov) and MP4 files: the movie header,
 * track info, Apple's `keys`/`ilst` metadata (location, device, Live Photo ID…)
 * and classic `udta` ©-atoms. Only the `moov` box is read, so a multi-GB video
 * costs a few small reads.
 */
export interface VideoKeep {
  creationTime?: string; // ISO 8601 UTC, for the mvhd box
  /** Apple keys to carry over in "safe" mode, e.g. com.apple.quicktime.make. */
  appleTags: Record<string, string>;
}

export interface VideoMeta extends MetaReport {
  keep: VideoKeep;
}

const MAX_MOOV = 64 * 1024 * 1024;
const MAC_EPOCH = Date.UTC(1904, 0, 1);

const COPYRIGHT_ATOMS: Record<string, string> = {
  '©xyz': 'Location (ISO 6709)',
  '©day': 'Date',
  '©mak': 'Make',
  '©mod': 'Model',
  '©swr': 'Software',
  '©too': 'Encoder',
  '©nam': 'Title',
  '©ART': 'Artist',
  '©aut': 'Author',
  '©cmt': 'Comment',
  '©des': 'Description',
  '©cpy': 'Copyright',
  '©inf': 'Information',
  '©req': 'Requirements',
  '©enc': 'Encoded by',
};

const SAFE_APPLE_KEYS = /^com\.apple\.quicktime\.(make|model|software|creationdate)$/;

export async function readVideoMeta(file: Blob): Promise<VideoMeta> {
  const entries: MetaEntry[] = [];
  const keep: VideoKeep = { appleTags: {} };
  let location: GeoPoint | undefined;

  const push = (source: string, key: string, label: string, value: unknown, group?: MetaEntry['group']) => {
    const v = formatValue(value);
    if (!v) return;
    entries.push({ source, key, label, value: v, group: group ?? classify(source, key) });
  };

  const moov = await findMoov(file);
  if (!moov) return { entries, findings: [], keep };

  const text = (b: Uint8Array) => new TextDecoder().decode(b).replace(/\0+$/, '');
  let trackNo = 0;

  const walk = (buf: DataView, start: number, end: number, path: string[]) => {
    let p = start;
    while (p + 8 <= end) {
      let size = buf.getUint32(p);
      const type = fourcc(buf, p + 4);
      let header = 8;
      if (size === 1) {
        size = Number(buf.getBigUint64(p + 8));
        header = 16;
      } else if (size === 0) {
        size = end - p;
      }
      if (size < header || p + size > end) break;
      const body = p + header;
      const bodyEnd = p + size;
      const parent = path[path.length - 1];

      switch (type) {
        case 'trak':
          trackNo++;
          walk(buf, body, bodyEnd, [...path, type]);
          break;
        case 'moov':
        case 'mdia':
        case 'minf':
        case 'stbl':
        case 'udta':
          walk(buf, body, bodyEnd, [...path, type]);
          break;
        case 'meta': {
          // ISO 'meta' is a full box (4 extra bytes); QuickTime's is not.
          const isFull = buf.getUint32(body) === 0 && fourcc(buf, body + 8) === 'hdlr';
          const keys = parseMeta(buf, isFull ? body + 4 : body, bodyEnd);
          for (const { key, value } of keys) {
            const label = humanize(key);
            push('QuickTime', key, label, value);
            if (/location\.ISO6709$/i.test(key) && typeof value === 'string') location ??= parseIso6709(value);
            if (SAFE_APPLE_KEYS.test(key) && typeof value === 'string') keep.appleTags[key] = value;
          }
          break;
        }
        case 'mvhd': {
          const v = buf.getUint8(body);
          const created = v === 1 ? Number(buf.getBigUint64(body + 4)) : buf.getUint32(body + 4);
          const modified = v === 1 ? Number(buf.getBigUint64(body + 12)) : buf.getUint32(body + 8);
          const timescale = buf.getUint32(body + (v === 1 ? 20 : 12));
          const duration = v === 1 ? Number(buf.getBigUint64(body + 24)) : buf.getUint32(body + 16);
          if (created) {
            keep.creationTime = new Date(MAC_EPOCH + created * 1000).toISOString();
            push('QuickTime', 'CreationTime', 'Creation time (UTC)', keep.creationTime, 'Date & time');
          }
          if (modified && modified !== created)
            push('QuickTime', 'ModifyTime', 'Modified (UTC)', new Date(MAC_EPOCH + modified * 1000).toISOString(), 'Date & time');
          if (timescale) push('QuickTime', 'Duration', 'Duration', `${(duration / timescale).toFixed(2)} s`, 'Image & video');
          break;
        }
        case 'tkhd': {
          const w = buf.getUint32(bodyEnd - 8) / 65536;
          const h = buf.getUint32(bodyEnd - 4) / 65536;
          if (w && h) push('QuickTime', `Track${trackNo}.Size`, `Track ${trackNo} size`, `${w}×${h}`, 'Image & video');
          break;
        }
        case 'hdlr':
          if (parent === 'mdia') {
            const kind = fourcc(buf, body + 8);
            const names: Record<string, string> = { vide: 'Video', soun: 'Audio', meta: 'Timed metadata', text: 'Text' };
            push('QuickTime', `Track${trackNo}.Type`, `Track ${trackNo} type`, names[kind] ?? kind, 'Image & video');
          }
          break;
        case 'stsd': {
          const codec = fourcc(buf, body + 12);
          push('QuickTime', `Track${trackNo}.Codec`, `Track ${trackNo} codec`, codec, 'Image & video');
          break;
        }
        default:
          if (parent === 'udta' && type.charCodeAt(0) === 0xa9) {
            const value = readCopyrightAtom(buf, body, bodyEnd, text);
            if (value) {
              const label = COPYRIGHT_ATOMS[type] ?? type;
              push('QuickTime', type, label, value, type === '©xyz' ? 'Location' : undefined);
              if (type === '©xyz') location ??= parseIso6709(value);
            }
          }
      }
      p += size;
    }
  };

  walk(moov, 0, moov.byteLength, []);
  return { entries, findings: analyze(entries, location), location, keep };
}

async function findMoov(file: Blob): Promise<DataView | null> {
  let p = 0;
  while (p + 8 <= file.size) {
    const head = new DataView(await file.slice(p, p + 16).arrayBuffer());
    let size = head.getUint32(0);
    const type = fourcc(head, 4);
    let header = 8;
    if (size === 1) {
      size = Number(head.getBigUint64(8));
      header = 16;
    } else if (size === 0) {
      size = file.size - p;
    }
    if (size < header) return null;
    if (type === 'moov') {
      if (size > MAX_MOOV) return null;
      return new DataView(await file.slice(p + header, p + size).arrayBuffer());
    }
    p += size;
  }
  return null;
}

function fourcc(dv: DataView, at: number): string {
  return String.fromCharCode(dv.getUint8(at), dv.getUint8(at + 1), dv.getUint8(at + 2), dv.getUint8(at + 3));
}

/** Parses a QuickTime/iTunes metadata box: `keys` + `ilst`. */
function parseMeta(buf: DataView, start: number, end: number): { key: string; value: unknown }[] {
  const keys: string[] = [];
  const items: { key: string; value: unknown }[] = [];
  const boxes = children(buf, start, end);
  const keysBox = boxes.find((b) => b.type === 'keys');
  if (keysBox) {
    const count = buf.getUint32(keysBox.body + 4);
    let p = keysBox.body + 8;
    for (let i = 0; i < count && p + 8 <= keysBox.end; i++) {
      const size = buf.getUint32(p);
      keys.push(new TextDecoder().decode(new Uint8Array(buf.buffer, buf.byteOffset + p + 8, Math.max(0, size - 8))));
      p += size;
    }
  }
  const ilst = boxes.find((b) => b.type === 'ilst');
  if (ilst) {
    for (const item of children(buf, ilst.body, ilst.end)) {
      const index = buf.getUint32(item.start + 4);
      const key = keysBox && index >= 1 && index <= keys.length ? keys[index - 1] : item.type;
      const data = children(buf, item.body, item.end).find((b) => b.type === 'data');
      if (!data) continue;
      items.push({ key, value: readDataBox(buf, data.body, data.end) });
    }
  }
  return items;
}

function children(buf: DataView, start: number, end: number) {
  const out: { type: string; start: number; body: number; end: number }[] = [];
  let p = start;
  while (p + 8 <= end) {
    const size = buf.getUint32(p);
    if (size < 8 || p + size > end) break;
    out.push({ type: fourcc(buf, p + 4), start: p, body: p + 8, end: p + size });
    p += size;
  }
  return out;
}

function readDataBox(buf: DataView, body: number, end: number): unknown {
  const type = buf.getUint32(body) & 0xffffff;
  const p = body + 8; // type (4) + locale (4)
  const len = end - p;
  const bytes = new Uint8Array(buf.buffer, buf.byteOffset + p, len);
  switch (type) {
    case 1:
      return new TextDecoder().decode(bytes);
    case 2:
      return new TextDecoder('utf-16be').decode(bytes);
    case 21:
    case 22: {
      const signed = type === 21;
      if (len === 1) return signed ? buf.getInt8(p) : buf.getUint8(p);
      if (len === 2) return signed ? buf.getInt16(p) : buf.getUint16(p);
      if (len === 4) return signed ? buf.getInt32(p) : buf.getUint32(p);
      if (len === 8) return Number(signed ? buf.getBigInt64(p) : buf.getBigUint64(p));
      return bytes.slice();
    }
    case 23:
      return buf.getFloat32(p);
    case 24:
      return buf.getFloat64(p);
    default:
      return bytes.slice();
  }
}

function readCopyrightAtom(buf: DataView, body: number, end: number, text: (b: Uint8Array) => string): string {
  // iTunes style: contains a 'data' box.
  const data = children(buf, body, end).find((b) => b.type === 'data');
  if (data) return formatValue(readDataBox(buf, data.body, data.end));
  // QuickTime style: [len:2][lang:2][text]
  if (body + 4 > end) return '';
  const len = buf.getUint16(body);
  return text(new Uint8Array(buf.buffer, buf.byteOffset + body + 4, Math.min(len, end - body - 4)));
}

/** "+37.7749-122.4194+012.000/" -> { lat, lon, alt } */
export function parseIso6709(s: string): GeoPoint | undefined {
  const m = s.match(/([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)?/);
  if (!m) return undefined;
  const lat = parseFloat(m[1]);
  const lon = parseFloat(m[2]);
  if (!isFinite(lat) || !isFinite(lon)) return undefined;
  return { lat, lon, alt: m[3] ? parseFloat(m[3]) : undefined };
}
