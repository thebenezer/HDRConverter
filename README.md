# HDR → SDR Converter

A static web app that converts iPhone HDR photos and videos to SDR. All processing
happens locally in the browser; nothing is uploaded.

| Input | Output | How |
| --- | --- | --- |
| HDR photos: HEIC/HEIF (and JPEG/PNG/AVIF with gain maps) | 8-bit sRGB JPEG or PNG | The SDR base image is decoded (natively where the browser can, otherwise with libheif via [`heic-to`](https://github.com/hoppergee/heic-to)). Display P3 pixels are converted to sRGB. The HDR gain map is dropped. |
| HDR videos: HEVC 10-bit HLG (iPhone / Dolby Vision 8.4) or PQ (HDR10) | H.264 MP4, BT.709 | [ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm): `zscale` to linear light, BT.2020 → BT.709, `tonemap` (Hable by default), re-encoded with libx264. AAC audio is copied. |

## Metadata and privacy

Every file's metadata is read on the device as soon as it is added (EXIF, GPS, XMP, IPTC
and ICC for photos via [`exifr`](https://github.com/MikeKovarik/exifr); QuickTime/MP4
`keys`/`ilst`/`udta` atoms for videos via a small built-in parser).

- Sensitive items are flagged and shown as chips and a warning panel: **location**
  (with a link to view it on a map), **names** (artist, author, owner, copyright),
  **email addresses** and **phone numbers** found in any text field, **tagged people**,
  and **unique IDs** (serial numbers, Live Photo IDs). Date and device are shown as low-risk.
- The full metadata is listed by group with a filter box.
- Each file has its own setting for what the converted file keeps (the default comes from
  the Privacy setting):
  - **Remove all**: no metadata at all.
  - **Keep date & camera only** (default): capture date and time zone, make, model,
    software, lens and exposure settings. Location, names, descriptions and IDs are removed.
  - **Keep everything**: photos get the common EXIF fields back, including GPS, artist,
    copyright and description (not maker notes or XMP). Videos keep all container
    metadata, including Apple's location and device keys.
- Changing the setting after conversion does not re-encode anything: photos get new EXIF
  data instantly, and videos are remuxed with stream copy.
- After every change the converted file is read again, and the panel reports what it
  really contains.

## Develop

```bash
npm install
npm run dev
```

`predev` / `prebuild` copy the ffmpeg.wasm core files from `node_modules` to
`public/ffmpeg/` (git-ignored), so they are served unmodified.

## Build

```bash
npm run build
npm run preview
```

## Deploy to Vercel

Import the repository in Vercel (or run `vercel`). `vercel.json` already sets:

- the build command and the `dist` output directory;
- `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`,
  which make the page cross-origin isolated so the multithreaded ffmpeg core can use
  `SharedArrayBuffer`;
- long-lived caching for `/assets` and the versioned `/ffmpeg` files.

## Notes and limits

- The video engine downloads ~32 MB (about 10 MB compressed) the first time a video is added.
- Video conversion is CPU-bound WebAssembly: expect roughly real time or slower for 1080p.
  "Max resolution" (1080p by default) is applied before tone mapping and speeds things up a lot.
- The multithreaded core runs out of memory on full-resolution 4K; the app then retries
  automatically with the single-threaded core, which works but is slow.
- Very large videos are limited by browser memory: the input is read in place (WORKERFS),
  but the output MP4 is held in memory.
- Append `?st` to the URL to force the single-threaded core (for debugging).
