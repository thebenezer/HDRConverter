// Small "i" buttons that open an explanation with optional "learn more" links.
// Opens on hover (with a short delay) or keyboard focus; click pins it open so links can be reached
// on touch devices. Only one tip is visible at a time.

import type { Link } from './settings';

let tip: HTMLDivElement | null = null;
let owner: HTMLElement | null = null;
let pinned = false;
let showTimer = 0;
let hideTimer = 0;
let seq = 0;

function ensureTip(): HTMLDivElement {
  if (tip) return tip;
  tip = document.createElement('div');
  tip.className = 'kx-tip';
  tip.setAttribute('role', 'tooltip');
  tip.hidden = true;
  tip.addEventListener('pointerenter', () => clearTimeout(hideTimer));
  tip.addEventListener('pointerleave', () => !pinned && scheduleHide());
  document.body.append(tip);
  document.addEventListener('pointerdown', (e) => {
    if (!tip || tip.hidden) return;
    const t = e.target as Node;
    if (!tip.contains(t) && !owner?.contains(t)) hide();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && tip && !tip.hidden) {
      const o = owner;
      hide();
      o?.focus();
    }
  });
  window.addEventListener('scroll', () => !pinned && hide(), true);
  return tip;
}

function render(title: string, help: string, links: Link[] = []) {
  const t = ensureTip();
  t.replaceChildren();
  if (title) {
    const h = document.createElement('strong');
    h.textContent = title;
    t.append(h);
  }
  const p = document.createElement('p');
  p.textContent = help;
  t.append(p);
  if (links.length) {
    const ul = document.createElement('ul');
    ul.className = 'kx-tip-links';
    for (const l of links) {
      const li = document.createElement('li');
      const a = document.createElement('a');
      a.href = l.href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = l.label;
      li.append(a);
      ul.append(li);
    }
    t.append(ul);
  }
}

function place(anchor: HTMLElement) {
  const t = ensureTip();
  t.hidden = false;
  t.style.left = '0px';
  t.style.top = '0px';
  const r = anchor.getBoundingClientRect();
  const tr = t.getBoundingClientRect();
  const m = 8;
  let left = r.left + r.width / 2 - tr.width / 2;
  left = Math.max(m, Math.min(left, window.innerWidth - tr.width - m));
  let top = r.bottom + 8;
  let below = true;
  if (top + tr.height > window.innerHeight - m && r.top - tr.height - 8 > m) {
    top = r.top - tr.height - 8;
    below = false;
  }
  t.style.left = `${Math.round(left + window.scrollX)}px`;
  t.style.top = `${Math.round(top + window.scrollY)}px`;
  t.dataset.side = below ? 'below' : 'above';
  t.style.setProperty('--arrow-x', `${Math.round(r.left + r.width / 2 - left)}px`);
}

function show(btn: HTMLElement, title: string, help: string, links?: Link[]) {
  clearTimeout(hideTimer);
  if (owner && owner !== btn) owner.setAttribute('aria-expanded', 'false');
  owner = btn;
  render(title, help, links);
  ensureTip().id = btn.getAttribute('aria-describedby') ?? '';
  btn.setAttribute('aria-expanded', 'true');
  place(btn);
}

function hide() {
  clearTimeout(showTimer);
  clearTimeout(hideTimer);
  pinned = false;
  if (tip) tip.hidden = true;
  owner?.setAttribute('aria-expanded', 'false');
  owner = null;
}

function scheduleHide() {
  clearTimeout(hideTimer);
  hideTimer = window.setTimeout(hide, 180);
}

/** Creates an info button for a setting. */
export function infoButton(title: string, help: string, links?: Link[]): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'kx-info';
  b.setAttribute('aria-label', `About ${title || 'this setting'}`);
  b.setAttribute('aria-expanded', 'false');
  b.setAttribute('aria-describedby', `kx-tip-${++seq}`);
  b.textContent = 'i';
  b.addEventListener('pointerenter', (e) => {
    if (e.pointerType !== 'mouse') return;
    clearTimeout(showTimer);
    showTimer = window.setTimeout(() => show(b, title, help, links), 220);
  });
  b.addEventListener('pointerleave', () => {
    clearTimeout(showTimer);
    if (!pinned && owner === b) scheduleHide();
  });
  b.addEventListener('focus', () => show(b, title, help, links));
  b.addEventListener('blur', (e) => {
    if (pinned) return;
    if (tip && e.relatedTarget instanceof Node && tip.contains(e.relatedTarget)) return;
    if (owner === b) scheduleHide();
  });
  b.addEventListener('click', (e) => {
    e.preventDefault();
    if (owner === b && pinned) return hide();
    show(b, title, help, links);
    pinned = true;
  });
  return b;
}
