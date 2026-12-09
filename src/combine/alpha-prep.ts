import { encode as encodePng } from 'fast-png';
import {
  bendSegment,
  corner,
  cubicAt,
  flatten,
  isCorner,
  makeCorner,
  mirrorOf,
  moveHandle,
  parseSvg,
  setMirror,
  smoothAnchor,
  splitSegment,
  toPathData,
  type Anchor,
  type Mirror,
  type Pt,
  type Subpath,
} from './bezier';
import { decodeImage, type Img } from './decode';
import { traceMask } from './trace';

/**
 * Alpha prep: builds a greyscale mask from an ID map (one grey value per ID
 * color) plus vector paths drawn by hand, traced from ID regions or imported
 * from SVG. The path editor follows Figma: Move/Pen tools, object selection
 * with a bounding box, double-click (or Enter) to edit points, Done/Esc to
 * leave, and Cmd/Ctrl to snap to points, midpoints and alignment.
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
  value: number; // fill grey, 0..255
  fill: boolean; // false: a guide only, the alpha is not changed
  opacity: number; // fill opacity, 0..100
  visible: boolean;
}

interface Ref {
  path: Path;
  sub: number;
  idx: number;
  anchor: Anchor;
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Guides {
  lines: [number, number, number, number][]; // image coords
  points: Pt[];
}

type Tool = 'move' | 'pen' | 'pick' | 'trace' | 'pan';
type BaseView = 'id' | 'alpha';
type Drag =
  | { kind: 'movePaths'; start: Pt; orig: Map<Anchor, Anchor>; refs: Pt[]; targets: Pt[]; moved: boolean }
  | { kind: 'scale'; handle: number; box: Box; orig: Map<Anchor, Anchor>; targets: Pt[]; moved: boolean }
  | { kind: 'movePoints'; start: Pt; orig: Map<Anchor, Anchor>; refs: Pt[]; targets: Pt[]; moved: boolean; keep: boolean }
  | { kind: 'handle'; anchor: Anchor; which: 'in' | 'out'; mode: Mirror; targets: Pt[]; moved: boolean }
  | {
      kind: 'bend';
      ref: { path: Path; sub: number; seg: number; t: number };
      c1: Pt;
      c2: Pt;
      ma: Mirror;
      mb: Mirror;
      shift: boolean;
      sx: number;
      sy: number;
      moved: boolean;
    }
  | { kind: 'marquee'; x0: number; y0: number; x1: number; y1: number; base: Set<number> | Set<Anchor>; points: boolean }
  | { kind: 'pen'; anchor: Anchor; sx: number; sy: number; targets: Pt[] };
type Hover =
  | { kind: 'anchor'; ref: Ref }
  | { kind: 'handle'; anchor: Anchor; which: 'in' | 'out' }
  | { kind: 'segment'; path: Path; sub: number; seg: number; t: number; at: Pt }
  | { kind: 'path'; path: Path }
  | { kind: 'box'; handle: number }
  | { kind: 'close' }
  | null;

const MAX_COLORS = 128;
const MAX_UNDO = 80;
const MAX_HANDLE_ANCHORS = 120;
const SNAP_PX = 8;
const BLUE = '#0d99ff';
const SNAP = '#f24822';
const BOX_CURSORS = ['nwse-resize', 'ns-resize', 'nesw-resize', 'ew-resize', 'nwse-resize', 'ns-resize', 'nesw-resize', 'ew-resize'];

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
  const toolbarEl = $('prep-toolbar');
  const editLabel = $('prep-edit-label');
  const doneBtn = $<HTMLButtonElement>('prep-done');
  const selectionEl = $('prep-selection');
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
  const selIds = new Set<number>(); // selected paths (object mode)
  let editId = -1; // path in point-edit mode
  const ptSel = new Set<Anchor>(); // selected points (edit mode)
  let drawing: Subpath | null = null;
  let drag: Drag | null = null;
  let hover: Hover = null;
  let guides: Guides | null = null;
  let snapping = false; // Cmd/Ctrl held during a drag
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
  const editPath = () => (editId >= 0 ? pathById(editId) ?? null : null);
  const selPaths = () => paths.filter((p) => selIds.has(p.id));
  const vectorTool = () => tool === 'move' || tool === 'pen';
  const snapKey = (e: MouseEvent | KeyboardEvent) => e.metaKey || e.ctrlKey;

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
      selIds.clear();
      ptSel.clear();
      editId = -1;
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
    renderPalette();
    afterEdit();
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
    for (const p of paths) {
      if (p.visible && p.fill && p.opacity > 0) fillRings(out, flatten(p.subpaths), p.value, aaToggle.checked, p.opacity / 100);
    }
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
   * Scanline fill of polygons with the even-odd rule, composited "over" with the
   * given opacity. Crisp mode fills pixels whose centers are inside;
   * anti-aliased mode uses 4 sub-rows per pixel and exact horizontal coverage.
   */
  function fillRings(out: Float32Array, rings: Pt[][], value: number, aa: boolean, opacity: number) {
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
        const c = Math.min(1, cover[px]) * opacity;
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
    for (const id of [...selIds]) if (!pathById(id)) selIds.delete(id);
    if (!editPath()) editId = -1;
    ptSel.clear();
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

  /** After any change to the paths: panels, alpha and view. */
  function afterEdit() {
    renderLayers();
    recompute();
    updateUi();
  }

  // --- Geometry helpers ---------------------------------------------------------------------

  const toScreen = (x: number, y: number): Pt => [x * scale + offX, y * scale + offY];
  const toImage = (sx: number, sy: number): Pt => [(sx - offX) / scale, (sy - offY) / scale];

  function* refsOf(path: Path): Generator<Ref> {
    for (let sub = 0; sub < path.subpaths.length; sub++) {
      const sp = path.subpaths[sub];
      for (let idx = 0; idx < sp.length; idx++) yield { path, sub, idx, anchor: sp[idx] };
    }
  }

  const anchorsOf = (ps: Path[]) => ps.flatMap((p) => p.subpaths.flat());

  /** Bounds of the drawn curves. */
  function curveBox(ps: Path[]): Box | null {
    let x0 = Infinity,
      y0 = Infinity,
      x1 = -Infinity,
      y1 = -Infinity;
    for (const p of ps)
      for (const ring of flatten(p.subpaths, 0.5))
        for (const [x, y] of ring) {
          if (x < x0) x0 = x;
          if (y < y0) y0 = y;
          if (x > x1) x1 = x;
          if (y > y1) y1 = y;
        }
    return x1 < x0 ? null : { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  function pointBox(as: Iterable<Anchor>): Box | null {
    let x0 = Infinity,
      y0 = Infinity,
      x1 = -Infinity,
      y1 = -Infinity;
    for (const a of as) {
      x0 = Math.min(x0, a.x);
      y0 = Math.min(y0, a.y);
      x1 = Math.max(x1, a.x);
      y1 = Math.max(y1, a.y);
    }
    return x1 < x0 ? null : { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  /** Corners, edge midpoints and center of a box (snap references). */
  const boxPoints = (b: Box): Pt[] => {
    const xs = [b.x, b.x + b.w / 2, b.x + b.w];
    const ys = [b.y, b.y + b.h / 2, b.y + b.h];
    return xs.flatMap((x) => ys.map((y): Pt => [x, y]));
  };

  /** Box handle positions, clockwise from top-left: 0 TL, 1 T, 2 TR, 3 R, 4 BR, 5 B, 6 BL, 7 L. */
  function boxHandles(b: Box): Pt[] {
    const { x, y, w, h } = b;
    return [
      [x, y],
      [x + w / 2, y],
      [x + w, y],
      [x + w, y + h / 2],
      [x + w, y + h],
      [x + w / 2, y + h],
      [x, y + h],
      [x, y + h / 2],
    ];
  }

  const copyAnchors = (as: Iterable<Anchor>) => {
    const m = new Map<Anchor, Anchor>();
    for (const a of as) m.set(a, { ...a });
    return m;
  };

  function transformAll(orig: Map<Anchor, Anchor>, f: (x: number, y: number) => Pt) {
    for (const [a, o] of orig) {
      [a.x, a.y] = f(o.x, o.y);
      [a.inX, a.inY] = f(o.inX, o.inY);
      [a.outX, a.outY] = f(o.outX, o.outY);
    }
  }

  /** Maps box `from` onto box `to` (axis scale + translate). */
  function boxMap(from: Box, to: Box) {
    const sx = from.w ? to.w / from.w : 1;
    const sy = from.h ? to.h / from.h : 1;
    return (x: number, y: number): Pt => [to.x + (x - from.x) * sx, to.y + (y - from.y) * sy];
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

  // --- Snapping ----------------------------------------------------------------------------------

  /**
   * Snap targets: anchors and segment midpoints of everything that isn't moving,
   * plus the image's corners, edge midpoints and center.
   */
  function snapTargets(moving: Set<Anchor>, extra: Pt[] = []): Pt[] {
    const out: Pt[] = [...boxPoints({ x: 0, y: 0, w: width, h: height }), ...extra];
    for (const p of paths) {
      if (!p.visible && p.id !== editId) continue;
      for (const sp of p.subpaths)
        for (let i = 0; i < sp.length; i++) {
          const a = sp[i];
          const b = sp[(i + 1) % sp.length];
          if (!moving.has(a)) out.push([a.x, a.y]);
          if (sp.length > 1 && !moving.has(a) && !moving.has(b)) out.push(cubicAt(a, b, 0.5));
        }
    }
    return out;
  }

  /**
   * Adjusts a move (dx, dy) so one of `refs` lands on a target point, or lines
   * up with one horizontally / vertically. Sets `guides` for drawing.
   */
  function snapDelta(refs: Pt[], dx: number, dy: number, targets: Pt[]): Pt {
    const thr = SNAP_PX / scale;
    // 1. Point on point.
    let best = thr;
    let hit: { r: Pt; t: Pt } | null = null;
    for (const r of refs)
      for (const t of targets) {
        const d = Math.hypot(r[0] + dx - t[0], r[1] + dy - t[1]);
        if (d < best) {
          best = d;
          hit = { r, t };
        }
      }
    if (hit) {
      const ndx = hit.t[0] - hit.r[0];
      const ndy = hit.t[1] - hit.r[1];
      guides = { lines: [], points: [hit.t] };
      return [ndx, ndy];
    }
    // 2. Alignment on each axis.
    let bx = thr,
      by = thr;
    let ax: { r: Pt; t: Pt } | null = null;
    let ay: { r: Pt; t: Pt } | null = null;
    for (const r of refs)
      for (const t of targets) {
        const ddx = Math.abs(r[0] + dx - t[0]);
        const ddy = Math.abs(r[1] + dy - t[1]);
        if (ddx < bx) {
          bx = ddx;
          ax = { r, t };
        }
        if (ddy < by) {
          by = ddy;
          ay = { r, t };
        }
      }
    const ndx = ax ? ax.t[0] - ax.r[0] : dx;
    const ndy = ay ? ay.t[1] - ay.r[1] : dy;
    guides = { lines: [], points: [] };
    if (ax) {
      const x = ax.t[0];
      const ys = [ax.t[1], ax.r[1] + ndy];
      // Extend over every target on the same line, like Figma's red guides.
      for (const t of targets) if (Math.abs(t[0] - x) < 1e-6) ys.push(t[1]);
      guides.lines.push([x, Math.min(...ys), x, Math.max(...ys)]);
      guides.points.push(ax.t, [ax.r[0] + ndx, ax.r[1] + ndy]);
    }
    if (ay) {
      const y = ay.t[1];
      const xs = [ay.t[0], ay.r[0] + ndx];
      for (const t of targets) if (Math.abs(t[1] - y) < 1e-6) xs.push(t[0]);
      guides.lines.push([Math.min(...xs), y, Math.max(...xs), y]);
      guides.points.push(ay.t, [ay.r[0] + ndx, ay.r[1] + ndy]);
    }
    if (!ax && !ay) guides = null;
    return [ndx, ndy];
  }

  const snapPoint = (p: Pt, targets: Pt[]): Pt => {
    const [dx, dy] = snapDelta([p], 0, 0, targets);
    return [p[0] + dx, p[1] + dy];
  };

  // --- Hit testing ------------------------------------------------------------------------------

  /** Anchors whose handles are shown in edit mode: selected points and their neighbours. */
  function handleAnchors(): Set<Anchor> {
    const out = new Set<Anchor>();
    const p = editPath();
    if (!p) return out;
    for (const r of refsOf(p)) {
      if (!ptSel.has(r.anchor)) continue;
      const sp = p.subpaths[r.sub];
      out.add(r.anchor);
      out.add(sp[(r.idx + 1) % sp.length]);
      out.add(sp[(r.idx - 1 + sp.length) % sp.length]);
      if (out.size > MAX_HANDLE_ANCHORS) break;
    }
    return out;
  }

  function hitHandle(sx: number, sy: number): Hover {
    for (const a of handleAnchors()) {
      for (const which of ['out', 'in'] as const) {
        const [hx, hy] = toScreen(which === 'in' ? a.inX : a.outX, which === 'in' ? a.inY : a.outY);
        const [ax, ay] = toScreen(a.x, a.y);
        if (Math.hypot(hx - ax, hy - ay) < 1) continue;
        if (Math.hypot(hx - sx, hy - sy) < 6) return { kind: 'handle', anchor: a, which };
      }
    }
    return null;
  }

  function hitAnchor(sx: number, sy: number, p: Path): Ref | null {
    let best: Ref | null = null;
    let bestD = 7;
    for (const r of refsOf(p)) {
      const [ax, ay] = toScreen(r.anchor.x, r.anchor.y);
      const d = Math.hypot(ax - sx, ay - sy) - (ptSel.has(r.anchor) ? 1 : 0);
      if (d < bestD) {
        bestD = d;
        best = r;
      }
    }
    return best;
  }

  /** Nearest point on the outlines of `ps` within a few screen px (topmost first). */
  function hitSegment(sx: number, sy: number, ps: Path[]): Extract<Hover, { kind: 'segment' }> | null {
    const tol = 6;
    const [ix, iy] = toImage(sx, sy);
    const tolI = tol / scale;
    for (let pi = ps.length - 1; pi >= 0; pi--) {
      const path = ps[pi];
      let best: Extract<Hover, { kind: 'segment' }> | null = null;
      let bestD = tol;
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
      if (best) return best;
    }
    return null;
  }

  /** Topmost path under the cursor: its outline or its inside. */
  function hitPath(sx: number, sy: number): Path | null {
    if (!pathsToggle.checked) return null;
    const seg = hitSegment(sx, sy, paths);
    if (seg) return seg.path;
    const [ix, iy] = toImage(sx, sy);
    for (let pi = paths.length - 1; pi >= 0; pi--) {
      if (hitCtx.isPointInPath(path2d(paths[pi]), ix, iy, 'evenodd')) return paths[pi];
    }
    return null;
  }

  function hitBox(sx: number, sy: number): number {
    if (editId >= 0 || !selIds.size || tool !== 'move') return -1;
    const b = curveBox(selPaths());
    if (!b) return -1;
    const hs = boxHandles(b);
    for (let i = 0; i < 8; i++) {
      if (i % 2 === 1 && (b.w * scale < 24 || b.h * scale < 24)) continue; // keep corners usable on small boxes
      const [hx, hy] = toScreen(...hs[i]);
      if (Math.abs(hx - sx) < 6 && Math.abs(hy - sy) < 6) return i;
    }
    return -1;
  }

  function nearFirst(sx: number, sy: number) {
    if (!drawing || drawing.length < 2) return false;
    const [ax, ay] = toScreen(drawing[0].x, drawing[0].y);
    return Math.hypot(ax - sx, ay - sy) < 9;
  }

  /** What the pointer is over, for hover feedback and clicks. */
  function probe(sx: number, sy: number): Hover {
    if (!pathsToggle.checked || !vectorTool()) return null;
    if (drawing) return nearFirst(sx, sy) ? { kind: 'close' } : null;
    const box = hitBox(sx, sy);
    if (box >= 0) return { kind: 'box', handle: box };
    const ep = editPath();
    if (ep) {
      const h = hitHandle(sx, sy);
      if (h) return h;
      const a = hitAnchor(sx, sy, ep);
      if (a) return { kind: 'anchor', ref: a };
      const seg = hitSegment(sx, sy, [ep]);
      if (seg) return seg;
    } else if (tool === 'pen') {
      const seg = hitSegment(sx, sy, selPaths());
      if (seg) return seg;
    }
    if (tool === 'pen') return null;
    const p = hitPath(sx, sy);
    return p ? { kind: 'path', path: p } : null;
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
    const h = wrap.clientHeight - 56; // room for the floating toolbar
    scale = Math.min(w / width, h / height) * 0.92;
    offX = (w - width * scale) / 2;
    offY = (h - height * scale) / 2 + 4;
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

    // Vector overlay in screen space so lines keep their width at any zoom.
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const ep = editPath();
    if (pathsToggle.checked) {
      for (const p of paths) {
        traceSubpaths(p.subpaths);
        if (p.visible && p.fill && baseView === 'id') {
          ctx.fillStyle = `rgba(${p.value},${p.value},${p.value},${0.35 * (p.opacity / 100)})`;
          ctx.fill('evenodd');
        }
        const on = selIds.has(p.id) || p === ep;
        const hov = hover?.kind === 'path' && hover.path === p;
        ctx.lineWidth = on || hov ? 1.5 : 1;
        ctx.strokeStyle = on || hov ? BLUE : p.visible ? 'rgba(255,255,255,0.55)' : 'rgba(255,255,255,0.35)';
        ctx.setLineDash(p.visible ? [] : [4, 4]);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      if (hover?.kind === 'segment' && !drag) strokeSegment(hover.path, hover.sub, hover.seg, 2.5);
      if (drag?.kind === 'bend') strokeSegment(drag.ref.path, drag.ref.sub, drag.ref.seg, 2.5);
      if (!ep && tool === 'move' && selIds.size) drawBox();
      if (ep) drawPoints(ep);
      if (tool === 'pen' && !drawing && !drag && hover?.kind === 'segment') drawAddGhost(hover.at);
      if (snapping && (drag || drawing)) drawMidpoints();
    }
    if (drawing) drawPen();
    if (guides) drawGuides(guides);
    if (drag?.kind === 'marquee') {
      const x = Math.min(drag.x0, drag.x1);
      const y = Math.min(drag.y0, drag.y1);
      const w = Math.abs(drag.x1 - drag.x0);
      const h = Math.abs(drag.y1 - drag.y0);
      ctx.fillStyle = 'rgba(13, 153, 255, 0.1)';
      ctx.fillRect(x, y, w, h);
      ctx.strokeStyle = BLUE;
      ctx.lineWidth = 1;
      ctx.strokeRect(x + 0.5, y + 0.5, w, h);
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

  function strokeSegment(path: Path, sub: number, seg: number, w: number) {
    const sp = path.subpaths[sub];
    if (!sp) return;
    const a = sp[seg];
    const b = sp[(seg + 1) % sp.length];
    if (!a || !b) return;
    ctx.beginPath();
    ctx.moveTo(...toScreen(a.x, a.y));
    ctx.bezierCurveTo(...toScreen(a.outX, a.outY), ...toScreen(b.inX, b.inY), ...toScreen(b.x, b.y));
    ctx.lineWidth = w;
    ctx.strokeStyle = BLUE;
    ctx.stroke();
  }

  /** Figma-style selection box with 8 handles and a size label. */
  function drawBox() {
    const b = curveBox(selPaths());
    if (!b) return;
    const [x0, y0] = toScreen(b.x, b.y);
    const [x1, y1] = toScreen(b.x + b.w, b.y + b.h);
    ctx.strokeStyle = BLUE;
    ctx.lineWidth = 1;
    ctx.strokeRect(Math.round(x0) + 0.5, Math.round(y0) + 0.5, Math.round(x1 - x0), Math.round(y1 - y0));
    const small = b.w * scale < 24 || b.h * scale < 24;
    boxHandles(b).forEach((h, i) => {
      if (i % 2 === 1 && small) return;
      const [hx, hy] = toScreen(...h);
      ctx.fillStyle = '#fff';
      ctx.fillRect(Math.round(hx) - 3.5, Math.round(hy) - 3.5, 7, 7);
      ctx.strokeRect(Math.round(hx) - 3.5, Math.round(hy) - 3.5, 7, 7);
    });
    const label = `${fmt(b.w)} × ${fmt(b.h)}`;
    ctx.font = '600 11px system-ui, sans-serif';
    const tw = ctx.measureText(label).width + 10;
    const lx = (x0 + x1) / 2 - tw / 2;
    const ly = y1 + 8;
    ctx.fillStyle = BLUE;
    roundRect(lx, ly, tw, 18, 4);
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, lx + 5, ly + 9.5);
  }

  function roundRect(x: number, y: number, w: number, h: number, r: number) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function drawPoints(p: Path) {
    traceSubpaths(p.subpaths);
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = BLUE;
    ctx.stroke();
    for (const a of handleAnchors()) drawHandles(a);
    const hovered = hover?.kind === 'anchor' ? hover.ref.anchor : null;
    for (const sp of p.subpaths)
      for (const a of sp) {
        const [sx, sy] = toScreen(a.x, a.y);
        const on = ptSel.has(a);
        ctx.beginPath();
        ctx.arc(sx, sy, on || a === hovered ? 4 : 3.5, 0, Math.PI * 2);
        ctx.fillStyle = on ? BLUE : '#fff';
        ctx.fill();
        ctx.lineWidth = on ? 1.5 : a === hovered ? 2 : 1.25;
        ctx.strokeStyle = on ? '#fff' : BLUE;
        ctx.stroke();
      }
  }

  function drawHandles(a: Anchor) {
    const [ax, ay] = toScreen(a.x, a.y);
    for (const [hx, hy] of [toScreen(a.inX, a.inY), toScreen(a.outX, a.outY)]) {
      if (Math.hypot(hx - ax, hy - ay) < 1) continue;
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(hx, hy);
      ctx.strokeStyle = BLUE;
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(hx, hy, 3, 0, Math.PI * 2);
      ctx.fillStyle = '#fff';
      ctx.fill();
      ctx.strokeStyle = BLUE;
      ctx.stroke();
    }
  }

  /** "+" marker where the pen would add a point to an existing line. */
  function drawAddGhost(at: Pt) {
    const [sx, sy] = toScreen(...at);
    ctx.beginPath();
    ctx.arc(sx, sy, 6, 0, Math.PI * 2);
    ctx.fillStyle = BLUE;
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(sx - 3, sy);
    ctx.lineTo(sx + 3, sy);
    ctx.moveTo(sx, sy - 3);
    ctx.lineTo(sx, sy + 3);
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  /** While snapping, segment midpoints are shown as targets. */
  function drawMidpoints() {
    ctx.fillStyle = 'rgba(242, 72, 34, 0.75)';
    for (const p of paths) {
      if (!p.visible && p.id !== editId) continue;
      for (const sp of p.subpaths) {
        if (sp.length < 2) continue;
        for (let i = 0; i < sp.length; i++) {
          const [x, y] = toScreen(...cubicAt(sp[i], sp[(i + 1) % sp.length], 0.5));
          ctx.beginPath();
          ctx.moveTo(x, y - 3);
          ctx.lineTo(x + 3, y);
          ctx.lineTo(x, y + 3);
          ctx.lineTo(x - 3, y);
          ctx.closePath();
          ctx.fill();
        }
      }
    }
  }

  function drawGuides(g: Guides) {
    ctx.strokeStyle = SNAP;
    ctx.lineWidth = 1;
    for (const [x0, y0, x1, y1] of g.lines) {
      const [a, b] = toScreen(x0, y0);
      const [c, d] = toScreen(x1, y1);
      ctx.beginPath();
      ctx.moveTo(Math.round(a) + 0.5, Math.round(b) + 0.5);
      ctx.lineTo(Math.round(c) + 0.5, Math.round(d) + 0.5);
      ctx.stroke();
    }
    for (const pt of g.points) {
      const [x, y] = toScreen(...pt);
      ctx.beginPath();
      ctx.moveTo(x - 3.5, y - 3.5);
      ctx.lineTo(x + 3.5, y + 3.5);
      ctx.moveTo(x + 3.5, y - 3.5);
      ctx.lineTo(x - 3.5, y + 3.5);
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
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
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = BLUE;
    ctx.stroke();
    for (const a of sp) {
      if (!isCorner(a)) drawHandles(a);
      const [sx, sy] = toScreen(a.x, a.y);
      ctx.beginPath();
      ctx.arc(sx, sy, 3.5, 0, Math.PI * 2);
      ctx.fillStyle = '#fff';
      ctx.fill();
      ctx.lineWidth = 1.25;
      ctx.strokeStyle = BLUE;
      ctx.stroke();
    }
    if (closing) {
      const [sx, sy] = toScreen(sp[0].x, sp[0].y);
      ctx.beginPath();
      ctx.arc(sx, sy, 7, 0, Math.PI * 2);
      ctx.strokeStyle = BLUE;
      ctx.lineWidth = 1.5;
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

  function startMovePaths(p: Pt) {
    const ps = selPaths();
    const moving = new Set(anchorsOf(ps));
    const b = curveBox(ps);
    drag = {
      kind: 'movePaths',
      start: p,
      orig: copyAnchors(moving),
      refs: b ? boxPoints(b) : [],
      targets: snapTargets(moving),
      moved: false,
    };
  }

  function startMovePoints(p: Pt, grab: Anchor, keep = false) {
    const b = pointBox(ptSel);
    const refs: Pt[] = [[grab.x, grab.y]];
    if (ptSel.size > 1 && b) refs.push(...boxPoints(b));
    drag = { kind: 'movePoints', start: p, orig: copyAnchors(ptSel), refs, targets: snapTargets(ptSel), moved: false, keep };
  }

  function enterEdit(p: Path) {
    editId = p.id;
    selIds.clear();
    selIds.add(p.id);
    ptSel.clear();
    if (!vectorTool()) setTool('move');
    renderLayers();
    updateUi();
  }

  function exitEdit() {
    if (editId < 0) return;
    selIds.clear();
    if (editPath()) selIds.add(editId);
    editId = -1;
    ptSel.clear();
    drawing = null;
    renderLayers();
    updateUi();
  }

  canvas.addEventListener('pointerdown', (e) => {
    if (!width) return;
    canvas.setPointerCapture(e.pointerId);
    const [sx, sy] = local(e);
    if (tool === 'pan' || spaceDown || e.button === 1 || e.button === 2) {
      panning = { x: sx, y: sy, ox: offX, oy: offY };
      setCursor('grabbing');
      return;
    }
    if (e.button !== 0) return;
    snapping = snapKey(e);
    const raw = clampPoint(toImage(sx, sy));

    if (tool === 'pick' || tool === 'trace') {
      const x = Math.floor(raw[0]);
      const y = Math.floor(raw[1]);
      if (x < 0 || y < 0 || x >= width || y >= height || !labels) return;
      selectColor(labels[y * width + x], true);
      if (tool === 'trace') traceRegionAt(x, y);
      return;
    }

    const ep = editPath();

    // --- Pen: drawing ---
    if (tool === 'pen' && drawing) {
      if (nearFirst(sx, sy)) {
        closePath();
        return;
      }
      const targets = snapTargets(new Set(), drawing.map((a): Pt => [a.x, a.y]));
      const p = snapping ? snapPoint(raw, targets) : raw;
      const a = corner(...p);
      drawing.push(a);
      drag = { kind: 'pen', anchor: a, sx, sy, targets };
      updateUi();
      return;
    }

    const hit = probe(sx, sy);

    if (hit?.kind === 'box') {
      checkpoint();
      const ps = selPaths();
      const moving = new Set(anchorsOf(ps));
      drag = { kind: 'scale', handle: hit.handle, box: curveBox(ps)!, orig: copyAnchors(moving), targets: snapTargets(moving), moved: false };
      return;
    }
    if (hit?.kind === 'handle') {
      checkpoint();
      const mode: Mirror = e.altKey ? 'none' : mirrorOf(hit.anchor);
      if (e.altKey) hit.anchor.mirror = 'none';
      const targets = snapTargets(new Set([hit.anchor]));
      drag = { kind: 'handle', anchor: hit.anchor, which: hit.which, mode, targets, moved: false };
      return;
    }
    if (hit?.kind === 'anchor') {
      const a = hit.ref.anchor;
      if (e.shiftKey) {
        if (ptSel.has(a)) ptSel.delete(a);
        else ptSel.add(a);
      } else if (!ptSel.has(a)) {
        ptSel.clear();
        ptSel.add(a);
      }
      if (ptSel.has(a)) {
        checkpoint();
        startMovePoints(raw, a);
      }
      updateUi();
      return;
    }
    if (hit?.kind === 'segment') {
      if (tool === 'pen') {
        // The pen adds a point where it clicks on a line; drag right away to move it.
        if (!ep) enterEdit(hit.path);
        checkpoint();
        const sp = hit.path.subpaths[hit.sub];
        const idx = splitSegment(sp, hit.seg, Math.min(0.995, Math.max(0.005, hit.t)));
        ptSel.clear();
        ptSel.add(sp[idx]);
        hover = null;
        startMovePoints(raw, sp[idx], true);
        afterEdit();
        return;
      }
      // Move tool on a line in edit mode: drag bends it, a click selects its two points.
      checkpoint();
      const sp = hit.path.subpaths[hit.sub];
      const a = sp[hit.seg];
      const b = sp[(hit.seg + 1) % sp.length];
      drag = {
        kind: 'bend',
        ref: { path: hit.path, sub: hit.sub, seg: hit.seg, t: Math.min(0.95, Math.max(0.05, hit.t)) },
        c1: [a.outX, a.outY],
        c2: [b.inX, b.inY],
        ma: mirrorOf(a),
        mb: mirrorOf(b),
        shift: e.shiftKey,
        sx,
        sy,
        moved: false,
      };
      return;
    }
    if (hit?.kind === 'path') {
      // In edit mode, clicking another path leaves edit mode and selects it (as in Figma).
      if (ep) exitEdit();
      if (e.shiftKey) {
        if (selIds.has(hit.path.id)) selIds.delete(hit.path.id);
        else selIds.add(hit.path.id);
      } else if (!selIds.has(hit.path.id)) {
        selIds.clear();
        selIds.add(hit.path.id);
      }
      if (selIds.size) {
        checkpoint();
        startMovePaths(raw);
      }
      renderLayers();
      updateUi();
      return;
    }

    if (tool === 'pen') {
      // Start a new path (or a new subpath of the path being edited).
      if (!ep) {
        selIds.clear();
        renderLayers();
      }
      ptSel.clear();
      const targets = snapTargets(new Set());
      const p = snapping ? snapPoint(raw, targets) : raw;
      const a = corner(...p);
      drawing = [a];
      drag = { kind: 'pen', anchor: a, sx, sy, targets };
      updateUi();
      return;
    }

    // Move tool on empty space: box selection (points in edit mode, paths otherwise).
    drag = ep
      ? { kind: 'marquee', x0: sx, y0: sy, x1: sx, y1: sy, base: new Set(e.shiftKey ? ptSel : []), points: true }
      : { kind: 'marquee', x0: sx, y0: sy, x1: sx, y1: sy, base: new Set(e.shiftKey ? selIds : []), points: false };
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
    coordsEl.textContent = width ? `X ${Math.floor(cursor[0])}  Y ${Math.floor(cursor[1])}` : '';
    snapping = snapKey(e);
    guides = null;
    if (drag) {
      onDrag(drag, e, sx, sy);
      draw();
      return;
    }
    if (drawing && snapping) {
      // Preview where the next point would snap.
      const targets = snapTargets(new Set(), drawing.map((a): Pt => [a.x, a.y]));
      cursor = snapPoint(cursor, targets);
    }
    const h = probe(sx, sy);
    hover = h;
    setCursor(cursorFor(h));
    draw();
  });

  function onDrag(d: Drag, e: PointerEvent, sx: number, sy: number) {
    const c = cursor!;
    if (d.kind === 'pen') {
      // Dragging while placing a point pulls out symmetric curve handles.
      if (Math.hypot(sx - d.sx, sy - d.sy) > 3) {
        const a = d.anchor;
        const h = snapping ? snapPoint(c, d.targets) : c;
        a.outX = h[0];
        a.outY = h[1];
        a.inX = 2 * a.x - h[0];
        a.inY = 2 * a.y - h[1];
        a.mirror = 'length';
      }
      return;
    }
    if (d.kind === 'handle') {
      d.moved = true;
      const a = d.anchor;
      const targets = [...d.targets, [a.x, a.y] as Pt];
      const h = snapping ? snapPoint(c, targets) : c;
      moveHandle(a, d.which, h[0], h[1], e.altKey ? 'none' : d.mode);
      if (e.altKey) a.mirror = 'none';
      return;
    }
    if (d.kind === 'movePaths' || d.kind === 'movePoints') {
      let dx = c[0] - d.start[0];
      let dy = c[1] - d.start[1];
      if (!d.moved && Math.hypot(dx, dy) * scale < 3) return;
      if (e.shiftKey) {
        if (Math.abs(dx) > Math.abs(dy)) dy = 0;
        else dx = 0;
      }
      if (snapping) {
        const [ndx, ndy] = snapDelta(d.refs, dx, dy, d.targets);
        dx = e.shiftKey && dx === 0 ? 0 : ndx;
        dy = e.shiftKey && dy === 0 ? 0 : ndy;
      }
      d.moved = true;
      transformAll(d.orig, (x, y) => [x + dx, y + dy]);
      return;
    }
    if (d.kind === 'scale') {
      d.moved = true;
      const b = d.box;
      const h = snapping ? snapPoint(c, d.targets) : c;
      const i = d.handle;
      let x0 = b.x,
        y0 = b.y,
        x1 = b.x + b.w,
        y1 = b.y + b.h;
      const movesL = i === 0 || i === 6 || i === 7;
      const movesR = i === 2 || i === 3 || i === 4;
      const movesT = i === 0 || i === 1 || i === 2;
      const movesB = i === 4 || i === 5 || i === 6;
      if (e.altKey) {
        // From the center.
        const cx = b.x + b.w / 2;
        const cy = b.y + b.h / 2;
        if (movesL || movesR) {
          const hw = Math.abs(h[0] - cx);
          x0 = cx - hw;
          x1 = cx + hw;
        }
        if (movesT || movesB) {
          const hh = Math.abs(h[1] - cy);
          y0 = cy - hh;
          y1 = cy + hh;
        }
      } else {
        if (movesL) x0 = h[0];
        if (movesR) x1 = h[0];
        if (movesT) y0 = h[1];
        if (movesB) y1 = h[1];
      }
      let nw = x1 - x0;
      let nh = y1 - y0;
      if (e.shiftKey && b.w && b.h) {
        // Keep the aspect ratio.
        let kx = nw / b.w;
        let ky = nh / b.h;
        if (i % 2 === 1) {
          if (movesL || movesR) ky = Math.abs(kx);
          else kx = Math.abs(ky);
        } else {
          const k = Math.max(Math.abs(kx), Math.abs(ky));
          kx = k * (Math.sign(kx) || 1);
          ky = k * (Math.sign(ky) || 1);
        }
        nw = b.w * kx;
        nh = b.h * ky;
        const cx = b.x + b.w / 2;
        const cy = b.y + b.h / 2;
        x0 = e.altKey || !(movesL || movesR) ? cx - nw / 2 : movesL ? b.x + b.w - nw : b.x;
        y0 = e.altKey || !(movesT || movesB) ? cy - nh / 2 : movesT ? b.y + b.h - nh : b.y;
      }
      transformAll(d.orig, boxMap(b, { x: x0, y: y0, w: nw, h: nh }));
      return;
    }
    if (d.kind === 'bend') {
      if (!d.moved && Math.hypot(sx - d.sx, sy - d.sy) < 3) return;
      d.moved = true;
      const sp = d.ref.path.subpaths[d.ref.sub];
      const a = sp[d.ref.seg];
      const b = sp[(d.ref.seg + 1) % sp.length];
      bendSegment(a, b, d.ref.t, d.c1, d.c2, c[0], c[1], d.ma, d.mb);
      return;
    }
    if (d.kind === 'marquee') {
      d.x1 = sx;
      d.y1 = sy;
      const x0 = Math.min(d.x0, sx),
        x1 = Math.max(d.x0, sx);
      const y0 = Math.min(d.y0, sy),
        y1 = Math.max(d.y0, sy);
      const inside = (x: number, y: number) => {
        const [px, py] = toScreen(x, y);
        return px >= x0 && px <= x1 && py >= y0 && py <= y1;
      };
      if (d.points) {
        ptSel.clear();
        for (const a of d.base as Set<Anchor>) ptSel.add(a);
        const ep = editPath();
        if (ep) for (const a of ep.subpaths.flat()) if (inside(a.x, a.y)) ptSel.add(a);
      } else {
        selIds.clear();
        for (const id of d.base as Set<number>) selIds.add(id);
        // A path is selected when the box touches it (any outline point inside).
        if (pathsToggle.checked)
          for (const p of paths) {
            if (flatten(p.subpaths, 1).some((ring) => ring.some(([x, y]) => inside(x, y)))) selIds.add(p.id);
          }
        syncLayerSelection();
      }
    }
  }

  canvas.addEventListener('pointerup', () => {
    if (panning) {
      panning = null;
      setCursor(cursorFor(hover));
    }
    const d = drag;
    drag = null;
    guides = null;
    if (!d) return;
    if (d.kind === 'handle' || d.kind === 'movePaths' || d.kind === 'movePoints' || d.kind === 'scale') {
      const moved = d.kind === 'movePoints' ? d.moved || d.keep : d.moved;
      if (!moved) undoStack.pop(); // a click, not an edit
      else afterEdit();
      updateUi();
    } else if (d.kind === 'bend') {
      if (!d.moved) {
        undoStack.pop();
        // A click on a line selects its two points.
        const sp = d.ref.path.subpaths[d.ref.sub];
        if (!d.shift) ptSel.clear();
        ptSel.add(sp[d.ref.seg]);
        ptSel.add(sp[(d.ref.seg + 1) % sp.length]);
      } else afterEdit();
      updateUi();
    } else if (d.kind === 'marquee') {
      if (Math.hypot(d.x1 - d.x0, d.y1 - d.y0) < 3) {
        // A plain click on empty space.
        if (d.points) ptSel.clear();
        else selIds.clear();
        renderLayers();
      }
      updateUi();
    } else updateUi();
  });

  canvas.addEventListener('pointerleave', () => {
    cursor = null;
    coordsEl.textContent = '';
    hover = null;
    draw();
  });

  canvas.addEventListener('dblclick', (e) => {
    if (!vectorTool()) return;
    if (drawing) {
      // The two clicks of a double-click each added a point; drop the duplicate.
      const last = drawing[drawing.length - 1];
      const prev = drawing[drawing.length - 2];
      if (prev && Math.hypot(last.x - prev.x, last.y - prev.y) * scale < 4) drawing.pop();
      if (drawing.length >= 2) closePath();
      return;
    }
    if (tool !== 'move') return;
    const [sx, sy] = local(e);
    const ep = editPath();
    if (!ep) {
      const p = hitPath(sx, sy);
      if (p) enterEdit(p);
      return;
    }
    const hit = probe(sx, sy);
    if (hit?.kind === 'anchor') {
      // Double-click a point: corner ↔ smooth.
      checkpoint();
      const sp = hit.ref.path.subpaths[hit.ref.sub];
      const a = hit.ref.anchor;
      if (isCorner(a)) smoothAnchor(sp, hit.ref.idx);
      else makeCorner(a);
      ptSel.clear();
      ptSel.add(a);
      afterEdit();
    } else if (hit?.kind === 'segment') {
      insertAt(hit.path, hit.sub, hit.seg, hit.t);
    } else if (!hit) exitEdit();
  });

  function insertAt(path: Path, sub: number, seg: number, t: number) {
    checkpoint();
    const sp = path.subpaths[sub];
    const idx = splitSegment(sp, seg, Math.min(0.995, Math.max(0.005, t)));
    ptSel.clear();
    ptSel.add(sp[idx]);
    hover = null;
    afterEdit();
  }

  canvas.addEventListener(
    'wheel',
    (e) => {
      if (!width) return;
      e.preventDefault();
      const [sx, sy] = local(e);
      if (e.ctrlKey || e.metaKey || Math.abs(e.deltaY) >= Math.abs(e.deltaX)) {
        const [ix, iy] = toImage(sx, sy);
        const factor = Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : e.ctrlKey ? 0.01 : 0.0015));
        scale = Math.min(64, Math.max(0.02, scale * factor));
        offX = sx - ix * scale;
        offY = sy - iy * scale;
      } else offX -= e.deltaX;
      hover = null;
      draw();
    },
    { passive: false },
  );

  function cursorFor(h: Hover): string {
    if (spaceDown) return 'grab';
    if (tool === 'pan') return 'grab';
    if (!h) return tool === 'move' ? 'default' : 'crosshair';
    if (h.kind === 'box') return BOX_CURSORS[h.handle];
    if (h.kind === 'close') return 'cell';
    if (h.kind === 'segment' && tool === 'pen') return 'copy';
    if (h.kind === 'segment') return 'pointer';
    return 'move';
  }

  function setCursor(c: string) {
    canvas.style.cursor = c;
  }

  window.addEventListener('keydown', (e) => {
    if (!prep.open || !width) return;
    const t = e.target as HTMLElement | null;
    const typing =
      t instanceof HTMLSelectElement ||
      t instanceof HTMLTextAreaElement ||
      (t instanceof HTMLInputElement && !['radio', 'checkbox', 'range', 'button'].includes(t.type));
    if (typing) return;
    if (e.key === 'Meta' || e.key === 'Control') {
      snapping = true;
      draw();
    }
    if (e.code === 'Space') {
      spaceDown = true;
      setCursor('grab');
      e.preventDefault();
      return;
    }
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    const ep = editPath();
    if (mod && k === 'z') {
      if (e.shiftKey) redo();
      else undo();
    } else if (mod && k === 'y') redo();
    else if (mod && k === 'a') selectAll();
    else if (mod && k === 'd') duplicateSelected();
    else if (drawing && e.key === 'Enter') closePath();
    else if (drawing && e.key === 'Escape') cancelDrawing();
    else if (drawing && e.key === 'Backspace') undo();
    else if (e.key === 'Enter') {
      if (ep) exitEdit();
      else if (selIds.size === 1) enterEdit(selPaths()[0]);
      else return;
    } else if (e.key === 'Escape') {
      if (ep && ptSel.size) ptSel.clear();
      else if (ep) exitEdit();
      else selIds.clear();
      renderLayers();
      updateUi();
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      if (ep && ptSel.size) deletePoints();
      else if (!ep && selIds.size) deletePaths();
      else return;
    } else if (e.key.startsWith('Arrow') && (ep ? ptSel.size : selIds.size)) {
      const step = e.shiftKey ? 10 : 1;
      const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
      const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
      const now = performance.now();
      if (now - lastNudge > 600) checkpoint();
      lastNudge = now;
      transformAll(copyAnchors(ep ? ptSel : anchorsOf(selPaths())), (x, y) => [x + dx, y + dy]);
      afterEdit();
    } else if (mod || e.altKey) return;
    else if (k === 'v') setTool('move');
    else if (k === 'p') setTool('pen');
    else if (k === 'i' && !ep) setTool('pick');
    else if (k === 't' && !ep) setTool('trace');
    else if (k === 'h') setTool('pan');
    else if (k === 'f') fit();
    else return;
    e.preventDefault();
  });
  window.addEventListener('keyup', (e) => {
    if (e.code === 'Space') {
      spaceDown = false;
      setCursor(cursorFor(hover));
    }
    if (e.key === 'Meta' || e.key === 'Control') {
      snapping = false;
      guides = null;
      draw();
    }
  });

  function clampPoint([x, y]: Pt): Pt {
    return [Math.min(width, Math.max(0, x)), Math.min(height, Math.max(0, y))];
  }

  // --- Edits ---------------------------------------------------------------------------------

  const newValue = () => Math.min(255, Math.max(0, Math.round(+newValueInput.value || 0)));

  function addPath(name: string, subpaths: Subpath[], init: Partial<Path> = {}) {
    const path: Path = { id: nextPathId++, name, subpaths, value: newValue(), fill: true, opacity: 100, visible: true, ...init };
    paths.push(path);
    return path;
  }

  function closePath() {
    if (!drawing || drawing.length < 2) return;
    checkpoint();
    const ep = editPath();
    if (ep) {
      ep.subpaths.push(drawing);
      ptSel.clear();
    } else {
      const p = addPath(`Path ${nextPathId}`, [drawing]);
      selIds.clear();
      selIds.add(p.id);
    }
    drawing = null;
    pathsNote.textContent = '';
    afterEdit();
  }

  function cancelDrawing() {
    drawing = null;
    updateUi();
  }

  function deletePaths(ids: Iterable<number> = selIds) {
    const del = new Set(ids);
    if (!del.size) return;
    checkpoint();
    paths = paths.filter((p) => !del.has(p.id));
    for (const id of del) selIds.delete(id);
    if (del.has(editId)) exitEdit();
    afterEdit();
  }

  /** Removes the selected points; subpaths left with fewer than 2 points and empty paths go too. */
  function deletePoints() {
    const p = editPath();
    if (!p || !ptSel.size) return;
    checkpoint();
    p.subpaths = p.subpaths.map((sp) => sp.filter((a) => !ptSel.has(a))).filter((sp) => sp.length >= 2);
    ptSel.clear();
    if (!p.subpaths.length) {
      paths = paths.filter((q) => q !== p);
      editId = -1;
      selIds.clear();
    }
    afterEdit();
  }

  function duplicateSelected() {
    const ps = selPaths();
    if (!ps.length || editId >= 0) return;
    checkpoint();
    selIds.clear();
    for (const p of ps) {
      const copy = addPath(`${p.name} copy`, JSON.parse(JSON.stringify(p.subpaths)) as Subpath[], {
        value: p.value,
        fill: p.fill,
        opacity: p.opacity,
        visible: p.visible,
      });
      transformAll(copyAnchors(copy.subpaths.flat()), (x, y) => [x + 10, y + 10]);
      selIds.add(copy.id);
    }
    afterEdit();
  }

  function setPointType(type: 'corner' | 'smooth') {
    const p = editPath();
    if (!p || !ptSel.size) return;
    checkpoint();
    for (const r of refsOf(p)) {
      if (!ptSel.has(r.anchor)) continue;
      if (type === 'corner') makeCorner(r.anchor);
      else smoothAnchor(p.subpaths[r.sub], r.idx);
    }
    afterEdit();
  }

  function setPointMirror(mode: Mirror) {
    if (!ptSel.size) return;
    checkpoint();
    for (const a of ptSel) {
      if (mode !== 'none' && isCorner(a)) continue;
      setMirror(a, mode);
    }
    afterEdit();
  }

  /** Pairs of neighbouring selected points: a point is added halfway between each. */
  function selectedPairs() {
    const pairs: { sp: Subpath; a: Anchor }[] = [];
    const p = editPath();
    if (!p) return pairs;
    for (const sp of p.subpaths) {
      if (sp.length < 2) continue;
      for (let i = 0; i < sp.length; i++) {
        const a = sp[i];
        const b = sp[(i + 1) % sp.length];
        if (ptSel.has(a) && ptSel.has(b) && !(sp.length === 2 && i === 1)) pairs.push({ sp, a });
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
      ptSel.add(sp[idx]);
    }
    afterEdit();
  }

  function selectAll() {
    const ep = editPath();
    if (ep) for (const a of ep.subpaths.flat()) ptSel.add(a);
    else {
      if (!vectorTool()) setTool('move');
      for (const p of paths) selIds.add(p.id);
    }
    renderLayers();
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
    if (editId >= 0) exitEdit();
    selIds.clear();
    selIds.add(p.id);
    const anchors = subpaths.reduce((n, sp) => n + sp.length, 0);
    pathsNote.textContent = `Traced ${subpaths.length} outline${subpaths.length === 1 ? '' : 's'} with ${anchors} points.`;
    afterEdit();
  }

  // --- Toolbar and help ---------------------------------------------------------------------------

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
  doneBtn.addEventListener('click', exitEdit);

  function setTool(t: Tool) {
    tool = t;
    if (t !== 'pen' && drawing) drawing = null;
    if ((t === 'pick' || t === 'trace') && editId >= 0) exitEdit();
    hover = null;
    document.querySelectorAll<HTMLInputElement>('input[name=prep-tool]').forEach((r) => (r.checked = r.value === t));
    canvas.dataset.tool = t;
    setCursor(cursorFor(null));
    document.querySelectorAll<HTMLElement>('#prep-design [data-tools]').forEach((s) => {
      s.hidden = !(s.dataset.tools ?? '').split(' ').includes(t);
    });
    updateUi();
  }

  /** Shortcut hint in the status bar (static markup only). */
  function updateHelp() {
    const k = (s: string) => `<kbd>${s}</kbd>`;
    const snap = `hold ${k('⌘/Ctrl')} to snap`;
    let text: string;
    const ep = editPath();
    if (drawing)
      text = `Click for a corner, drag for a curve · ${snap} · click the first point or ${k('Enter')} to close · ${k('Esc')} cancel`;
    else if (ep && tool === 'move')
      text = `Drag points or lines (bends) · ${k('Shift')} add · box-select · double-click a line to add a point, a point for corner/smooth · ${k('Alt')} breaks handles · ${snap} · ${k('Enter')} done`;
    else if (ep && tool === 'pen') text = `Click a line to add a point · click elsewhere to draw a new part of this path · ${snap}`;
    else if (tool === 'move')
      text = `Click to select, ${k('Shift')} to add · drag to move, handles to scale (${k('Shift')} keep ratio, ${k('Alt')} from center) · double-click or ${k('Enter')} to edit points · ${snap}`;
    else if (tool === 'pen') text = `Click for a corner, drag for a curve · on a selected path's line: add a point · ${snap}`;
    else if (tool === 'trace') text = 'Click a region to outline it as a path · “Trace” in ID colors outlines every region of a color';
    else if (tool === 'pick') text = 'Click a region to select its ID color, then set its grey value';
    else text = 'Drag to pan';
    helpEl.innerHTML = `${text} · ${k('Space')}+drag pan · ${k('F')} fit`;
  }

  function updateToolbar() {
    const ep = editPath();
    toolbarEl.classList.toggle('editing', !!ep);
    doneBtn.hidden = !ep;
    editLabel.replaceChildren();
    if (ep) {
      const s = document.createElement('strong');
      s.textContent = ep.name;
      editLabel.append('Editing ', s);
    }
  }

  function updateUi() {
    updateHelp();
    updateToolbar();
    updateUndoButtons();
    syncLayerSelection();
    renderSelection();
    draw();
  }

  // --- Design panel (right) ----------------------------------------------------------------------

  const fmt = (n: number) => String(Math.round(n * 10) / 10);

  function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text?: string) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function icon(id: string) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', `#${id}`);
    svg.append(use);
    return svg;
  }

  function iconButton(id: string, title: string, onClick: () => void, cls = '') {
    const b = el('button', `icon-btn small ${cls}`);
    b.type = 'button';
    b.title = title;
    b.setAttribute('aria-label', title);
    b.append(icon(id));
    b.addEventListener('click', onClick);
    return b;
  }

  /** Figma-style number field with a label inside. */
  function numField(label: string, value: number, onCommit: (v: number) => void, opts: { min?: number; max?: number; step?: number; suffix?: string } = {}) {
    const box = el('label', 'num-field');
    box.append(el('span', 'nf-label', label));
    const input = el('input');
    input.type = 'number';
    input.step = String(opts.step ?? 1);
    if (opts.min != null) input.min = String(opts.min);
    if (opts.max != null) input.max = String(opts.max);
    input.value = fmt(value);
    input.addEventListener('change', () => {
      let v = +input.value;
      if (!isFinite(v)) return;
      if (opts.min != null) v = Math.max(opts.min, v);
      if (opts.max != null) v = Math.min(opts.max, v);
      onCommit(v);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') input.blur();
    });
    box.append(input);
    if (opts.suffix) box.append(el('span', 'nf-suffix', opts.suffix));
    return box;
  }

  function applyBox(anchors: Anchor[], from: Box, to: Box) {
    checkpoint();
    transformAll(copyAnchors(anchors), boxMap(from, to));
    afterEdit();
  }

  function renderSelection() {
    selectionEl.replaceChildren();
    if (drag) return;
    const ep = editPath();
    const ps = ep ? [ep] : selPaths();
    if (!ps.length) return;

    // Geometry section.
    const geo = el('section', 'insp-section');
    if (ep) {
      const head = el('div', 'insp-head');
      head.append(el('h3', '', ptSel.size ? (ptSel.size === 1 ? 'Point' : `${ptSel.size} points`) : 'Edit path'));
      geo.append(head);
      if (!ptSel.size) {
        geo.append(el('p', 'hint', 'Click a point or drag a box around points. Drag a line to bend it.'));
      } else {
        const pts = [...ptSel];
        const b = pointBox(pts)!;
        const grid = el('div', 'prop-grid');
        if (pts.length === 1) {
          const a = pts[0];
          grid.append(
            numField('X', a.x, (v) => applyBox(pts, b, { ...b, x: v })),
            numField('Y', a.y, (v) => applyBox(pts, b, { ...b, y: v })),
          );
        } else {
          grid.append(
            numField('X', b.x, (v) => applyBox(pts, b, { ...b, x: v })),
            numField('Y', b.y, (v) => applyBox(pts, b, { ...b, y: v })),
            numField('W', b.w, (v) => applyBox(pts, b, { ...b, w: v }), { min: 0 }),
            numField('H', b.h, (v) => applyBox(pts, b, { ...b, h: v }), { min: 0 }),
          );
        }
        geo.append(grid);

        // Point type and mirroring.
        const allCorner = pts.every(isCorner);
        const allSmooth = pts.every((a) => !isCorner(a));
        const type = el('div', 'seg-buttons');
        for (const [val, label] of [
          ['corner', 'Corner'],
          ['smooth', 'Smooth'],
        ] as const) {
          const b2 = el('button', (val === 'corner' ? allCorner : allSmooth) ? 'on' : '', label);
          b2.type = 'button';
          b2.addEventListener('click', () => setPointType(val));
          type.append(b2);
        }
        const typeRow = el('div', 'prop-row');
        typeRow.append(el('span', 'prop-label', 'Point'), type);
        geo.append(typeRow);

        const modes = new Set(pts.filter((a) => !isCorner(a)).map(mirrorOf));
        const mirrorRow = el('label', 'prop-row');
        mirrorRow.append(el('span', 'prop-label', 'Mirroring'));
        const sel = el('select');
        for (const [v, t] of [
          ['none', 'No mirroring'],
          ['angle', 'Mirror angle'],
          ['length', 'Mirror angle and length'],
        ] as const) {
          const o = el('option', '', t);
          o.value = v;
          sel.append(o);
        }
        if (modes.size !== 1) {
          const o = el('option', '', allCorner ? '—' : 'Mixed');
          o.value = '';
          o.disabled = true;
          sel.prepend(o);
          sel.value = '';
        } else sel.value = [...modes][0];
        sel.disabled = allCorner;
        sel.addEventListener('change', () => setPointMirror(sel.value as Mirror));
        mirrorRow.append(sel);
        geo.append(mirrorRow);

        const actions = el('div', 'prop-actions');
        const pairs = selectedPairs().length;
        if (pairs) {
          const add = el('button', 'chip-btn', `Add ${pairs} point${pairs === 1 ? '' : 's'} between`);
          add.type = 'button';
          add.title = 'Add a point halfway between each pair of neighbouring selected points';
          add.addEventListener('click', addPointsBetween);
          actions.append(add);
        }
        const del = el('button', 'chip-btn danger', 'Delete');
        del.type = 'button';
        del.addEventListener('click', deletePoints);
        actions.append(del);
        geo.append(actions);
      }
    } else {
      const head = el('div', 'insp-head');
      head.append(el('h3', '', ps.length === 1 ? 'Path' : `${ps.length} paths`));
      const tools = el('div', 'mini-actions');
      if (ps.length === 1) tools.append(iconButton('i-edit', 'Edit points (Enter)', () => enterEdit(ps[0])));
      tools.append(
        iconButton('i-copy', 'Duplicate (Ctrl/⌘+D)', duplicateSelected),
        iconButton('i-trash', 'Delete (Del)', () => deletePaths()),
      );
      head.append(tools);
      geo.append(head);
      const b = curveBox(ps);
      if (b) {
        const anchors = anchorsOf(ps);
        const grid = el('div', 'prop-grid');
        grid.append(
          numField('X', b.x, (v) => applyBox(anchors, b, { ...b, x: v })),
          numField('Y', b.y, (v) => applyBox(anchors, b, { ...b, y: v })),
          numField('W', b.w, (v) => applyBox(anchors, b, { ...b, w: v }), { min: 0.1 }),
          numField('H', b.h, (v) => applyBox(anchors, b, { ...b, h: v }), { min: 0.1 }),
        );
        geo.append(grid);
      }
    }
    selectionEl.append(geo);

    // Fill section (Figma: + to add a fill, − to remove it).
    const fill = el('section', 'insp-section');
    const head = el('div', 'insp-head');
    head.append(el('h3', '', 'Fill'));
    const filled = ps.filter((p) => p.fill);
    const setAll = (f: (p: Path) => void, live = false) => {
      if (!live) checkpoint();
      for (const p of ps) f(p);
      if (live) {
        scheduleRecompute();
        renderLayers();
      } else afterEdit();
    };
    if (filled.length < ps.length) {
      head.append(iconButton('i-plus', 'Add fill', () => setAll((p) => (p.fill = true))));
      fill.append(head);
      fill.append(
        el(
          'p',
          'hint',
          filled.length
            ? 'Mixed: some selected paths have no fill.'
            : 'No fill: the path is a guide only and doesn’t change the alpha. Add a fill to paint its region.',
        ),
      );
    } else {
      head.append(iconButton('i-minus', 'Remove fill', () => setAll((p) => (p.fill = false))));
      fill.append(head);
      const p0 = ps[0];
      const row = el('div', 'fill-row');
      const sw = el('span', 'fill-swatch');
      sw.style.setProperty('--v', `rgb(${p0.value},${p0.value},${p0.value})`);
      sw.style.setProperty('--o', String(p0.opacity / 100));
      const range = el('input');
      range.type = 'range';
      range.min = '0';
      range.max = '255';
      range.value = String(p0.value);
      range.setAttribute('aria-label', 'Fill grey value');
      let started = false;
      range.addEventListener('input', () => {
        if (!started) {
          checkpoint();
          started = true;
        }
        const v = +range.value;
        valueInput.querySelector('input')!.value = String(v);
        sw.style.setProperty('--v', `rgb(${v},${v},${v})`);
        setAll((p) => (p.value = v), true);
      });
      range.addEventListener('change', () => (started = false));
      const valueInput = numField('', p0.value, (v) => setAll((p) => (p.value = Math.round(v))), { min: 0, max: 255 });
      valueInput.classList.add('compact');
      const opInput = numField('', p0.opacity, (v) => setAll((p) => (p.opacity = Math.round(v))), { min: 0, max: 100, suffix: '%' });
      opInput.classList.add('compact');
      opInput.title = 'Fill opacity';
      row.append(sw, range, valueInput, opInput);
      fill.append(row);
      if (ps.some((p) => p.value !== p0.value || p.opacity !== p0.opacity)) fill.append(el('p', 'hint', 'Mixed values: editing sets all selected paths.'));
    }
    selectionEl.append(fill);
  }

  // --- Palette ---------------------------------------------------------------------------------

  function selectColor(index: number, scroll = false) {
    selected = index;
    renderHighlight();
    renderPalette();
    if (scroll) paletteEl.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
  }

  const hex = (rgb: number) => `#${rgb.toString(16).padStart(6, '0')}`;

  function valueControl(value: number, onChange: (v: number) => void) {
    const box = el('div', 'value-control');
    const range = el('input');
    range.type = 'range';
    range.min = '0';
    range.max = '255';
    range.value = String(value);
    range.setAttribute('aria-label', 'Grey value');
    const num = el('input');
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
    for (const x of [range, num]) x.addEventListener('click', (e) => e.stopPropagation());
    box.append(range, num);
    return box;
  }

  let recomputeFrame = 0;
  const scheduleRecompute = () => {
    cancelAnimationFrame(recomputeFrame);
    recomputeFrame = requestAnimationFrame(recompute);
  };

  function renderPalette() {
    paletteEl.replaceChildren();
    const total = width * height || 1;
    palette.forEach((p, i) => {
      const row = el('div', `palette-row${i === selected ? ' active' : ''}`);
      row.tabIndex = 0;
      row.title = 'Select to highlight this color in the view';
      const sw = el('span', 'swatch');
      sw.style.background = hex(p.rgb);
      const label = el('span', 'palette-label', hex(p.rgb).toUpperCase());
      const share = (p.count / total) * 100;
      label.append(el('span', 'palette-pct', share >= 0.1 ? `${share.toFixed(1)}%` : '<0.1%'));
      const trace = el('button', 'chip-btn trace-btn', 'Trace');
      trace.type = 'button';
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

  $('prep-all-0').addEventListener('click', () => setAllPalette(0));
  $('prep-all-255').addEventListener('click', () => setAllPalette(255));
  $('prep-only-selected').addEventListener('click', () => {
    if (selected < 0) return;
    palette.forEach((p, i) => (p.value = i === selected ? 255 : 0));
    renderPalette();
    recompute();
  });
  function setAllPalette(v: number) {
    palette.forEach((p) => (p.value = v));
    renderPalette();
    recompute();
  }

  // --- Layers panel (left) ----------------------------------------------------------------------

  let dragLayer = -1;

  function renderLayers() {
    pathsEl.replaceChildren();
    if (!paths.length) {
      pathsEl.append(el('li', 'hint', 'No layers yet. Draw with the pen (P), trace a region (T), or import an SVG.'));
      return;
    }
    // Topmost first, like Figma.
    for (const p of [...paths].reverse()) {
      const li = el('li', `layer${p.visible ? '' : ' hidden-layer'}`);
      li.dataset.id = String(p.id);
      li.draggable = true;

      const glyph = el('span', `layer-glyph${p.fill ? '' : ' no-fill'}`);
      glyph.style.setProperty('--v', `rgb(${p.value},${p.value},${p.value})`);
      glyph.title = p.fill ? `Fill ${p.value}${p.opacity < 100 ? ` · ${p.opacity}%` : ''}` : 'No fill';

      const name = el('span', 'layer-name', p.name);
      name.title = 'Double-click to rename';
      name.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        rename(p, name);
      });

      const pts = p.subpaths.reduce((n, sp) => n + sp.length, 0);
      const meta = el('span', 'layer-meta', String(pts));
      meta.title = `${pts} points${p.subpaths.length > 1 ? ` in ${p.subpaths.length} parts` : ''}`;

      const eye = iconButton(
        p.visible ? 'i-eye' : 'i-eye-off',
        p.visible ? 'Hide (not applied to the alpha)' : 'Show',
        () => {
          checkpoint();
          p.visible = !p.visible;
          afterEdit();
        },
        'layer-eye',
      );
      eye.addEventListener('click', (e) => e.stopPropagation());

      li.append(glyph, name, meta, eye);
      li.addEventListener('click', (e) => {
        if (editId >= 0 && editId !== p.id) exitEdit();
        if (e.shiftKey) {
          if (selIds.has(p.id)) selIds.delete(p.id);
          else selIds.add(p.id);
        } else {
          selIds.clear();
          selIds.add(p.id);
        }
        if (!vectorTool()) setTool('move');
        updateUi();
      });
      li.addEventListener('dblclick', () => enterEdit(p));

      // Drag to reorder.
      li.addEventListener('dragstart', (e) => {
        dragLayer = p.id;
        e.dataTransfer?.setData('text/plain', String(p.id));
        li.classList.add('dragging');
      });
      li.addEventListener('dragend', () => {
        dragLayer = -1;
        li.classList.remove('dragging');
        pathsEl.querySelectorAll('.drop-above, .drop-below').forEach((x) => x.classList.remove('drop-above', 'drop-below'));
      });
      li.addEventListener('dragover', (e) => {
        if (dragLayer < 0 || dragLayer === p.id) return;
        e.preventDefault();
        const r = li.getBoundingClientRect();
        const above = e.clientY < r.top + r.height / 2;
        li.classList.toggle('drop-above', above);
        li.classList.toggle('drop-below', !above);
      });
      li.addEventListener('dragleave', () => li.classList.remove('drop-above', 'drop-below'));
      li.addEventListener('drop', (e) => {
        e.preventDefault();
        const r = li.getBoundingClientRect();
        const above = e.clientY < r.top + r.height / 2;
        moveLayer(dragLayer, p.id, above);
      });
      pathsEl.append(li);
    }
    syncLayerSelection();
  }

  /** Moves layer `id` just above (in front of) or below `target` in the stacking order. */
  function moveLayer(id: number, target: number, above: boolean) {
    if (id === target) return;
    const p = pathById(id);
    if (!p) return;
    checkpoint();
    paths = paths.filter((q) => q !== p);
    const ti = paths.findIndex((q) => q.id === target);
    paths.splice(above ? ti + 1 : ti, 0, p);
    afterEdit();
  }

  function rename(p: Path, name: HTMLElement) {
    const input = el('input', 'layer-rename');
    input.type = 'text';
    input.value = p.name;
    name.replaceWith(input);
    input.focus();
    input.select();
    let done = false;
    const commit = (save: boolean) => {
      if (done) return;
      done = true;
      const v = input.value.trim();
      if (save && v && v !== p.name) {
        checkpoint();
        p.name = v.slice(0, 80);
      }
      renderLayers();
      updateUi();
    };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') commit(true);
      if (e.key === 'Escape') commit(false);
    });
    input.addEventListener('blur', () => commit(true));
    input.addEventListener('click', (e) => e.stopPropagation());
  }

  function syncLayerSelection() {
    pathsEl.querySelectorAll<HTMLElement>('.layer').forEach((li) => {
      const id = +li.dataset.id!;
      li.classList.toggle('selected', selIds.has(id) || id === editId);
      li.classList.toggle('editing', id === editId);
    });
  }

  // --- SVG import / export ------------------------------------------------------------------------

  $('prep-svg-export').addEventListener('click', () => {
    if (!width || !paths.length) {
      pathsNote.textContent = 'There are no paths to export.';
      return;
    }
    const attr = (s: string) => s.replace(/[<>&"]/g, '');
    const body = paths
      .map((p) => {
        const fill = p.fill ? `rgb(${p.value},${p.value},${p.value})` : 'none';
        const op = p.fill && p.opacity < 100 ? ` fill-opacity="${p.opacity / 100}"` : '';
        const noFill = p.fill ? '' : ` stroke="rgb(${p.value},${p.value},${p.value})"`;
        return `  <path data-name="${attr(p.name)}" data-value="${p.value}" fill="${fill}"${op}${noFill} fill-rule="evenodd"${p.visible ? '' : ' display="none"'} d="${toPathData(p.subpaths)}"/>`;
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
      if (editId >= 0) exitEdit();
      selIds.clear();
      shapes.forEach((s, i) => {
        const p = addPath(s.name?.slice(0, 80) || `SVG ${i + 1}`, s.subpaths, {
          value: s.value ?? newValue(),
          fill: s.fill,
          opacity: Math.round(s.opacity * 100),
        });
        selIds.add(p.id);
      });
      pathsNote.textContent = `Imported ${shapes.length} shape${shapes.length === 1 ? '' : 's'} from ${file.name}.${warnings.length ? ' ' + warnings.join(' ') : ''}`;
      if (!vectorTool()) setTool('move');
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
  renderLayers();
}
