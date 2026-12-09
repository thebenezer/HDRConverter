import { encode as encodePng } from 'fast-png';
import {
  corner,
  cubicAt,
  flatten,
  isCorner,
  makeCorner,
  moveHandle,
  parseSvg,
  smoothAnchor,
  splitSegment,
  toPathData,
  type Anchor,
  type Pt,
  type Subpath,
} from './bezier';
import { decodeImage, type Img } from './decode';
import { traceMask } from './trace';

/**
 * Alpha prep: builds a greyscale mask from an ID map (one grey value per ID
 * color) plus Bézier paths drawn by hand, traced from ID regions or imported
 * from SVG. An optional reference image can be overlaid for orientation.
 */

interface PaletteEntry {
  rgb: number; // 0xRRGGBB
  count: number; // pixels mapped to this entry (incl. merged edge colors)
  value: number; // assigned grey, 0..255
}

interface Path {
  id: number;
  name: string;
  subpaths: Subpath[]; // filled together with the even-odd rule
  value: number;
  visible: boolean;
}

/** Where an anchor lives. Indices are only valid until the next edit. */
interface Ref {
  path: Path;
  sub: number;
  idx: number;
  anchor: Anchor;
}

type Tool = 'select' | 'pen' | 'pick' | 'trace' | 'pan';
type BaseView = 'id' | 'alpha';
type Drag =
  | { kind: 'move'; start: Pt; orig: Map<Anchor, Anchor>; moved: boolean; keep: boolean }
  | { kind: 'handle'; anchor: Anchor; which: 'in' | 'out'; moved: boolean }
  | { kind: 'marquee'; x0: number; y0: number; x1: number; y1: number; additive: boolean; base: Set<Anchor> }
  | { kind: 'pen'; anchor: Anchor; sx: number; sy: number };
type Hover =
  | { kind: 'anchor'; ref: Ref }
  | { kind: 'handle'; anchor: Anchor; which: 'in' | 'out' }
  | { kind: 'segment'; path: Path; sub: number; seg: number; t: number; at: Pt }
  | { kind: 'close' }
  | null;

const MAX_COLORS = 128;
const MAX_UNDO = 80;
const MAX_HANDLE_ANCHORS = 120;
const TOOL_INFO: Record<Tool, [string, string]> = {
  select: ['Select', ''],
  pen: ['Pen', ''],
  pick: ['Pick color', 'Click a region, then set its grey value in the ID colors list.'],
  trace: ['Trace', ''],
  pan: ['Pan', 'Drag to move the view.'],
};

export function initAlphaPrep(onUse: (img: Img, name: string) => void) {
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const prep = $<HTMLDetailsElement>('prep');
  const wrap = $<HTMLDivElement>('prep-wrap');
  const canvas = $<HTMLCanvasElement>('prep-canvas');
  const ctx = canvas.getContext('2d')!;
  const hitCtx = document.createElement('canvas').getContext('2d')!;
  const emptyEl = $('prep-empty');
  const helpEl = $('prep-help');
  const coordsEl = $('prep-coords');
  const contextEl = $('prep-context');
  const toolNameEl = $('prep-tool-name');
  const zoomEl = $('prep-zoom');
  const paletteEl = $('prep-palette');
  const paletteNote = $('prep-palette-note');
  const pathsEl = $('prep-paths');
  const pathsNote = $('prep-paths-note');
  const idName = $('prep-id-name');
  const refName = $('prep-ref-name');
  const refToggle = $<HTMLInputElement>('prep-ref-on');
  const refOpacity = $<HTMLInputElement>('prep-ref-opacity');
  const pathsToggle = $<HTMLInputElement>('prep-paths-on');
  const newValueInput = $<HTMLInputElement>('prep-new-value');
  const aaToggle = $<HTMLInputElement>('prep-aa');
  const tolInput = $<HTMLInputElement>('prep-tolerance');
  const tolOut = $('prep-tolerance-out');
  const traceSimplify = $<HTMLInputElement>('prep-trace-simplify');
  const traceSimplifyOut = $('prep-trace-simplify-out');
  const traceSmooth = $<HTMLInputElement>('prep-trace-smooth');
  const traceMinArea = $<HTMLInputElement>('prep-trace-min');
  const undoBtn = $<HTMLButtonElement>('prep-undo');
  const redoBtn = $<HTMLButtonElement>('prep-redo');

  // --- State ---------------------------------------------------------------------------

  let width = 0;
  let height = 0;
  let labels: Uint16Array | null = null; // per pixel: palette index
  let palette: PaletteEntry[] = [];
  let selected = -1; // palette index
  let alpha: Uint8ClampedArray | null = null;
  let idFileName = 'mask';
  let idImg: Img | null = null;

  let paths: Path[] = [];
  let nextPathId = 1;
  let activePath = -1; // path id highlighted in the list
  const sel = new Set<Anchor>();
  let drawing: Subpath | null = null;
  let drag: Drag | null = null;
  let hover: Hover = null;
  const undoStack: string[] = [];
  const redoStack: string[] = [];
  let lastNudge = 0;

  let tool: Tool = 'pick';
  let baseView: BaseView = 'id';
  let scale = 1;
  let offX = 0;
  let offY = 0;
  let cursor: Pt | null = null; // image coords
  let spaceDown = false;

  const idCanvas = document.createElement('canvas');
  const alphaCanvas = document.createElement('canvas');
  const highlightCanvas = document.createElement('canvas');
  let refCanvas: HTMLCanvasElement | null = null;

  const pathById = (id: number) => paths.find((p) => p.id === id);
  const editing = () => tool === 'select' || tool === 'pen';

  // --- Loading ---------------------------------------------------------------------------

  $<HTMLInputElement>('prep-id-file').addEventListener('change', async (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (file) await loadIdMap(file);
  });
  $<HTMLInputElement>('prep-ref-file').addEventListener('change', async (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (file) await loadReference(file);
  });

  async function loadIdMap(file: File) {
    idName.textContent = 'Loading…';
    let img: Img;
    try {
      img = await decodeImage(file);
    } catch (err) {
      idName.textContent = `Could not read: ${err instanceof Error ? err.message : err}`;
      return;
    }
    idFileName = file.name.replace(/\.[^.]+$/, '');
    idName.textContent = `${file.name} · ${img.width}×${img.height}`;
    const sizeChanged = img.width !== width || img.height !== height;
    width = img.width;
    height = img.height;
    if (sizeChanged) {
      paths = [];
      drawing = null;
      activePath = -1;
      sel.clear();
      undoStack.length = redoStack.length = 0;
    }
    idImg = img;
    buildPalette(img);
    for (const c of [idCanvas, alphaCanvas, highlightCanvas]) {
      c.width = width;
      c.height = height;
    }
    const id = new ImageData(width, height);
    for (let i = 0, n = width * height; i < n; i++) {
      id.data[i * 4] = img.data[i * 4] * 255;
      id.data[i * 4 + 1] = img.data[i * 4 + 1] * 255;
      id.data[i * 4 + 2] = img.data[i * 4 + 2] * 255;
      id.data[i * 4 + 3] = 255;
    }
    idCanvas.getContext('2d')!.putImageData(id, 0, 0);
    selected = -1;
    emptyEl.hidden = true;
    renderHighlight();
    recompute();
    renderPalette();
    renderPaths();
    fit();
  }

  async function loadReference(file: File) {
    refName.textContent = 'Loading…';
    try {
      const bitmap = await createImageBitmap(file);
      refCanvas = document.createElement('canvas');
      refCanvas.width = bitmap.width;
      refCanvas.height = bitmap.height;
      refCanvas.getContext('2d')!.drawImage(bitmap, 0, 0);
      const note = width && (bitmap.width !== width || bitmap.height !== height) ? ' (stretched to fit)' : '';
      refName.textContent = `${file.name} · ${bitmap.width}×${bitmap.height}${note}`;
      bitmap.close();
      refToggle.checked = true;
      draw();
    } catch (err) {
      refName.textContent = `Could not read: ${err instanceof Error ? err.message : err}`;
    }
  }

  // --- Palette ---------------------------------------------------------------------------------

  /**
   * Finds the ID colors. Rendered ID maps have blended colors on region edges;
   * those are merged into the nearest ID color so they follow it.
   */
  function buildPalette(img: Img) {
    const n = img.width * img.height;
    const keys = new Uint32Array(n);
    const counts = new Map<number, number>();
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      const k =
        (Math.round(img.data[o] * 255) << 16) | (Math.round(img.data[o + 1] * 255) << 8) | Math.round(img.data[o + 2] * 255);
      keys[i] = k;
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    const majors = pickMajors(sorted, n, +tolInput.value);

    // Keep the grey values of colors that existed before (e.g. re-uploading an edited map).
    const previous = new Map(palette.map((p) => [p.rgb, p.value]));
    palette = majors.map(([rgb]) => ({ rgb, count: 0, value: previous.get(rgb) ?? 0 }));

    const majorIndex = new Map<number, number>(majors.map(([rgb], i) => [rgb, i]));
    const nearest = new Map<number, number>();
    for (const [rgb] of sorted) {
      if (majorIndex.has(rgb)) {
        nearest.set(rgb, majorIndex.get(rgb)!);
        continue;
      }
      const c = [rgb >> 16, (rgb >> 8) & 255, rgb & 255];
      let best = 0,
        bestD = Infinity;
      palette.forEach((p, i) => {
        const d = dist2(c, [p.rgb >> 16, (p.rgb >> 8) & 255, p.rgb & 255]);
        if (d < bestD) {
          bestD = d;
          best = i;
        }
      });
      nearest.set(rgb, best);
    }
    labels = new Uint16Array(n);
    for (let i = 0; i < n; i++) {
      const l = nearest.get(keys[i])!;
      labels[i] = l;
      palette[l].count++;
    }
    const merged = sorted.length - majors.length;
    paletteNote.textContent =
      `${palette.length} color${palette.length === 1 ? '' : 's'}` +
      (merged ? ` · ${merged.toLocaleString()} edge/blend shades merged in` : '');
  }

  /**
   * Chooses the real ID colors, largest first. A color is skipped when it is
   * within `tol` of an existing ID color (compression / resampling noise), or
   * when it is small and lies between two ID colors (an anti-aliased edge blend).
   */
  function pickMajors(sorted: [number, number][], n: number, tol: number): [number, number][] {
    const minCount = Math.max(1, Math.floor(n * 0.0005));
    const rgb = (c: number) => [c >> 16, (c >> 8) & 255, c & 255];
    const majors: { c: number[]; count: number; entry: [number, number] }[] = [];
    const t2 = tol * tol;
    for (const entry of sorted) {
      const [color, count] = entry;
      if (majors.length && count < minCount && tol > 0) break;
      const c = rgb(color);
      if (majors.some((m) => dist2(c, m.c) <= t2)) continue;
      let blend = false;
      for (let i = 0; i < majors.length && !blend; i++) {
        for (let j = i + 1; j < majors.length; j++) {
          const small = count < 0.25 * Math.min(majors[i].count, majors[j].count);
          if (small && segDist2(c, majors[i].c, majors[j].c) <= Math.max(t2, 9)) {
            blend = true;
            break;
          }
        }
      }
      if (blend) continue;
      majors.push({ c, count, entry });
      if (majors.length >= MAX_COLORS) break;
    }
    return majors.map((m) => m.entry);
  }

  function dist2(a: number[], b: number[]) {
    return (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;
  }

  /** Squared distance from point p to the segment a–b in RGB space. */
  function segDist2(p: number[], a: number[], b: number[]) {
    const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const len = ab[0] ** 2 + ab[1] ** 2 + ab[2] ** 2;
    let t = len ? ((p[0] - a[0]) * ab[0] + (p[1] - a[1]) * ab[1] + (p[2] - a[2]) * ab[2]) / len : 0;
    t = Math.max(0, Math.min(1, t));
    return dist2(p, [a[0] + t * ab[0], a[1] + t * ab[1], a[2] + t * ab[2]]);
  }

  tolInput.addEventListener('input', () => (tolOut.textContent = tolInput.value));
  tolInput.addEventListener('change', () => {
    if (!idImg) return;
    buildPalette(idImg);
    selected = -1;
    renderHighlight();
    renderPalette();
    recompute();
  });

  // --- Building the alpha ------------------------------------------------------------------

  function recompute() {
    if (!labels) return;
    const n = width * height;
    const values = palette.map((p) => p.value);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = values[labels[i]];
    for (const p of paths) if (p.visible) fillRings(out, flatten(p.subpaths), p.value, aaToggle.checked);
    alpha = new Uint8ClampedArray(n);
    const img = new ImageData(width, height);
    for (let i = 0; i < n; i++) {
      const v = Math.round(out[i]);
      alpha[i] = v;
      img.data[i * 4] = img.data[i * 4 + 1] = img.data[i * 4 + 2] = v;
      img.data[i * 4 + 3] = 255;
    }
    alphaCanvas.getContext('2d')!.putImageData(img, 0, 0);
    draw();
  }

  /**
   * Scanline fill of polygons with the even-odd rule. Crisp mode fills pixels
   * whose centers are inside; anti-aliased mode uses 4 sub-rows per pixel and
   * exact horizontal coverage.
   */
  function fillRings(out: Float32Array, rings: Pt[][], value: number, aa: boolean) {
    rings = rings.filter((r) => r.length >= 3);
    if (!rings.length) return;
    const sub = aa ? 4 : 1;
    let minY = Infinity,
      maxY = -Infinity;
    for (const r of rings)
      for (const [, y] of r) {
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
      }
    const y0 = Math.max(0, Math.floor(minY));
    const y1 = Math.min(height - 1, Math.ceil(maxY));
    const cover = new Float32Array(width);
    const xs: number[] = [];
    for (let py = y0; py <= y1; py++) {
      cover.fill(0);
      let any = false;
      for (let s = 0; s < sub; s++) {
        const y = py + (s + 0.5) / sub;
        xs.length = 0;
        for (const pts of rings) {
          for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
            const [xa, ya] = pts[j];
            const [xb, yb] = pts[i];
            if ((ya <= y && y < yb) || (yb <= y && y < ya)) xs.push(xa + ((y - ya) * (xb - xa)) / (yb - ya));
          }
        }
        xs.sort((a, b) => a - b);
        for (let k = 0; k + 1 < xs.length; k += 2) {
          const a = Math.max(0, xs[k]);
          const b = Math.min(width, xs[k + 1]);
          if (b <= a) continue;
          any = true;
          if (!aa) {
            for (let px = Math.ceil(a - 0.5); px < Math.ceil(b - 0.5); px++) if (px >= 0 && px < width) cover[px] = 1;
          } else {
            for (let px = Math.floor(a); px < Math.min(width, Math.ceil(b)); px++) {
              cover[px] += (Math.min(b, px + 1) - Math.max(a, px)) / sub;
            }
          }
        }
      }
      if (!any) continue;
      const row = py * width;
      for (let px = 0; px < width; px++) {
        const c = Math.min(1, cover[px]);
        if (c > 0) out[row + px] = out[row + px] * (1 - c) + value * c;
      }
    }
  }

  function renderHighlight() {
    const hctx = highlightCanvas.getContext('2d')!;
    hctx.clearRect(0, 0, width, height);
    if (!labels || selected < 0) {
      draw();
      return;
    }
    const img = new ImageData(width, height);
    for (let i = 0; i < labels.length; i++) {
      if (labels[i] !== selected) continue;
      img.data[i * 4] = 255;
      img.data[i * 4 + 1] = 0;
      img.data[i * 4 + 2] = 200;
      img.data[i * 4 + 3] = 140;
    }
    hctx.putImageData(img, 0, 0);
    draw();
  }

  // --- Undo -------------------------------------------------------------------------------------

  const snapshot = () => JSON.stringify({ paths, nextPathId });

  /** Call before every change to paths. */
  function checkpoint() {
    undoStack.push(snapshot());
    if (undoStack.length > MAX_UNDO) undoStack.shift();
    redoStack.length = 0;
    updateUndoButtons();
  }

  function restore(state: string) {
    const s = JSON.parse(state) as { paths: Path[]; nextPathId: number };
    paths = s.paths;
    nextPathId = s.nextPathId;
    if (!pathById(activePath)) activePath = -1;
    sel.clear();
    hover = null;
    afterEdit();
  }

  function undo() {
    if (drawing) {
      drawing.pop();
      if (!drawing.length) drawing = null;
      updateUi();
      return;
    }
    const s = undoStack.pop();
    if (!s) return;
    redoStack.push(snapshot());
    restore(s);
  }

  function redo() {
    const s = redoStack.pop();
    if (!s) return;
    undoStack.push(snapshot());
    restore(s);
  }

  function updateUndoButtons() {
    undoBtn.disabled = !undoStack.length && !drawing;
    redoBtn.disabled = !redoStack.length;
  }

  /** After any change to the paths: list, alpha and view. */
  function afterEdit() {
    renderPaths();
    recompute();
    updateUi();
  }

  // --- Geometry helpers ---------------------------------------------------------------------

  const toScreen = (x: number, y: number): Pt => [x * scale + offX, y * scale + offY];
  const toImage = (sx: number, sy: number): Pt => [(sx - offX) / scale, (sy - offY) / scale];

  function* allRefs(): Generator<Ref> {
    for (const path of paths)
      for (let sub = 0; sub < path.subpaths.length; sub++) {
        const sp = path.subpaths[sub];
        for (let idx = 0; idx < sp.length; idx++) yield { path, sub, idx, anchor: sp[idx] };
      }
  }

  const selectedRefs = () => [...allRefs()].filter((r) => sel.has(r.anchor));

  const wholeSelected = (p: Path) => p.subpaths.every((sp) => sp.every((a) => sel.has(a)));

  /** Paths with at least one selected point. */
  function touchedPaths() {
    const out = new Set<Path>();
    for (const r of allRefs()) if (sel.has(r.anchor)) out.add(r.path);
    return out;
  }

  function selectWholePath(p: Path, additive = false) {
    if (!additive) sel.clear();
    for (const sp of p.subpaths) for (const a of sp) sel.add(a);
    activePath = p.id;
  }

  /** Anchors whose handles are shown: partly selected paths only, plus the neighbours of selected points. */
  function handleAnchors(): Set<Anchor> {
    const out = new Set<Anchor>();
    if (!sel.size) return out;
    const partial = new Map<Path, boolean>();
    for (const r of selectedRefs()) {
      let isPartial = partial.get(r.path);
      if (isPartial === undefined) partial.set(r.path, (isPartial = !wholeSelected(r.path)));
      if (!isPartial) continue;
      const sp = r.path.subpaths[r.sub];
      out.add(r.anchor);
      out.add(sp[(r.idx + 1) % sp.length]);
      out.add(sp[(r.idx - 1 + sp.length) % sp.length]);
      if (out.size > MAX_HANDLE_ANCHORS) break;
    }
    return out;
  }

  function moveBy(a: Anchor, o: Anchor, dx: number, dy: number) {
    a.x = o.x + dx;
    a.y = o.y + dy;
    a.inX = o.inX + dx;
    a.inY = o.inY + dy;
    a.outX = o.outX + dx;
    a.outY = o.outY + dy;
  }

  function path2d(p: Path) {
    const p2 = new Path2D();
    for (const sp of p.subpaths) {
      if (!sp.length) continue;
      p2.moveTo(sp[0].x, sp[0].y);
      for (let i = 0; i < sp.length; i++) {
        const a = sp[i];
        const b = sp[(i + 1) % sp.length];
        p2.bezierCurveTo(a.outX, a.outY, b.inX, b.inY, b.x, b.y);
      }
      p2.closePath();
    }
    return p2;
  }

  // --- Hit testing ------------------------------------------------------------------------------

  function hitHandle(sx: number, sy: number): Hover {
    for (const a of handleAnchors()) {
      if (isCorner(a)) continue;
      for (const which of ['out', 'in'] as const) {
        const [hx, hy] = toScreen(which === 'in' ? a.inX : a.outX, which === 'in' ? a.inY : a.outY);
        if (Math.hypot(hx - sx, hy - sy) < 7) return { kind: 'handle', anchor: a, which };
      }
    }
    return null;
  }

  function hitAnchor(sx: number, sy: number): Ref | null {
    let best: Ref | null = null;
    let bestD = 7;
    // Topmost path first; selected points win ties.
    for (let pi = paths.length - 1; pi >= 0; pi--) {
      const path = paths[pi];
      path.subpaths.forEach((sp, sub) =>
        sp.forEach((anchor, idx) => {
          const [ax, ay] = toScreen(anchor.x, anchor.y);
          const d = Math.hypot(ax - sx, ay - sy) - (sel.has(anchor) ? 1 : 0);
          if (d < bestD) {
            bestD = d;
            best = { path, sub, idx, anchor };
          }
        }),
      );
    }
    return best;
  }

  /** Nearest point on any path outline within a few screen px. */
  function hitSegment(sx: number, sy: number): Hover {
    const tol = 6;
    const [ix, iy] = toImage(sx, sy);
    const tolI = tol / scale;
    let best: Hover = null;
    let bestD = tol;
    for (let pi = paths.length - 1; pi >= 0; pi--) {
      const path = paths[pi];
      path.subpaths.forEach((sp, sub) => {
        for (let seg = 0; seg < sp.length; seg++) {
          const a = sp[seg];
          const b = sp[(seg + 1) % sp.length];
          const xs = [a.x, a.outX, b.inX, b.x];
          const ys = [a.y, a.outY, b.inY, b.y];
          if (ix < Math.min(...xs) - tolI || ix > Math.max(...xs) + tolI) continue;
          if (iy < Math.min(...ys) - tolI || iy > Math.max(...ys) + tolI) continue;
          const dAt = (t: number) => {
            const [x, y] = toScreen(...cubicAt(a, b, t));
            return Math.hypot(x - sx, y - sy);
          };
          let bt = 0,
            bd = Infinity;
          for (let k = 0; k <= 24; k++) {
            const d = dAt(k / 24);
            if (d < bd) {
              bd = d;
              bt = k / 24;
            }
          }
          for (let k = -8; k <= 8; k++) {
            const t = Math.min(1, Math.max(0, bt + k / (24 * 8)));
            const d = dAt(t);
            if (d < bd) {
              bd = d;
              bt = t;
            }
          }
          if (bd < bestD) {
            bestD = bd;
            best = { kind: 'segment', path, sub, seg, t: bt, at: cubicAt(a, b, bt) };
          }
        }
      });
      if (best) break;
    }
    return best;
  }

  function hitFill(sx: number, sy: number): Path | null {
    const [ix, iy] = toImage(sx, sy);
    for (let pi = paths.length - 1; pi >= 0; pi--) {
      if (hitCtx.isPointInPath(path2d(paths[pi]), ix, iy, 'evenodd')) return paths[pi];
    }
    return null;
  }

  function nearFirst(sx: number, sy: number) {
    if (!drawing || drawing.length < 2) return false;
    const [ax, ay] = toScreen(drawing[0].x, drawing[0].y);
    return Math.hypot(ax - sx, ay - sy) < 9;
  }

  /** What the pointer is over, for hover feedback and clicks. */
  function probe(sx: number, sy: number): Hover {
    if (!pathsToggle.checked || !editing()) return null;
    if (drawing) return nearFirst(sx, sy) ? { kind: 'close' } : null;
    const h = hitHandle(sx, sy);
    if (h) return h;
    const a = hitAnchor(sx, sy);
    if (a) return { kind: 'anchor', ref: a };
    return hitSegment(sx, sy);
  }

  // --- Drawing the view -------------------------------------------------------------------

  const resizeObserver = new ResizeObserver(() => {
    resizeCanvas();
    draw();
  });
  resizeObserver.observe(wrap);

  function resizeCanvas() {
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(wrap.clientWidth * dpr));
    canvas.height = Math.max(1, Math.round(wrap.clientHeight * dpr));
  }

  function fit() {
    if (!width) return;
    const w = wrap.clientWidth;
    const h = wrap.clientHeight;
    scale = Math.min(w / width, h / height) * 0.92;
    offX = (w - width * scale) / 2;
    offY = (h - height * scale) / 2;
    draw();
  }

  let frame = 0;
  function draw() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      paint();
    });
  }

  function paint() {
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    zoomEl.textContent = width ? `${Math.round(scale * 100)}%` : '';
    if (!width) return;
    ctx.setTransform(dpr * scale, 0, 0, dpr * scale, dpr * offX, dpr * offY);
    ctx.shadowColor = 'rgba(0,0,0,0.45)';
    ctx.shadowBlur = 24;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, width, height);
    ctx.shadowColor = 'transparent';
    ctx.imageSmoothingEnabled = scale < 1;
    ctx.drawImage(baseView === 'id' ? idCanvas : alphaCanvas, 0, 0);
    if (refCanvas && refToggle.checked) {
      ctx.globalAlpha = +refOpacity.value / 100;
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(refCanvas, 0, 0, width, height);
      ctx.globalAlpha = 1;
      ctx.imageSmoothingEnabled = scale < 1;
    }
    if (selected >= 0 && (tool === 'pick' || tool === 'trace')) ctx.drawImage(highlightCanvas, 0, 0);

    // Paths are drawn in screen space so lines keep their width at any zoom.
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (pathsToggle.checked) {
      const touched = touchedPaths();
      for (const p of paths) {
        const on = touched.has(p) || p.id === activePath;
        traceSubpaths(p.subpaths);
        ctx.fillStyle = `rgba(${p.value},${p.value},${p.value},0.3)`;
        if (p.visible) ctx.fill('evenodd');
        ctx.lineWidth = on ? 2 : 1.5;
        ctx.strokeStyle = on ? '#ffcf33' : p.visible ? '#4dabf7' : '#868e96';
        ctx.setLineDash(p.visible ? [] : [5, 4]);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      if (hover?.kind === 'segment' && !drag) {
        const sp = hover.path.subpaths[hover.sub];
        const a = sp[hover.seg];
        const b = sp[(hover.seg + 1) % sp.length];
        ctx.beginPath();
        ctx.moveTo(...toScreen(a.x, a.y));
        ctx.bezierCurveTo(...toScreen(a.outX, a.outY), ...toScreen(b.inX, b.inY), ...toScreen(b.x, b.y));
        ctx.lineWidth = 3;
        ctx.strokeStyle = 'rgba(255, 207, 51, 0.9)';
        ctx.stroke();
      }
      if (editing()) drawAnchors();
      if (tool === 'pen' && !drawing && !drag && hover?.kind === 'segment') drawAddGhost(hover.at);
    }
    if (drawing) drawPen();
    if (drag?.kind === 'marquee') {
      const x = Math.min(drag.x0, drag.x1);
      const y = Math.min(drag.y0, drag.y1);
      const w = Math.abs(drag.x1 - drag.x0);
      const h = Math.abs(drag.y1 - drag.y0);
      ctx.fillStyle = 'rgba(77, 171, 247, 0.12)';
      ctx.fillRect(x, y, w, h);
      ctx.strokeStyle = 'rgba(77, 171, 247, 0.95)';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(x + 0.5, y + 0.5, w, h);
      ctx.setLineDash([]);
    }
  }

  function traceSubpaths(subpaths: Subpath[]) {
    ctx.beginPath();
    for (const sp of subpaths) {
      if (!sp.length) continue;
      ctx.moveTo(...toScreen(sp[0].x, sp[0].y));
      for (let i = 0; i < sp.length; i++) {
        const a = sp[i];
        const b = sp[(i + 1) % sp.length];
        ctx.bezierCurveTo(...toScreen(a.outX, a.outY), ...toScreen(b.inX, b.inY), ...toScreen(b.x, b.y));
      }
      ctx.closePath();
    }
  }

  function drawAnchors() {
    const withHandles = handleAnchors();
    for (const a of withHandles) if (!isCorner(a)) drawHandles(a);
    const touched = touchedPaths();
    const hovered = hover?.kind === 'anchor' ? hover.ref.anchor : null;
    for (const p of paths) {
      const strong = touched.has(p) || p.id === activePath;
      for (const sp of p.subpaths)
        for (const a of sp) {
          const [sx, sy] = toScreen(a.x, a.y);
          const on = sel.has(a);
          const r = on || a === hovered ? 4 : strong ? 3.5 : 2.5;
          ctx.beginPath();
          if (isCorner(a)) ctx.rect(sx - r, sy - r, r * 2, r * 2);
          else ctx.arc(sx, sy, r + 0.5, 0, Math.PI * 2);
          ctx.fillStyle = on ? '#ffcf33' : '#16161a';
          ctx.fill();
          ctx.lineWidth = a === hovered ? 2 : 1.25;
          ctx.strokeStyle = on ? '#fff' : strong ? '#ffcf33' : '#4dabf7';
          ctx.stroke();
        }
    }
  }

  function drawHandles(a: Anchor) {
    const [ax, ay] = toScreen(a.x, a.y);
    for (const [hx, hy] of [toScreen(a.inX, a.inY), toScreen(a.outX, a.outY)]) {
      if (Math.hypot(hx - ax, hy - ay) < 0.5) continue;
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(hx, hy);
      ctx.strokeStyle = 'rgba(255, 207, 51, 0.75)';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(hx, hy, 3.5, 0, Math.PI * 2);
      ctx.fillStyle = '#16161a';
      ctx.fill();
      ctx.strokeStyle = '#ffcf33';
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
  }

  /** "+" marker where the pen would add a point to an existing line. */
  function drawAddGhost(at: Pt) {
    const [sx, sy] = toScreen(...at);
    ctx.beginPath();
    ctx.arc(sx, sy, 6, 0, Math.PI * 2);
    ctx.fillStyle = '#ffcf33';
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(sx - 3, sy);
    ctx.lineTo(sx + 3, sy);
    ctx.moveTo(sx, sy - 3);
    ctx.lineTo(sx, sy + 3);
    ctx.strokeStyle = '#16161a';
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  function drawPen() {
    const sp = drawing!;
    ctx.beginPath();
    ctx.moveTo(...toScreen(sp[0].x, sp[0].y));
    for (let i = 1; i < sp.length; i++) {
      const a = sp[i - 1];
      const b = sp[i];
      ctx.bezierCurveTo(...toScreen(a.outX, a.outY), ...toScreen(b.inX, b.inY), ...toScreen(b.x, b.y));
    }
    const closing = hover?.kind === 'close';
    if (cursor && !(drag && drag.kind === 'pen')) {
      const a = sp[sp.length - 1];
      const target = closing ? sp[0] : null;
      const [tx, ty] = target ? [target.x, target.y] : cursor;
      const [ix, iy] = target ? [target.inX, target.inY] : cursor;
      ctx.bezierCurveTo(...toScreen(a.outX, a.outY), ...toScreen(ix, iy), ...toScreen(tx, ty));
    }
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#ff6b6b';
    ctx.stroke();
    for (const a of sp) {
      if (!isCorner(a)) drawHandles(a);
      const [sx, sy] = toScreen(a.x, a.y);
      ctx.fillStyle = '#ff6b6b';
      ctx.fillRect(sx - 3, sy - 3, 6, 6);
    }
    if (closing) {
      const [sx, sy] = toScreen(sp[0].x, sp[0].y);
      ctx.beginPath();
      ctx.arc(sx, sy, 8, 0, Math.PI * 2);
      ctx.strokeStyle = '#ff6b6b';
      ctx.lineWidth = 2;
      ctx.stroke();
    }
  }

  // --- Interaction ---------------------------------------------------------------------------

  let panning: { x: number; y: number; ox: number; oy: number } | null = null;

  const local = (e: PointerEvent | WheelEvent | MouseEvent): Pt => {
    const r = canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };

  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  function startMove(start: Pt, keep = false) {
    const orig = new Map<Anchor, Anchor>();
    for (const a of sel) orig.set(a, { ...a });
    drag = { kind: 'move', start, orig, moved: false, keep };
  }

  canvas.addEventListener('pointerdown', (e) => {
    if (!width) return;
    canvas.setPointerCapture(e.pointerId);
    const [sx, sy] = local(e);
    if (tool === 'pan' || spaceDown || e.button === 1 || e.button === 2) {
      panning = { x: sx, y: sy, ox: offX, oy: offY };
      canvas.classList.add('grabbing');
      return;
    }
    if (e.button !== 0) return;
    const p = clampPoint(toImage(sx, sy));

    if (tool === 'pick' || tool === 'trace') {
      const x = Math.floor(p[0]);
      const y = Math.floor(p[1]);
      if (x < 0 || y < 0 || x >= width || y >= height || !labels) return;
      selectColor(labels[y * width + x], true);
      if (tool === 'trace') traceRegionAt(x, y);
      return;
    }

    // --- Pen: drawing a new path ---
    if (tool === 'pen' && drawing) {
      if (nearFirst(sx, sy)) {
        closePath();
        return;
      }
      const a = corner(...p);
      drawing.push(a);
      drag = { kind: 'pen', anchor: a, sx, sy };
      updateUi();
      return;
    }

    const hit = probe(sx, sy);
    if (hit?.kind === 'handle') {
      checkpoint();
      drag = { kind: 'handle', anchor: hit.anchor, which: hit.which, moved: false };
      return;
    }
    if (hit?.kind === 'anchor') {
      const a = hit.ref.anchor;
      if (e.shiftKey && tool === 'select') {
        if (sel.has(a)) sel.delete(a);
        else sel.add(a);
      } else if (!sel.has(a)) {
        sel.clear();
        sel.add(a);
      }
      activePath = hit.ref.path.id;
      if (sel.has(a)) {
        checkpoint();
        startMove(p);
      }
      renderPaths();
      updateUi();
      return;
    }
    if (hit?.kind === 'segment') {
      if (tool === 'pen') {
        // The pen adds a point where it clicks on an existing line; drag right away to move it.
        checkpoint();
        const sp = hit.path.subpaths[hit.sub];
        const idx = splitSegment(sp, hit.seg, Math.min(0.995, Math.max(0.005, hit.t)));
        sel.clear();
        sel.add(sp[idx]);
        activePath = hit.path.id;
        hover = null;
        startMove(p, true);
        afterEdit();
        return;
      }
      if (!(e.shiftKey && wholeSelected(hit.path))) selectWholePath(hit.path, e.shiftKey);
      checkpoint();
      startMove(p);
      renderPaths();
      updateUi();
      return;
    }

    if (tool === 'pen') {
      // Start a new path.
      sel.clear();
      activePath = -1;
      const a = corner(...p);
      drawing = [a];
      drag = { kind: 'pen', anchor: a, sx, sy };
      renderPaths();
      updateUi();
      return;
    }

    // Select tool on empty space (or inside a fill): box selection.
    drag = { kind: 'marquee', x0: sx, y0: sy, x1: sx, y1: sy, additive: e.shiftKey, base: new Set(e.shiftKey ? sel : []) };
  });

  canvas.addEventListener('pointermove', (e) => {
    const [sx, sy] = local(e);
    if (panning) {
      offX = panning.ox + sx - panning.x;
      offY = panning.oy + sy - panning.y;
      draw();
      return;
    }
    cursor = clampPoint(toImage(sx, sy));
    coordsEl.textContent = width ? `${Math.floor(cursor[0])}, ${Math.floor(cursor[1])}` : '';

    if (drag?.kind === 'pen') {
      // Dragging while placing a point pulls out symmetric curve handles.
      if (Math.hypot(sx - drag.sx, sy - drag.sy) > 3) {
        const a = drag.anchor;
        a.outX = cursor[0];
        a.outY = cursor[1];
        a.inX = 2 * a.x - cursor[0];
        a.inY = 2 * a.y - cursor[1];
      }
      draw();
      return;
    }
    if (drag?.kind === 'handle') {
      drag.moved = true;
      moveHandle(drag.anchor, drag.which, cursor[0], cursor[1], e.altKey);
      draw();
      return;
    }
    if (drag?.kind === 'move') {
      let dx = cursor[0] - drag.start[0];
      let dy = cursor[1] - drag.start[1];
      if (!drag.moved && Math.hypot(dx, dy) * scale < 2) return;
      if (e.shiftKey) {
        // Constrain to horizontal / vertical.
        if (Math.abs(dx) > Math.abs(dy)) dy = 0;
        else dx = 0;
      }
      drag.moved = true;
      for (const [a, o] of drag.orig) moveBy(a, o, dx, dy);
      draw();
      return;
    }
    if (drag?.kind === 'marquee') {
      drag.x1 = sx;
      drag.y1 = sy;
      const x0 = Math.min(drag.x0, sx),
        x1 = Math.max(drag.x0, sx);
      const y0 = Math.min(drag.y0, sy),
        y1 = Math.max(drag.y0, sy);
      sel.clear();
      for (const a of drag.base) sel.add(a);
      if (pathsToggle.checked)
        for (const r of allRefs()) {
          const [ax, ay] = toScreen(r.anchor.x, r.anchor.y);
          if (ax >= x0 && ax <= x1 && ay >= y0 && ay <= y1) sel.add(r.anchor);
        }
      updateUi();
      return;
    }
    const h = probe(sx, sy);
    const changed = JSON.stringify(hoverKey(h)) !== JSON.stringify(hoverKey(hover));
    hover = h;
    canvas.dataset.hover =
      h?.kind === 'close'
        ? 'close'
        : h?.kind === 'segment' && tool === 'pen'
          ? 'add'
          : h && tool === 'select'
            ? 'move'
            : h?.kind === 'anchor' || h?.kind === 'handle'
              ? 'move'
              : '';
    if (changed || drawing || (tool === 'pen' && h?.kind === 'segment')) draw();
  });

  const hoverKey = (h: Hover) =>
    !h
      ? null
      : h.kind === 'segment'
        ? [h.path.id, h.sub, h.seg]
        : h.kind === 'anchor'
          ? [h.ref.path.id, h.ref.sub, h.ref.idx]
          : h.kind === 'handle'
            ? [h.anchor.x, h.anchor.y, h.which]
            : h.kind;

  canvas.addEventListener('pointerup', (e) => {
    if (panning) {
      panning = null;
      canvas.classList.remove('grabbing');
    }
    const d = drag;
    drag = null;
    if (!d) return;
    if (d.kind === 'handle' || d.kind === 'move') {
      const moved = d.kind === 'move' ? d.moved || d.keep : d.moved;
      if (!moved) undoStack.pop(); // a click, not an edit
      else afterEdit();
      updateUndoButtons();
    } else if (d.kind === 'marquee') {
      const [sx, sy] = local(e);
      if (Math.hypot(sx - d.x0, sy - d.y0) < 3) {
        // A plain click: select the path under the cursor, or clear.
        const p = pathsToggle.checked ? hitFill(sx, sy) : null;
        if (p) selectWholePath(p, d.additive);
        else if (!d.additive) {
          sel.clear();
          activePath = -1;
        }
      } else {
        const t = touchedPaths();
        if (t.size) activePath = [...t][t.size - 1].id;
      }
      renderPaths();
      updateUi();
    } else updateUi();
  });

  canvas.addEventListener('pointerleave', () => {
    cursor = null;
    coordsEl.textContent = '';
    if (hover) {
      hover = null;
      draw();
    } else if (drawing) draw();
  });

  canvas.addEventListener('dblclick', (e) => {
    if (!editing()) return;
    if (drawing) {
      // The two clicks of a double-click each added a point; drop the duplicate.
      const last = drawing[drawing.length - 1];
      const prev = drawing[drawing.length - 2];
      if (prev && Math.hypot(last.x - prev.x, last.y - prev.y) * scale < 4) drawing.pop();
      if (drawing.length >= 2) closePath();
      return;
    }
    if (tool !== 'select') return;
    const [sx, sy] = local(e);
    const hit = probe(sx, sy);
    if (hit?.kind === 'anchor') {
      // Toggle corner ↔ smooth.
      checkpoint();
      const sp = hit.ref.path.subpaths[hit.ref.sub];
      const a = hit.ref.anchor;
      if (isCorner(a)) smoothAnchor(sp, hit.ref.idx);
      else makeCorner(a);
      sel.clear();
      sel.add(a);
      afterEdit();
    } else if (hit?.kind === 'segment') {
      insertAt(hit.path, hit.sub, hit.seg, hit.t);
    }
  });

  function insertAt(path: Path, sub: number, seg: number, t: number) {
    checkpoint();
    const sp = path.subpaths[sub];
    const idx = splitSegment(sp, seg, Math.min(0.995, Math.max(0.005, t)));
    sel.clear();
    sel.add(sp[idx]);
    activePath = path.id;
    hover = null;
    afterEdit();
  }

  canvas.addEventListener(
    'wheel',
    (e) => {
      if (!width) return;
      e.preventDefault();
      const [sx, sy] = local(e);
      const [ix, iy] = toImage(sx, sy);
      const factor = Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0015));
      scale = Math.min(64, Math.max(0.02, scale * factor));
      offX = sx - ix * scale;
      offY = sy - iy * scale;
      hover = null;
      draw();
    },
    { passive: false },
  );

  window.addEventListener('keydown', (e) => {
    if (!prep.open || !width) return;
    const t = e.target as HTMLElement | null;
    const typing =
      t instanceof HTMLSelectElement ||
      t instanceof HTMLTextAreaElement ||
      (t instanceof HTMLInputElement && !['radio', 'checkbox', 'range', 'button'].includes(t.type));
    if (typing) return;
    if (e.code === 'Space') {
      spaceDown = true;
      canvas.classList.add('grab');
      e.preventDefault();
      return;
    }
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    if (mod && k === 'z') {
      if (e.shiftKey) redo();
      else undo();
    } else if (mod && k === 'y') redo();
    else if (mod && k === 'a') {
      if (!editing()) setTool('select');
      selectAll();
    } else if (drawing && e.key === 'Enter') closePath();
    else if (drawing && e.key === 'Escape') cancelDrawing();
    else if (drawing && e.key === 'Backspace') undo();
    else if (e.key === 'Delete' || e.key === 'Backspace') {
      if (!sel.size) return;
      deleteSelected();
    } else if (e.key === 'Escape') {
      sel.clear();
      activePath = -1;
      renderPaths();
      updateUi();
    } else if (e.key.startsWith('Arrow') && sel.size) {
      const step = e.shiftKey ? 10 : 1;
      const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
      const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
      const now = performance.now();
      if (now - lastNudge > 600) checkpoint();
      lastNudge = now;
      for (const a of sel) moveBy(a, { ...a }, dx, dy);
      afterEdit();
    } else if (mod || e.altKey) return;
    else if (k === 'v') setTool('select');
    else if (k === 'p') setTool('pen');
    else if (k === 'i') setTool('pick');
    else if (k === 't') setTool('trace');
    else if (k === 'h') setTool('pan');
    else if (k === 'f') fit();
    else return;
    e.preventDefault();
  });
  window.addEventListener('keyup', (e) => {
    if (e.code === 'Space') {
      spaceDown = false;
      canvas.classList.remove('grab');
    }
  });

  function clampPoint([x, y]: Pt): Pt {
    return [Math.min(width, Math.max(0, x)), Math.min(height, Math.max(0, y))];
  }

  // --- Edits ---------------------------------------------------------------------------------

  const newValue = () => Math.min(255, Math.max(0, Math.round(+newValueInput.value || 0)));

  function addPath(name: string, subpaths: Subpath[], value = newValue()) {
    const path: Path = { id: nextPathId++, name, subpaths, value, visible: true };
    paths.push(path);
    activePath = path.id;
    return path;
  }

  function closePath() {
    if (!drawing || drawing.length < 2) return;
    checkpoint();
    const p = addPath(`Path ${nextPathId}`, [drawing]);
    drawing = null;
    sel.clear();
    activePath = p.id;
    pathsNote.textContent = '';
    afterEdit();
  }

  function cancelDrawing() {
    drawing = null;
    updateUi();
  }

  function removePath(id: number) {
    const i = paths.findIndex((p) => p.id === id);
    if (i < 0) return;
    checkpoint();
    for (const sp of paths[i].subpaths) for (const a of sp) sel.delete(a);
    paths.splice(i, 1);
    if (activePath === id) activePath = -1;
    afterEdit();
  }

  /** Removes the selected points; subpaths left with fewer than 2 points and empty paths go too. */
  function deleteSelected() {
    if (!sel.size) return;
    checkpoint();
    for (const p of paths) {
      p.subpaths = p.subpaths.map((sp) => sp.filter((a) => !sel.has(a))).filter((sp) => sp.length >= 2);
    }
    paths = paths.filter((p) => p.subpaths.length);
    sel.clear();
    if (!pathById(activePath)) activePath = -1;
    afterEdit();
  }

  function setSelectedType(type: 'corner' | 'smooth') {
    const refs = selectedRefs();
    if (!refs.length) return;
    checkpoint();
    for (const r of refs) {
      if (type === 'corner') makeCorner(r.anchor);
      else smoothAnchor(r.path.subpaths[r.sub], r.idx);
    }
    afterEdit();
  }

  /** Pairs of neighbouring selected points: a point is added halfway between each. */
  function selectedPairs() {
    const pairs: { sp: Subpath; a: Anchor; b: Anchor }[] = [];
    for (const p of paths)
      for (const sp of p.subpaths) {
        if (sp.length < 2) continue;
        for (let i = 0; i < sp.length; i++) {
          const a = sp[i];
          const b = sp[(i + 1) % sp.length];
          if (sel.has(a) && sel.has(b) && !(sp.length === 2 && i === 1)) pairs.push({ sp, a, b });
        }
      }
    return pairs;
  }

  function addPointsBetween() {
    const pairs = selectedPairs();
    if (!pairs.length) return;
    checkpoint();
    for (const { sp, a } of pairs) {
      const idx = splitSegment(sp, sp.indexOf(a), 0.5);
      sel.add(sp[idx]);
    }
    afterEdit();
  }

  function selectAll() {
    const t = touchedPaths();
    const scope = t.size ? [...t] : paths;
    for (const p of scope) selectWholePath(p, true);
    renderPaths();
    updateUi();
  }

  // --- Auto trace ------------------------------------------------------------------------------

  const traceOptions = () => ({
    simplify: +traceSimplify.value,
    smooth: traceSmooth.checked,
    minArea: Math.max(0, +traceMinArea.value || 0),
  });

  traceSimplify.addEventListener('input', () => (traceSimplifyOut.textContent = (+traceSimplify.value).toFixed(1)));

  /** Traces the connected region (same ID color, 4-connected) under (x, y). */
  function traceRegionAt(x: number, y: number) {
    if (!labels) return;
    const label = labels[y * width + x];
    const inside = new Uint8Array(width * height);
    const stack = [y * width + x];
    inside[y * width + x] = 1;
    let minX = x,
      maxX = x,
      minY = y,
      maxY = y;
    while (stack.length) {
      const i = stack.pop()!;
      const px = i % width;
      const py = (i - px) / width;
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
      const nb = [px > 0 ? i - 1 : -1, px < width - 1 ? i + 1 : -1, py > 0 ? i - width : -1, py < height - 1 ? i + width : -1];
      for (const j of nb) {
        if (j >= 0 && !inside[j] && labels[j] === label) {
          inside[j] = 1;
          stack.push(j);
        }
      }
    }
    traceIntoPath(inside, minX, minY, maxX, maxY, `Trace ${hex(palette[label].rgb).toUpperCase()}`);
  }

  /** Traces every region of a palette color. */
  function traceColor(label: number) {
    if (!labels) return;
    const inside = new Uint8Array(width * height);
    let minX = width,
      maxX = -1,
      minY = height,
      maxY = -1;
    for (let i = 0; i < labels.length; i++) {
      if (labels[i] !== label) continue;
      inside[i] = 1;
      const px = i % width;
      const py = (i - px) / width;
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
    if (maxX < 0) return;
    traceIntoPath(inside, minX, minY, maxX, maxY, `Trace ${hex(palette[label].rgb).toUpperCase()} (all)`);
  }

  function traceIntoPath(inside: Uint8Array, minX: number, minY: number, maxX: number, maxY: number, name: string) {
    const w = maxX - minX + 1;
    const h = maxY - minY + 1;
    const crop = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) crop.set(inside.subarray((minY + y) * width + minX, (minY + y) * width + minX + w), y * w);
    const subpaths = traceMask(crop, w, h, traceOptions(), minX, minY);
    if (!subpaths.length) {
      pathsNote.textContent = 'Nothing to trace (the region is smaller than “Ignore below”).';
      return;
    }
    checkpoint();
    const p = addPath(name, subpaths);
    selectWholePath(p);
    const anchors = subpaths.reduce((n, sp) => n + sp.length, 0);
    pathsNote.textContent = `Traced ${subpaths.length} outline${subpaths.length === 1 ? '' : 's'} with ${anchors} points.`;
    afterEdit();
  }

  // --- Toolbar, context bar, help -------------------------------------------------------------------

  document.querySelectorAll<HTMLInputElement>('input[name=prep-tool]').forEach((r) =>
    r.addEventListener('change', () => setTool(r.value as Tool)),
  );
  document.querySelectorAll<HTMLInputElement>('input[name=prep-view]').forEach((r) =>
    r.addEventListener('change', () => {
      baseView = r.value as BaseView;
      draw();
    }),
  );
  refToggle.addEventListener('change', draw);
  refOpacity.addEventListener('input', () => {
    if (!refToggle.checked && refCanvas) refToggle.checked = true;
    draw();
  });
  pathsToggle.addEventListener('change', draw);
  aaToggle.addEventListener('change', recompute);
  $('prep-fit').addEventListener('click', fit);
  undoBtn.addEventListener('click', undo);
  redoBtn.addEventListener('click', redo);

  function setTool(t: Tool) {
    tool = t;
    if (t !== 'pen' && drawing) drawing = null;
    hover = null;
    document.querySelectorAll<HTMLInputElement>('input[name=prep-tool]').forEach((r) => (r.checked = r.value === t));
    canvas.dataset.tool = t;
    canvas.dataset.hover = '';
    document.querySelectorAll<HTMLElement>('#prep-tool-options .opt').forEach((o) => {
      o.hidden = !(o.dataset.for ?? '').split(' ').includes(t);
    });
    const [name, desc] = TOOL_INFO[t];
    toolNameEl.replaceChildren(name);
    if (desc) {
      const s = document.createElement('span');
      s.className = 'hint';
      s.style.marginLeft = '10px';
      s.style.fontWeight = '400';
      s.textContent = desc;
      toolNameEl.append(s);
    }
    updateUi();
  }

  /** Shortcut hint in the status bar (static markup only). */
  function updateHelp() {
    const k = (s: string) => `<kbd>${s}</kbd>`;
    let text: string;
    if (tool === 'select')
      text = `Click a point or line · ${k('Shift')} add to selection · drag on empty space to box-select · drag to move (${k('Shift')} straight) · double-click a line to add a point, a point to switch corner/smooth · ${k('Del')} delete · arrows nudge`;
    else if (tool === 'pen')
      text = drawing
        ? `Click for a corner, drag for a curve · click the first point or ${k('Enter')} to close · ${k('Backspace')} remove last · ${k('Esc')} cancel`
        : `Click to start a path (drag for curves) · click on an existing line to add a point · drag points or handles (${k('Alt')} breaks handles)`;
    else if (tool === 'trace') text = 'Click a region to outline it as an editable path · “Trace” in the color list outlines every region of that color';
    else if (tool === 'pick') text = 'Click a region to select its color';
    else text = 'Drag to pan';
    helpEl.innerHTML = `${text} · scroll to zoom · ${k('Space')}+drag pan · ${k('F')} fit`;
  }

  function ctxButton(label: string, title: string, onClick: () => void, cls = '') {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.title = title;
    if (cls) b.className = cls;
    b.addEventListener('click', onClick);
    return b;
  }

  function renderContext() {
    contextEl.replaceChildren();
    const label = document.createElement('span');
    label.className = 'ctx-label';
    const sep = () => Object.assign(document.createElement('span'), { className: 'ctx-sep' });
    if (drawing) {
      label.innerHTML = `Drawing · <strong>${drawing.length}</strong> point${drawing.length === 1 ? '' : 's'}`;
      contextEl.append(label);
      if (drawing.length >= 2) contextEl.append(ctxButton('Close path', 'Close the path (Enter)', closePath, 'primary'));
      contextEl.append(ctxButton('Cancel', 'Discard this path (Esc)', cancelDrawing));
      contextEl.hidden = false;
      return;
    }
    if (!sel.size || !editing()) {
      contextEl.hidden = true;
      return;
    }
    const touched = [...touchedPaths()];
    const whole = touched.every(wholeSelected);
    const strong = document.createElement('strong');
    if (whole && touched.length === 1) {
      strong.textContent = touched[0].name;
      label.append(strong, ` · ${sel.size} pts`);
    } else {
      strong.textContent = String(sel.size);
      label.append(strong, ` point${sel.size === 1 ? '' : 's'}`);
      if (touched.length > 1) label.append(` in ${touched.length} paths`);
    }
    contextEl.append(label);
    contextEl.append(ctxButton('Corner', 'Make the selected points corners', () => setSelectedType('corner')));
    contextEl.append(ctxButton('Smooth', 'Make the selected points smooth', () => setSelectedType('smooth')));
    const pairs = selectedPairs().length;
    if (pairs) contextEl.append(ctxButton(`Add ${pairs} point${pairs === 1 ? '' : 's'}`, 'Add a point halfway between each pair of neighbouring selected points', addPointsBetween));
    contextEl.append(sep(), ctxButton('Delete', 'Delete the selected points (Del)', deleteSelected, 'danger'));
    contextEl.hidden = false;
  }

  function updateUi() {
    updateHelp();
    renderContext();
    updateUndoButtons();
    syncActiveRow();
    draw();
  }

  // --- Side panels -----------------------------------------------------------------------------

  function selectColor(index: number, scroll = false) {
    selected = index;
    renderHighlight();
    renderPalette();
    if (scroll) paletteEl.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
  }

  const hex = (rgb: number) => `#${rgb.toString(16).padStart(6, '0')}`;

  function valueControl(value: number, onChange: (v: number) => void) {
    const box = document.createElement('div');
    box.className = 'value-control';
    const range = document.createElement('input');
    range.type = 'range';
    range.min = '0';
    range.max = '255';
    range.value = String(value);
    range.setAttribute('aria-label', 'Grey value');
    const num = document.createElement('input');
    num.type = 'number';
    num.min = '0';
    num.max = '255';
    num.value = String(value);
    num.setAttribute('aria-label', 'Grey value');
    const set = (v: number, fromRange: boolean) => {
      v = Math.min(255, Math.max(0, Math.round(v || 0)));
      if (fromRange) num.value = String(v);
      else range.value = String(v);
      onChange(v);
    };
    range.addEventListener('input', () => set(+range.value, true));
    num.addEventListener('change', () => set(+num.value, false));
    for (const el of [range, num]) el.addEventListener('click', (e) => e.stopPropagation());
    box.append(range, num);
    return box;
  }

  let recomputeFrame = 0;
  const scheduleRecompute = () => {
    cancelAnimationFrame(recomputeFrame);
    recomputeFrame = requestAnimationFrame(recompute);
  };

  function icon(id: string) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', `#${id}`);
    svg.append(use);
    return svg;
  }

  function renderPalette() {
    paletteEl.replaceChildren();
    const total = width * height || 1;
    palette.forEach((p, i) => {
      const row = document.createElement('div');
      row.className = `palette-row${i === selected ? ' active' : ''}`;
      row.tabIndex = 0;
      row.title = 'Select to highlight this color in the view';
      const sw = document.createElement('span');
      sw.className = 'swatch';
      sw.style.background = hex(p.rgb);
      const label = document.createElement('span');
      label.className = 'palette-label';
      label.textContent = hex(p.rgb).toUpperCase();
      const pct = document.createElement('span');
      pct.className = 'palette-pct';
      const share = (p.count / total) * 100;
      pct.textContent = share >= 0.1 ? `${share.toFixed(1)}%` : '<0.1%';
      label.append(pct);
      const trace = document.createElement('button');
      trace.type = 'button';
      trace.className = 'chip-btn trace-btn';
      trace.textContent = 'Trace';
      trace.title = 'Outline every region of this color as a new path';
      trace.addEventListener('click', (e) => {
        e.stopPropagation();
        selectColor(i);
        traceColor(i);
      });
      row.append(
        sw,
        label,
        trace,
        valueControl(p.value, (v) => {
          p.value = v;
          scheduleRecompute();
        }),
      );
      const select = () => {
        if (selected !== i) selectColor(i);
        if (tool !== 'pick' && tool !== 'trace') setTool('pick');
      };
      row.addEventListener('click', select);
      row.addEventListener('keydown', (e) => {
        if (e.target === row && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault();
          select();
        }
      });
      paletteEl.append(row);
    });
  }

  $('prep-all-0').addEventListener('click', () => setAll(0));
  $('prep-all-255').addEventListener('click', () => setAll(255));
  $('prep-only-selected').addEventListener('click', () => {
    if (selected < 0) return;
    palette.forEach((p, i) => (p.value = i === selected ? 255 : 0));
    renderPalette();
    recompute();
  });
  function setAll(v: number) {
    palette.forEach((p) => (p.value = v));
    renderPalette();
    recompute();
  }

  function renderPaths() {
    pathsEl.replaceChildren();
    if (!paths.length) {
      const li = document.createElement('li');
      li.className = 'hint';
      li.textContent = 'No paths yet. Draw one with the pen, trace a region, or import an SVG.';
      pathsEl.append(li);
      return;
    }
    paths.forEach((p) => {
      const li = document.createElement('li');
      li.className = `path-row${p.visible ? '' : ' hidden-path'}`;
      li.dataset.id = String(p.id);
      const vis = document.createElement('button');
      vis.type = 'button';
      vis.className = 'icon-btn path-vis';
      vis.title = p.visible ? 'Applied to the alpha (click to turn off)' : 'Not applied (click to turn on)';
      vis.setAttribute('aria-pressed', String(p.visible));
      vis.append(icon(p.visible ? 'i-eye' : 'i-eye-off'));
      vis.addEventListener('click', (e) => {
        e.stopPropagation();
        checkpoint();
        p.visible = !p.visible;
        afterEdit();
      });
      const name = document.createElement('span');
      name.className = 'path-name';
      const pts = p.subpaths.reduce((n, sp) => n + sp.length, 0);
      const meta = document.createElement('small');
      meta.textContent = `${pts} pts${p.subpaths.length > 1 ? ` · ${p.subpaths.length} parts` : ''}`;
      name.append(p.name, meta);
      name.title = `${p.name} · ${meta.textContent}`;
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'icon-btn small path-del';
      del.title = 'Delete path';
      del.setAttribute('aria-label', `Delete ${p.name}`);
      del.append(icon('i-trash'));
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        removePath(p.id);
      });
      li.append(
        vis,
        name,
        del,
        valueControl(p.value, (v) => {
          p.value = v;
          scheduleRecompute();
        }),
      );
      li.addEventListener('click', () => {
        selectWholePath(p);
        if (!editing()) setTool('select');
        else updateUi();
      });
      pathsEl.append(li);
    });
    syncActiveRow();
  }

  function syncActiveRow() {
    const touched = new Set([...touchedPaths()].map((p) => p.id));
    pathsEl.querySelectorAll<HTMLElement>('.path-row').forEach((li) => {
      const id = +li.dataset.id!;
      li.classList.toggle('active', touched.has(id) || id === activePath);
    });
  }

  // --- SVG import / export ------------------------------------------------------------------------

  $('prep-svg-export').addEventListener('click', () => {
    if (!width || !paths.length) {
      pathsNote.textContent = 'There are no paths to export.';
      return;
    }
    const body = paths
      .map((p) => {
        const g = `rgb(${p.value},${p.value},${p.value})`;
        const name = p.name.replace(/[<>&"]/g, '');
        return `  <path data-name="${name}" data-value="${p.value}" fill="${g}" fill-rule="evenodd"${p.visible ? '' : ' display="none"'} d="${toPathData(p.subpaths)}"/>`;
      })
      .join('\n');
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">\n${body}\n</svg>\n`;
    const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `${idFileName}-paths.svg`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  });

  $<HTMLInputElement>('prep-svg-file').addEventListener('change', async (e) => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    if (!width) {
      pathsNote.textContent = 'Load an ID map first, so the SVG can be placed on it.';
      return;
    }
    try {
      const { shapes, warnings } = parseSvg(await file.text(), width, height);
      if (!shapes.length) {
        pathsNote.textContent = 'No shapes found in that SVG.';
        return;
      }
      checkpoint();
      sel.clear();
      shapes.forEach((s, i) => selectWholePath(addPath(`SVG ${i + 1}`, s.subpaths, s.value ?? newValue()), true));
      pathsNote.textContent = `Imported ${shapes.length} shape${shapes.length === 1 ? '' : 's'} from ${file.name}.${warnings.length ? ' ' + warnings.join(' ') : ''}`;
      if (!editing()) setTool('select');
      afterEdit();
    } catch (err) {
      pathsNote.textContent = `Could not import: ${err instanceof Error ? err.message : err}`;
    }
  });

  // --- Output -------------------------------------------------------------------------------------

  function currentImg(): Img | null {
    if (!alpha) return null;
    const n = width * height;
    const data = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) {
      const v = alpha[i] / 255;
      data[i * 4] = data[i * 4 + 1] = data[i * 4 + 2] = v;
      data[i * 4 + 3] = 1;
    }
    return { width, height, data, hasAlpha: false, depth: 8, format: 'Alpha prep' };
  }

  $('prep-use').addEventListener('click', () => {
    const img = currentImg();
    if (!img) return;
    onUse(img, `${idFileName}-alpha.png`);
    const btn = $('prep-use');
    btn.textContent = 'Sent to Alpha mask ✓';
    setTimeout(() => (btn.textContent = 'Use as alpha mask'), 1800);
  });

  $('prep-download').addEventListener('click', () => {
    if (!alpha) return;
    const bytes = encodePng({ width, height, data: new Uint8Array(alpha), depth: 8, channels: 1 });
    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'image/png' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `${idFileName}-alpha.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  });

  prep.addEventListener('toggle', () => {
    if (prep.open) {
      resizeCanvas();
      if (width) fit();
    }
  });

  setTool('pick');
  renderPaths();
}
