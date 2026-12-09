import '../style.css';
import './combine.css';
import { initAlphaPrep } from './alpha-prep';
import { decodeImage, type Img } from './decode';
import {
  pack,
  previewPixels,
  resolveMaskChannel,
  toPng,
  VIEW_LABELS,
  type Channel,
  type MaskSource,
  type Packed,
  type View,
} from './pack';

type SlotId = 'reflection' | 'gi' | 'caustics' | 'mask';

interface Slot {
  id: SlotId;
  title: string;
  role: string;
  required: boolean;
  /** Filename hints for auto-assigning dropped files. */
  match: RegExp;
  channel?: { value: Channel | MaskSource; options: [string, string][] };
  file?: File;
  img?: Img;
  error?: string;
  loading?: boolean;
  el: HTMLElement;
}

const CHANNEL_OPTIONS: [string, string][] = [
  ['lum', 'Luminance'],
  ['r', 'Red'],
  ['g', 'Green'],
  ['b', 'Blue'],
  ['a', 'Alpha'],
];

const slots: Slot[] = [
  {
    id: 'reflection',
    title: 'Reflection',
    role: 'Object → RGB',
    required: true,
    match: /refl/i,
    el: null!,
  },
  {
    id: 'gi',
    title: 'Background GI',
    role: 'Bg → G',
    required: false,
    match: /(^|[^a-z])gi([^a-z]|$)|global|illum/i,
    channel: { value: 'lum', options: CHANNEL_OPTIONS },
    el: null!,
  },
  {
    id: 'caustics',
    title: 'Background caustics',
    role: 'Bg → B',
    required: false,
    match: /caus/i,
    channel: { value: 'lum', options: CHANNEL_OPTIONS },
    el: null!,
  },
  {
    id: 'mask',
    title: 'Alpha mask',
    role: 'Split → A',
    required: true,
    match: /alpha|mask|matte/i,
    channel: { value: 'auto', options: [['auto', 'Auto'], ...CHANNEL_OPTIONS] },
    el: null!,
  },
];

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const slotsEl = $('slots');
const outputEl = $('output');
const errorEl = $<HTMLParagraphElement>('error');
const statsEl = $('stats');
const viewsEl = $('views');
const canvas = $<HTMLCanvasElement>('preview');
const depthSelect = $<HTMLSelectElement>('depth');
const filenameInput = $<HTMLInputElement>('filename');

let threshold = 0;
let packed: Packed | null = null;
let view: View = 'rgb';

// --- Slots ---------------------------------------------------------------------------

for (const slot of slots) {
  const el = document.createElement('div');
  el.className = 'slot';
  slot.el = el;
  slotsEl.append(el);
  renderSlot(slot);
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function ICON(id: string, cls = 'icon') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', cls);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#${id}`);
  svg.append(use);
  return svg;
}

function renderSlot(slot: Slot) {
  const root = slot.el;
  root.replaceChildren();
  root.classList.toggle('filled', !!slot.img);
  root.dataset.slot = slot.id;

  const head = el('div', 'slot-head');
  const title = el('div', 'slot-title');
  title.append(el('strong', '', slot.title));
  head.append(title, el('span', `slot-role role-${slot.id}`, slot.role));
  root.append(head);

  const input = el('input');
  input.type = 'file';
  input.accept = 'image/*';
  input.hidden = true;
  input.addEventListener('change', () => {
    if (input.files?.[0]) void loadInto(slot, input.files[0]);
  });

  const zone = el('label', 'slot-drop');
  zone.tabIndex = 0;
  zone.append(input);
  zone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      input.click();
    }
  });
  zone.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.stopPropagation();
    zone.classList.add('over');
  });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    zone.classList.remove('over');
    const f = e.dataTransfer?.files[0];
    if (f) void loadInto(slot, f);
  });

  if (slot.img) {
    const thumb = el('canvas', 'slot-thumb');
    drawThumb(thumb, slot.img);
    zone.append(thumb, el('span', 'slot-replace', 'Replace'));
  } else {
    const empty = el('span', 'slot-empty');
    empty.append(ICON('i-upload', 'icon big'), el('span', '', slot.loading ? 'Loading…' : 'Drop image or click'));
    if (!slot.required && !slot.loading) empty.append(el('span', 'slot-optional', 'Optional'));
    zone.append(empty);
  }
  root.append(zone);

  if (slot.file) {
    const info = el('div', 'slot-info');
    const text = el('div', 'slot-text');
    text.append(el('div', 'slot-name', slot.file.name));
    if (slot.img) {
      const meta = `${slot.img.width}×${slot.img.height} · ${slot.img.format}${slot.img.hasAlpha ? ' · alpha' : ''}`;
      text.append(el('div', 'slot-meta', meta));
    }
    const remove = el('button', 'icon-btn small');
    remove.type = 'button';
    remove.title = 'Remove';
    remove.setAttribute('aria-label', `Remove ${slot.title}`);
    remove.append(ICON('i-x'));
    remove.addEventListener('click', () => {
      slot.file = slot.img = slot.error = undefined;
      renderSlot(slot);
      update();
    });
    info.append(text, remove);
    root.append(info);
  }
  if (slot.error) root.append(el('p', 'slot-error', slot.error));

  if (slot.channel) {
    const opts = el('div', 'slot-options');
    const label = el('label', 'slot-option');
    label.append(el('span', '', slot.id === 'mask' ? 'Mask from' : 'Channel'));
    const select = el('select');
    for (const [value, text] of slot.channel.options) {
      const opt = el('option', '', text);
      opt.value = value;
      opt.selected = value === slot.channel.value;
      select.append(opt);
    }
    select.addEventListener('change', () => {
      slot.channel!.value = select.value as Channel;
      renderSlot(slot);
      update();
    });
    label.append(select);
    opts.append(label);

    if (slot.id === 'mask') {
      const t = el('label', 'slot-option');
      t.append(el('span', '', 'Object when >'));
      const num = el('input');
      num.type = 'number';
      num.min = '0';
      num.max = '254';
      num.step = '1';
      num.value = String(Math.round(threshold * 255));
      num.addEventListener('change', () => {
        threshold = Math.min(254, Math.max(0, +num.value || 0)) / 255;
        update();
      });
      t.append(num);
      opts.append(t);
      if (slot.img && slot.channel.value === 'auto') {
        const used = resolveMaskChannel(slot.img, 'auto') === 'a' ? 'alpha channel' : 'luminance (no alpha)';
        opts.append(el('p', 'hint', `Auto → ${used}`));
      }
      const make = el('button', 'slot-link', 'Create from an ID map →');
      make.type = 'button';
      make.addEventListener('click', () => {
        const prep = document.getElementById('prep') as HTMLDetailsElement;
        prep.open = true;
        prep.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
      opts.append(make);
    }
    root.append(opts);
  }
}

function drawThumb(c: HTMLCanvasElement, img: Img) {
  const scale = Math.min(1, 320 / Math.max(img.width, img.height));
  const w = Math.max(1, Math.round(img.width * scale));
  const h = Math.max(1, Math.round(img.height * scale));
  c.width = w;
  c.height = h;
  const out = new ImageData(w, h);
  // Nearest-neighbour downsample; alpha is shown as-is over the checkerboard.
  for (let y = 0; y < h; y++) {
    const sy = Math.min(img.height - 1, Math.floor(y / scale));
    for (let x = 0; x < w; x++) {
      const sx = Math.min(img.width - 1, Math.floor(x / scale));
      const s = (sy * img.width + sx) * 4;
      const o = (y * w + x) * 4;
      out.data[o] = img.data[s] * 255;
      out.data[o + 1] = img.data[s + 1] * 255;
      out.data[o + 2] = img.data[s + 2] * 255;
      out.data[o + 3] = img.data[s + 3] * 255;
    }
  }
  c.getContext('2d')!.putImageData(out, 0, 0);
}

async function loadInto(slot: Slot, file: File) {
  slot.file = file;
  slot.img = undefined;
  slot.error = undefined;
  slot.loading = true;
  renderSlot(slot);
  try {
    slot.img = await decodeImage(file);
  } catch (err) {
    slot.error = `Could not read this image: ${err instanceof Error ? err.message : String(err)}`;
  }
  slot.loading = false;
  renderSlot(slot);
  update();
}

// Dropping several files anywhere assigns them by filename, then fills empty slots in order.
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  const files = [...(e.dataTransfer?.files ?? [])].filter((f) => f.type.startsWith('image/') || /\.(png|jpe?g|webp|avif|bmp|tga)$/i.test(f.name));
  const free = new Set(slots);
  const rest: File[] = [];
  for (const f of files) {
    const slot = slots.find((s) => free.has(s) && s.match.test(f.name));
    if (slot) {
      free.delete(slot);
      void loadInto(slot, f);
    } else rest.push(f);
  }
  for (const f of rest) {
    const slot = slots.find((s) => free.has(s) && !s.file) ?? [...free][0];
    if (!slot) break;
    free.delete(slot);
    void loadInto(slot, f);
  }
});

// --- Packing -------------------------------------------------------------------------

const byId = (id: SlotId) => slots.find((s) => s.id === id)!;

function update() {
  errorEl.hidden = true;
  const refl = byId('reflection');
  const gi = byId('gi');
  const caus = byId('caustics');
  const mask = byId('mask');
  if (!refl.img || !mask.img) {
    packed = null;
    outputEl.hidden = true;
    statsEl.textContent = `Add ${[!refl.img && 'a reflection', !mask.img && 'an alpha mask'].filter(Boolean).join(' and ')} to see the result.`;
    return;
  }
  try {
    packed = pack(refl.img, gi.img ?? null, caus.img ?? null, mask.img, {
      giChannel: gi.channel!.value as Channel,
      causticsChannel: caus.channel!.value as Channel,
      maskSource: mask.channel!.value as MaskSource,
      threshold,
      depth: +depthSelect.value as 8 | 16,
    });
  } catch (err) {
    packed = null;
    outputEl.hidden = true;
    statsEl.textContent = 'The inputs could not be packed.';
    errorEl.hidden = false;
    errorEl.textContent = err instanceof Error ? err.message : String(err);
    return;
  }
  outputEl.hidden = false;
  const total = packed.width * packed.height;
  const pct = ((packed.objectPixels / total) * 100).toFixed(1);
  const missing = [!gi.img && 'GI (G is 0)', !caus.img && 'caustics (B is 0)'].filter(Boolean);
  statsEl.textContent =
    `${packed.width}×${packed.height} · ${packed.depth}-bit RGBA · object ${packed.objectPixels.toLocaleString()} px (${pct}%)` +
    (missing.length ? ` · missing ${missing.join(', ')}` : '');
  renderViews();
  drawPreview();
}

function renderViews() {
  viewsEl.replaceChildren();
  for (const v of Object.keys(VIEW_LABELS) as View[]) {
    if (v === 'object') viewsEl.append(el('span', 'views-label', 'Unpacked'));
    const b = el('button', v === view ? 'view active' : 'view', VIEW_LABELS[v]);
    b.dataset.view = v;
    b.type = 'button';
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(v === view));
    b.addEventListener('click', () => {
      view = v;
      renderViews();
      drawPreview();
    });
    viewsEl.append(b);
  }
}

function drawPreview() {
  if (!packed) return;
  canvas.width = packed.width;
  canvas.height = packed.height;
  canvas.classList.toggle('pixelated', Math.max(packed.width, packed.height) < 1024);
  canvas.getContext('2d')!.putImageData(previewPixels(packed, view), 0, 0);
}

depthSelect.addEventListener('change', update);

$('download').addEventListener('click', () => {
  if (!packed) return;
  const url = URL.createObjectURL(toPng(packed));
  const a = document.createElement('a');
  a.href = url;
  a.download = filenameInput.value.trim().replace(/(\.png)?$/i, '.png') || 'packed.png';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
});

// The alpha prep step hands its result straight to the Alpha mask slot.
initAlphaPrep((img, name) => {
  const slot = byId('mask');
  slot.file = new File([], name, { type: 'image/png' });
  slot.img = img;
  slot.error = undefined;
  slot.loading = false;
  renderSlot(slot);
  update();
});
