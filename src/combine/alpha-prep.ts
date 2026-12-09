import { encode as encodePng } from 'fast-png';
import {
  corner,
  cubicAt,
  flatten,
  isCorner,
  makeCorner,
  moveAnchor,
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

type Tool = 'pick' | 'path' | 'trace' | 'pan';
type BaseView = 'id' | 'alpha';
type Drag =
  | { kind: 'anchor' | 'in' | 'out'; path: Path; sub: number; idx: number; moved: boolean }
  | { kind: 'pen'; anchor: Anchor; sx: number; sy: number };

const MAX_COLORS = 128;
const MAX_UNDO = 60;

export function initAlphaPrep(onUse: (img: Img, name: string) => void) {
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const prep = $<HTMLDetailsElement>('prep');
  const wrap = $<HTMLDivElement>('prep-wrap');
  const canvas = $<HTMLCanvasElement>('prep-canvas');
  const ctx = canvas.getContext('2d')!;
  const emptyEl = $('prep-empty');
  const helpEl = $('prep-help');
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
  let selectedPath = -1; // path id
  let selAnchor: { sub: number; idx: number } | null = null;
  let drawing: Subpath | null = null;
  let drag: Drag | null = null;
  const undoStack: string[] = [];
  const redoStack: string[] = [];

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
      selectedPath = -1;
      selAnchor = null;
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
      const note = width && (bitmap.width !== width || bitmap.height !== height) ? ' (stretched to ID map size)' : '';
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
      `${palette.length} ID color${palette.length === 1 ? '' : 's'}` +
      (merged ? ` · ${merged.toLocaleString()} edge/blend colors merged into the nearest one` : '');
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
  }

  function restore(state: string) {
    const s = JSON.parse(state) as { paths: Path[]; nextPathId: number };
    paths = s.paths;
    nextPathId = s.nextPathId;
    if (!pathById(selectedPath)) selectedPath = -1;
    selAnchor = null;
    renderPaths();
    recompute();
  }

  function undo() {
    if (drawing) {
      drawing.pop();
      if (!drawing.length) drawing = null;
      updateHelp();
      draw();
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
    scale = Math.min(w / width, h / height) * 0.95;
    offX = (w - width * scale) / 2;
    offY = (h - height * scale) / 2;
    draw();
  }

  const toScreen = (x: number, y: number): Pt => [x * scale + offX, y * scale + offY];
  const toImage = (sx: number, sy: number): Pt => [(sx - offX) / scale, (sy - offY) / scale];

  function draw() {
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    zoomEl.textContent = width ? `${Math.round(scale * 100)}%` : '';
    if (!width) return;
    ctx.setTransform(dpr * scale, 0, 0, dpr * scale, dpr * offX, dpr * offY);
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
      for (const p of paths) {
        const sel = p.id === selectedPath;
        traceSubpaths(p.subpaths);
        ctx.fillStyle = `rgba(${p.value},${p.value},${p.value},0.35)`;
        if (p.visible) ctx.fill('evenodd');
        ctx.lineWidth = sel ? 2.5 : 1.5;
        ctx.strokeStyle = sel ? '#ffd43b' : p.visible ? '#4dabf7' : '#868e96';
        ctx.setLineDash(p.visible ? [] : [5, 4]);
        ctx.stroke();
        ctx.setLineDash([]);
        if (sel) drawAnchors(p);
      }
    }
    if (drawing) drawPen();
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

  /** Anchors of the selected path; handles for the selected anchor and its neighbours. */
  function drawAnchors(p: Path) {
    p.subpaths.forEach((sp, si) => {
      sp.forEach((a, i) => {
        const isSel = selAnchor?.sub === si && selAnchor.idx === i;
        const near =
          selAnchor?.sub === si && (Math.abs(selAnchor.idx - i) <= 1 || Math.abs(selAnchor.idx - i) === sp.length - 1);
        if (near && !isCorner(a)) drawHandles(a);
        const [sx, sy] = toScreen(a.x, a.y);
        ctx.fillStyle = isSel ? '#ffd43b' : '#1c1c21';
        ctx.strokeStyle = '#ffd43b';
        ctx.lineWidth = 1.5;
        if (isCorner(a)) {
          ctx.fillRect(sx - 3.5, sy - 3.5, 7, 7);
          ctx.strokeRect(sx - 3.5, sy - 3.5, 7, 7);
        } else {
          ctx.beginPath();
          ctx.arc(sx, sy, 4, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
      });
    });
  }

  function drawHandles(a: Anchor) {
    const [ax, ay] = toScreen(a.x, a.y);
    for (const [hx, hy] of [toScreen(a.inX, a.inY), toScreen(a.outX, a.outY)]) {
      if (Math.hypot(hx - ax, hy - ay) < 0.5) continue;
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(hx, hy);
      ctx.strokeStyle = 'rgba(255, 212, 59, 0.8)';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(hx, hy, 3.5, 0, Math.PI * 2);
      ctx.fillStyle = '#ffd43b';
      ctx.fill();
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
    if (cursor && !(drag && drag.kind === 'pen')) {
      const a = sp[sp.length - 1];
      const target = sp.length >= 2 && nearFirst(cursor) ? sp[0] : null;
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
    if (sp.length >= 2 && cursor && nearFirst(cursor)) {
      const [sx, sy] = toScreen(sp[0].x, sp[0].y);
      ctx.beginPath();
      ctx.arc(sx, sy, 8, 0, Math.PI * 2);
      ctx.strokeStyle = '#ff6b6b';
      ctx.stroke();
    }
  }

  function nearFirst(p: Pt) {
    if (!drawing?.length) return false;
    const [ax, ay] = toScreen(drawing[0].x, drawing[0].y);
    const [bx, by] = toScreen(...p);
    return Math.hypot(ax - bx, ay - by) < 9;
  }

  // --- Hit testing ------------------------------------------------------------------------------

  type Hit = { kind: 'anchor' | 'in' | 'out'; path: Path; sub: number; idx: number };

  /** Handles and anchors of the selected path. */
  function hitPoint(sx: number, sy: number): Hit | null {
    const p = pathById(selectedPath);
    if (!p || !pathsToggle.checked) return null;
    const r = 7;
    if (selAnchor) {
      const sp = p.subpaths[selAnchor.sub];
      if (sp) {
        for (const d of [0, -1, 1]) {
          const idx = (selAnchor.idx + d + sp.length) % sp.length;
          const a = sp[idx];
          if (isCorner(a)) continue;
          for (const kind of ['out', 'in'] as const) {
            const [hx, hy] = toScreen(kind === 'in' ? a.inX : a.outX, kind === 'in' ? a.inY : a.outY);
            if (Math.hypot(hx - sx, hy - sy) < r) return { kind, path: p, sub: selAnchor.sub, idx };
          }
        }
      }
    }
    for (let si = 0; si < p.subpaths.length; si++) {
      const sp = p.subpaths[si];
      for (let i = 0; i < sp.length; i++) {
        const [ax, ay] = toScreen(sp[i].x, sp[i].y);
        if (Math.hypot(ax - sx, ay - sy) < r) return { kind: 'anchor', path: p, sub: si, idx: i };
      }
    }
    return null;
  }

  /** Nearest segment within a few screen px: selected path first, then the others (topmost first). */
  function hitSegment(sx: number, sy: number): { path: Path; sub: number; seg: number; t: number } | null {
    if (!pathsToggle.checked) return null;
    const order = [...paths].reverse().sort((a, b) => (a.id === selectedPath ? -1 : b.id === selectedPath ? 1 : 0));
    for (const path of order) {
      let best: { path: Path; sub: number; seg: number; t: number } | null = null;
      let bestD = 6;
      path.subpaths.forEach((sp, si) => {
        for (let i = 0; i < sp.length; i++) {
          const a = sp[i];
          const b = sp[(i + 1) % sp.length];
          for (let k = 0; k <= 32; k++) {
            const t = k / 32;
            const [x, y] = toScreen(...cubicAt(a, b, t));
            const d = Math.hypot(x - sx, y - sy);
            if (d < bestD) {
              bestD = d;
              best = { path, sub: si, seg: i, t };
            }
          }
        }
      });
      if (best) return best;
    }
    return null;
  }

  // --- Interaction ---------------------------------------------------------------------------

  let panning: { x: number; y: number; ox: number; oy: number } | null = null;

  const local = (e: PointerEvent | WheelEvent | MouseEvent): Pt => {
    const r = canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };

  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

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

    // --- Path tool ---
    if (drawing) {
      if (drawing.length >= 2 && nearFirst(p)) {
        closePath();
        return;
      }
      const a = corner(...p);
      drawing.push(a);
      drag = { kind: 'pen', anchor: a, sx, sy };
      updateHelp();
      draw();
      return;
    }

    const hit = hitPoint(sx, sy);
    if (hit) {
      checkpoint();
      selAnchor = { sub: hit.sub, idx: hit.idx };
      drag = { ...hit, moved: false };
      draw();
      return;
    }
    const seg = hitSegment(sx, sy);
    if (seg) {
      selectPath(seg.path.id);
      return;
    }
    // Start a new path.
    selectedPath = -1;
    selAnchor = null;
    const a = corner(...p);
    drawing = [a];
    drag = { kind: 'pen', anchor: a, sx, sy };
    renderPaths();
    updateHelp();
    draw();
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
    if (drag) {
      const a = drag.path.subpaths[drag.sub][drag.idx];
      drag.moved = true;
      if (drag.kind === 'anchor') moveAnchor(a, ...cursor);
      else moveHandle(a, drag.kind, cursor[0], cursor[1], e.altKey);
      draw();
      return;
    }
    if (drawing) draw();
  });

  canvas.addEventListener('pointerup', () => {
    if (panning) {
      panning = null;
      canvas.classList.remove('grabbing');
    }
    if (drag && drag.kind !== 'pen') {
      if (!drag.moved) undoStack.pop(); // a click, not an edit
      else recompute();
    }
    drag = null;
  });

  canvas.addEventListener('pointerleave', () => {
    cursor = null;
    if (drawing) draw();
  });

  canvas.addEventListener('dblclick', (e) => {
    if (tool !== 'path') return;
    if (drawing) {
      // The two clicks of a double-click each added a point; drop the duplicate.
      const last = drawing[drawing.length - 1];
      const prev = drawing[drawing.length - 2];
      if (prev && Math.hypot(last.x - prev.x, last.y - prev.y) * scale < 4) drawing.pop();
      if (drawing.length >= 2) closePath();
      return;
    }
    const [sx, sy] = local(e);
    const hit = hitPoint(sx, sy);
    if (hit?.kind === 'anchor') {
      // Toggle corner ↔ smooth.
      checkpoint();
      const sp = hit.path.subpaths[hit.sub];
      const a = sp[hit.idx];
      if (isCorner(a)) smoothAnchor(sp, hit.idx);
      else makeCorner(a);
      selAnchor = { sub: hit.sub, idx: hit.idx };
      recompute();
      return;
    }
    const seg = hitSegment(sx, sy);
    if (seg && seg.path.id === selectedPath) {
      checkpoint();
      const idx = splitSegment(seg.path.subpaths[seg.sub], seg.seg, Math.min(0.98, Math.max(0.02, seg.t)));
      selAnchor = { sub: seg.sub, idx };
      renderPaths();
      recompute();
    }
  });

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
      draw();
    },
    { passive: false },
  );

  window.addEventListener('keydown', (e) => {
    if (!prep.open || !width) return;
    const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement;
    if (e.code === 'Space' && !typing) {
      spaceDown = true;
      canvas.classList.add('grab');
      e.preventDefault();
    }
    if (typing) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'z') {
      if (e.shiftKey) redo();
      else undo();
      e.preventDefault();
      return;
    }
    if (mod && e.key.toLowerCase() === 'y') {
      redo();
      e.preventDefault();
      return;
    }
    if (drawing) {
      if (e.key === 'Enter' && drawing.length >= 2) closePath();
      else if (e.key === 'Escape') {
        drawing = null;
        updateHelp();
        draw();
      } else if (e.key === 'Backspace') {
        drawing.pop();
        if (!drawing.length) drawing = null;
        updateHelp();
        draw();
      } else return;
      e.preventDefault();
      return;
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (selAnchor && selectedPath > 0) removeAnchor();
      else if (selectedPath > 0) removePath(selectedPath);
      else return;
      e.preventDefault();
    } else if (e.key === 'Escape') {
      selAnchor = null;
      selectedPath = -1;
      renderPaths();
      draw();
    } else if (e.key === 'i' || e.key === 'I') setTool('pick');
    else if (e.key === 'p' || e.key === 'P') setTool('path');
    else if (e.key === 't' || e.key === 'T') setTool('trace');
    else if (e.key === 'h' || e.key === 'H') setTool('pan');
    else if (e.key === 'f' || e.key === 'F') fit();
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

  const newValue = () => Math.min(255, Math.max(0, Math.round(+newValueInput.value || 0)));

  function addPath(name: string, subpaths: Subpath[], value = newValue()) {
    const path: Path = { id: nextPathId++, name, subpaths, value, visible: true };
    paths.push(path);
    selectedPath = path.id;
    selAnchor = null;
    return path;
  }

  function closePath() {
    if (!drawing || drawing.length < 2) return;
    checkpoint();
    addPath(`Path ${nextPathId}`, [drawing]);
    drawing = null;
    pathsNote.textContent = '';
    updateHelp();
    renderPaths();
    recompute();
  }

  function removePath(id: number) {
    const i = paths.findIndex((p) => p.id === id);
    if (i < 0) return;
    checkpoint();
    paths.splice(i, 1);
    if (selectedPath === id) {
      selectedPath = -1;
      selAnchor = null;
    }
    renderPaths();
    recompute();
  }

  function removeAnchor() {
    const p = pathById(selectedPath);
    if (!p || !selAnchor) return;
    checkpoint();
    const sp = p.subpaths[selAnchor.sub];
    sp.splice(selAnchor.idx, 1);
    if (sp.length < 2) p.subpaths.splice(selAnchor.sub, 1);
    selAnchor = null;
    if (!p.subpaths.length) {
      undoStack.pop(); // removePath adds its own checkpoint
      removePath(p.id);
      return;
    }
    renderPaths();
    recompute();
  }

  function selectPath(id: number) {
    selectedPath = id;
    selAnchor = null;
    renderPaths();
    draw();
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
    addPath(name, subpaths);
    const anchors = subpaths.reduce((n, sp) => n + sp.length, 0);
    pathsNote.textContent = `Traced ${subpaths.length} outline${subpaths.length === 1 ? '' : 's'} with ${anchors} points.`;
    renderPaths();
    recompute();
  }

  // --- Toolbar ---------------------------------------------------------------------------------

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
  $('prep-undo').addEventListener('click', undo);
  $('prep-redo').addEventListener('click', redo);

  function setTool(t: Tool) {
    tool = t;
    if (t !== 'path' && drawing) drawing = null;
    document.querySelectorAll<HTMLInputElement>('input[name=prep-tool]').forEach((r) => (r.checked = r.value === t));
    canvas.dataset.tool = t;
    updateHelp();
    draw();
  }

  function updateHelp() {
    const nav = 'Scroll to zoom · Space+drag or right-drag to pan · F to fit · Ctrl+Z undo.';
    const text =
      tool === 'pick'
        ? 'Click a region to select its ID color, then set its grey value in the list.'
        : tool === 'trace'
          ? 'Click a region to trace its outline into a new path (same color, connected area). Use “Trace” in the color list to outline every region of a color.'
          : tool === 'path'
            ? drawing
              ? `Click for a corner, click and drag for a curve (${drawing.length} points). Close by clicking the first point, double-clicking or Enter. Backspace removes the last point, Esc cancels.`
              : 'Click to start a path (drag for curves). Click a path to select it; drag points or handles (Alt: break the handles). Double-click a point: corner ↔ smooth. Double-click a line: add a point. Delete removes the selected point.'
            : 'Drag to pan.';
    helpEl.textContent = `${text} ${nav}`;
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
    const num = document.createElement('input');
    num.type = 'number';
    num.min = '0';
    num.max = '255';
    num.value = String(value);
    const grey = document.createElement('span');
    grey.className = 'grey';
    grey.style.background = `rgb(${value},${value},${value})`;
    const set = (v: number, fromRange: boolean) => {
      v = Math.min(255, Math.max(0, Math.round(v || 0)));
      if (fromRange) num.value = String(v);
      else range.value = String(v);
      grey.style.background = `rgb(${v},${v},${v})`;
      onChange(v);
    };
    range.addEventListener('input', () => set(+range.value, true));
    num.addEventListener('change', () => set(+num.value, false));
    for (const el of [range, num]) el.addEventListener('click', (e) => e.stopPropagation());
    box.append(grey, range, num);
    return box;
  }

  let recomputeTimer = 0;
  const scheduleRecompute = () => {
    cancelAnimationFrame(recomputeTimer);
    recomputeTimer = requestAnimationFrame(recompute);
  };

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
      const trace = document.createElement('button');
      trace.type = 'button';
      trace.className = 'link-button trace-btn';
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
        pct,
        valueControl(p.value, (v) => {
          p.value = v;
          scheduleRecompute();
        }),
        trace,
      );
      const select = () => {
        if (selected !== i) selectColor(i);
        if (tool !== 'pick' && tool !== 'trace') setTool('pick');
      };
      row.addEventListener('click', select);
      row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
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
      li.textContent = 'No paths yet. Draw one, trace a region, or import an SVG.';
      pathsEl.append(li);
      return;
    }
    paths.forEach((p) => {
      const li = document.createElement('li');
      li.className = `path-row${p.id === selectedPath ? ' active' : ''}`;
      const vis = document.createElement('input');
      vis.type = 'checkbox';
      vis.checked = p.visible;
      vis.title = 'Apply this path';
      vis.addEventListener('change', () => {
        checkpoint();
        p.visible = vis.checked;
        recompute();
      });
      const name = document.createElement('button');
      name.type = 'button';
      name.className = 'link-button path-name';
      const pts = p.subpaths.reduce((n, sp) => n + sp.length, 0);
      name.textContent = `${p.name} · ${pts} pts${p.subpaths.length > 1 ? ` · ${p.subpaths.length} parts` : ''}`;
      name.title = name.textContent;
      name.addEventListener('click', () => {
        selectPath(p.id);
        if (tool !== 'path') setTool('path');
      });
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'link-button danger';
      del.textContent = 'Delete';
      del.addEventListener('click', () => removePath(p.id));
      li.append(
        vis,
        name,
        valueControl(p.value, (v) => {
          p.value = v;
          scheduleRecompute();
        }),
        del,
      );
      pathsEl.append(li);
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
      shapes.forEach((s, i) => addPath(`SVG ${i + 1}`, s.subpaths, s.value ?? newValue()));
      pathsNote.textContent = `Imported ${shapes.length} shape${shapes.length === 1 ? '' : 's'} from ${file.name}.${warnings.length ? ' ' + warnings.join(' ') : ''}`;
      if (tool !== 'path') setTool('path');
      renderPaths();
      recompute();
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
