// Copies the ffmpeg.wasm core files into public/ffmpeg so they are served
// byte-for-byte (Vite's dev server would otherwise transform them, which breaks
// the threaded core's workers). Runs before `dev` and `build`.
import { cpSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

for (const [pkg, dir, files] of [
  ['@ffmpeg/core', 'st', ['ffmpeg-core.js', 'ffmpeg-core.wasm']],
  ['@ffmpeg/core-mt', 'mt', ['ffmpeg-core.js', 'ffmpeg-core.wasm', 'ffmpeg-core.worker.js']],
]) {
  const pkgDir = join(root, 'node_modules', pkg);
  const { version } = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
  // Versioned path so the files can be cached forever.
  const out = join(root, 'public', 'ffmpeg', `${dir}-${version}`);
  mkdirSync(out, { recursive: true });
  for (const f of files) cpSync(join(pkgDir, 'dist', 'esm', f), join(out, f));
  console.log(`copied ${pkg}@${version} -> public/ffmpeg/${dir}-${version}`);
}
