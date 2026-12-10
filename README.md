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

## Texture Packer (experiment) — `combine.html`

A second page that packs four images into one RGBA PNG:

| Pixel | R | G | B | A |
| --- | --- | --- | --- | --- |
| Object (mask > threshold, default 0) | Reflection R | Reflection G | Reflection B | Mask value (at least 1) |
| Background | 0 | Background GI | Background caustics | 0 |

To unpack: `A > 0` means object, so the color is `RGB`; otherwise GI is `G` and caustics is `B`.

- Inputs don't need an alpha channel. The mask uses the alpha channel when the image has
  one, otherwise luminance; GI and caustics use luminance. Each can be switched to a
  specific channel.
- PNGs are decoded and encoded with [`fast-png`](https://github.com/image-js/fast-png),
  not a canvas: a canvas premultiplies alpha, which would erase the GI and caustics data
  stored where alpha is 0. No color management is applied; values are copied as-is.
- 8-bit or 16-bit output. Object pixels always get alpha ≥ 1, so a faint mask value never
  rounds down to 0 and gets read as background.
- All images must have the same size.

### Alpha prep (optional step on the same page)

Builds the greyscale alpha from an **ID map**:

- The ID colors are detected automatically. Anti-aliased edge blends and near-duplicate
  shades are merged into the nearest real ID color; the "Merge similar colors" slider
  sets the tolerance (0 lists every exact color).
- **Pick color** (I): click a region to select its ID color, highlighted in magenta, then
  set its grey value (0–255). Shortcuts: All 0, All 255, Only selected.
- **Vector editing works like Figma.** Layers are listed on the left; the Design panel on
  the right shows the selection; tools sit in a floating bar on the canvas.
  - **Move** (V): click a path (its line or inside) to select it, Shift to add, drag on
    empty space to box-select. Drag to move; drag the box handles to scale (Shift keeps
    the ratio, Alt scales from the center). X / Y / W / H can be typed in the Design panel.
    Ctrl/⌘+D duplicates, Delete removes, arrows nudge (Shift: 10 px).
  - **Edit points**: double-click a path (or press Enter, or the pencil in the Design
    panel). Click / Shift-click / box-select points and drag them; drag a line to bend it;
    double-click a line to add a point and a point to switch corner ↔ smooth. The Design
    panel sets the point type, the handle mirroring (none, angle, angle and length; Alt
    while dragging a handle breaks it), adds points between selected neighbours and deletes.
    Done, Enter or Esc leaves edit mode.
  - **Pen** (P): click for corners, drag for curves; close on the first point, by
    double-click or Enter. On a selected path's line the pen adds a point. While editing a
    path, the pen draws an extra part of it (an island or, with the even-odd rule, a hole).
  - **Snapping**: hold ⌘ (Mac) or Ctrl while moving, scaling, dragging handles or placing
    pen points to snap to other points, segment midpoints and the image's corners, edges
    and center, or to line up with them horizontally / vertically (red guides).
  - **Fill** (Design panel): each path's fill has a grey value (0–255) and an opacity; it
    is painted over the ID colors with that opacity. Remove the fill (−) to keep a path as
    a guide that doesn't change the alpha; the eye in Layers hides a path entirely.
  - **Layers**: drag to reorder (top of the list is painted last), double-click a name to
    rename.
- **Trace** (T): click a region to outline it (the connected area of that ID color)
  as a new editable path. "Trace" in the color list outlines every region of that color,
  holes included. Options: *Simplify* (how far the outline may stray from the pixel edge;
  0 = exact staircase outline, which fills back pixel-for-pixel), *Smooth curves* (fit
  Bézier curves, sharp turns stay corners) and *Ignore below* (skip specks).
- **Import / Export SVG**: paths are saved as `<path>` elements in image pixel
  coordinates with their grey value (`data-value` and `fill`). Imported SVGs are scaled
  from their viewBox to the ID map; path, polygon, polyline, rect, circle and ellipse are
  read (arcs become straight lines).
- **Undo / redo** for path edits: Ctrl+Z, Ctrl+Shift+Z or Ctrl+Y.
- **Reference**: upload the original image to overlay it, with a toggle and an opacity
  slider. It is only for display and never affects the output.
- View the ID map or the alpha result; zoom with the wheel, pan with Space+drag,
  right-drag or the Pan tool (H), F to fit.
- **Use as alpha mask** sends the result to the packer's Alpha slot. It can also be
  downloaded as an 8-bit greyscale PNG.

## KTX2 Studio — `ktx.html`

Convert PNG, JPEG and WebP images to KTX2 GPU textures, or open `.ktx2` files to inspect
them. Everything runs locally in a Web Worker with the Basis Universal 2.50 encoder/transcoder
(WebAssembly, from the `ktx2-encoder` package).

**Convert**

- Formats: ETC1S (BasisLZ), UASTC LDR 4×4 (+ RDO, Zstd), XUASTC LDR (4×4 … 12×12),
  ASTC LDR, XUBC7, UASTC HDR 4×4, HDR 6×6 / 6×6 intermediate, and uncompressed
  (R/RG/RGBA, 8 or 16 bit, optional Zstd or Zlib, lossless).
- Presets for common cases (color texture, small download, normal map, data/masks,
  lossless, photo, HDR), plus every setting by hand: quality / effort, sRGB or linear,
  normal-map mode, mipmaps (filter, wrap, smallest level), max size, power-of-two or
  multiple-of-4 resizing, flip Y (writes `KTXorientation`), alpha handling, channel
  swizzle, and custom key/value metadata. **Expert options** expose ETC1S, UASTC RDO,
  XUASTC/ASTC and HDR tuning.
- Each setting has an ⓘ tooltip that explains it, with links to the specs and docs.
- Live preview re-encodes as you change settings (paused automatically if an encode takes
  longer than ~6 s). Compare Original / KTX2 / Split / Difference, per channel. Stats show
  file size, bits per pixel, GPU memory, PSNR and encode time.
- **Convert all** encodes several images in parallel workers; download one `.ktx2` or all as
  a `.zip`.

**Inspect**

- Shows the decoded texture (any mip level, layer or face; per channel; exposure for HDR)
  and the container details: codec, VkFormat, supercompression, DFD colour model /
  primaries / transfer, block size, orientation, per-level sizes, GPU memory estimate and
  key/value data. Basis files and uncompressed formats can be previewed; other block
  formats (BC*, ETC2 written by other tools) show their info only.

**Notes**

- The encoder is single-threaded WebAssembly, so big textures with high effort are slow
  (a 1024×768 UASTC encode takes ~5 s; XUASTC/ASTC at high effort can take much longer).
- XUASTC, XUBC7 and HDR 6×6 intermediate are new Basis 2.x formats; older loaders
  (e.g. three.js's bundled transcoder, ktx-parse) can't read them yet. ETC1S, UASTC and
  UASTC HDR 4×4 files load in three.js `KTX2Loader`.
- Code lives in `src/ktx/` (`ktx2.ts` container reader/writer, `worker.ts` encoder worker,
  `settings.ts` options and help text, `prepare.ts` resizing/raw formats, `main.ts` UI).

## Develop

```bash
npm install
npm run dev
```

`predev` / `prebuild` run `scripts/copy-wasm.mjs`, which copies the ffmpeg.wasm core files
to `public/ffmpeg/` and the Basis Universal encoder to `public/basis/<version>/` (both
git-ignored), so they are served unmodified.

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
- long-lived caching for `/assets` and the versioned `/ffmpeg` and `/basis` files.

## Notes and limits

- The video engine downloads ~32 MB (about 10 MB compressed) the first time a video is added.
- Video conversion is CPU-bound WebAssembly: expect roughly real time or slower for 1080p.
  "Max resolution" (1080p by default) is applied before tone mapping and speeds things up a lot.
- The multithreaded core runs out of memory on full-resolution 4K; the app then retries
  automatically with the single-threaded core, which works but is slow.
- Very large videos are limited by browser memory: the input is read in place (WORKERFS),
  but the output MP4 is held in memory.
- Append `?st` to the URL to force the single-threaded core (for debugging).
