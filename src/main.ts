import './style.css';
import { convertImage, type ImageOptions } from './image';
import { buildExif, embedExif, keepFor, readImageMeta, type ImageMeta } from './meta/image-meta';
import type { MetaMode, MetaReport } from './meta/types';
import { h, icon, renderChips, renderPanel } from './meta/ui';
import { readVideoMeta, type VideoMeta } from './meta/video-meta';
import { convertVideo, multiThreaded, preloadFFmpeg, remuxMetadata, type VideoOptions } from './video';

type Kind = 'image' | 'video';
type Status = 'queued' | 'working' | 'done' | 'error';

interface Job {
  id: number;
  file: File;
  kind: Kind;
  status: Status;
  el: HTMLLIElement;
  metaMode: MetaMode;
  meta?: ImageMeta | VideoMeta;
  metaError?: string;
  metaReady: Promise<void>;
  /** Converted photo without any metadata; metadata is added per the chosen mode. */
  pixels?: Blob;
  result?: { blob: Blob; name: string; url: string };
  /** Metadata read back from the converted file. */
  outputMeta?: MetaReport;
  busy?: string;
  panelOpen: boolean;
  infoText: string;
  started: number;
  elapsed: string;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const drop = $<HTMLLabelElement>('drop');
const input = $<HTMLInputElement>('file-input');
const queueEl = $<HTMLUListElement>('queue');
const toolbar = $<HTMLDivElement>('toolbar');
const privacyBar = $<HTMLDivElement>('privacy-bar');
const engineNote = $<HTMLParagraphElement>('engine-note');
const qualityInput = $<HTMLInputElement>('img-quality');
const qualityOut = $<HTMLOutputElement>('img-quality-out');
const defaultModeSelect = $<HTMLSelectElement>('meta-mode');

qualityInput.addEventListener('input', () => (qualityOut.value = qualityInput.value));

const jobs: Job[] = [];
let nextId = 1;
let running = false;

function imageOptions(): ImageOptions {
  return {
    type: $<HTMLSelectElement>('img-format').value as ImageOptions['type'],
    quality: +qualityInput.value / 100,
    p3ToSrgb: $<HTMLInputElement>('img-p3').checked,
  };
}

function videoOptions(job: Job): VideoOptions {
  return {
    tonemap: $<HTMLSelectElement>('vid-tonemap').value as VideoOptions['tonemap'],
    maxRes: +$<HTMLSelectElement>('vid-res').value,
    crf: +$<HTMLSelectElement>('vid-crf').value,
    preset: $<HTMLSelectElement>('vid-preset').value as VideoOptions['preset'],
    metaMode: job.metaMode,
    metaKeep: (job.meta as VideoMeta | undefined)?.keep ?? { appleTags: {} },
  };
}

function detectKind(file: File): Kind | null {
  if (file.type.startsWith('video/') || /\.(mov|mp4|m4v|hevc)$/i.test(file.name)) return 'video';
  if (file.type.startsWith('image/') || /\.(heic|heif|jpe?g|png|avif|webp|dng)$/i.test(file.name)) return 'image';
  return null;
}

function formatBytes(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

function outputName(file: File, kind: Kind, type: string) {
  const base = file.name.replace(/\.[^.]+$/, '') || 'converted';
  const ext = kind === 'video' ? 'mp4' : type === 'image/png' ? 'png' : 'jpg';
  return `${base}-SDR.${ext}`;
}

// --- Adding files ----------------------------------------------------------------

function addFiles(files: Iterable<File>) {
  let addedVideo = false;
  for (const file of files) {
    const kind = detectKind(file);
    const li = h(
      'li',
      { class: 'job' },
      h('div', { class: 'thumb' }),
      h(
        'div',
        { class: 'meta' },
        h('div', { class: 'name' }, file.name),
        h('div', { class: 'detail' }),
        h('progress', { max: '1', value: '0', hidden: true }),
        h('div', { class: 'chips' }),
      ),
      h('div', { class: 'actions' }),
      h('div', { class: 'panel', hidden: true }),
    );
    queueEl.append(li);

    if (!kind) {
      setDetail(li, 'Unsupported file type', 'error');
      li.querySelector('.chips')!.remove();
      continue;
    }
    if (kind === 'video') addedVideo = true;

    const job: Job = {
      id: nextId++,
      file,
      kind,
      status: 'queued',
      el: li,
      metaMode: defaultModeSelect.value as MetaMode,
      metaReady: Promise.resolve(),
      panelOpen: false,
      infoText: '',
      started: 0,
      elapsed: '',
    };
    jobs.push(job);

    const toggle = h('button', { type: 'button', class: 'secondary meta-toggle', 'aria-expanded': 'false' });
    toggle.addEventListener('click', () => {
      job.panelOpen = !job.panelOpen;
      renderJob(job);
    });
    li.querySelector('.actions')!.append(toggle);

    setDetail(li, `${kind === 'video' ? 'Video' : 'Photo'} · ${formatBytes(file.size)} · waiting`);
    job.metaReady = (kind === 'image' ? readImageMeta(file) : readVideoMeta(file))
      .then((m) => {
        job.meta = m;
        // Open the panel straight away when something sensitive is found.
        if (m.findings.some((f) => f.severity === 'high')) job.panelOpen = true;
      })
      .catch((err) => {
        console.warn(err);
        job.metaError = err instanceof Error ? err.message : String(err);
      })
      .finally(() => {
        renderJob(job);
        renderPrivacyBar();
      });
    renderJob(job);
  }
  if (addedVideo) preloadFFmpeg();
  toolbar.hidden = jobs.length === 0;
  void runQueue();
}

// --- Rendering ---------------------------------------------------------------------

function setDetail(li: HTMLElement, text: string, cls?: string) {
  const d = li.querySelector('.detail')!;
  d.textContent = text;
  d.className = `detail ${cls ?? ''}`;
}

function setProgress(li: HTMLElement, ratio: number | null) {
  const p = li.querySelector('progress')!;
  p.hidden = ratio === null;
  if (ratio === null) return;
  if (Number.isNaN(ratio)) p.removeAttribute('value');
  else p.value = ratio;
}

function renderJob(job: Job) {
  const li = job.el;
  const chips = renderChips(job.meta, job.metaError);
  chips.title = 'Show metadata';
  chips.addEventListener('click', () => {
    job.panelOpen = true;
    renderJob(job);
  });
  li.querySelector('.chips')!.replaceWith(chips);

  const toggle = li.querySelector<HTMLButtonElement>('.meta-toggle')!;
  const count = job.meta?.entries.length;
  toggle.replaceChildren(
    `Metadata${count != null ? ` (${count})` : ''}`,
    icon('chevron', `icon chevron${job.panelOpen ? ' open' : ''}`),
  );
  toggle.setAttribute('aria-expanded', String(job.panelOpen));

  const panel = li.querySelector<HTMLDivElement>('.panel')!;
  panel.hidden = !job.panelOpen;
  if (job.panelOpen) {
    // Keep the "All metadata" table open/closed across re-renders.
    const wasOpen = panel.querySelector('details')?.open;
    panel.replaceChildren(
      renderPanel({
        kind: job.kind === 'image' ? 'photo' : 'video',
        report: job.meta,
        error: job.metaError,
        mode: job.metaMode,
        output: job.outputMeta,
        busy: job.busy,
        onModeChange: (mode) => void changeMode(job, mode),
      }),
    );
    if (wasOpen) panel.querySelector('details')!.open = true;
  }
  li.classList.toggle('sensitive', !!job.meta?.findings.some((f) => f.severity === 'high'));
}

function renderPrivacyBar() {
  const flagged = jobs.filter((j) => j.meta?.findings.some((f) => f.severity === 'high'));
  const exposed = flagged.filter((j) => j.metaMode === 'all');
  if (!flagged.length) {
    privacyBar.hidden = true;
    return;
  }
  privacyBar.hidden = false;
  const kinds = new Set(flagged.flatMap((j) => j.meta!.findings.filter((f) => f.severity === 'high').map((f) => f.title.toLowerCase())));
  const removeBtn = h('button', { type: 'button' }, 'Remove all metadata from every file');
  removeBtn.addEventListener('click', () => {
    defaultModeSelect.value = 'strip';
    for (const j of jobs) void changeMode(j, 'strip');
  });
  privacyBar.className = `privacy-bar ${exposed.length ? 'danger' : 'safe'}`;
  privacyBar.replaceChildren(
    icon(exposed.length ? 'warn' : 'shield', 'icon big'),
    h(
      'div',
      { class: 'privacy-text' },
      h(
        'strong',
        {},
        `${flagged.length} of ${jobs.length} file${jobs.length === 1 ? '' : 's'} contain${flagged.length === 1 ? 's' : ''} ${[...kinds].join(', ')}`,
      ),
      h(
        'span',
        {},
        exposed.length
          ? `${exposed.length} will keep it in the converted file.`
          : 'It will not be included in the converted files.',
      ),
    ),
  );
  if (exposed.length) privacyBar.append(removeBtn);
}

// --- Queue -----------------------------------------------------------------------------

async function runQueue() {
  if (running) return;
  running = true;
  try {
    let job: Job | undefined;
    while ((job = jobs.find((j) => j.status === 'queued'))) {
      await runJob(job);
    }
  } finally {
    running = false;
  }
}

async function runJob(job: Job) {
  job.status = 'working';
  job.el.classList.add('working');
  job.started = performance.now();
  await job.metaReady;
  try {
    if (job.kind === 'image') {
      const opts = imageOptions();
      setDetail(job.el, 'Converting…');
      setProgress(job.el, NaN);
      const { blob, width, height } = await convertImage(job.file, opts);
      job.pixels = blob;
      job.infoText = `${width}×${height}`;
      const final = await withImageMetadata(job);
      await finish(job, final, outputName(job.file, 'image', opts.type));
    } else {
      setDetail(job.el, 'Loading video engine (first time downloads ~32 MB)…');
      setProgress(job.el, NaN);
      let hdrLabel = '';
      const blob = await convertVideo(
        job.file,
        videoOptions(job),
        ({ ratio, fps }) => {
          setProgress(job.el, ratio);
          const pct = Math.round(ratio * 100);
          setDetail(job.el, `${hdrLabel}Converting… ${pct}%${fps ? ` · ${fps.toFixed(1)} fps` : ''}`);
        },
        (info) => {
          hdrLabel = info.isHdr
            ? `HDR (${info.transfer === 'arib-std-b67' ? 'HLG' : info.transfer === 'smpte2084' ? 'PQ' : info.transfer}) → SDR · `
            : 'Already SDR, re-encoding · ';
          setDetail(job.el, `${hdrLabel}Starting…`);
        },
        () => {
          hdrLabel += 'single-threaded retry · ';
          setDetail(job.el, `${hdrLabel}Starting…`);
        },
      );
      job.infoText = hdrLabel.replace(/ · $/, '');
      await finish(job, blob, outputName(job.file, 'video', ''));
    }
  } catch (err) {
    console.error(err);
    job.status = 'error';
    job.el.classList.remove('working');
    job.el.classList.add('failed');
    setProgress(job.el, null);
    setDetail(job.el, `Failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
  }
}

async function withImageMetadata(job: Job): Promise<Blob> {
  const keep = job.meta && keepFor(job.metaMode, (job.meta as ImageMeta).keep);
  return embedExif(job.pixels!, keep ? buildExif(keep) : null);
}

async function finish(job: Job, blob: Blob, name: string) {
  job.elapsed = ((performance.now() - job.started) / 1000).toFixed(1);
  job.status = 'done';
  job.el.classList.remove('working');
  job.el.classList.add('done');
  setProgress(job.el, null);
  await setResult(job, blob, name);

  const thumb = job.el.querySelector('.thumb')!;
  const media = job.kind === 'image' ? document.createElement('img') : document.createElement('video');
  media.src = job.result!.url;
  if (media instanceof HTMLVideoElement) {
    media.muted = true;
    media.playsInline = true;
    media.preload = 'metadata';
    media.addEventListener('mouseenter', () => void media.play().catch(() => {}));
    media.addEventListener('mouseleave', () => media.pause());
  } else {
    media.alt = name;
  }
  thumb.append(media);

  const a = h('a', { class: 'button download', href: job.result!.url, download: name }, 'Download');
  job.el.querySelector('.actions')!.append(a);
}

/** Stores a (new) output blob, then re-reads its metadata to show what it really contains. */
async function setResult(job: Job, blob: Blob, name: string) {
  const old = job.result?.url;
  const url = URL.createObjectURL(blob);
  job.result = { blob, name, url };
  job.el.querySelectorAll<HTMLAnchorElement | HTMLImageElement | HTMLVideoElement>('a.download, .thumb img, .thumb video').forEach((el) => {
    if (el instanceof HTMLAnchorElement) el.href = url;
    else if (job.kind === 'image') el.src = url; // videos keep playing their old URL fine
  });
  if (old && job.kind === 'image') URL.revokeObjectURL(old);
  setDetail(job.el, `${job.infoText} · ${formatBytes(blob.size)} · done in ${job.elapsed}s`);
  try {
    job.outputMeta = job.kind === 'image' ? await readImageMeta(blob) : await readVideoMeta(blob);
  } catch {
    job.outputMeta = undefined;
  }
  renderJob(job);
  renderPrivacyBar();
}

async function changeMode(job: Job, mode: MetaMode) {
  if (job.metaMode === mode || job.busy) return;
  job.metaMode = mode;
  renderPrivacyBar();
  if (job.status !== 'done' || !job.result) {
    renderJob(job);
    return;
  }
  // Already converted: rewrite the metadata of the output (no re-encode).
  job.busy = 'Updating the converted file…';
  renderJob(job);
  try {
    const blob =
      job.kind === 'image'
        ? await withImageMetadata(job)
        : await remuxMetadata(job.result.blob, job.file, mode, (job.meta as VideoMeta | undefined)?.keep ?? { appleTags: {} });
    job.busy = undefined;
    await setResult(job, blob, job.result.name);
  } catch (err) {
    console.error(err);
    job.busy = `Could not update the metadata: ${err instanceof Error ? err.message : String(err)}`;
    renderJob(job);
    job.busy = undefined;
  }
}

// --- Events ---------------------------------------------------------------------------

input.addEventListener('change', () => {
  if (input.files) addFiles(input.files);
  input.value = '';
});

drop.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    input.click();
  }
});

for (const ev of ['dragenter', 'dragover'] as const) {
  drop.addEventListener(ev, (e) => {
    e.preventDefault();
    drop.classList.add('over');
  });
}
for (const ev of ['dragleave', 'drop'] as const) {
  drop.addEventListener(ev, () => drop.classList.remove('over'));
}
drop.addEventListener('drop', (e) => {
  e.preventDefault();
  if (e.dataTransfer?.files.length) addFiles(e.dataTransfer.files);
});
// Avoid the browser opening a file dropped next to the drop zone.
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => e.preventDefault());

$('download-all').addEventListener('click', async () => {
  for (const job of jobs) {
    if (!job.result) continue;
    const a = document.createElement('a');
    a.href = job.result.url;
    a.download = job.result.name;
    a.click();
    // Browsers drop rapid back-to-back downloads; space them out.
    await new Promise((r) => setTimeout(r, 400));
  }
});

$('clear').addEventListener('click', () => {
  for (const job of [...jobs]) {
    if (job.status === 'working') continue;
    if (job.result) URL.revokeObjectURL(job.result.url);
    job.el.remove();
    jobs.splice(jobs.indexOf(job), 1);
  }
  queueEl.querySelectorAll('li:not(.working)').forEach((li) => {
    if (!jobs.some((j) => j.el === li)) li.remove();
  });
  toolbar.hidden = jobs.length === 0;
  renderPrivacyBar();
});

if (!multiThreaded) {
  engineNote.hidden = false;
  engineNote.textContent =
    'Video conversion will run single-threaded (this page is not cross-origin isolated), so it will be slower.';
}
