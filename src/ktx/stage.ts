// Zoom/pan image viewer with channel isolation, before/after split and difference views.

export type Channel = 'rgba' | 'rgb' | 'r' | 'g' | 'b' | 'a';
export type CompareMode = 'a' | 'b' | 'split' | 'diff';

export interface HoverInfo {
  x: number;
  y: number;
  a?: [number, number, number, number];
  b?: [number, number, number, number];
}

export class Stage {
  private ctx: CanvasRenderingContext2D;
  private a: ImageData | null = null;
  private b: ImageData | null = null;
  private layerA: OffscreenCanvas | null = null;
  private layerB: OffscreenCanvas | null = null;
  private layerDiff: OffscreenCanvas | null = null;
  private scale = 1;
  private offX = 0;
  private offY = 0;
  private fitted = true;
  private split = 0.5;
  private raf = 0;
  private drag: { kind: 'pan' | 'split'; x: number; y: number; ox: number; oy: number } | null = null;
  channel: Channel = 'rgba';
  mode: CompareMode = 'a';
  diffGain = 4;
  onHover: (h: HoverInfo | null) => void = () => {};
  onZoom: (scale: number) => void = () => {};

  constructor(
    private canvas: HTMLCanvasElement,
    private wrap: HTMLElement,
  ) {
    this.ctx = canvas.getContext('2d')!;
    new ResizeObserver(() => {
      this.resize();
      if (this.fitted) this.fit();
      this.draw();
    }).observe(wrap);
    canvas.addEventListener('wheel', (e) => this.wheel(e), { passive: false });
    canvas.addEventListener('pointerdown', (e) => this.down(e));
    canvas.addEventListener('pointermove', (e) => this.move(e));
    canvas.addEventListener('pointerup', (e) => this.up(e));
    canvas.addEventListener('pointercancel', (e) => this.up(e));
    canvas.addEventListener('pointerleave', () => this.onHover(null));
    canvas.addEventListener('dblclick', () => (Math.abs(this.scale - 1) < 1e-3 ? this.fit() : this.zoomTo(1)));
    this.resize();
  }

  get hasImage() {
    return !!this.a;
  }

  get zoom() {
    return this.scale;
  }

  /** Sets the images. `keepView` keeps zoom/pan when the size is unchanged. */
  set(a: ImageData | null, b: ImageData | null = null, keepView = false) {
    const sameSize = !!a && !!this.a && a.width === this.a.width && a.height === this.a.height;
    this.a = a;
    this.b = b && a && b.width === a.width && b.height === a.height ? b : null;
    this.rebuild();
    if (!(keepView && sameSize)) this.fit();
    this.draw();
  }

  setChannel(c: Channel) {
    this.channel = c;
    this.rebuild();
    this.draw();
  }

  setMode(m: CompareMode) {
    this.mode = m;
    this.draw();
  }

  fit() {
    this.fitted = true;
    if (!this.a) return;
    const { w, h } = this.size();
    const s = Math.min((w - 24) / this.a.width, (h - 24) / this.a.height);
    this.scale = Math.max(0.01, Math.min(s, 64));
    this.offX = (w - this.a.width * this.scale) / 2;
    this.offY = (h - this.a.height * this.scale) / 2;
    this.onZoom(this.scale);
    this.draw();
  }

  zoomTo(s: number, cx?: number, cy?: number) {
    if (!this.a) return;
    const { w, h } = this.size();
    cx ??= w / 2;
    cy ??= h / 2;
    const ix = (cx - this.offX) / this.scale;
    const iy = (cy - this.offY) / this.scale;
    this.scale = Math.max(0.01, Math.min(s, 64));
    this.offX = cx - ix * this.scale;
    this.offY = cy - iy * this.scale;
    this.fitted = false;
    this.onZoom(this.scale);
    this.draw();
  }

  private size() {
    const r = this.wrap.getBoundingClientRect();
    return { w: Math.max(1, r.width), h: Math.max(1, r.height) };
  }

  private resize() {
    const { w, h } = this.size();
    const dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
  }

  private rebuild() {
    this.layerA = this.a ? this.layer(this.a) : null;
    this.layerB = this.b ? this.layer(this.b) : null;
    this.layerDiff = this.a && this.b ? this.diffLayer(this.a, this.b) : null;
  }

  private layer(img: ImageData): OffscreenCanvas {
    const c = new OffscreenCanvas(img.width, img.height);
    const ctx = c.getContext('2d')!;
    if (this.channel === 'rgba') {
      ctx.putImageData(img, 0, 0);
      return c;
    }
    const out = new ImageData(img.width, img.height);
    const s = img.data;
    const d = out.data;
    const ch = { rgb: -1, r: 0, g: 1, b: 2, a: 3 }[this.channel];
    for (let i = 0; i < s.length; i += 4) {
      if (ch < 0) {
        d[i] = s[i];
        d[i + 1] = s[i + 1];
        d[i + 2] = s[i + 2];
      } else {
        d[i] = d[i + 1] = d[i + 2] = s[i + ch];
      }
      d[i + 3] = 255;
    }
    ctx.putImageData(out, 0, 0);
    return c;
  }

  private diffLayer(a: ImageData, b: ImageData): OffscreenCanvas {
    const out = new ImageData(a.width, a.height);
    const d = out.data;
    const g = this.diffGain;
    const chans = this.channel === 'rgba' ? [0, 1, 2, 3] : this.channel === 'rgb' ? [0, 1, 2] : [{ r: 0, g: 1, b: 2, a: 3 }[this.channel]];
    for (let i = 0; i < d.length; i += 4) {
      if (chans.length === 1) {
        const v = Math.min(255, Math.abs(a.data[i + chans[0]] - b.data[i + chans[0]]) * g);
        d[i] = d[i + 1] = d[i + 2] = v;
      } else {
        for (let c = 0; c < 3; c++) d[i + c] = Math.min(255, Math.abs(a.data[i + c] - b.data[i + c]) * g);
        if (chans.length === 4) {
          // Fold alpha error into all channels so it stays visible.
          const ea = Math.abs(a.data[i + 3] - b.data[i + 3]) * g;
          for (let c = 0; c < 3; c++) d[i + c] = Math.min(255, Math.max(d[i + c], ea));
        }
      }
      d[i + 3] = 255;
    }
    const c = new OffscreenCanvas(a.width, a.height);
    c.getContext('2d')!.putImageData(out, 0, 0);
    return c;
  }

  setDiffGain(g: number) {
    this.diffGain = g;
    this.rebuild();
    this.draw();
  }

  draw() {
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame(() => this.paint());
  }

  private paint() {
    const ctx = this.ctx;
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    if (!this.a || !this.layerA) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.imageSmoothingEnabled = this.scale < 1;
    ctx.imageSmoothingQuality = 'high';
    const W = this.a.width * this.scale;
    const H = this.a.height * this.scale;
    const draw = (layer: OffscreenCanvas) => ctx.drawImage(layer, this.offX, this.offY, W, H);
    const mode = this.layerB ? this.mode : 'a';
    if (mode === 'a') draw(this.layerA);
    else if (mode === 'b') draw(this.layerB!);
    else if (mode === 'diff') draw(this.layerDiff!);
    else {
      const sx = this.offX + W * this.split;
      ctx.save();
      ctx.beginPath();
      ctx.rect(this.offX, this.offY, sx - this.offX, H);
      ctx.clip();
      draw(this.layerA);
      ctx.restore();
      ctx.save();
      ctx.beginPath();
      ctx.rect(sx, this.offY, this.offX + W - sx, H);
      ctx.clip();
      draw(this.layerB!);
      ctx.restore();
      // Divider with a grab handle.
      const { h } = this.size();
      ctx.fillStyle = '#fff';
      ctx.fillRect(Math.round(sx) - 1, 0, 2, h);
      ctx.beginPath();
      ctx.arc(sx, h / 2, 13, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(20,20,24,0.85)';
      ctx.fill();
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(sx - 4, h / 2 - 4);
      ctx.lineTo(sx - 8, h / 2);
      ctx.lineTo(sx - 4, h / 2 + 4);
      ctx.moveTo(sx + 4, h / 2 - 4);
      ctx.lineTo(sx + 8, h / 2);
      ctx.lineTo(sx + 4, h / 2 + 4);
      ctx.stroke();
      ctx.font = '600 11px system-ui, sans-serif';
      ctx.textBaseline = 'top';
      const label = (t: string, x: number, align: CanvasTextAlign) => {
        ctx.textAlign = align;
        const tw = ctx.measureText(t).width + 12;
        const bx = align === 'left' ? x : x - tw;
        ctx.fillStyle = 'rgba(20,20,24,0.75)';
        ctx.beginPath();
        ctx.roundRect(bx, 10, tw, 20, 6);
        ctx.fill();
        ctx.fillStyle = '#fff';
        ctx.fillText(t, align === 'left' ? x + 6 : x - 6, 14);
      };
      label('Original', sx - 8, 'right');
      label('KTX2', sx + 8, 'left');
    }
    if (this.scale >= 12) this.pixelGrid(ctx, W, H);
  }

  private pixelGrid(ctx: CanvasRenderingContext2D, W: number, H: number) {
    const { w, h } = this.size();
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    const x0 = Math.max(0, Math.floor(-this.offX / this.scale));
    const x1 = Math.min(this.a!.width, Math.ceil((w - this.offX) / this.scale));
    const y0 = Math.max(0, Math.floor(-this.offY / this.scale));
    const y1 = Math.min(this.a!.height, Math.ceil((h - this.offY) / this.scale));
    for (let x = x0; x <= x1; x++) {
      const px = Math.round(this.offX + x * this.scale) + 0.5;
      ctx.moveTo(px, Math.max(0, this.offY));
      ctx.lineTo(px, Math.min(h, this.offY + H));
    }
    for (let y = y0; y <= y1; y++) {
      const py = Math.round(this.offY + y * this.scale) + 0.5;
      ctx.moveTo(Math.max(0, this.offX), py);
      ctx.lineTo(Math.min(w, this.offX + W), py);
    }
    ctx.stroke();
  }

  private local(e: PointerEvent | WheelEvent) {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  private nearSplit(x: number) {
    if (!this.a || !this.layerB || this.mode !== 'split') return false;
    const sx = this.offX + this.a.width * this.scale * this.split;
    return Math.abs(x - sx) < 14;
  }

  private wheel(e: WheelEvent) {
    if (!this.a) return;
    e.preventDefault();
    const p = this.local(e);
    if (e.ctrlKey || e.metaKey || Math.abs(e.deltaY) >= Math.abs(e.deltaX)) {
      const k = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0018));
      this.zoomTo(this.scale * k, p.x, p.y);
    } else {
      this.offX -= e.deltaX;
      this.fitted = false;
      this.draw();
    }
  }

  private down(e: PointerEvent) {
    if (!this.a) return;
    const p = this.local(e);
    this.canvas.setPointerCapture(e.pointerId);
    this.drag = { kind: this.nearSplit(p.x) ? 'split' : 'pan', x: p.x, y: p.y, ox: this.offX, oy: this.offY };
    if (this.drag.kind === 'split') this.setSplit(p.x);
  }

  private setSplit(x: number) {
    if (!this.a) return;
    this.split = Math.min(1, Math.max(0, (x - this.offX) / (this.a.width * this.scale)));
    this.draw();
  }

  private move(e: PointerEvent) {
    const p = this.local(e);
    if (this.drag?.kind === 'pan') {
      this.offX = this.drag.ox + p.x - this.drag.x;
      this.offY = this.drag.oy + p.y - this.drag.y;
      this.fitted = false;
      this.draw();
    } else if (this.drag?.kind === 'split') {
      this.setSplit(p.x);
    }
    this.canvas.style.cursor = this.drag?.kind === 'pan' ? 'grabbing' : this.nearSplit(p.x) ? 'ew-resize' : this.a ? 'grab' : 'default';
    if (!this.a) return;
    const x = Math.floor((p.x - this.offX) / this.scale);
    const y = Math.floor((p.y - this.offY) / this.scale);
    if (x < 0 || y < 0 || x >= this.a.width || y >= this.a.height) return this.onHover(null);
    const px = (img: ImageData | null) => {
      if (!img) return undefined;
      const i = (y * img.width + x) * 4;
      return [img.data[i], img.data[i + 1], img.data[i + 2], img.data[i + 3]] as [number, number, number, number];
    };
    this.onHover({ x, y, a: px(this.a), b: px(this.b) });
  }

  private up(e: PointerEvent) {
    if (this.canvas.hasPointerCapture(e.pointerId)) this.canvas.releasePointerCapture(e.pointerId);
    this.drag = null;
  }
}
