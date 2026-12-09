import { decodeImage, type Img } from './decode';
import { encode as encodePng } from 'fast-png';

/**
 * Alpha prep: builds a greyscale mask from an ID map (one grey value per ID
 * color) plus hand-drawn polygon regions, with an optional reference image
 * overlaid for orientation.
 */

interface PaletteEntry {
  rgb: number; // 0xRRGGBB
  count: number; // pixels mapped to this entry (incl. merged edge colors)
  value: number; // assigned grey, 0..255
}

interface Path {
  id: number;
  points: [number, number][]; // image pixel coordinates
  value: number;
  visible: boolean;
}

type Tool = 'pick' | 'path' | 'pan';
type BaseView = 'id' | 'alpha';

const MAX_COLORS = 128;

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
  const idName = $('prep-id-name');
  const refName = $('prep-ref-name');
  const refToggle = $<HTMLInputElement>('prep-ref-on');
  const refOpacity = $<HTMLInputElement>('prep-ref-opacity');
  const pathsToggle = $<HTMLInputElement>('prep-paths-on');
  const newValueInput = $<HTMLInputElement>('prep-new-value');
  const aaToggle = $<HTMLInputElement>('prep-aa');
  const tolInput = $<HTMLInputElement>('prep-tolerance');
  const tolOut = $('prep-tolerance-out');

  // --- State ---------------------------------------------------------------------------

  let width = 0;
  let height = 0;
  let labels: Uint16Array | null = null; // per pixel: palette index
  let palette: PaletteEntry[] = [];
  let selected = -1; // palette index
  let alpha: Uint8ClampedArray | null = null;
  let idFileName = 'mask';
  let idImg: Img | null = null;
  const paths: Path[] = [];
  let nextPathId = 1;
  let selectedPath = -1; // path id
  let drawing: [number, number][] | null = null;

  let tool: Tool = 'pick';
  let baseView: BaseView = 'id';
  let scale = 1;
  let offX = 0;
  let offY = 0;
  let cursor: [number, number] | null = null; // image coords
  let spaceDown = false;

  const idCanvas = document.createElement('canvas');
  const alphaCanvas = document.createElement('canvas');
  const highlightCanvas = document.createElement('canvas');
  let refCanvas: HTMLCanvasElement | null = null;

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
      paths.length = 0;
      drawing = null;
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

  /**
   * Finds the ID colors. Rendered ID maps have blended colors on region edges;
   * small colors are merged into the nearest major color so they follow it.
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
      const r = rgb >> 16,
        g = (rgb >> 8) & 255,
        b = rgb & 255;
      let best = 0,
        bestD = Infinity;
      palette.forEach((p, i) => {
        const dr = r - (p.rgb >> 16),
          dg = g - ((p.rgb >> 8) & 255),
          db = b - (p.rgb & 255);
        const d = dr * dr + dg * dg + db * db;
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
    for (const p of paths) if (p.visible && p.points.length >= 3) fillPolygon(out, p.points, p.value, aaToggle.checked);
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
   * Scanline polygon fill (even-odd). Crisp mode fills pixels whose centers are
   * inside; anti-aliased mode uses 4 sub-rows per pixel and exact horizontal coverage.
   */
  function fillPolygon(out: Float32Array, pts: [number, number][], value: number, aa: boolean) {
    const sub = aa ? 4 : 1;
    let minY = Infinity,
      maxY = -Infinity;
    for (const [, y] of pts) {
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
        for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
          const [xa, ya] = pts[j];
          const [xb, yb] = pts[i];
          if ((ya <= y && y < yb) || (yb <= y && y < ya)) xs.push(xa + ((y - ya) * (xb - xa)) / (yb - ya));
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

  const toScreen = (x: number, y: number): [number, number] => [x * scale + offX, y * scale + offY];
  const toImage = (sx: number, sy: number): [number, number] => [(sx - offX) / scale, (sy - offY) / scale];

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
    if (selected >= 0 && tool === 'pick') ctx.drawImage(highlightCanvas, 0, 0);

    // Paths are drawn in screen space so lines stay 1.5 px wide at any zoom.
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (pathsToggle.checked) {
      for (const p of paths) {
        if (p.points.length < 2) continue;
        const sel = p.id === selectedPath;
        tracePath(p.points, true);
        ctx.fillStyle = `rgba(${p.value},${p.value},${p.value},0.35)`;
        if (p.visible) ctx.fill('evenodd');
        ctx.lineWidth = sel ? 2.5 : 1.5;
        ctx.strokeStyle = sel ? '#ffd43b' : p.visible ? '#4dabf7' : '#868e96';
        ctx.setLineDash(p.visible ? [] : [5, 4]);
        ctx.stroke();
        ctx.setLineDash([]);
        if (sel || tool === 'path') drawVertices(p.points, sel ? '#ffd43b' : '#4dabf7');
      }
    }
    if (drawing) {
      const pts = cursor ? [...drawing, cursor] : drawing;
      tracePath(pts as [number, number][], false);
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#ff6b6b';
      ctx.stroke();
      drawVertices(drawing, '#ff6b6b');
      if (drawing.length >= 3 && cursor && nearFirst(cursor)) {
        const [sx, sy] = toScreen(...drawing[0]);
        ctx.beginPath();
        ctx.arc(sx, sy, 8, 0, Math.PI * 2);
        ctx.strokeStyle = '#ff6b6b';
        ctx.stroke();
      }
    }
  }

  function tracePath(pts: [number, number][], close: boolean) {
    ctx.beginPath();
    pts.forEach(([x, y], i) => {
      const [sx, sy] = toScreen(x, y);
      if (i === 0) ctx.moveTo(sx, sy);
      else ctx.lineTo(sx, sy);
    });
    if (close) ctx.closePath();
  }

  function drawVertices(pts: [number, number][], color: string) {
    ctx.fillStyle = color;
    for (const [x, y] of pts) {
      const [sx, sy] = toScreen(x, y);
      ctx.fillRect(sx - 3, sy - 3, 6, 6);
    }
  }

  function nearFirst(p: [number, number]) {
    if (!drawing?.length) return false;
    const [ax, ay] = toScreen(...drawing[0]);
    const [bx, by] = toScreen(...p);
    return Math.hypot(ax - bx, ay - by) < 9;
  }

  // --- Interaction ---------------------------------------------------------------------------

  let panning: { x: number; y: number; ox: number; oy: number } | null = null;
  let dragVertex: { path: Path; index: number } | null = null;

  const local = (e: PointerEvent | WheelEvent | MouseEvent): [number, number] => {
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
    const p = toImage(sx, sy);

    if (tool === 'pick') {
      const x = Math.floor(p[0]);
      const y = Math.floor(p[1]);
      if (x < 0 || y < 0 || x >= width || y >= height || !labels) return;
      selectColor(labels[y * width + x], true);
      return;
    }

    // Path tool
    if (!drawing) {
      const hit = hitVertex(sx, sy);
      if (hit) {
        dragVertex = hit;
        selectedPath = hit.path.id;
        renderPaths();
        draw();
        return;
      }
      drawing = [];
    }
    if (drawing.length >= 3 && nearFirst(p)) {
      closePath();
      return;
    }
    drawing.push(clampPoint(p));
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
    if (dragVertex) {
      dragVertex.path.points[dragVertex.index] = cursor;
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
    if (dragVertex) {
      dragVertex = null;
      recompute();
    }
  });

  canvas.addEventListener('pointerleave', () => {
    cursor = null;
    if (drawing) draw();
  });

  canvas.addEventListener('dblclick', () => {
    if (!drawing) return;
    // The two clicks of a double-click each added a point; drop the duplicate.
    const last = drawing[drawing.length - 1];
    const prev = drawing[drawing.length - 2];
    if (prev && Math.hypot(last[0] - prev[0], last[1] - prev[1]) * scale < 4) drawing.pop();
    if (drawing.length >= 3) closePath();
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
    if (drawing) {
      if (e.key === 'Enter' && drawing.length >= 3) closePath();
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
    if ((e.key === 'Delete' || e.key === 'Backspace') && selectedPath > 0) {
      removePath(selectedPath);
      e.preventDefault();
    } else if (e.key === 'i' || e.key === 'I') setTool('pick');
    else if (e.key === 'p' || e.key === 'P') setTool('path');
    else if (e.key === 'h' || e.key === 'H') setTool('pan');
    else if (e.key === 'f' || e.key === 'F') fit();
  });
  window.addEventListener('keyup', (e) => {
    if (e.code === 'Space') {
      spaceDown = false;
      canvas.classList.remove('grab');
    }
  });

  function clampPoint([x, y]: [number, number]): [number, number] {
    return [Math.min(width, Math.max(0, x)), Math.min(height, Math.max(0, y))];
  }

  function hitVertex(sx: number, sy: number): { path: Path; index: number } | null {
    if (!pathsToggle.checked) return null;
    // Prefer the selected path, then the topmost.
    const order = [...paths].sort((a, b) => (a.id === selectedPath ? -1 : b.id === selectedPath ? 1 : b.id - a.id));
    for (const path of order) {
      for (let i = 0; i < path.points.length; i++) {
        const [vx, vy] = toScreen(...path.points[i]);
        if (Math.hypot(vx - sx, vy - sy) < 7) return { path, index: i };
      }
    }
    return null;
  }

  function closePath() {
    if (!drawing || drawing.length < 3) return;
    const value = Math.min(255, Math.max(0, Math.round(+newValueInput.value || 0)));
    const path: Path = { id: nextPathId++, points: drawing, value, visible: true };
    paths.push(path);
    selectedPath = path.id;
    drawing = null;
    updateHelp();
    renderPaths();
    recompute();
  }

  function removePath(id: number) {
    const i = paths.findIndex((p) => p.id === id);
    if (i < 0) return;
    paths.splice(i, 1);
    if (selectedPath === id) selectedPath = -1;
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

  function setTool(t: Tool) {
    tool = t;
    if (t !== 'path' && drawing) drawing = null;
    document.querySelectorAll<HTMLInputElement>('input[name=prep-tool]').forEach((r) => (r.checked = r.value === t));
    canvas.dataset.tool = t;
    updateHelp();
    draw();
  }

  function updateHelp() {
    const nav = 'Scroll to zoom · Space+drag or right-drag to pan · F to fit.';
    const text =
      tool === 'pick'
        ? 'Click a region to select its ID color, then set its grey value in the list.'
        : tool === 'path'
          ? drawing
            ? `Click to add points (${drawing.length}). Close by clicking the first point, double-clicking or Enter. Backspace removes the last point, Esc cancels.`
            : 'Click to start a path. Drag a vertex to move it. Paths are filled on top of the ID colors, later paths on top.'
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
      row.append(
        sw,
        label,
        pct,
        valueControl(p.value, (v) => {
          p.value = v;
          scheduleRecompute();
        }),
      );
      const select = () => {
        if (selected !== i) selectColor(i);
        if (tool !== 'pick') setTool('pick');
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
      li.textContent = 'No paths yet. Choose “Draw path” and click on the image.';
      pathsEl.append(li);
      return;
    }
    paths.forEach((p, i) => {
      const li = document.createElement('li');
      li.className = `path-row${p.id === selectedPath ? ' active' : ''}`;
      const vis = document.createElement('input');
      vis.type = 'checkbox';
      vis.checked = p.visible;
      vis.title = 'Apply this path';
      vis.addEventListener('change', () => {
        p.visible = vis.checked;
        recompute();
      });
      const name = document.createElement('button');
      name.type = 'button';
      name.className = 'link-button';
      name.textContent = `Path ${i + 1} · ${p.points.length} pts`;
      name.addEventListener('click', () => {
        selectedPath = p.id;
        renderPaths();
        draw();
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
