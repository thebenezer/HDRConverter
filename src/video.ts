import { FFmpeg } from '@ffmpeg/ffmpeg';
import type { MetaMode } from './meta/types';
import type { VideoKeep } from './meta/video-meta';

// Copied from node_modules into public/ffmpeg by scripts/copy-ffmpeg.mjs.
const CORE_ST = `/ffmpeg/st-${__FFMPEG_CORE_VERSION__}/`;
const CORE_MT = `/ffmpeg/mt-${__FFMPEG_CORE_MT_VERSION__}/`;

export interface VideoOptions {
  tonemap: 'hable' | 'mobius' | 'reinhard' | 'clip';
  maxRes: number; // short side in px, 0 = keep
  crf: number;
  preset: 'ultrafast' | 'veryfast' | 'medium';
  metaMode: MetaMode;
  metaKeep: VideoKeep;
}

export interface VideoInfo {
  durationSec: number;
  transfer: string; // e.g. arib-std-b67 (HLG), smpte2084 (PQ), bt709
  isHdr: boolean;
  audioCodec: string | null;
}

let ffmpegPromise: Promise<FFmpeg> | null = null;
let ffmpegThreaded = false;
let logSink: ((line: string) => void) | null = null;

const canUseThreads =
  typeof SharedArrayBuffer !== 'undefined' &&
  self.crossOriginIsolated &&
  !new URLSearchParams(location.search).has('st'); // ?st forces the single-threaded core

/** Whether video conversion will use the multithreaded ffmpeg core. */
export const multiThreaded = canUseThreads;

// ffmpeg.wasm's threaded core crashes when libx264 (and sometimes the decoder)
// pick their own thread count, so both are pinned. 4 is stable and close to the
// best throughput the wasm build gets.
const THREADS = String(Math.max(1, Math.min(4, navigator.hardwareConcurrency || 4)));

function getFFmpeg(threaded = canUseThreads): Promise<FFmpeg> {
  if (ffmpegPromise && ffmpegThreaded !== threaded) void resetFFmpeg();
  if (!ffmpegPromise) {
    ffmpegThreaded = threaded;
    ffmpegPromise = (async () => {
      const ffmpeg = new FFmpeg();
      ffmpeg.on('log', ({ message }) => logSink?.(message));
      // Absolute URLs: the core is loaded from inside workers, where root-relative paths break.
      const abs = (u: string) => new URL(u, location.href).href;
      const base = threaded ? CORE_MT : CORE_ST;
      await ffmpeg.load({
        coreURL: abs(base + 'ffmpeg-core.js'),
        wasmURL: abs(base + 'ffmpeg-core.wasm'),
        workerURL: threaded ? abs(base + 'ffmpeg-core.worker.js') : undefined,
      });
      return ffmpeg;
    })();
    ffmpegPromise.catch(() => (ffmpegPromise = null));
  }
  return ffmpegPromise;
}

/** Throws away the current ffmpeg instance (e.g. after a crash inside wasm). */
async function resetFFmpeg() {
  const p = ffmpegPromise;
  ffmpegPromise = null;
  if (p) (await p.catch(() => null))?.terminate();
}

// ffmpeg runs one command at a time and logs go to a single sink, so conversions
// and metadata rewrites take turns.
let lock: Promise<unknown> = Promise.resolve();
function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = lock.then(fn, fn);
  lock = run.catch(() => {});
  return run;
}

/** Start downloading the ~32 MB ffmpeg core early so the first video starts sooner. */
export function preloadFFmpeg() {
  getFFmpeg().catch(() => {});
}

const INPUT_DIR = '/input';
let mountCounter = 0;

/**
 * Runs fn with the file mounted read-only via WORKERFS, so a multi-GB video is
 * not copied into wasm memory.
 */
async function withMountedFile<T>(ffmpeg: FFmpeg, file: File, fn: (path: string) => Promise<T>): Promise<T> {
  const dir = `${INPUT_DIR}${++mountCounter}`;
  await ffmpeg.createDir(dir);
  // WORKERFS needs a plain name; keep the extension so ffmpeg can sniff the container.
  const ext = (file.name.match(/\.[a-z0-9]+$/i)?.[0] ?? '.mov').toLowerCase();
  const named = new File([file], `in${ext}`, { type: file.type });
  await ffmpeg.mount('WORKERFS' as never, { files: [named] }, dir);
  try {
    return await fn(`${dir}/${named.name}`);
  } finally {
    await ffmpeg.unmount(dir).catch(() => {});
    await ffmpeg.deleteDir(dir).catch(() => {});
  }
}

async function runCapturingLogs(ffmpeg: FFmpeg, args: string[], onLine?: (l: string) => void) {
  const lines: string[] = [];
  logSink = (l) => {
    lines.push(l);
    onLine?.(l);
  };
  try {
    const code = await ffmpeg.exec(args);
    return { code, lines };
  } finally {
    logSink = null;
  }
}

function parseInfo(lines: string[]): VideoInfo {
  const text = lines.join('\n');
  const dur = text.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const durationSec = dur ? +dur[1] * 3600 + +dur[2] * 60 + +dur[3] : 0;
  const videoLine = lines.find((l) => /Stream #\d+:\d+.*: Video:/.test(l)) ?? '';
  const audioLine = lines.find((l) => /Stream #\d+:\d+.*: Audio:/.test(l));
  // e.g. "yuv420p10le(tv, bt2020nc/bt2020/arib-std-b67)"
  const colorTriple = videoLine.match(/\(\s*(?:tv|pc)?,?\s*([\w-]+)\/([\w-]+)\/([\w-]+)/);
  const transfer = colorTriple?.[3] ?? (videoLine.match(/arib-std-b67|smpte2084/)?.[0] ?? 'unknown');
  const isHdr = /arib-std-b67|smpte2084/.test(transfer) || /bt2020/.test(videoLine);
  const audioCodec = audioLine?.match(/Audio:\s*(\w+)/)?.[1] ?? null;
  return { durationSec, transfer, isHdr, audioCodec };
}

function buildFilter(info: VideoInfo, opts: VideoOptions): string {
  const filters: string[] = [];
  if (opts.maxRes > 0) {
    // Downscale first (still in 10-bit YUV) so tone mapping works on fewer pixels.
    // Limits the short side, keeps aspect ratio and even dimensions.
    const r = opts.maxRes;
    filters.push(`scale=w='if(gte(iw,ih),-2,min(${r},iw))':h='if(gte(iw,ih),min(${r},ih),-2)':flags=bicubic`);
  }
  if (info.isHdr) {
    // HLG/PQ BT.2020 -> linear light -> BT.709 primaries -> tone map -> BT.709 gamma.
    // npl=100 maps HDR reference white to SDR white; the tone mapper rolls off highlights.
    const tm = opts.tonemap === 'clip' ? 'clip' : `${opts.tonemap}:desat=0`;
    filters.push(
      'zscale=t=linear:npl=100',
      'format=gbrpf32le',
      'zscale=p=bt709',
      `tonemap=tonemap=${tm}`,
      'zscale=t=bt709:m=bt709:r=tv',
    );
  }
  filters.push('format=yuv420p');
  return filters.join(',');
}

/**
 * ffmpeg arguments that decide which metadata reaches the output.
 * `input` is the index of the ffmpeg input that holds the original metadata.
 */
function metadataArgs(mode: MetaMode, keep: VideoKeep, input = 0): string[] {
  if (mode === 'all') {
    // use_metadata_tags keeps Apple's com.apple.quicktime.* keys (location, device…).
    return [
      '-map_metadata', String(input),
      // Don't let the source's QuickTime brand tags turn the MP4 into a "qt" file.
      '-metadata', 'major_brand=', '-metadata', 'minor_version=', '-metadata', 'compatible_brands=',
      '-movflags', '+faststart+use_metadata_tags',
    ];
  }
  // Drop global and per-stream tags; bitexact also omits the "Lavf…" encoder tag.
  const args = ['-map_metadata', '-1', '-map_metadata:s:v', '-1', '-map_metadata:s:a', '-1', '-fflags', '+bitexact'];
  if (mode === 'strip') return [...args, '-movflags', '+faststart'];
  if (keep.creationTime) args.push('-metadata', `creation_time=${keep.creationTime}`);
  for (const [k, v] of Object.entries(keep.appleTags)) args.push('-metadata', `${k}=${v}`);
  return [...args, '-movflags', '+faststart+use_metadata_tags'];
}

/**
 * Rewrites only the metadata of an already converted video (stream copy, fast),
 * taking the metadata from the original file.
 */
export function remuxMetadata(converted: Blob, original: File, mode: MetaMode, keep: VideoKeep): Promise<Blob> {
  return exclusive(() => remuxMetadataNow(converted, original, mode, keep));
}

async function remuxMetadataNow(converted: Blob, original: File, mode: MetaMode, keep: VideoKeep): Promise<Blob> {
  const ffmpeg = await getFFmpeg();
  const src = `/remux-src-${Date.now()}.mp4`;
  const out = `/remux-out-${Date.now()}.mp4`;
  await ffmpeg.writeFile(src, new Uint8Array(await converted.arrayBuffer()));
  try {
    return await withMountedFile(ffmpeg, original, async (path) => {
      const { code, lines } = await runCapturingLogs(ffmpeg, [
        '-hide_banner', '-nostdin',
        '-i', src,
        '-i', path,
        '-map', '0',
        '-c', 'copy',
        ...metadataArgs(mode, keep, 1),
        '-y', out,
      ]);
      if (code !== 0) throw new Error(lines.slice(-2).join(' ') || `ffmpeg exited with code ${code}`);
      const data = (await ffmpeg.readFile(out)) as Uint8Array;
      return new Blob([data as BlobPart], { type: 'video/mp4' });
    });
  } finally {
    await ffmpeg.deleteFile(src).catch(() => {});
    await ffmpeg.deleteFile(out).catch(() => {});
  }
}

/** ffmpeg ran but rejected the input (as opposed to crashing). */
class FFmpegExitError extends Error {}

export interface VideoProgress {
  ratio: number; // 0..1
  fps?: number;
}

export function convertVideo(
  file: File,
  opts: VideoOptions,
  onProgress: (p: VideoProgress) => void,
  onInfo?: (info: VideoInfo) => void,
  onFallback?: () => void,
): Promise<Blob> {
  return exclusive(() => convertVideoNow(file, opts, onProgress, onInfo, onFallback));
}

async function convertVideoNow(
  file: File,
  opts: VideoOptions,
  onProgress: (p: VideoProgress) => void,
  onInfo?: (info: VideoInfo) => void,
  onFallback?: () => void,
): Promise<Blob> {
  try {
    return await convertVideoOnce(file, opts, canUseThreads, onProgress, onInfo);
  } catch (err) {
    // A crash inside wasm leaves ffmpeg unusable; start over with a fresh instance,
    // and if the threaded core was in use, fall back to the single-threaded one.
    await resetFFmpeg();
    if (!canUseThreads || err instanceof FFmpegExitError) throw err;
    console.warn('Threaded ffmpeg failed, retrying single-threaded:', err);
    onFallback?.();
    onProgress({ ratio: 0 });
    return convertVideoOnce(file, opts, false, onProgress, onInfo);
  }
}

async function convertVideoOnce(
  file: File,
  opts: VideoOptions,
  threaded: boolean,
  onProgress: (p: VideoProgress) => void,
  onInfo?: (info: VideoInfo) => void,
): Promise<Blob> {
  const ffmpeg = await getFFmpeg(threaded);
  const threadArgs = threaded ? ['-threads', THREADS] : [];
  return withMountedFile(ffmpeg, file, async (path) => {
    const probe = await runCapturingLogs(ffmpeg, ['-hide_banner', '-i', path]);
    const info = parseInfo(probe.lines);
    onInfo?.(info);

    const out = `/out-${Date.now()}.mp4`;
    const audioArgs = !info.audioCodec
      ? []
      : info.audioCodec === 'aac'
        ? ['-map', '0:a:0', '-c:a', 'copy']
        : ['-map', '0:a:0', '-c:a', 'aac', '-b:a', '192k'];

    const args = [
      '-hide_banner',
      '-nostdin',
      ...threadArgs,
      '-i', path,
      '-map', '0:v:0',
      ...audioArgs,
      '-vf', buildFilter(info, opts),
      '-c:v', 'libx264',
      ...threadArgs,
      '-preset', opts.preset,
      '-crf', String(opts.crf),
      '-profile:v', 'high',
      '-color_primaries', 'bt709',
      '-color_trc', 'bt709',
      '-colorspace', 'bt709',
      '-color_range', 'tv',
      ...metadataArgs(opts.metaMode, opts.metaKeep),
      '-y', out,
    ];

    const { code, lines } = await runCapturingLogs(ffmpeg, args, (line) => {
      const t = line.match(/time=\s*(-?\d+):(\d+):(\d+(?:\.\d+)?)/);
      if (!t || !info.durationSec) return;
      const sec = +t[1] * 3600 + +t[2] * 60 + +t[3];
      const fps = line.match(/fps=\s*([\d.]+)/);
      onProgress({ ratio: Math.min(1, Math.max(0, sec / info.durationSec)), fps: fps ? +fps[1] : undefined });
    });

    if (code !== 0) {
      await ffmpeg.deleteFile(out).catch(() => {});
      console.debug('ffmpeg log:\n' + lines.join('\n'));
      // -1 means ffmpeg aborted inside wasm (typically out of memory on 4K with the
      // threaded core), which the single-threaded fallback can often handle.
      if (code === -1) throw new Error('ffmpeg aborted (probably ran out of memory)');
      const err = lines.filter((l) => /error|invalid|failed|cannot|out of memory/i.test(l)).slice(-3).join(' · ');
      throw new FFmpegExitError(err || `ffmpeg exited with code ${code}`);
    }

    const data = (await ffmpeg.readFile(out)) as Uint8Array;
    await ffmpeg.deleteFile(out).catch(() => {});
    onProgress({ ratio: 1 });
    return new Blob([data as BlobPart], { type: 'video/mp4' });
  });
}
