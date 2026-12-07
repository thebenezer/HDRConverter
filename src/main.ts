import './style.css';
import { convertImage, type ImageOptions } from './image';
import { convertVideo, multiThreaded, preloadFFmpeg, type VideoOptions } from './video';

type Kind = 'image' | 'video';
type Status = 'queued' | 'working' | 'done' | 'error';

interface Job {
  id: number;
  file: File;
  kind: Kind;
  status: Status;
  el: HTMLLIElement;
  result?: { blob: Blob; name: string; url: string };
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const drop = $<HTMLLabelElement>('drop');
const input = $<HTMLInputElement>('file-input');
const queueEl = $<HTMLUListElement>('queue');
const toolbar = $<HTMLDivElement>('toolbar');
const engineNote = $<HTMLParagraphElement>('engine-note');
const qualityInput = $<HTMLInputElement>('img-quality');
const qualityOut = $<HTMLOutputElement>('img-quality-out');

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

function videoOptions(): VideoOptions {
  return {
    tonemap: $<HTMLSelectElement>('vid-tonemap').value as VideoOptions['tonemap'],
    maxRes: +$<HTMLSelectElement>('vid-res').value,
    crf: +$<HTMLSelectElement>('vid-crf').value,
    preset: $<HTMLSelectElement>('vid-preset').value as VideoOptions['preset'],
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

function addFiles(files: Iterable<File>) {
  let addedVideo = false;
  for (const file of files) {
    const kind = detectKind(file);
    const li = document.createElement('li');
    li.className = 'job';
    li.innerHTML = `
      <div class="thumb"></div>
      <div class="meta">
        <div class="name"></div>
        <div class="detail"></div>
        <progress max="1" value="0" hidden></progress>
      </div>
      <div class="actions"></div>`;
    li.querySelector('.name')!.textContent = file.name;
    queueEl.append(li);

    if (!kind) {
      setDetail(li, 'Unsupported file type', 'error');
      continue;
    }
    if (kind === 'video') addedVideo = true;
    const job: Job = { id: nextId++, file, kind, status: 'queued', el: li };
    jobs.push(job);
    setDetail(li, `${kind === 'video' ? 'Video' : 'Photo'} · ${formatBytes(file.size)} · waiting`);
  }
  if (addedVideo) preloadFFmpeg();
  toolbar.hidden = jobs.length === 0;
  void runQueue();
}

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
  const started = performance.now();
  try {
    if (job.kind === 'image') {
      const opts = imageOptions();
      setDetail(job.el, 'Converting…');
      setProgress(job.el, NaN);
      const { blob, width, height } = await convertImage(job.file, opts);
      finish(job, blob, outputName(job.file, 'image', opts.type), `${width}×${height}`, started);
    } else {
      const opts = videoOptions();
      setDetail(job.el, 'Loading video engine (first time downloads ~32 MB)…');
      setProgress(job.el, NaN);
      let hdrLabel = '';
      const blob = await convertVideo(
        job.file,
        opts,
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
      finish(job, blob, outputName(job.file, 'video', ''), hdrLabel.replace(/ · $/, ''), started);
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

function finish(job: Job, blob: Blob, name: string, info: string, started: number) {
  const url = URL.createObjectURL(blob);
  job.result = { blob, name, url };
  job.status = 'done';
  job.el.classList.remove('working');
  job.el.classList.add('done');
  setProgress(job.el, null);
  const secs = ((performance.now() - started) / 1000).toFixed(1);
  setDetail(job.el, `${info} · ${formatBytes(blob.size)} · done in ${secs}s`);

  const thumb = job.el.querySelector('.thumb')!;
  const media = job.kind === 'image' ? document.createElement('img') : document.createElement('video');
  media.src = url;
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

  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.className = 'button';
  a.textContent = 'Download';
  job.el.querySelector('.actions')!.append(a);
}

// --- Events ------------------------------------------------------------------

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
});

if (!multiThreaded) {
  engineNote.hidden = false;
  engineNote.textContent =
    'Video conversion will run single-threaded (this page is not cross-origin isolated), so it will be slower.';
}
