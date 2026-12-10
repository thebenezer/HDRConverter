import '../style.css';
import '../combine/combine.css';
import './ktx.css';
import { decodeImage, type Img } from '../combine/decode';
import { KtxWorker, decodeKtx2, hdrToImage, kvString, psnr, worker, type Decoded } from './client';
import {
  COLOR_MODEL_NAMES,
  PRIMARIES_NAMES,
  SUPERCOMPRESSION_NAMES,
  TRANSFER_NAMES,
  isKtx2,
  kvValueText,
  readKtx2,
  setKeyValues,
  textValue,
  vkFormatName,
  type Ktx2,
} from './ktx2';
import { buildRaw, finishRaw, prepareImage, toHdrFloat, toRgba8, zlibCompress } from './prepare';
import {
  DEFAULTS,
  DEFAULT_EFFORT,
  FORMATS,
  L,
  PRESETS,
  SECTIONS,
  blockBpp,
  encoderCalls,
  gpuTargets,
  isHdr,
  matchPreset,
  type Field,
  type FormatId,
  type Link,
  type Settings,
} from './settings';
import { Stage, type Channel, type CompareMode } from './stage';
import { infoButton } from './tips';
import type { BasisInfo } from './worker';
import { zip } from './zip';

// --- Small DOM helpers ------------------------------------------------------------------------

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | boolean | undefined> = {},
  ...children: (Node | string | null | undefined | false)[]
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue;
    if (k === 'class') e.className = String(v);
    else if (k === 'text') e.textContent = String(v);
    else e.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children) if (c) e.append(c);
  return e;
}

function icon(id: string, cls = 'icon'): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', cls);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#${id}`);
  svg.append(use);
  return svg;
}

const fmtBytes = (n: number) =>
  n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 ** 2).toFixed(2)} MB`;
const fmtMs = (ms: number) => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);
const fmtDb = (v: number) => (v === Infinity ? 'lossless' : `${v.toFixed(1)} dB`);

function download(data: Blob, name: string) {
  const url = URL.createObjectURL(data);
  const a = h('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

const isTyping = (t: EventTarget | null) =>
  t instanceof HTMLElement && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName));

// --- Persistent settings ------------------------------------------------------------------------

const STORE = 'ktx2-studio-v1';

interface Stored {
  settings: Settings;
  expert: boolean;
  live: boolean;
  kv: { key: string; value: string }[];
}

function load(): Stored {
  try {
    const s = JSON.parse(localStorage.getItem(STORE) ?? 'null') as Partial<Stored> | null;
    if (s) return { settings: { ...DEFAULTS, ...s.settings }, expert: !!s.expert, live: s.live ?? true, kv: s.kv ?? [] };
  } catch {
    /* ignore */
  }
  return { settings: { ...DEFAULTS }, expert: false, live: true, kv: [] };
}

const state = load();
const save = () => localStorage.setItem(STORE, JSON.stringify(state));

const settingsKey = () => JSON.stringify([state.settings, state.kv.filter((r) => r.key.trim())]);

function userKv(): [string, Uint8Array][] {
  return state.kv.filter((r) => r.key.trim()).map((r) => [r.key.trim(), textValue(r.value)]);
}

// --- Mode switch -----------------------------------------------------------------------------------

function setMode(mode: 'convert' | 'inspect') {
  $('convert').hidden = mode !== 'convert';
  $('inspect').hidden = mode !== 'inspect';
  (document.querySelector(`input[name=mode][value=${mode}]`) as HTMLInputElement).checked = true;
  history.replaceState(null, '', mode === 'inspect' ? '#inspect' : location.pathname + location.search);
  (mode === 'convert' ? cvStage : inStage).draw();
}

document.querySelectorAll<HTMLInputElement>('input[name=mode]').forEach((r) =>
  r.addEventListener('change', () => setMode(r.value as 'convert' | 'inspect')),
);

// --- Channel buttons ------------------------------------------------------------------------------

const CHANNELS: [Channel, string, string][] = [
  ['rgba', 'RGBA', 'Color with transparency over a checkerboard'],
  ['rgb', 'RGB', 'Color, ignoring alpha'],
  ['r', 'R', 'Red channel as greyscale'],
  ['g', 'G', 'Green channel as greyscale'],
  ['b', 'B', 'Blue channel as greyscale'],
  ['a', 'A', 'Alpha channel as greyscale'],
];

function channelButtons(container: HTMLElement, name: string, onChange: (c: Channel) => void) {
  for (const [value, label, title] of CHANNELS) {
    const input = h('input', { type: 'radio', name, value, checked: value === 'rgba' });
    input.addEventListener('change', () => onChange(value));
    container.append(h('label', { title }, input, h('span', { text: label })));
  }
}

// --- Stages ----------------------------------------------------------------------------------------

const cvStage = new Stage($<HTMLCanvasElement>('cv-canvas'), $('cv-wrap'));
const inStage = new Stage($<HTMLCanvasElement>('in-canvas'), $('in-wrap'));
cvStage.mode = 'b';
cvStage.onZoom = (z) => ($('cv-zoom').textContent = `${Math.round(z * 100)}%`);
inStage.onZoom = (z) => ($('in-zoom').textContent = `${Math.round(z * 100)}%`);
const px = (p?: number[]) => (p ? p.join(', ') : '');
cvStage.onHover = (hv) => {
  $('cv-pixel').textContent = hv
    ? `${hv.x}, ${hv.y}  ·  original ${px(hv.a)}${hv.b ? `  ·  KTX2 ${px(hv.b)}` : ''}`
    : '';
};
inStage.onHover = (hv) => ($('in-pixel').textContent = hv ? `${hv.x}, ${hv.y}  ·  RGBA ${px(hv.a)}` : '');
channelButtons($('cv-channel'), 'cv-channel', (c) => cvStage.setChannel(c));
channelButtons($('in-channel'), 'in-channel', (c) => inStage.setChannel(c));
$('cv-fit').addEventListener('click', () => cvStage.fit());
$('in-fit').addEventListener('click', () => inStage.fit());
document.querySelectorAll<HTMLInputElement>('input[name=cv-compare]').forEach((r) =>
  r.addEventListener('change', () => {
    cvStage.setMode(r.value as CompareMode);
    $('cv-gain-wrap').hidden = r.value !== 'diff';
  }),
);
$<HTMLSelectElement>('cv-gain').addEventListener('change', (e) => cvStage.setDiffGain(Number((e.target as HTMLSelectElement).value)));

document.addEventListener('keydown', (e) => {
  if (isTyping(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === 'f' || e.key === 'F') ($('convert').hidden ? inStage : cvStage).fit();
});

// --- Settings panel -------------------------------------------------------------------------------

interface Control {
  field: Field;
  row: HTMLElement;
  sync: () => void;
}

const controls: Control[] = [];
const sectionEls: { id: string; el: HTMLElement; expert: boolean; show?: (s: Settings) => boolean }[] = [];
const panel = $('cv-settings');
let presetSelect: HTMLSelectElement;
let presetHint: HTMLElement;
let formatNote: HTMLElement;

function labelWithInfo(text: string, help: string, links?: Link[], forId?: string) {
  const lab = forId ? h('label', { for: forId, text }) : h('span', { text });
  return h('div', { class: 'kx-label' }, lab, help ? infoButton(text, help, links) : null);
}

function buildControl(f: Field): Control {
  const id = `set-${f.key}`;
  const s = state.settings;
  let row: HTMLElement;
  let sync: () => void;
  if (f.key === 'swizR') {
    // One row with four channel pickers.
    const keys = ['swizR', 'swizG', 'swizB', 'swizA'] as const;
    const selects = keys.map((k, i) => {
      const sel = h('select', { id: `set-${k}`, 'aria-label': `Output ${'RGBA'[i]} from` });
      for (const [v, t] of f.kind === 'select' && Array.isArray(f.options) ? f.options : []) sel.append(h('option', { value: v, text: t }));
      sel.addEventListener('change', () => update(k, sel.value as Settings[typeof k]));
      return sel;
    });
    row = h(
      'div',
      { class: 'kx-row' },
      labelWithInfo(f.label, f.help, f.links),
      h('div', { class: 'swizzle' }, ...selects.flatMap((sel, i) => [h('span', { class: 'swz-ch', text: `${'RGBA'[i]}←` }), sel])),
    );
    sync = () => selects.forEach((sel, i) => (sel.value = String(state.settings[keys[i]])));
  } else if (f.kind === 'select') {
    const sel = h('select', { id });
    const opts = typeof f.options === 'function' ? f.options(s) : f.options;
    if (f.key === 'format') {
      // Group the codecs.
      const groups = new Map<string, HTMLOptGroupElement>();
      for (const [v, t] of opts) {
        const g = FORMATS[v as keyof typeof FORMATS].group;
        if (!groups.has(g)) groups.set(g, h('optgroup', { label: g }));
        groups.get(g)!.append(h('option', { value: v, text: t }));
      }
      sel.append(...groups.values());
    } else {
      for (const [v, t] of opts) sel.append(h('option', { value: v, text: t }));
    }
    sel.addEventListener('change', () => update(f.key, sel.value as never));
    row = h('div', { class: 'kx-row' }, labelWithInfo(f.label, f.help, f.links, id), sel);
    sync = () => (sel.value = String(state.settings[f.key]));
  } else if (f.kind === 'range') {
    const input = h('input', { type: 'range', id, min: String(f.min), max: String(f.max), step: String(f.step ?? 1) });
    const out = h('output', { for: id });
    const desc = h('p', { class: 'kx-desc' });
    input.addEventListener('input', () => {
      out.textContent = input.value;
      state.settings = { ...state.settings, [f.key]: Number(input.value) };
      desc.textContent = f.describe?.(state.settings) ?? '';
    });
    input.addEventListener('change', () => update(f.key, Number(input.value) as never));
    row = h(
      'div',
      { class: 'kx-row' },
      h('div', { class: 'kx-row-head' }, labelWithInfo(f.label, f.help, f.links, id), out),
      input,
      f.describe ? desc : null,
    );
    sync = () => {
      input.value = String(state.settings[f.key]);
      out.textContent = input.value;
      desc.textContent = f.describe?.(state.settings) ?? '';
    };
  } else if (f.kind === 'toggle') {
    const input = h('input', { type: 'checkbox', id, role: 'switch' });
    input.addEventListener('change', () => update(f.key, input.checked as never));
    row = h('div', { class: 'kx-row kx-row-toggle' }, labelWithInfo(f.label, f.help, f.links, id), h('span', { class: 'toggle' }, input));
    sync = () => (input.checked = !!state.settings[f.key]);
  } else {
    const input = h('input', {
      type: 'number',
      id,
      min: String(f.min),
      max: String(f.max),
      step: String(f.step ?? 1),
      placeholder: f.placeholder,
    });
    const nullable = f.placeholder !== undefined;
    input.addEventListener('change', () => {
      const raw = input.value.trim();
      let v: number | null = raw === '' ? null : Number(raw);
      if (v !== null && !Number.isFinite(v)) v = null;
      if (v !== null) v = Math.min(f.max, Math.max(f.min, v));
      if (v === null && !nullable) v = DEFAULTS[f.key] as number;
      update(f.key, v as never);
    });
    row = h('div', { class: 'kx-row kx-row-inline' }, labelWithInfo(f.label, f.help, f.links, id), input);
    sync = () => {
      const v = state.settings[f.key];
      input.value = v === null || v === undefined ? '' : String(v);
    };
  }
  return { field: f, row, sync };
}

function buildSettings() {
  panel.replaceChildren();

  // Preset
  presetSelect = h('select', { id: 'set-preset' });
  for (const p of PRESETS) presetSelect.append(h('option', { value: p.id, text: p.label }));
  presetSelect.append(h('option', { value: 'custom', text: 'Custom', disabled: true }));
  presetSelect.addEventListener('change', () => {
    const p = PRESETS.find((x) => x.id === presetSelect.value);
    if (!p) return;
    state.settings = { ...state.settings, ...p.values };
    changed();
  });
  presetHint = h('p', { class: 'hint kx-preset-hint' });
  panel.append(
    h(
      'section',
      { class: 'insp-section kx-sec' },
      h('div', { class: 'insp-head' }, h('h3', { text: 'Preset' })),
      h(
        'div',
        { class: 'kx-row' },
        labelWithInfo(
          'Starting point',
          'Presets fill in sensible settings for common texture types. Changing any setting afterwards switches to Custom; ' +
            'your settings are remembered in this browser.',
          [L.ktxArtist],
          'set-preset',
        ),
        presetSelect,
      ),
      presetHint,
    ),
  );

  let expertInserted = false;
  for (const sec of SECTIONS) {
    if (sec.expert && !expertInserted) {
      expertInserted = true;
      const input = h('input', { type: 'checkbox', id: 'set-expert', role: 'switch', checked: state.expert });
      input.addEventListener('change', () => {
        state.expert = input.checked;
        save();
        refresh();
      });
      panel.append(
        h(
          'section',
          { class: 'insp-section kx-sec kx-expert-switch' },
          h(
            'div',
            { class: 'kx-row kx-row-toggle' },
            labelWithInfo(
              'Expert options',
              'Low-level encoder parameters for the selected codec. Leave fields empty to let the encoder choose; the ' +
                'Quality and Effort sliders already cover most needs.',
              [L.basis],
              'set-expert',
            ),
            h('span', { class: 'toggle' }, input),
          ),
        ),
      );
    }
    const el = h(
      'section',
      { class: `insp-section kx-sec${sec.expert ? ' kx-sec-expert' : ''}`, 'data-sec': sec.id },
      h('div', { class: 'insp-head' }, h('h3', { text: sec.title })),
    );
    for (const f of sec.fields) {
      if (f.key === 'swizG' || f.key === 'swizB' || f.key === 'swizA') continue;
      const c = buildControl(f);
      controls.push(c);
      el.append(c.row);
      if (f.key === 'format') {
        formatNote = h('div', { class: 'kx-format-note' });
        el.append(formatNote);
      }
    }
    sectionEls.push({ id: sec.id, el, expert: !!sec.expert, show: sec.show });
    panel.append(el);
  }

  panel.append(buildMetadataSection());

  // Footer
  const live = h('input', { type: 'checkbox', id: 'set-live', role: 'switch', checked: state.live });
  live.addEventListener('change', () => {
    state.live = live.checked;
    livePaused = '';
    save();
    renderLiveNote();
    if (state.live) scheduleLive();
  });
  const convertBtn = h('button', { id: 'cv-convert', class: 'kx-convert' }, icon('i-play'), 'Convert');
  convertBtn.addEventListener('click', () => selected && runEncode(selected, true));
  panel.append(
    h(
      'div',
      { class: 'kx-foot' },
      h(
        'div',
        { class: 'kx-row kx-row-toggle' },
        labelWithInfo(
          'Live preview',
          'Re-encodes the selected image automatically whenever a setting changes. Turn off for large images or slow ' +
            'settings, and press Convert instead.',
          undefined,
          'set-live',
        ),
        h('span', { class: 'toggle' }, live),
      ),
      h('p', { class: 'kx-live-note', id: 'cv-live-note', hidden: true }),
      convertBtn,
    ),
  );
}

function buildMetadataSection(): HTMLElement {
  const list = h('div', { class: 'kv-list' });
  const render = () => {
    list.replaceChildren();
    state.kv.forEach((row, i) => {
      const k = h('input', { type: 'text', value: row.key, placeholder: 'key', 'aria-label': 'Key', spellcheck: 'false' });
      const v = h('input', { type: 'text', value: row.value, placeholder: 'value', 'aria-label': 'Value', spellcheck: 'false' });
      const del = h('button', { class: 'icon-btn small', title: 'Remove', 'aria-label': 'Remove key' }, icon('i-x'));
      k.addEventListener('change', () => {
        row.key = k.value;
        changed();
      });
      v.addEventListener('change', () => {
        row.value = v.value;
        changed();
      });
      del.addEventListener('click', () => {
        state.kv.splice(i, 1);
        render();
        changed();
      });
      list.append(h('div', { class: 'kv-row' }, k, v, del));
    });
  };
  render();
  const add = h('button', { class: 'chip-btn' }, icon('i-plus'), 'Add key');
  add.addEventListener('click', () => {
    state.kv.push({ key: '', value: '' });
    render();
    (list.lastElementChild?.querySelector('input') as HTMLInputElement | null)?.focus();
  });
  return h(
    'section',
    { class: 'insp-section kx-sec', 'data-sec': 'meta' },
    h(
      'div',
      { class: 'insp-head' },
      h('h3', { text: 'Metadata' }),
      infoButton(
        'Key/value metadata',
        'Text entries stored in the KTX2 file’s key/value section, e.g. a source name, an asset ID or a license. ' +
          'Keys starting with “KTX” are reserved for keys defined by the spec (such as KTXorientation, which is set for you).',
        [L.ktxSpec],
      ),
    ),
    list,
    add,
  );
}

function refresh() {
  const s = state.settings;
  for (const c of controls) {
    c.sync();
    c.row.hidden = c.field.show ? !c.field.show(s) : false;
  }
  for (const sec of sectionEls) {
    const anyVisible = controls.some((c) => sec.el.contains(c.row) && !c.row.hidden);
    sec.el.hidden = (sec.expert && !state.expert) || (sec.show ? !sec.show(s) : false) || !anyVisible;
  }
  const preset = matchPreset(s);
  presetSelect.value = preset;
  presetHint.textContent = PRESETS.find((p) => p.id === preset)?.hint ?? 'Your own combination of settings.';
  const fi = FORMATS[s.format];
  formatNote.replaceChildren(
    h('span', { text: fi.note }),
    h(
      'span',
      { class: 'kx-links' },
      ...fi.links.flatMap((l, i) => [i ? ' · ' : '', h('a', { href: l.href, target: '_blank', rel: 'noopener noreferrer', text: l.label })]),
    ),
  );
  refreshConvertLabel();
  renderFiles();
  if (selected) showSelected();
}

function update<K extends keyof Settings>(key: K, value: Settings[K]) {
  state.settings = { ...state.settings, [key]: value };
  // Keep combinations valid.
  if (key === 'format') state.settings.effort = DEFAULT_EFFORT[value as FormatId];
  if (key === 'normalMap' && value) state.settings.colorSpace = 'linear';
  if (key === 'colorSpace' && value === 'srgb') state.settings.normalMap = false;
  changed();
}

function changed() {
  save();
  refresh();
  scheduleLive();
}

// --- Converter --------------------------------------------------------------------------------------

interface Result {
  bytes: Uint8Array;
  ms: number;
  key: string;
  source: ImageData;
  decoded: Decoded;
  err: { rgb: number; a: number; maxErr: number } | null;
  hasAlpha: boolean;
  settings: Settings;
}

interface Item {
  id: number;
  file: File;
  name: string;
  thumb: string;
  img?: Img;
  error?: string;
  result?: Result;
  busy?: boolean;
  /** Settings changed while encoding: encode again when done. */
  rerun?: boolean;
}

let items: Item[] = [];
let selected: Item | null = null;
let nextId = 1;

const baseName = (n: string) => n.replace(/\.[^.]+$/, '');

async function addImages(files: File[]) {
  const imgs = files.filter((f) => f.type.startsWith('image/') || /\.(png|jpe?g|webp|avif|gif|bmp)$/i.test(f.name));
  const ktx = files.filter((f) => /\.ktx2$/i.test(f.name));
  if (ktx.length) {
    await openKtxFiles(ktx);
    if (!imgs.length) return;
  }
  setMode('convert');
  for (const file of imgs) {
    const item: Item = { id: nextId++, file, name: file.name, thumb: URL.createObjectURL(file) };
    items.push(item);
    if (!selected) select(item);
    renderFiles();
    decodeImage(file)
      .then((img) => {
        item.img = img;
        if (item === selected) {
          showSelected();
          if (state.live) runEncode(item);
        }
      })
      .catch((err) => (item.error = `Could not read this image: ${err instanceof Error ? err.message : err}`))
      .finally(renderFiles);
  }
}

function select(item: Item | null) {
  if (item !== selected) livePaused = '';
  renderLiveNote();
  selected = item;
  renderFiles();
  showSelected(true);
  if (item?.img && state.live && (!item.result || item.result.key !== settingsKey())) runEncode(item);
}

function removeItem(item: Item) {
  URL.revokeObjectURL(item.thumb);
  const i = items.indexOf(item);
  items = items.filter((x) => x !== item);
  if (selected === item) select(items[Math.min(i, items.length - 1)] ?? null);
  renderFiles();
}

function statusOf(item: Item): { text: string; cls: string } {
  if (item.error) return { text: 'Error', cls: 'err' };
  if (!item.img) return { text: 'Reading…', cls: '' };
  if (item.busy) return { text: 'Encoding…', cls: 'busy' };
  if (item.result) {
    const stale = item.result.key !== settingsKey();
    return { text: `${fmtBytes(item.result.bytes.length)}${stale ? ' · outdated' : ''}`, cls: stale ? 'stale' : 'ok' };
  }
  return { text: 'Not converted', cls: '' };
}

function renderFiles() {
  const ul = $('cv-files');
  ul.replaceChildren(
    ...items.map((item) => {
      const st = statusOf(item);
      const del = h('button', { class: 'icon-btn small kx-file-del', title: 'Remove', 'aria-label': `Remove ${item.name}` }, icon('i-x'));
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        removeItem(item);
      });
      const li = h(
        'li',
        { class: `kx-file${item === selected ? ' selected' : ''}`, tabindex: '0', 'aria-selected': String(item === selected) },
        h('img', { class: 'kx-thumb', src: item.thumb, alt: '' }),
        h(
          'div',
          { class: 'kx-file-text' },
          h('span', { class: 'kx-file-name', text: item.name, title: item.name }),
          h(
            'span',
            { class: 'kx-file-meta' },
            item.img ? `${item.img.width}×${item.img.height} · ` : '',
            h('span', { class: `kx-status ${st.cls}`, text: st.text }),
          ),
        ),
        del,
      );
      li.addEventListener('click', () => select(item));
      li.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          select(item);
        } else if (e.key === 'Delete' || e.key === 'Backspace') removeItem(item);
      });
      return li;
    }),
  );
  $<HTMLButtonElement>('cv-convert-all').disabled = !items.some((i) => i.img);
  $<HTMLButtonElement>('cv-download-all').disabled = !items.some((i) => i.result);
  $('cv-empty').hidden = items.length > 0;
}

function showSelected(newSelection = false) {
  const item = selected;
  const err = $('cv-error');
  err.hidden = !item?.error;
  err.textContent = item?.error ?? '';
  $<HTMLButtonElement>('cv-convert').disabled = !item?.img;
  if (!item?.img) {
    cvStage.set(null);
    $('cv-result').hidden = true;
    return;
  }
  const r = item.result;
  if (r) {
    cvStage.set(r.source, r.decoded.image, !newSelection);
    renderStats(item, r);
  } else {
    // Show the source while nothing has been encoded.
    const prep = prepareImage(item.img, state.settings);
    cvStage.set(new ImageData(new Uint8ClampedArray(toRgba8(prep).buffer as ArrayBuffer), prep.width, prep.height), null, !newSelection);
    $('cv-result').hidden = true;
  }
  setBusy(!!item.busy);
}

function stat(label: string, value: string, sub?: string, help?: [string, Link[]?]) {
  return h(
    'div',
    { class: 'stat' },
    h('dt', {}, label, help ? infoButton(label, help[0], help[1]) : null),
    h('dd', {}, value, sub ? h('small', { text: sub }) : null),
  );
}

function compareToSource(size: number, source: number) {
  const k = size / source;
  const what = `the ${fmtBytes(source)} source file`;
  return k >= 1.05 ? `${k.toFixed(k < 10 ? 1 : 0)}× ${what}` : `${Math.round(k * 100)}% of ${what}`;
}

function renderStats(item: Item, r: Result) {
  const s = r.settings;
  const w = r.source.width;
  const hgt = r.source.height;
  const levels = r.decoded.container.levelCount || 1;
  const mipFactor = levels > 1 ? 4 / 3 : 1;
  const targets = gpuTargets(s, r.hasAlpha);
  const gpu = targets.map((t) => `${fmtBytes(Math.round(((w * hgt * t.bpp) / 8) * mipFactor))} · ${t.label}`);
  const bpp = (r.bytes.length * 8) / (w * hgt);
  const stale = r.key !== settingsKey();
  const dl = $('cv-stats');
  dl.replaceChildren(
    stat('KTX2 file', fmtBytes(r.bytes.length), compareToSource(r.bytes.length, item.file.size), [
      'The download size. Supercompression (BasisLZ, Zstd, XUASTC) shrinks the file; it is undone when the texture loads.',
      [L.ktxSpec],
    ]),
    stat('Bits / pixel', bpp.toFixed(2), `${FORMATS[s.format].short}${levels > 1 ? ` · ${levels} mip levels` : ''}`, [
      'File size in bits divided by the number of pixels in the top level (mipmaps included in the size).',
    ]),
    stat('GPU memory', gpu[0], gpu.slice(1).join(' · ') || undefined, [
      'Estimated video memory once loaded, including mipmaps. Basis formats are transcoded to whatever the device supports, so it depends on the GPU: BC7 on desktop, ASTC or ETC2 on mobile.',
      [L.ktxArtist],
    ]),
    stat(
      'PSNR',
      r.err ? fmtDb(r.err.rgb) : '—',
      r.err ? `${r.hasAlpha ? `alpha ${fmtDb(r.err.a)} · ` : ''}max error ${r.err.maxErr}` : undefined,
      [
        'Peak signal-to-noise ratio between the prepared source and the decoded KTX2 (top level). Higher is better: above ~45 dB is visually lossless, 35–45 dB good, below 30 dB artifacts are easy to see. “Max error” is the largest difference in any channel (0–255).',
        [L.psnr],
      ],
    ),
    stat('Size', `${w}×${hgt}`, item.img && (item.img.width !== w || item.img.height !== hgt) ? `from ${item.img.width}×${item.img.height}` : undefined),
    stat('Encode time', fmtMs(r.ms), stale ? 'settings changed since' : undefined),
  );
  $('cv-result').hidden = false;
  $('cv-result').classList.toggle('stale', stale);
  $<HTMLInputElement>('cv-filename').value = `${baseName(item.name)}.ktx2`;
}

// Busy overlay with an elapsed-time counter.
let busyTimer = 0;
function setBusy(on: boolean, label = 'Encoding') {
  const el = $('cv-busy');
  clearInterval(busyTimer);
  el.hidden = !on;
  if (!on) return;
  const t0 = performance.now();
  const tick = () => ($('cv-busy-text').textContent = `${label}… ${((performance.now() - t0) / 1000).toFixed(1)} s`);
  tick();
  busyTimer = window.setInterval(tick, 100);
}

// Extra workers for "Convert all": the WebAssembly encoder is single-threaded, so images are
// encoded in parallel instead, one per worker.
const pool: KtxWorker[] = [];
const poolSize = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1));
let batchRunning = false;

function stopAll() {
  batchRunning = false;
  worker.cancel();
  for (const w of pool) w.cancel();
}

$('cv-stop').addEventListener('click', stopAll);

async function encodeItem(item: Item, w: KtxWorker = worker): Promise<Result> {
  const s = { ...state.settings };
  const key = settingsKey();
  const prep = prepareImage(item.img!, s);
  const sourceBytes = toRgba8(prep);
  const source = new ImageData(new Uint8ClampedArray(sourceBytes.buffer as ArrayBuffer), prep.width, prep.height);
  let bytes: Uint8Array;
  let ms: number;
  if (s.format === 'raw') {
    const t0 = performance.now();
    const { template, levels } = buildRaw(prep, s);
    const extra = userKv();
    template.kv = [...template.kv.filter(([k]) => !extra.some(([e]) => e === k)), ...extra];
    const compress =
      s.rawCompression === 'zstd'
        ? (d: Uint8Array) => w.call<{ data: Uint8Array }>({ type: 'zstd', data: d, level: s.zstdLevel }, [d.buffer]).then((r) => r.data)
        : zlibCompress;
    bytes = await finishRaw(template, levels, compress);
    ms = performance.now() - t0;
  } else {
    const hdr = isHdr(s.format);
    const pixels = hdr ? toHdrFloat(prep, s.hdrNits, s.hdrSrgbToLinear) : toRgba8(prep);
    const r = await w.call<{ bytes: Uint8Array; ms: number }>(
      { type: 'encode', pixels, width: prep.width, height: prep.height, hdr, calls: encoderCalls(s) },
      [pixels.buffer],
    );
    bytes = r.bytes;
    ms = r.ms;
    const extra: [string, Uint8Array | null][] = userKv();
    if (hdr) {
      extra.push(['LDRUpconversionMultiplier', textValue(String(s.hdrNits))]);
      extra.push(['LDRUpconversionSRGBToLinear', s.hdrSrgbToLinear ? textValue('1') : null]);
    }
    const existing = readKtx2(bytes);
    if (!kvString(existing, 'KTXorientation') || s.yFlip) extra.push(['KTXorientation', textValue(s.yFlip ? 'ru' : 'rd')]);
    bytes = setKeyValues(bytes, extra);
  }
  const decoded = await decodeKtx2(bytes, { level: 0 }, w);
  const same = decoded.image.width === source.width && decoded.image.height === source.height;
  return {
    bytes,
    ms,
    key,
    source,
    decoded,
    err: same ? psnr(source, decoded.image) : null,
    hasAlpha: prep.hasAlpha,
    settings: s,
  };
}

let liveTimer = 0;
/** Set when an encode was slow: live preview then waits for the Update button. */
let livePaused = '';
const SLOW_MS = 6000;

function renderLiveNote() {
  const note = document.getElementById('cv-live-note');
  if (!note) return;
  note.hidden = !livePaused || !state.live;
  note.replaceChildren();
  if (!livePaused) return;
  const resume = h('button', { class: 'slot-link', text: 'Resume' });
  resume.addEventListener('click', () => {
    livePaused = '';
    renderLiveNote();
    scheduleLive();
  });
  note.append(livePaused, ' ', resume);
}

function scheduleLive() {
  clearTimeout(liveTimer);
  if (!state.live || livePaused || !selected?.img) return;
  liveTimer = window.setTimeout(() => selected && runEncode(selected), 350);
}

/** Encodes an item. If settings change while it runs, the selected item is encoded again. */
async function runEncode(item: Item, force = false, w: KtxWorker = worker): Promise<void> {
  if (!item.img) return;
  if (item.busy) {
    item.rerun = true;
    return;
  }
  if (!force && item.result && item.result.key === settingsKey()) return;
  item.busy = true;
  item.rerun = false;
  item.error = undefined;
  renderFiles();
  if (item === selected) setBusy(true, `Encoding ${FORMATS[state.settings.format].short}`);
  const t0 = performance.now();
  try {
    item.result = await encodeItem(item, w);
    const took = performance.now() - t0;
    if (item === selected && state.live && !batchRunning && took > SLOW_MS) {
      livePaused = `Live preview paused: the last conversion took ${fmtMs(took)}. Change settings, then press Update.`;
      renderLiveNote();
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg !== 'Cancelled') item.error = msg;
  } finally {
    item.busy = false;
    if (item === selected) setBusy(false);
    renderFiles();
    if (item === selected) showSelected();
    refreshConvertLabel();
  }
  if (item.rerun && item === selected && state.live) runEncode(item);
}

function refreshConvertLabel() {
  const b = $('cv-convert');
  b.replaceChildren(icon('i-play'), selected?.result && selected.result.key !== settingsKey() ? 'Update' : 'Convert');
}

$('cv-convert-all').addEventListener('click', async () => {
  if (batchRunning) return;
  const queue = items.filter((i) => i.img && !i.busy && (!i.result || i.result.key !== settingsKey()));
  if (!queue.length) return;
  batchRunning = true;
  while (pool.length < poolSize - 1) pool.push(new KtxWorker());
  const lanes = [worker, ...pool].slice(0, Math.min(poolSize, queue.length));
  await Promise.all(
    lanes.map(async (w) => {
      for (let item = queue.shift(); item && batchRunning; item = queue.shift()) await runEncode(item, true, w);
    }),
  );
  batchRunning = false;
});

$('cv-download').addEventListener('click', () => {
  if (!selected?.result) return;
  const name = $<HTMLInputElement>('cv-filename').value.trim() || `${baseName(selected.name)}.ktx2`;
  download(new Blob([selected.result.bytes as BlobPart], { type: 'image/ktx2' }), name.endsWith('.ktx2') ? name : `${name}.ktx2`);
});

$('cv-download-all').addEventListener('click', () => {
  const done = items.filter((i) => i.result);
  const used = new Set<string>();
  const files = done.map((i) => {
    let name = `${baseName(i.name)}.ktx2`;
    for (let n = 2; used.has(name); n++) name = `${baseName(i.name)}-${n}.ktx2`;
    used.add(name);
    return { name, data: i.result!.bytes };
  });
  download(zip(files), 'textures-ktx2.zip');
});

$('cv-inspect').addEventListener('click', () => {
  if (!selected?.result) return;
  const name = $<HTMLInputElement>('cv-filename').value.trim() || `${baseName(selected.name)}.ktx2`;
  openKtxBytes(name, selected.result.bytes.slice());
  setMode('inspect');
});

$<HTMLInputElement>('cv-file').addEventListener('change', (e) => {
  const input = e.target as HTMLInputElement;
  addImages([...(input.files ?? [])]);
  input.value = '';
});

// --- Inspector --------------------------------------------------------------------------------------

interface KtxItem {
  id: number;
  name: string;
  bytes: Uint8Array;
  container?: Ktx2;
  decoded?: Decoded;
  basis?: BasisInfo;
  error?: string;
  previewError?: string;
}

let ktxItems: KtxItem[] = [];
let ktxSelected: KtxItem | null = null;
const view = { level: 0, layer: 0, face: 0, exposure: 0 };

async function openKtxFiles(files: File[]) {
  for (const f of files) openKtxBytes(f.name, new Uint8Array(await f.arrayBuffer()));
  setMode('inspect');
}

function openKtxBytes(name: string, bytes: Uint8Array) {
  const item: KtxItem = { id: nextId++, name, bytes };
  try {
    if (!isKtx2(bytes)) throw new Error('This is not a KTX 2.0 file. (KTX 1 files start differently and are not supported.)');
    item.container = readKtx2(bytes);
  } catch (err) {
    item.error = err instanceof Error ? err.message : String(err);
  }
  ktxItems.push(item);
  selectKtx(item);
}

function selectKtx(item: KtxItem | null) {
  ktxSelected = item;
  view.level = 0;
  view.layer = 0;
  view.face = 0;
  renderKtxFiles();
  renderInfo();
  decodeView(true);
}

function renderKtxFiles() {
  const ul = $('in-files');
  ul.replaceChildren(
    ...ktxItems.map((item) => {
      const c = item.container;
      const del = h('button', { class: 'icon-btn small kx-file-del', title: 'Close', 'aria-label': `Close ${item.name}` }, icon('i-x'));
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        const i = ktxItems.indexOf(item);
        ktxItems = ktxItems.filter((x) => x !== item);
        if (ktxSelected === item) selectKtx(ktxItems[Math.min(i, ktxItems.length - 1)] ?? null);
        else renderKtxFiles();
      });
      const li = h(
        'li',
        { class: `kx-file${item === ktxSelected ? ' selected' : ''}`, tabindex: '0' },
        h('span', { class: 'kx-thumb kx-thumb-icon' }, icon('i-cube')),
        h(
          'div',
          { class: 'kx-file-text' },
          h('span', { class: 'kx-file-name', text: item.name, title: item.name }),
          h(
            'span',
            { class: 'kx-file-meta' },
            item.error ? h('span', { class: 'kx-status err', text: 'Not readable' }) : `${c!.pixelWidth}×${c!.pixelHeight} · ${fmtBytes(item.bytes.length)}`,
          ),
        ),
        del,
      );
      li.addEventListener('click', () => selectKtx(item));
      li.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          selectKtx(item);
        }
      });
      return li;
    }),
  );
  $('in-empty').hidden = ktxItems.length > 0;
}

let decodeSeq = 0;
async function decodeView(fit = false) {
  const item = ktxSelected;
  const err = $('in-error');
  err.hidden = true;
  if (!item || !item.container) {
    inStage.set(null);
    if (item?.error) {
      err.textContent = item.error;
      err.hidden = false;
    }
    return;
  }
  const seq = ++decodeSeq;
  $('in-busy').hidden = false;
  try {
    const d = await decodeKtx2(item.bytes, { ...view });
    if (seq !== decodeSeq) return;
    item.decoded = d;
    item.basis = d.basis ?? item.basis;
    item.previewError = undefined;
    inStage.set(d.image, null, !fit);
  } catch (e) {
    if (seq !== decodeSeq) return;
    item.previewError = e instanceof Error ? e.message : String(e);
    inStage.set(null);
    err.textContent = `Preview not available: ${item.previewError}. This page decodes Basis Universal (ETC1S, UASTC, XUASTC, XUBC7, HDR), ASTC and uncompressed formats; the details on the right are still accurate.`;
    err.hidden = false;
  } finally {
    if (seq === decodeSeq) $('in-busy').hidden = true;
    renderInfo();
  }
}

function fillSelect(sel: HTMLSelectElement, n: number, value: number, label: (i: number) => string) {
  sel.replaceChildren(...Array.from({ length: n }, (_, i) => h('option', { value: String(i), text: label(i) })));
  sel.value = String(Math.min(value, n - 1));
}

const FACE_NAMES = ['+X', '−X', '+Y', '−Y', '+Z', '−Z'];

function setupViewControls() {
  const c = ktxSelected?.container;
  const levels = c ? Math.max(1, c.levelCount) : 1;
  const layers = c ? Math.max(1, c.layerCount) : 1;
  const faces = c ? Math.max(1, c.faceCount) : 1;
  fillSelect($<HTMLSelectElement>('in-level'), levels, view.level, (i) =>
    c ? `${i} · ${Math.max(1, c.pixelWidth >> i)}×${Math.max(1, (c.pixelHeight || 1) >> i)}` : '0',
  );
  $('in-level-wrap').hidden = !c;
  fillSelect($<HTMLSelectElement>('in-layer'), layers, view.layer, String);
  $('in-layer-wrap').hidden = layers < 2;
  fillSelect($<HTMLSelectElement>('in-face'), faces, view.face, (i) => (faces === 6 ? FACE_NAMES[i] : String(i)));
  $('in-face-wrap').hidden = faces < 2;
  $('in-exposure-wrap').hidden = !ktxSelected?.decoded?.hdr;
}

for (const [id, key] of [
  ['in-level', 'level'],
  ['in-layer', 'layer'],
  ['in-face', 'face'],
] as const) {
  $<HTMLSelectElement>(id).addEventListener('change', (e) => {
    view[key] = Number((e.target as HTMLSelectElement).value);
    decodeView();
  });
}

$<HTMLInputElement>('in-exposure').addEventListener('input', (e) => {
  view.exposure = Number((e.target as HTMLInputElement).value);
  $('in-exposure-out').textContent = `${view.exposure > 0 ? '+' : ''}${view.exposure}`;
  const d = ktxSelected?.decoded;
  if (d?.hdr && d.hdrPixels) {
    d.image = hdrToImage(d.hdrPixels, d.image.width, d.image.height, d.nits, view.exposure);
    inStage.set(d.image, null, true);
  }
});

function infoRow(label: string, value: string | Node, help?: string, links?: Link[]) {
  return h(
    'div',
    { class: 'info-row' },
    h('dt', {}, label, help ? infoButton(label, help, links) : null),
    h('dd', {}, value),
  );
}

function friendlyBasis(tf: string) {
  return tf
    .replace(/^UASTC4x4$/, 'UASTC LDR 4x4')
    .replace(/_INTERMEDIATE$/, ' intermediate')
    .replace(/_/g, ' ')
    .replace(/(\d+)x(\d+)/, '$1×$2');
}

function gpuEstimate(c: Ktx2, b?: BasisInfo): { label: string; bytes: number }[] {
  const levelPixels = (bw: number, bh: number) => {
    let total = 0;
    for (let l = 0; l < Math.max(1, c.levelCount); l++) {
      const w = Math.max(1, c.pixelWidth >> l);
      const hh = Math.max(1, (c.pixelHeight || 1) >> l);
      total += Math.ceil(w / bw) * Math.ceil(hh / bh) * bw * bh;
    }
    return total * Math.max(1, c.layerCount) * Math.max(1, c.faceCount) * Math.max(1, c.pixelDepth);
  };
  const est = (label: string, bpp: number, bw = 4, bh = 4) => ({ label, bytes: (levelPixels(bw, bh) * bpp) / 8 });
  if (b) {
    const tf = b.texFormat;
    const m = tf.match(/(\d+)x(\d+)/);
    if (tf === 'ETC1S') return b.hasAlpha ? [est('BC7 / ASTC 4×4 / ETC2', 8)] : [est('BC7 / ASTC 4×4', 8), est('BC1 / ETC1', 4)];
    if (/HDR/.test(tf) && m && m[1] === '6') return [est('ASTC HDR 6×6', blockBpp('6x6'), 6, 6), est('BC6H', 8)];
    if (/HDR/.test(tf)) return [est('ASTC HDR 4×4 / BC6H', 8)];
    if (/ASTC/.test(tf) && m && !/UASTC/.test(tf))
      return [est(`ASTC ${m[1]}×${m[2]}`, blockBpp(`${m[1]}x${m[2]}`), +m[1], +m[2]), est('BC7', 8)];
    return [est('BC7 / ASTC 4×4', 8)];
  }
  const dfd = c.dfd;
  if (dfd && dfd.bytesPlane0) {
    const [bw, bh] = dfd.texelBlockDimension;
    return [est(vkFormatName(c.vkFormat), (dfd.bytesPlane0 * 8) / (bw * bh), bw, bh)];
  }
  return [];
}

function renderInfo() {
  setupViewControls();
  const pane = $('in-info');
  const item = ktxSelected;
  if (!item) {
    pane.replaceChildren(h('section', { class: 'insp-section' }, h('p', { class: 'hint', text: 'Open a .ktx2 file to see its format, levels and metadata.' })));
    return;
  }
  const c = item.container;
  if (!c) {
    pane.replaceChildren(h('section', { class: 'insp-section' }, h('h3', { text: item.name }), h('p', { class: 'hint', text: item.error ?? '' })));
    return;
  }
  const b = item.basis ?? item.decoded?.basis;
  const dfd = c.dfd;
  const orientation = kvString(c, 'KTXorientation');
  const alpha = b
    ? b.hasAlpha
      ? 'Yes'
      : 'No'
    : dfd?.samples.some((s) => (s.channelType & 0x0f) === 15)
      ? 'Yes'
      : 'No';
  const sections: HTMLElement[] = [];
  const sec = (title: string, ...rows: (Node | null)[]) =>
    h('section', { class: 'insp-section' }, h('h3', { text: title }), h('dl', { class: 'info-list' }, ...rows));

  sections.push(
    sec(
      'File',
      infoRow('Name', item.name),
      infoRow('Size', fmtBytes(item.bytes.length)),
      infoRow('Dimensions', `${c.pixelWidth}×${c.pixelHeight || 1}${c.pixelDepth ? `×${c.pixelDepth}` : ''}`),
      infoRow('Mip levels', String(Math.max(1, c.levelCount)) + (c.levelCount === 0 ? ' (generate at load)' : ''), 'Number of mipmap levels stored. 0 in the header means the loader should generate them.', [L.mipmap]),
      c.layerCount > 1 ? infoRow('Array layers', String(c.layerCount)) : null,
      c.faceCount > 1 ? infoRow('Faces', `${c.faceCount}${c.faceCount === 6 ? ' (cubemap)' : ''}`) : null,
    ),
  );

  sections.push(
    sec(
      'Format',
      b ? infoRow('Codec', `Basis Universal · ${friendlyBasis(b.texFormat)}`, 'The Basis Universal codec the data was encoded with. It is transcoded to a GPU format when loaded.', [L.basis]) : null,
      infoRow(
        'VkFormat',
        h('code', { text: vkFormatName(c.vkFormat) }),
        'The Vulkan format of the stored data. UNDEFINED means the data is a Basis Universal format that must be transcoded; anything else can be uploaded directly (after supercompression is undone).',
        [L.ktxSpec],
      ),
      infoRow(
        'Supercompression',
        SUPERCOMPRESSION_NAMES[c.supercompressionScheme] ?? String(c.supercompressionScheme),
        'Lossless compression wrapped around the texture data (BasisLZ for ETC1S, Zstd, Zlib, or Basis 2.x schemes). It only affects download size.',
        [L.ktxSpec, L.zstd],
      ),
      dfd ? infoRow('Color model', COLOR_MODEL_NAMES[dfd.colorModel] ?? String(dfd.colorModel), 'From the Data Format Descriptor: how pixel data is organized.', [L.dfd]) : null,
      dfd ? infoRow('Primaries', PRIMARIES_NAMES[dfd.colorPrimaries] ?? String(dfd.colorPrimaries), 'The color gamut the RGB values refer to.', [L.dfd]) : null,
      dfd
        ? infoRow(
            'Transfer',
            TRANSFER_NAMES[dfd.transferFunction] ?? String(dfd.transferFunction),
            'sRGB means the GPU converts values to linear light when sampling (color textures). Linear means values are used as stored (data textures).',
            [L.srgb],
          )
        : null,
      dfd && dfd.texelBlockDimension[0] > 1
        ? infoRow('Block size', `${dfd.texelBlockDimension[0]}×${dfd.texelBlockDimension[1]}`, 'Pixels per compressed block.', [L.astc])
        : null,
      infoRow('Alpha', alpha),
      infoRow(
        'Orientation',
        orientation ? `${orientation}${orientation[1] === 'u' ? ' (bottom-up; flipped for display)' : ''}` : 'Not specified (rd)',
        'KTXorientation: which way rows and columns run. “rd” = rows go right, columns go down (top-left origin).',
        [L.ktxOrientation],
      ),
    ),
  );

  const gpu = gpuEstimate(c, b);
  if (gpu.length) {
    sections.push(
      sec(
        'GPU memory (estimate)',
        ...gpu.map((g, i) =>
          infoRow(
            g.label,
            fmtBytes(Math.round(g.bytes)),
            i === 0 ? 'Video memory once loaded, all levels included. Basis formats depend on the transcode target chosen for the device.' : undefined,
            i === 0 ? [L.ktxArtist] : undefined,
          ),
        ),
      ),
    );
  }

  const levelTable = h(
    'table',
    { class: 'levels' },
    h('thead', {}, h('tr', {}, h('th', { text: '#' }), h('th', { text: 'Size' }), h('th', { text: 'Stored' }))),
    h(
      'tbody',
      {},
      ...c.levels.map((lv, i) => {
        const tr = h(
          'tr',
          { class: i === view.level ? 'active' : undefined },
          h('td', { text: String(i) }),
          h('td', { text: `${Math.max(1, c.pixelWidth >> i)}×${Math.max(1, (c.pixelHeight || 1) >> i)}` }),
          h('td', { text: lv.data.length ? fmtBytes(lv.data.length) : 'in global data' }),
        );
        tr.addEventListener('click', () => {
          view.level = i;
          decodeView();
        });
        return tr;
      }),
    ),
  );
  sections.push(h('section', { class: 'insp-section' }, h('h3', { text: 'Levels' }), levelTable));

  sections.push(
    h(
      'section',
      { class: 'insp-section' },
      h(
        'div',
        { class: 'insp-head' },
        h('h3', { text: 'Key/value data' }),
        infoButton('Key/value data', 'Metadata stored in the file, such as the writer (KTXwriter) and orientation (KTXorientation).', [L.ktxSpec]),
      ),
      c.kv.length
        ? h(
            'dl',
            { class: 'kv-view' },
            ...c.kv.flatMap(([k, v]) => [h('dt', { text: k }), h('dd', { text: kvValueText(v) })]),
          )
        : h('p', { class: 'hint', text: 'None' }),
    ),
  );

  const png = h('button', { class: 'secondary', disabled: !item.decoded }, icon('i-download'), 'Save view as PNG');
  png.addEventListener('click', async () => {
    const d = item.decoded;
    if (!d) return;
    const cv = new OffscreenCanvas(d.image.width, d.image.height);
    cv.getContext('2d')!.putImageData(d.image, 0, 0);
    download(await cv.convertToBlob({ type: 'image/png' }), `${baseName(item.name)}-mip${view.level}.png`);
  });
  sections.push(h('section', { class: 'insp-section insp-actions' }, png, item.previewError ? h('p', { class: 'hint', text: 'Preview unavailable for this format.' }) : null));

  pane.replaceChildren(...sections);
}

$<HTMLInputElement>('in-file').addEventListener('change', (e) => {
  const input = e.target as HTMLInputElement;
  openKtxFiles([...(input.files ?? [])]);
  input.value = '';
});

// --- Drag and drop ------------------------------------------------------------------------------------

function dropTarget(el: HTMLElement, onFiles: (files: File[]) => void) {
  let depth = 0;
  el.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    depth++;
    el.classList.add('drag-over');
  });
  el.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
  });
  el.addEventListener('dragleave', () => {
    if (--depth <= 0) {
      depth = 0;
      el.classList.remove('drag-over');
    }
  });
  el.addEventListener('drop', (e) => {
    e.preventDefault();
    depth = 0;
    el.classList.remove('drag-over');
    onFiles([...(e.dataTransfer?.files ?? [])]);
  });
}

dropTarget($('convert'), addImages);
dropTarget($('inspect'), (files) => {
  const ktx = files.filter((f) => /\.ktx2$/i.test(f.name));
  const other = files.filter((f) => !/\.ktx2$/i.test(f.name));
  if (ktx.length) openKtxFiles(ktx);
  if (other.length && !ktx.length) addImages(other);
});
// Don't let a missed drop navigate away from the page.
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => e.preventDefault());

// --- Start --------------------------------------------------------------------------------------------

buildSettings();
refresh();
renderKtxFiles();
renderInfo();
setMode(location.hash === '#inspect' ? 'inspect' : 'convert');
// Warm up the encoder in the background so the first conversion starts quickly.
const warm = () => worker.call({ type: 'init' }).catch(() => {});
if ('requestIdleCallback' in window) requestIdleCallback(warm);
else setTimeout(warm, 500);
