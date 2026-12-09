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
- **Pen** (P), a Bézier pen: click for a corner point, click and drag for a smooth point
  with curve handles. Click the first point, double-click or press Enter to close;
  Backspace removes the last point, Esc cancels. When not drawing, hovering a path's
  line shows a "+": click there to add a point (and drag right away to move it).
- **Select** (V): click a point to select it, Shift-click to add or remove points, drag
  on empty space to box-select points (across paths), click a line or inside a shape to
  select the whole path, Ctrl/Cmd+A selects all points. Drag to move the selection
  (Shift keeps it horizontal/vertical), arrow keys nudge by 1 px (Shift: 10 px). Drag a
  handle to bend a curve (handles stay mirrored; Alt moves one on its own).
  Double-click a line to add a point, a point to switch corner ↔ smooth. Delete removes
  the selected points. A floating bar acts on the selection: Corner, Smooth,
  "Add N points" (halfway between neighbouring selected points) and Delete.
  Each path fills its area with its own grey value on top of the ID colors, later paths
  on top; subpaths (holes) use the even-odd rule. Edges are crisp (pixel centers) unless
  "Anti-aliased edges" is on. The eye icon in the path list turns a path off.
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
