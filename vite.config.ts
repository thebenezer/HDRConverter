import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const version = (pkg: string) =>
  JSON.parse(readFileSync(new URL(`./node_modules/${pkg}/package.json`, import.meta.url), 'utf8')).version;

// ffmpeg.wasm's multithreaded core needs SharedArrayBuffer, which browsers only
// expose on cross-origin isolated pages. The same headers are set for Vercel
// in vercel.json.
const isolationHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

export default defineConfig({
  define: {
    __FFMPEG_CORE_VERSION__: JSON.stringify(version('@ffmpeg/core')),
    __FFMPEG_CORE_MT_VERSION__: JSON.stringify(version('@ffmpeg/core-mt')),
  },
  optimizeDeps: {
    exclude: ['@ffmpeg/ffmpeg', '@ffmpeg/util'],
  },
  server: { headers: isolationHeaders },
  preview: { headers: isolationHeaders },
  // heic-to (libheif in wasm, ~3 MB) is a lazily loaded chunk.
  build: {
    chunkSizeWarningLimit: 3500,
    // Multi-page app: each HTML file is its own entry.
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL('./index.html', import.meta.url)),
        combine: fileURLToPath(new URL('./combine.html', import.meta.url)),
      },
    },
  },
});
