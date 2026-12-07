/** What metadata the converted file should carry. */
export type MetaMode = 'strip' | 'safe' | 'all';

export const META_MODE_LABELS: Record<MetaMode, string> = {
  strip: 'Remove all',
  safe: 'Keep date & camera only',
  all: 'Keep everything',
};

export type Severity = 'high' | 'medium' | 'low';

export type Group =
  | 'Location'
  | 'People & contact'
  | 'Date & time'
  | 'Camera & device'
  | 'Capture settings'
  | 'Image & video'
  | 'Color profile'
  | 'Other';

export const GROUP_ORDER: Group[] = [
  'Location',
  'People & contact',
  'Date & time',
  'Camera & device',
  'Capture settings',
  'Image & video',
  'Color profile',
  'Other',
];

export interface MetaEntry {
  /** Where it came from, e.g. "EXIF", "GPS", "XMP", "QuickTime". */
  source: string;
  key: string;
  label: string;
  value: string;
  group: Group;
  severity?: Severity;
  /** Why it is flagged, e.g. "email address". */
  reason?: string;
}

export interface Finding {
  kind: 'location' | 'name' | 'email' | 'phone' | 'people' | 'identifier' | 'date' | 'device';
  severity: Severity;
  title: string;
  values: string[];
  /** The metadata fields the values were found in. */
  fields: string[];
}

export interface GeoPoint {
  lat: number;
  lon: number;
  alt?: number;
}

export interface MetaReport {
  entries: MetaEntry[];
  findings: Finding[];
  location?: GeoPoint;
}

// --- Classification ------------------------------------------------------------

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
// Phone numbers: international or (area) style with enough digits; avoids dates and decimals.
const PHONE_RE = /(?:\+\d{1,3}[\s.-]?)?\(?\d{2,4}\)?[\s.-]\d{3,4}[\s.-]\d{3,4}\b/g;

const NAME_KEY_RE =
  /artist|author|creator|owner|by-?line|copyright|rights|credit|contact|publisher|writer|editor|captionwriter|xpauthor|lastkeywordxmp|^name$/i;
const PEOPLE_KEY_RE = /personinimage|regions?\b|regionlist|face|people/i;
const ID_KEY_RE =
  /serial|uniqueid|imageuniqueid|documentid|instanceid|content\.identifier|contentidentifier|uuid|burstuuid|livephoto|mediagroupuuid/i;
const LOCATION_KEY_RE = /^gps|latitude|longitude|location|iso6709|©xyz|city|country|sublocation|province|state$/i;
const DATE_KEY_RE = /date|time(?!.*exposure)|offset|creation|modif/i;
const DEVICE_KEY_RE = /make|model|lens|software|camera|device|host|firmware|encoder|tool/i;
const CAPTURE_KEY_RE =
  /exposure|fnumber|aperture|iso|focal|flash|metering|whitebalance|shutter|brightness|scene|sensing|gain|subject(distance|area)|digitalzoom|contrast|saturation|sharpness/i;
const IMAGE_KEY_RE =
  /width|height|dimension|orientation|resolution|colorspace|compression|bitspersample|ycbcr|pixel|codec|duration|frame|track|bitdepth|colortype|interlace|rotation|handler/i;
const TEXT_KEY_RE = /description|comment|title|caption|keywords|subject|headline|label|usercomment|instructions/i;

/** Drops vendor prefixes so "com.apple.quicktime.make" is matched as "make". */
export function bareKey(key: string): string {
  return key.replace(/^com\.apple\.(quicktime|photos)\./i, '');
}

export function classify(source: string, rawKey: string): Group {
  const key = bareKey(rawKey);
  if (source === 'ICC') return 'Color profile';
  if (LOCATION_KEY_RE.test(key)) return 'Location';
  if (NAME_KEY_RE.test(key) || PEOPLE_KEY_RE.test(key) || TEXT_KEY_RE.test(key)) return 'People & contact';
  if (CAPTURE_KEY_RE.test(key)) return 'Capture settings';
  if (DATE_KEY_RE.test(key) && !/exposure/i.test(key)) return 'Date & time';
  if (DEVICE_KEY_RE.test(key) || ID_KEY_RE.test(key)) return 'Camera & device';
  if (IMAGE_KEY_RE.test(key)) return 'Image & video';
  return 'Other';
}

/** Turns "OffsetTimeOriginal" / "com.apple.quicktime.location.ISO6709" into a readable label. */
export function humanize(key: string): string {
  const k = key.replace(/^com\.apple\.quicktime\./, '').replace(/^com\.apple\.photos\./, '');
  return k
    .replace(/[._:-]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^./, (c) => c.toUpperCase());
}

/** Flags sensitive entries in place and summarizes them as findings. */
export function analyze(entries: MetaEntry[], location?: GeoPoint): Finding[] {
  const findings = new Map<Finding['kind'], Finding>();
  const add = (kind: Finding['kind'], severity: Severity, title: string, value: string, field: string) => {
    let f = findings.get(kind);
    if (!f) findings.set(kind, (f = { kind, severity, title, values: [], fields: [] }));
    if (value && !f.values.includes(value)) f.values.push(value);
    if (!f.fields.includes(field)) f.fields.push(field);
  };
  const flag = (e: MetaEntry, severity: Severity, reason: string) => {
    const rank = { high: 3, medium: 2, low: 1 };
    if (!e.severity || rank[severity] > rank[e.severity]) {
      e.severity = severity;
      e.reason = reason;
    }
  };

  for (const e of entries) {
    if (!e.value || e.group === 'Color profile') continue;
    const key = bareKey(e.key);

    const emails = e.value.match(EMAIL_RE);
    if (emails) {
      emails.forEach((m) => add('email', 'high', 'Email address', m, e.label));
      flag(e, 'high', 'email address');
    }
    if (e.group === 'People & contact' || e.group === 'Other') {
      const ph = e.value.match(PHONE_RE);
      if (ph) {
        ph.forEach((m) => add('phone', 'high', 'Phone number', m.trim(), e.label));
        flag(e, 'high', 'phone number');
      }
    }

    if (e.group === 'Location') {
      flag(e, 'high', 'location');
      // With parsed coordinates the finding shows those instead (set below).
      add('location', 'high', 'Location', location ? '' : e.value, e.label);
    } else if (PEOPLE_KEY_RE.test(key)) {
      add('people', 'high', 'Tagged people', e.value, e.label);
      flag(e, 'high', 'people in photo');
    } else if (NAME_KEY_RE.test(key)) {
      const v = e.value.replace(EMAIL_RE, '').replace(/^[©(c)\s]+|copyright\s*/gi, '').trim();
      add('name', 'high', 'Name', v || e.value, e.label);
      flag(e, 'high', 'name');
    } else if (ID_KEY_RE.test(key)) {
      add('identifier', 'medium', 'Unique device or file ID', e.value, e.label);
      flag(e, 'medium', 'can link photos to one device');
    } else if (e.group === 'Date & time') {
      add('date', 'low', 'Date & time', '', e.label);
      flag(e, 'low', 'when it was taken');
    } else if (e.group === 'Camera & device' && /make|model/i.test(key)) {
      add('device', 'low', 'Device', e.value, e.label);
      flag(e, 'low', 'which device took it');
    }
  }

  if (location) {
    const f = findings.get('location');
    if (f) f.values = [formatGeo(location)];
    else findings.set('location', { kind: 'location', severity: 'high', title: 'Location', values: [formatGeo(location)], fields: [] });
  }

  const order: Finding['kind'][] = ['location', 'people', 'name', 'email', 'phone', 'identifier', 'date', 'device'];
  return order.flatMap((k) => (findings.has(k) ? [findings.get(k)!] : []));
}

export function formatGeo(p: GeoPoint): string {
  const lat = `${Math.abs(p.lat).toFixed(5)}° ${p.lat >= 0 ? 'N' : 'S'}`;
  const lon = `${Math.abs(p.lon).toFixed(5)}° ${p.lon >= 0 ? 'E' : 'W'}`;
  return `${lat}, ${lon}${p.alt != null ? ` · ${Math.round(p.alt)} m` : ''}`;
}

export function formatValue(v: unknown): string {
  if (v == null) return '';
  if (typeof v === 'string') return v.replace(/\0+$/g, '').trim();
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(+v.toFixed(6));
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (v instanceof Date) return isNaN(+v) ? '' : v.toISOString();
  if (v instanceof Uint8Array || v instanceof ArrayBuffer) {
    const n = v instanceof ArrayBuffer ? v.byteLength : v.length;
    return `‹binary, ${n} bytes›`;
  }
  if (Array.isArray(v)) {
    if (v.length > 16 && v.every((x) => typeof x === 'number')) return `‹${v.length} values›`;
    return v.map(formatValue).filter(Boolean).join(', ');
  }
  if (typeof v === 'object') {
    try {
      return JSON.stringify(v);
    } catch {
      return String(v);
    }
  }
  return String(v);
}
