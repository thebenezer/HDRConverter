import { corner, smoothAnchor, type Pt, type Subpath } from './bezier';

export interface TraceOptions {
  /** Max distance (px) the simplified outline may stray from the traced one. */
  simplify: number;
  /** Fit smooth curves through the points (corners are kept sharp). */
  smooth: boolean;
  /** Ignore islands and holes smaller than this many pixels. */
  minArea: number;
}

/** Turns sharper than this (degrees) stay corners when smoothing. */
const CORNER_ANGLE = 55;

/**
 * Traces the outline of a binary mask (1 = inside) into closed subpaths,
 * outer edges and holes alike (fill them with even-odd).
 *
 * Marching squares on pixel centers: the outline runs through the midpoints
 * between inside and outside pixels, so a crisp fill of the unsimplified result
 * reproduces the mask. Diagonal-only neighbours count as separate (4-connected).
 */
export function traceMask(mask: Uint8Array, w: number, h: number, opts: TraceOptions, offX = 0, offY = 0): Subpath[] {
  const at = (x: number, y: number) => (x >= 0 && y >= 0 && x < w && y < h ? mask[y * w + x] : 0);
  // Points are stored at doubled coordinates so they are integers.
  const W2 = 2 * (w + 2) + 1;
  const key = (x2: number, y2: number) => (y2 + 2) * W2 + (x2 + 2);
  const adj = new Map<number, number[]>();
  const link = (a: number, b: number) => {
    let la = adj.get(a);
    if (!la) adj.set(a, (la = []));
    la.push(b);
    let lb = adj.get(b);
    if (!lb) adj.set(b, (lb = []));
    lb.push(a);
  };

  for (let j = -1; j < h; j++) {
    for (let i = -1; i < w; i++) {
      const tl = at(i, j),
        tr = at(i + 1, j),
        br = at(i + 1, j + 1),
        bl = at(i, j + 1);
      const c = (tl << 3) | (tr << 2) | (br << 1) | bl;
      if (c === 0 || c === 15) continue;
      // Edge midpoints of the cell between pixel centers (i+.5, j+.5) … (i+1.5, j+1.5), doubled.
      const T = key(2 * i + 2, 2 * j + 1);
      const B = key(2 * i + 2, 2 * j + 3);
      const L = key(2 * i + 1, 2 * j + 2);
      const R = key(2 * i + 3, 2 * j + 2);
      switch (c) {
        case 1:
        case 14:
          link(L, B);
          break;
        case 2:
        case 13:
          link(B, R);
          break;
        case 3:
        case 12:
          link(L, R);
          break;
        case 4:
        case 11:
          link(T, R);
          break;
        case 6:
        case 9:
          link(T, B);
          break;
        case 7:
        case 8:
          link(L, T);
          break;
        case 5: // tr + bl, kept apart
          link(T, R);
          link(L, B);
          break;
        case 10: // tl + br, kept apart
          link(L, T);
          link(B, R);
          break;
      }
    }
  }

  const unkey = (k: number): Pt => [((k % W2) - 2) / 2 + offX, (Math.floor(k / W2) - 2) / 2 + offY];
  const seen = new Set<number>();
  const loops: Pt[][] = [];
  for (const start of adj.keys()) {
    if (seen.has(start)) continue;
    const loop: Pt[] = [];
    let prev = -1;
    let cur = start;
    while (!seen.has(cur)) {
      seen.add(cur);
      loop.push(unkey(cur));
      const nb = adj.get(cur)!;
      const next = nb[0] !== prev ? nb[0] : nb[1];
      prev = cur;
      cur = next;
      if (cur === undefined) break;
    }
    if (loop.length >= 3 && Math.abs(area(loop)) >= opts.minArea) loops.push(loop);
  }

  return loops.map((loop) => toSubpath(simplifyClosed(loop, opts.simplify), opts.smooth));
}

function area(p: Pt[]) {
  let a = 0;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) a += (p[j][0] + p[i][0]) * (p[j][1] - p[i][1]);
  return a / 2;
}

/** Ramer–Douglas–Peucker for a closed polygon. */
function simplifyClosed(p: Pt[], eps: number): Pt[] {
  if (eps <= 0 || p.length < 5) return p;
  // Split at the point farthest from p[0] and simplify both halves.
  let far = 0,
    best = -1;
  for (let i = 1; i < p.length; i++) {
    const d = (p[i][0] - p[0][0]) ** 2 + (p[i][1] - p[0][1]) ** 2;
    if (d > best) {
      best = d;
      far = i;
    }
  }
  const a = rdp(p.slice(0, far + 1), eps);
  const b = rdp([...p.slice(far), p[0]], eps);
  const out = [...a.slice(0, -1), ...b.slice(0, -1)];
  return out.length >= 3 ? out : p;
}

function rdp(p: Pt[], eps: number): Pt[] {
  const keep = new Uint8Array(p.length);
  keep[0] = keep[p.length - 1] = 1;
  const stack: [number, number][] = [[0, p.length - 1]];
  while (stack.length) {
    const [s, e] = stack.pop()!;
    let idx = -1,
      max = eps;
    const [ax, ay] = p[s];
    const [bx, by] = p[e];
    const dx = bx - ax,
      dy = by - ay;
    const len = Math.hypot(dx, dy);
    for (let i = s + 1; i < e; i++) {
      const d = len
        ? Math.abs(dy * p[i][0] - dx * p[i][1] + bx * ay - by * ax) / len
        : Math.hypot(p[i][0] - ax, p[i][1] - ay);
      if (d > max) {
        max = d;
        idx = i;
      }
    }
    if (idx >= 0) {
      keep[idx] = 1;
      stack.push([s, idx], [idx, e]);
    }
  }
  return p.filter((_, i) => keep[i]);
}

function toSubpath(p: Pt[], smooth: boolean): Subpath {
  const sp: Subpath = p.map(([x, y]) => corner(x, y));
  if (!smooth) return sp;
  for (let i = 0; i < sp.length; i++) {
    const a = p[(i - 1 + p.length) % p.length];
    const b = p[i];
    const c = p[(i + 1) % p.length];
    const v1 = [b[0] - a[0], b[1] - a[1]];
    const v2 = [c[0] - b[0], c[1] - b[1]];
    const cos = (v1[0] * v2[0] + v1[1] * v2[1]) / (Math.hypot(v1[0], v1[1]) * Math.hypot(v2[0], v2[1]) || 1);
    const turn = (Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI;
    if (turn < CORNER_ANGLE) smoothAnchor(sp, i);
  }
  return sp;
}
