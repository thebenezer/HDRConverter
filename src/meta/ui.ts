import {
  GROUP_ORDER,
  META_MODE_LABELS,
  type Finding,
  type MetaEntry,
  type MetaMode,
  type MetaReport,
} from './types';

// Metadata comes from the user's files and is untrusted: values are only ever set
// with textContent, never innerHTML.

type Child = Node | string | null | undefined | false;

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | boolean | undefined> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue;
    if (k === 'class') el.className = String(v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children) if (c) el.append(c);
  return el;
}

// Static, trusted SVG icons (no user data).
const ICONS = {
  pin: '<path d="M12 21s-7-6.2-7-11.5A7 7 0 0 1 19 9.5C19 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/>',
  person: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 3.6-7 8-7s8 3 8 7"/>',
  people:
    '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6"/><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M18 14.3c2.1.7 3.5 2.8 3.5 5.7"/>',
  mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3.5 6.5 8.5 6.5 8.5-6.5"/>',
  phone:
    '<path d="M5 4h3.5l1.5 4.5-2 1.5a11 11 0 0 0 6 6l1.5-2L20 15.5V19a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z"/>',
  id: '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="11" r="2"/><path d="M6 16c.6-1.5 1.7-2.2 3-2.2s2.4.7 3 2.2M14.5 10h4M14.5 13.5h3"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  camera:
    '<path d="M4 8h3l1.5-2.5h7L17 8h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z"/><circle cx="12" cy="13" r="3.5"/>',
  shield: '<path d="M12 3 4.5 6v5.5c0 4.6 3.2 8.4 7.5 9.5 4.3-1.1 7.5-4.9 7.5-9.5V6z"/><path d="m8.8 12 2.2 2.2 4.2-4.4"/>',
  warn: '<path d="M12 3.5 2.5 20h19z"/><path d="M12 10v4.5M12 17.2v.3"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
} as const;

export function icon(name: keyof typeof ICONS, cls = 'icon'): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', cls);
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = ICONS[name];
  return svg;
}

const FINDING_ICON: Record<Finding['kind'], keyof typeof ICONS> = {
  location: 'pin',
  name: 'person',
  people: 'people',
  email: 'mail',
  phone: 'phone',
  identifier: 'id',
  date: 'clock',
  device: 'camera',
};

/** Which findings survive in each mode. */
export function keptIn(mode: MetaMode, f: Finding): boolean {
  if (mode === 'all') return true;
  if (mode === 'strip') return false;
  return f.kind === 'date' || f.kind === 'device';
}

const truncate = (s: string, n = 42) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

// --- Row chips -------------------------------------------------------------------

export function renderChips(report: MetaReport | undefined, error?: string): HTMLElement {
  const wrap = h('div', { class: 'chips' });
  if (error) {
    wrap.append(h('span', { class: 'chip muted' }, 'Could not read metadata'));
    return wrap;
  }
  if (!report) {
    wrap.append(h('span', { class: 'chip muted' }, 'Reading metadata…'));
    return wrap;
  }
  const high = report.findings.filter((f) => f.severity === 'high');
  if (report.entries.length === 0) {
    wrap.append(h('span', { class: 'chip ok' }, icon('shield'), 'No metadata'));
    return wrap;
  }
  if (high.length === 0) wrap.append(h('span', { class: 'chip ok' }, icon('shield'), 'No personal info found'));
  for (const f of report.findings) {
    const text =
      f.kind === 'location'
        ? 'Location'
        : f.kind === 'date' || f.kind === 'identifier'
          ? f.title
          : `${f.title}: ${truncate(f.values[0] ?? '', 28)}${f.values.length > 1 ? ` +${f.values.length - 1}` : ''}`;
    wrap.append(h('span', { class: `chip ${f.severity}`, title: f.fields.join(', ') }, icon(FINDING_ICON[f.kind]), text));
  }
  return wrap;
}

// --- Detail panel --------------------------------------------------------------

export interface PanelState {
  kind: 'photo' | 'video';
  report?: MetaReport;
  error?: string;
  mode: MetaMode;
  /** Metadata found in the converted file, once there is one. */
  output?: MetaReport;
  busy?: string;
  onModeChange: (mode: MetaMode) => void;
}

let radioGroup = 0;

export function renderPanel(s: PanelState): HTMLElement {
  const panel = h('div', { class: 'panel-inner' });
  if (s.error) {
    panel.append(h('p', { class: 'note' }, `Metadata could not be read: ${s.error}`));
    return panel;
  }
  if (!s.report) {
    panel.append(h('p', { class: 'note' }, 'Reading metadata…'));
    return panel;
  }
  const r = s.report;
  const sensitive = r.findings.filter((f) => f.severity !== 'low');

  // Warning / all-clear callout.
  if (sensitive.length) {
    const list = h('ul', { class: 'findings' });
    for (const f of sensitive) {
      const kept = keptIn(s.mode, f);
      const li = h(
        'li',
        { class: kept ? 'kept' : 'removed' },
        icon(FINDING_ICON[f.kind]),
        h(
          'div',
          {},
          h('strong', {}, f.title),
          ' ',
          h('span', { class: `fate ${kept ? 'kept' : 'removed'}` }, kept ? 'kept' : 'will be removed'),
          h('div', { class: 'finding-values' }, f.values.slice(0, 4).join(' · ') || ''),
          f.kind === 'location' && r.location ? mapLink(r.location.lat, r.location.lon) : null,
          f.fields.length ? h('div', { class: 'finding-fields' }, `Found in: ${f.fields.slice(0, 5).join(', ')}`) : null,
        ),
      );
      list.append(li);
    }
    const anyKept = sensitive.some((f) => keptIn(s.mode, f));
    panel.append(
      h(
        'div',
        { class: `callout ${anyKept ? 'danger' : 'safe'}`, role: 'status' },
        h(
          'div',
          { class: 'callout-head' },
          icon(anyKept ? 'warn' : 'shield', 'icon big'),
          h(
            'div',
            {},
            h('strong', {}, `This ${s.kind} contains sensitive information`),
            h(
              'p',
              {},
              anyKept
                ? 'Anyone you share the converted file with can read this. Choose “Remove all” or “Keep date & camera only” to remove it.'
                : 'The converted file will not include it. The original file on your device is not changed.',
            ),
          ),
        ),
        list,
      ),
    );
  } else {
    panel.append(
      h(
        'div',
        { class: 'callout safe' },
        h(
          'div',
          { class: 'callout-head' },
          icon('shield', 'icon big'),
          h(
            'div',
            {},
            h('strong', {}, r.entries.length ? 'No location, names or contact details found' : 'This file has no metadata'),
            r.entries.length ? h('p', {}, 'Date and device details are listed below.') : null,
          ),
        ),
      ),
    );
  }

  // Mode picker.
  const name = `meta-mode-${++radioGroup}`;
  const picker = h('div', { class: 'segmented', role: 'radiogroup', 'aria-label': 'Metadata in the converted file' });
  for (const mode of ['strip', 'safe', 'all'] as MetaMode[]) {
    const input = h('input', { type: 'radio', name, value: mode, checked: s.mode === mode, disabled: !!s.busy });
    input.addEventListener('change', () => s.onModeChange(mode));
    picker.append(h('label', {}, input, h('span', {}, META_MODE_LABELS[mode])));
  }
  panel.append(h('div', { class: 'mode-row' }, h('span', { class: 'mode-label' }, 'In the converted file:'), picker));

  // What the converted file actually contains (re-read from the output).
  if (s.busy) {
    panel.append(h('p', { class: 'note' }, s.busy));
  } else if (s.output) {
    const out = s.output;
    const groups = [...new Set(out.entries.map((e) => e.group))].filter((g) => g !== 'Image & video' && g !== 'Color profile');
    const leaked = out.findings.filter((f) => f.severity === 'high');
    panel.append(
      h(
        'p',
        { class: `verify ${leaked.length ? 'bad' : 'good'}` },
        icon(leaked.length ? 'warn' : 'shield'),
        h(
          'span',
          {},
          h('span', { class: 'lead' }, 'Checked the converted file: '),
          h(
            'strong',
            {},
            groups.length
              ? `contains ${groups.join(', ').toLowerCase()}${leaked.length ? ` (incl. ${leaked.map((f) => f.title.toLowerCase()).join(', ')})` : ''}`
              : 'no personal or camera metadata',
          ),
        ),
      ),
    );
  }

  // Full table.
  if (r.entries.length) panel.append(renderTable(r.entries));
  return panel;
}

function mapLink(lat: number, lon: number) {
  const a = h(
    'a',
    {
      class: 'map-link',
      href: `https://www.openstreetmap.org/?mlat=${lat.toFixed(6)}&mlon=${lon.toFixed(6)}#map=16/${lat.toFixed(6)}/${lon.toFixed(6)}`,
      target: '_blank',
      rel: 'noopener noreferrer',
      title: 'Opens openstreetmap.org in a new tab',
    },
    `See where this was taken ↗`,
  );
  return h('div', {}, a);
}

function renderTable(entries: MetaEntry[]): HTMLElement {
  const details = h('details', { class: 'all-meta' });
  const filter = h('input', { type: 'search', placeholder: 'Filter fields…', 'aria-label': 'Filter metadata fields' });
  details.append(
    h('summary', {}, icon('chevron', 'icon chevron'), `All metadata (${entries.length} fields)`),
    h('div', { class: 'filter' }, filter),
  );

  const body = h('div', { class: 'groups' });
  for (const group of GROUP_ORDER) {
    const rows = entries.filter((e) => e.group === group);
    if (!rows.length) continue;
    const table = h('table', {});
    for (const e of rows) {
      const tr = h(
        'tr',
        { class: e.severity ? `sev-${e.severity}` : undefined, 'data-search': `${e.label} ${e.value} ${e.key}`.toLowerCase() },
        h('th', { scope: 'row', title: `${e.source} · ${e.key}` }, e.label),
        h(
          'td',
          {},
          h('span', { class: 'value' }, truncate(e.value, 400)),
          e.severity && e.severity !== 'low' ? h('span', { class: `tag ${e.severity}` }, e.reason ?? 'sensitive') : null,
        ),
        h('td', { class: 'src' }, e.source),
      );
      table.append(tr);
    }
    body.append(h('section', { 'data-group': group }, h('h4', {}, group, h('span', { class: 'count' }, String(rows.length))), table));
  }
  details.append(body);

  filter.addEventListener('input', () => {
    const q = filter.value.trim().toLowerCase();
    body.querySelectorAll('section').forEach((sec) => {
      let visible = 0;
      sec.querySelectorAll('tr').forEach((tr) => {
        const show = !q || tr.dataset.search!.includes(q);
        tr.hidden = !show;
        if (show) visible++;
      });
      sec.hidden = visible === 0;
    });
  });
  return details;
}
