/**
 * Cubic Bézier paths in image pixel coordinates.
 *
 * A path has one or more closed subpaths (holes and separate islands), filled
 * with the even-odd rule like SVG `fill-rule="evenodd"`. Each anchor stores its
 * incoming and outgoing control points; a handle equal to the anchor is a corner.
 */

export interface Anchor {
  x: number;
  y: number;
  inX: number;
  inY: number;
  outX: number;
  outY: number;
  /** How the two handles follow each other; inferred from their shape when unset. */
  mirror?: Mirror;
}

/** Figma's vertex mirroring: independent handles, mirrored angle, or mirrored angle and length. */
export type Mirror = 'none' | 'angle' | 'length';

export type Subpath = Anchor[];
export type Pt = [number, number];

export const corner = (x: number, y: number): Anchor => ({ x, y, inX: x, inY: y, outX: x, outY: y });

export const isCorner = (a: Anchor) => a.inX === a.x && a.inY === a.y && a.outX === a.x && a.outY === a.y;

export function cloneSubpaths(s: Subpath[]): Subpath[] {
  return s.map((sp) => sp.map((a) => ({ ...a })));
}

/** Point on the cubic from a to b at t. */
export function cubicAt(a: Anchor, b: Anchor, t: number): Pt {
  const u = 1 - t;
  const w0 = u * u * u,
    w1 = 3 * u * u * t,
    w2 = 3 * u * t * t,
    w3 = t * t * t;
  return [w0 * a.x + w1 * a.outX + w2 * b.inX + w3 * b.x, w0 * a.y + w1 * a.outY + w2 * b.inY + w3 * b.y];
}

/** Flattens closed subpaths into polygons with segments of at most ~`tol` px. */
export function flatten(subpaths: Subpath[], tol = 0.35): Pt[][] {
  return subpaths
    .filter((sp) => sp.length >= 2)
    .map((sp) => {
      const out: Pt[] = [];
      for (let i = 0; i < sp.length; i++) {
        const a = sp[i];
        const b = sp[(i + 1) % sp.length];
        out.push([a.x, a.y]);
        const straight = a.outX === a.x && a.outY === a.y && b.inX === b.x && b.inY === b.y;
        if (straight) continue;
        const net =
          Math.hypot(a.outX - a.x, a.outY - a.y) + Math.hypot(b.inX - a.outX, b.inY - a.outY) + Math.hypot(b.x - b.inX, b.y - b.inY);
        const n = Math.min(400, Math.max(2, Math.ceil(net / tol)));
        for (let k = 1; k < n; k++) out.push(cubicAt(a, b, k / n));
      }
      return out;
    });
}

/** Splits segment i (anchor i → i+1) at t, inserting a new anchor; the shape is unchanged. */
export function splitSegment(sp: Subpath, i: number, t: number) {
  const a = sp[i];
  const j = (i + 1) % sp.length;
  const b = sp[j];
  const lerp = (p: Pt, q: Pt): Pt => [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];
  if (a.outX === a.x && a.outY === a.y && b.inX === b.x && b.inY === b.y) {
    // A straight line stays straight: the new point is a corner on it.
    const mid = corner(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t);
    sp.splice(i + 1, 0, mid);
    return i + 1;
  }
  const p0: Pt = [a.x, a.y],
    p1: Pt = [a.outX, a.outY],
    p2: Pt = [b.inX, b.inY],
    p3: Pt = [b.x, b.y];
  const p01 = lerp(p0, p1),
    p12 = lerp(p1, p2),
    p23 = lerp(p2, p3);
  const p012 = lerp(p01, p12),
    p123 = lerp(p12, p23);
  const m = lerp(p012, p123);
  a.outX = p01[0];
  a.outY = p01[1];
  b.inX = p23[0];
  b.inY = p23[1];
  const mid: Anchor = { x: m[0], y: m[1], inX: p012[0], inY: p012[1], outX: p123[0], outY: p123[1] };
  sp.splice(i + 1, 0, mid);
  return i + 1;
}

/** Gives anchor i smooth handles from its neighbours (Catmull-Rom style). */
export function smoothAnchor(sp: Subpath, i: number, tension = 1) {
  const a = sp[i];
  const prev = sp[(i - 1 + sp.length) % sp.length];
  const next = sp[(i + 1) % sp.length];
  let tx = (next.x - prev.x) / 2;
  let ty = (next.y - prev.y) / 2;
  const len = Math.hypot(tx, ty) || 1;
  const din = Math.hypot(a.x - prev.x, a.y - prev.y);
  const dout = Math.hypot(next.x - a.x, next.y - a.y);
  tx /= len;
  ty /= len;
  a.inX = a.x - (tx * din * tension) / 3;
  a.inY = a.y - (ty * din * tension) / 3;
  a.outX = a.x + (tx * dout * tension) / 3;
  a.outY = a.y + (ty * dout * tension) / 3;
  delete a.mirror;
}

export function makeCorner(a: Anchor) {
  delete a.mirror;
  a.inX = a.outX = a.x;
  a.inY = a.outY = a.y;
}

/** Moves an anchor and its handles together. */
export function moveAnchor(a: Anchor, x: number, y: number) {
  const dx = x - a.x;
  const dy = y - a.y;
  a.x = x;
  a.y = y;
  a.inX += dx;
  a.inY += dy;
  a.outX += dx;
  a.outY += dy;
}

/** The anchor's mirroring: stored, or inferred from its handles. */
export function mirrorOf(a: Anchor): Mirror {
  if (a.mirror) return a.mirror;
  const li = Math.hypot(a.inX - a.x, a.inY - a.y);
  const lo = Math.hypot(a.outX - a.x, a.outY - a.y);
  if (li < 1e-6 || lo < 1e-6) return 'none';
  const cross = (a.inX - a.x) * (a.outY - a.y) - (a.inY - a.y) * (a.outX - a.x);
  const dot = (a.inX - a.x) * (a.outX - a.x) + (a.inY - a.y) * (a.outY - a.y);
  if (dot >= 0 || Math.abs(cross) > 0.02 * li * lo) return 'none';
  return Math.abs(li - lo) < 0.01 * Math.max(li, lo) ? 'length' : 'angle';
}

/**
 * Moves one handle; the opposite handle follows the mirroring mode
 * ('angle': opposite direction, own length; 'length': exact reflection).
 */
export function moveHandle(a: Anchor, which: 'in' | 'out', x: number, y: number, mode: Mirror) {
  if (which === 'in') {
    a.inX = x;
    a.inY = y;
  } else {
    a.outX = x;
    a.outY = y;
  }
  if (mode === 'none') return;
  const [ox, oy] = which === 'in' ? [a.outX, a.outY] : [a.inX, a.inY];
  const dx = x - a.x;
  const dy = y - a.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return;
  const otherLen = mode === 'length' ? len : Math.hypot(ox - a.x, oy - a.y);
  if (otherLen < 1e-6) return;
  const nx = a.x - (dx / len) * otherLen;
  const ny = a.y - (dy / len) * otherLen;
  if (which === 'in') {
    a.outX = nx;
    a.outY = ny;
  } else {
    a.inX = nx;
    a.inY = ny;
  }
}

/** Applies a mirroring mode to an anchor's handles right away (the out handle leads). */
export function setMirror(a: Anchor, mode: Mirror) {
  a.mirror = mode;
  if (mode === 'none') return;
  const lo = Math.hypot(a.outX - a.x, a.outY - a.y);
  const li = Math.hypot(a.inX - a.x, a.inY - a.y);
  if (lo < 1e-6 && li < 1e-6) return;
  if (lo >= 1e-6) moveHandle(a, 'out', a.outX, a.outY, mode);
  else moveHandle(a, 'in', a.inX, a.inY, mode);
}

/**
 * Bends the segment a→b so the curve passes through (x, y) at parameter t,
 * starting from the original control points c1, c2 (Figma's segment drag).
 */
export function bendSegment(
  a: Anchor,
  b: Anchor,
  t: number,
  c1: Pt,
  c2: Pt,
  x: number,
  y: number,
  ma: Mirror = mirrorOf(a),
  mb: Mirror = mirrorOf(b),
) {
  const mt = 1 - t;
  const p0: Pt = [a.x, a.y];
  const p3: Pt = [b.x, b.y];
  const at = (i: 0 | 1) => mt ** 3 * p0[i] + 3 * mt * mt * t * c1[i] + 3 * mt * t * t * c2[i] + t ** 3 * p3[i];
  const dx = x - at(0);
  const dy = y - at(1);
  const s1 = 3 * mt * mt * t;
  const s2 = 3 * mt * t * t;
  const k = 1 / (s1 * mt + s2 * t || 1);
  moveHandle(a, 'out', c1[0] + dx * k * mt, c1[1] + dy * k * mt, ma);
  moveHandle(b, 'in', c2[0] + dx * k * t, c2[1] + dy * k * t, mb);
}

// --- SVG ----------------------------------------------------------------------------------

const f = (n: number) => String(Math.round(n * 100) / 100);

export function toPathData(subpaths: Subpath[]): string {
  return subpaths
    .filter((sp) => sp.length >= 2)
    .map((sp) => {
      let d = `M${f(sp[0].x)} ${f(sp[0].y)}`;
      for (let i = 0; i < sp.length; i++) {
        const a = sp[i];
        const b = sp[(i + 1) % sp.length];
        const straight = a.outX === a.x && a.outY === a.y && b.inX === b.x && b.inY === b.y;
        if (i === sp.length - 1 && straight) break; // Z draws the closing line
        d += straight
          ? `L${f(b.x)} ${f(b.y)}`
          : `C${f(a.outX)} ${f(a.outY)} ${f(b.inX)} ${f(b.inY)} ${f(b.x)} ${f(b.y)}`;
      }
      return d + 'Z';
    })
    .join('');
}

export interface SvgShape {
  subpaths: Subpath[];
  value?: number;
  /** false for fill="none". */
  fill: boolean;
  /** fill-opacity, 0..1. */
  opacity: number;
  name?: string;
}

/**
 * Reads <path>, <polygon>, <polyline>, <rect>, <circle> and <ellipse> from an
 * SVG. Element transforms are applied; the viewBox is stretched to the image size.
 * Arcs (A) are approximated with straight lines.
 */
export function parseSvg(text: string, width: number, height: number): { shapes: SvgShape[]; warnings: string[] } {
  const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
  const svg = doc.querySelector('svg');
  if (!svg || doc.querySelector('parsererror')) throw new Error('Not a valid SVG file.');
  const warnings = new Set<string>();

  // viewBox → image pixels
  let vb = [0, 0, width, height];
  const vbAttr = svg.getAttribute('viewBox');
  if (vbAttr) {
    const n = vbAttr.split(/[\s,]+/).map(Number);
    if (n.length === 4 && n.every(isFinite) && n[2] > 0 && n[3] > 0) vb = n;
  } else {
    const w = parseFloat(svg.getAttribute('width') ?? '');
    const h = parseFloat(svg.getAttribute('height') ?? '');
    if (w > 0 && h > 0) vb = [0, 0, w, h];
  }
  const sx = width / vb[2];
  const sy = height / vb[3];

  const shapes: SvgShape[] = [];
  for (const el of Array.from(svg.querySelectorAll('path, polygon, polyline, rect, circle, ellipse'))) {
    if (el.closest('defs, clipPath, mask, symbol, pattern')) continue;
    const m = elementMatrix(el, svg);
    const tf = (x: number, y: number): Pt => {
      const X = m[0] * x + m[2] * y + m[4];
      const Y = m[1] * x + m[3] * y + m[5];
      return [(X - vb[0]) * sx, (Y - vb[1]) * sy];
    };
    let subpaths: Subpath[] = [];
    const tag = el.tagName.toLowerCase();
    const num = (a: string) => parseFloat(el.getAttribute(a) ?? '0') || 0;
    if (tag === 'path') subpaths = parsePathData(el.getAttribute('d') ?? '', warnings);
    else if (tag === 'polygon' || tag === 'polyline') {
      const n = (el.getAttribute('points') ?? '').trim().split(/[\s,]+/).map(Number);
      const sp: Subpath = [];
      for (let i = 0; i + 1 < n.length; i += 2) sp.push(corner(n[i], n[i + 1]));
      subpaths = [sp];
    } else if (tag === 'rect') {
      const x = num('x'),
        y = num('y'),
        w = num('width'),
        h = num('height');
      subpaths = [[corner(x, y), corner(x + w, y), corner(x + w, y + h), corner(x, y + h)]];
    } else {
      const cx = num('cx'),
        cy = num('cy');
      const rx = tag === 'circle' ? num('r') : num('rx');
      const ry = tag === 'circle' ? num('r') : num('ry');
      subpaths = [ellipse(cx, cy, rx, ry)];
    }
    for (const sp of subpaths) {
      for (const a of sp) {
        [a.x, a.y] = tf(a.x, a.y);
        [a.inX, a.inY] = tf(a.inX, a.inY);
        [a.outX, a.outY] = tf(a.outX, a.outY);
      }
    }
    subpaths = subpaths.filter((sp) => sp.length >= 2);
    if (!subpaths.length) continue;
    const style = el.getAttribute('style') ?? '';
    const fillAttr = (el.getAttribute('fill') ?? style.match(/fill\s*:\s*([^;]+)/)?.[1] ?? '').trim().toLowerCase();
    const opAttr = el.getAttribute('fill-opacity') ?? style.match(/fill-opacity\s*:\s*([^;]+)/)?.[1];
    const opacity = opAttr != null && isFinite(parseFloat(opAttr)) ? Math.max(0, Math.min(1, parseFloat(opAttr))) : 1;
    shapes.push({
      subpaths,
      value: readValue(el),
      fill: fillAttr !== 'none' && el.getAttribute('data-fill') !== 'none',
      opacity,
      name: el.getAttribute('data-name') ?? el.getAttribute('id') ?? undefined,
    });
  }
  return { shapes, warnings: [...warnings] };
}

function ellipse(cx: number, cy: number, rx: number, ry: number): Subpath {
  const k = 0.5522847498;
  return [
    { x: cx + rx, y: cy, inX: cx + rx, inY: cy - ry * k, outX: cx + rx, outY: cy + ry * k },
    { x: cx, y: cy + ry, inX: cx + rx * k, inY: cy + ry, outX: cx - rx * k, outY: cy + ry },
    { x: cx - rx, y: cy, inX: cx - rx, inY: cy + ry * k, outX: cx - rx, outY: cy - ry * k },
    { x: cx, y: cy - ry, inX: cx - rx * k, inY: cy - ry, outX: cx + rx * k, outY: cy - ry },
  ];
}

/** Combined transform of the element and its ancestors, as [a b c d e f]. */
function elementMatrix(el: Element, root: Element): number[] {
  let m = [1, 0, 0, 1, 0, 0];
  for (let e: Element | null = el; e && e !== root; e = e.parentElement) {
    const t = parseTransform(e.getAttribute('transform') ?? '');
    m = multiply(t, m);
  }
  return m;
}

function multiply(a: number[], b: number[]): number[] {
  return [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5],
  ];
}

function parseTransform(s: string): number[] {
  let m = [1, 0, 0, 1, 0, 0];
  for (const [, fn, args] of s.matchAll(/(\w+)\s*\(([^)]*)\)/g)) {
    const n = args.split(/[\s,]+/).filter(Boolean).map(Number);
    let t = [1, 0, 0, 1, 0, 0];
    switch (fn) {
      case 'matrix':
        if (n.length === 6) t = n;
        break;
      case 'translate':
        t = [1, 0, 0, 1, n[0] ?? 0, n[1] ?? 0];
        break;
      case 'scale':
        t = [n[0] ?? 1, 0, 0, n[1] ?? n[0] ?? 1, 0, 0];
        break;
      case 'rotate': {
        const r = ((n[0] ?? 0) * Math.PI) / 180;
        const c = Math.cos(r),
          si = Math.sin(r);
        const cx = n[1] ?? 0,
          cy = n[2] ?? 0;
        t = multiply([1, 0, 0, 1, cx, cy], multiply([c, si, -si, c, 0, 0], [1, 0, 0, 1, -cx, -cy]));
        break;
      }
      case 'skewX':
        t = [1, 0, Math.tan(((n[0] ?? 0) * Math.PI) / 180), 1, 0, 0];
        break;
      case 'skewY':
        t = [1, Math.tan(((n[0] ?? 0) * Math.PI) / 180), 0, 1, 0, 0];
        break;
    }
    m = multiply(m, t);
  }
  return m;
}

/** Grey value from data-value, or from the fill color's luminance. */
function readValue(el: Element): number | undefined {
  const dv = el.getAttribute('data-value');
  if (dv != null && isFinite(+dv)) return Math.max(0, Math.min(255, Math.round(+dv)));
  const style = el.getAttribute('style') ?? '';
  const fill = el.getAttribute('fill') ?? style.match(/fill\s*:\s*([^;]+)/)?.[1];
  if (!fill) return undefined;
  const c = fill.trim().toLowerCase();
  let rgb: number[] | null = null;
  const hex = c.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/);
  if (hex) {
    const h = hex[1].length === 3 ? [...hex[1]].map((x) => x + x).join('') : hex[1];
    rgb = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
  }
  const fn = c.match(/^rgba?\(([^)]+)\)/);
  if (fn) rgb = fn[1].split(/[\s,/]+/).slice(0, 3).map((v) => (v.endsWith('%') ? parseFloat(v) * 2.55 : parseFloat(v)));
  if (c === 'white') rgb = [255, 255, 255];
  if (c === 'black') rgb = [0, 0, 0];
  if (!rgb || rgb.some((v) => !isFinite(v))) return undefined;
  return Math.round(0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]);
}

/** Parses SVG path data into closed subpaths of cubic anchors. */
export function parsePathData(d: string, warnings: Set<string> = new Set()): Subpath[] {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g) ?? [];
  const subpaths: Subpath[] = [];
  let sp: Subpath | null = null;
  let i = 0;
  let cmd = '';
  let x = 0,
    y = 0,
    startX = 0,
    startY = 0;
  let lastCtrl: Pt | null = null; // for S/T reflection
  let lastQuad: Pt | null = null;
  const nums = (n: number) => {
    const out: number[] = [];
    for (let k = 0; k < n; k++) out.push(parseFloat(tokens[i++]));
    return out;
  };
  const isNum = (t: string | undefined) => t != null && !/^[a-zA-Z]$/.test(t);
  const finish = () => {
    if (sp && sp.length >= 2) {
      const first = sp[0];
      const last = sp[sp.length - 1];
      if (Math.hypot(first.x - last.x, first.y - last.y) < 1e-6) {
        first.inX = last.inX;
        first.inY = last.inY;
        sp.pop();
      }
      if (sp.length >= 2) subpaths.push(sp);
    }
    sp = null;
  };
  const lineTo = (nx: number, ny: number) => {
    sp!.push(corner(nx, ny));
    x = nx;
    y = ny;
  };
  const cubicTo = (c1x: number, c1y: number, c2x: number, c2y: number, nx: number, ny: number) => {
    const prev = sp![sp!.length - 1];
    prev.outX = c1x;
    prev.outY = c1y;
    sp!.push({ x: nx, y: ny, inX: c2x, inY: c2y, outX: nx, outY: ny });
    x = nx;
    y = ny;
  };

  while (i < tokens.length) {
    if (!isNum(tokens[i])) cmd = tokens[i++];
    const rel = cmd === cmd.toLowerCase();
    const C = cmd.toUpperCase();
    const ox = rel ? x : 0;
    const oy = rel ? y : 0;
    if (C !== 'Z' && !isNum(tokens[i])) break;
    if (C !== 'M' && C !== 'Z' && !sp) {
      sp = [corner(x, y)];
      startX = x;
      startY = y;
    }
    let ctrl: Pt | null = null;
    let quad: Pt | null = null;
    switch (C) {
      case 'M': {
        finish();
        const [a, b] = nums(2);
        x = ox + a;
        y = oy + b;
        startX = x;
        startY = y;
        sp = [corner(x, y)];
        cmd = rel ? 'l' : 'L'; // further pairs are line-tos
        break;
      }
      case 'L': {
        const [a, b] = nums(2);
        lineTo(ox + a, oy + b);
        break;
      }
      case 'H':
        lineTo(ox + nums(1)[0], y);
        break;
      case 'V':
        lineTo(x, oy + nums(1)[0]);
        break;
      case 'C': {
        const [a, b, c, e, g, h] = nums(6);
        cubicTo(ox + a, oy + b, ox + c, oy + e, ox + g, oy + h);
        ctrl = [ox + c, oy + e];
        break;
      }
      case 'S': {
        const [c, e, g, h] = nums(4);
        const c1: Pt = lastCtrl ? [2 * x - lastCtrl[0], 2 * y - lastCtrl[1]] : [x, y];
        cubicTo(c1[0], c1[1], ox + c, oy + e, ox + g, oy + h);
        ctrl = [ox + c, oy + e];
        break;
      }
      case 'Q':
      case 'T': {
        let qx: number, qy: number, nx: number, ny: number;
        if (C === 'Q') {
          const [a, b, g, h] = nums(4);
          qx = ox + a;
          qy = oy + b;
          nx = ox + g;
          ny = oy + h;
        } else {
          const [g, h] = nums(2);
          [qx, qy] = lastQuad ? [2 * x - lastQuad[0], 2 * y - lastQuad[1]] : [x, y];
          nx = ox + g;
          ny = oy + h;
        }
        cubicTo(x + (2 / 3) * (qx - x), y + (2 / 3) * (qy - y), nx + (2 / 3) * (qx - nx), ny + (2 / 3) * (qy - ny), nx, ny);
        quad = [qx, qy];
        break;
      }
      case 'A': {
        const n = nums(7);
        warnings.add('Arcs were approximated with straight lines.');
        lineTo(ox + n[5], oy + n[6]);
        break;
      }
      case 'Z':
        finish();
        x = startX;
        y = startY;
        break;
      default:
        i++;
    }
    lastCtrl = ctrl;
    lastQuad = quad;
  }
  finish();
  return subpaths;
}
