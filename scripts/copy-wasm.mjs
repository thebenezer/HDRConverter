// Copies WebAssembly engines from node_modules into public/ so they are served byte-for-byte
// (Vite's dev server would otherwise transform them, which breaks ffmpeg's threaded workers and
// the Basis Universal module's relative .wasm lookup). Runs before `dev` and `build`.
import { cpSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const versionOf = (pkg) => JSON.parse(readFileSync(join(root, 'node_modules', pkg, 'package.json'), 'utf8')).version;

// [package, folder in public/, output subfolder prefix, source folder, files]
const copies = [
  ['@ffmpeg/core', 'ffmpeg', 'st-', 'dist/esm', ['ffmpeg-core.js', 'ffmpeg-core.wasm']],
  ['@ffmpeg/core-mt', 'ffmpeg', 'mt-', 'dist/esm', ['ffmpeg-core.js', 'ffmpeg-core.wasm', 'ffmpeg-core.worker.js']],
  // Basis Universal encoder + transcoder (Apache-2.0), as bundled by ktx2-encoder.
  ['ktx2-encoder', 'basis', '', 'dist/basis', ['basis_encoder.js', 'basis_encoder.wasm']],
];

for (const [pkg, folder, prefix, src, files] of copies) {
  const version = versionOf(pkg);
  // Versioned path so the files can be cached forever.
  const out = join(root, 'public', folder, `${prefix}${version}`);
  mkdirSync(out, { recursive: true });
  for (const f of files) cpSync(join(root, 'node_modules', pkg, src, f), join(out, f));
  console.log(`copied ${pkg}@${version} -> public/${folder}/${prefix}${version}`);
}
