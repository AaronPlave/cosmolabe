# Device budget: phones and low-memory devices

iOS Safari ends a page that uses too much memory and reloads it, with no error
in the new page. Several viewer resources scale with the device rather than the
scene, so the renderer runs under a **device budget** ([#88](https://github.com/AaronPlave/cosmolabe/issues/88)).

## Tiers

`UniverseRenderer` takes a `deviceBudget` option. The default, `'auto'`, uses
the `constrained` tier for:

- an iPhone, iPod or iPad, including an iPad that requests desktop sites;
- a browser that reports 4 GiB of memory or less.

Other devices use `standard`, which limits only the scene's light buffer.

| Resource | `standard` | `constrained` |
| --- | --- | --- |
| Drawing-buffer pixel ratio | Native | At most 2, and at most 2.5 megapixels |
| Canvas MSAA (lines and labels) | As requested | Off |
| [Scene buffer](exposure-policy.md#scene-buffer) samples (bodies and models) | 4 | None |
| Scene buffer with every copy | At most 512 MiB: 4K at 4 samples | At most 60 MiB |
| Added while a photograph, drape or ring is in view | At most 171 MiB | At most 20 MiB |
| Bloom targets | Full buffer | Half the buffer in each dimension |
| Largest globe map | Unlimited | 16 Mtexel (a 5120 × 2560 Earth fits; a 16K map does not) |
| Globe maps (base, normal, displacement, bump) | Loaded at scene open | Loaded when a view draws the body large enough, freed when none does |
| Concurrent globe map decodes | Unbounded | One |
| Terrain tile cache | Catalog value, or 512 MiB | At most 128 MiB |
| Terrain tile downloads / parses | 12 / 6 | 4 / 2 |
| Cube imagery pages | Catalog value, or 160/512 MiB | At most 96 MiB |
| Cube imagery uploads per frame / requests | Unlimited / 8 | 2 / 4 |
| Resampled imagery source cache | 96 MiB | 32 MiB |
| Fine CPU grid tiles | 2048 | 512 |
| DSK visual tiles / imagery pages / source cache | 128 / 96 / 48 MiB | 64 / 48 / 24 MiB |
| Trajectory-cache worker | Started when a cache is first built | Same, and released after 30 s idle |

A catalog's cache sizes never exceed the device's limit. Under pressure the
caches evict and the queues pace their work, so detail arrives more slowly and
more coarsely; no surface, observation or mission feature is turned off. A host
can name a tier or override individual limits:

```ts
new UniverseRenderer(canvas, universe, { deviceBudget: { tier: 'constrained', maxPixelRatio: 3 } });
```

### Globe map variants

A catalog can declare lower-resolution copies of a Globe map in
`textureVariants`, with their pixel sizes:

```json
"normalMap": "textures/moon-normal-16k.jpg",
"textureVariants": {
  "normalMap": [{ "source": "textures/moon-normal-4k.jpg", "width": 4096, "height": 2048 }]
}
```

Under a texel limit, the renderer picks the largest declared variant that fits,
and never fetches the original when one does. The declared size only chooses
the file. Every map, a variant included, is fetched once, and its real size is
read from its header (JPEG, PNG, WebP or DDS) in the first bytes of that
download; a file over the limit is refused, its download cancelled, and the
body draws without it. A colour map split into two tiles has both headers
checked, and the size the joined map is allocated at, before either is
decoded. Under a limit, two DDS tiles must also match in size and format. Maps are never
downloaded at full size and shrunk in the browser. A desktop always uses the
catalog's own maps.

### On-demand globe maps

A view counts when it draws the globe's maps: the main camera, an instrument
camera in picture-in-picture or full screen, and runtime imagery, whose
reference surface samples the sphere's maps where the imagery has no coverage.
A globe's colour map loads when its radius reaches 6 CSS pixels in any such
view, and its relief maps at 128 pixels. Each is freed after no view has drawn
it, or all draw it below half that size, for 5 seconds.

A release or a scene switch cancels the map's fetch; a decode that finishes
anyway is freed before it reaches the material or the GPU. A failed load is
retried after 2, then 4 seconds, and given up for that visit after the third
failure; the next time the body comes into view it gets three fresh tries.
Maps that did load stay applied, and the others in the same group still load
and reload. A file refused for its size is remembered and never fetched again,
without holding back the group's other maps.

Maps that load later are not part of the initial asset set, so a body that
starts in view can appear untextured for a moment after the scene reports
ready.

### Trajectory-cache worker

For each scene with SPK kernels, the viewer used to start a second CSPICE
instance (a 160 MiB initial heap plus copies of the kernels) when the scene
opened. The worker now starts on the first trajectory-cache build. A scene
that builds no caches never starts it.

A worker whose kernels did not all furnish, at start or in a later drop, is
discarded rather than patched; the next build starts a new one from the
complete kernel list, in furnish order. A start, furnish, append or build in
flight keeps the idle timer from releasing it.

## Testing in the viewer

- `?deviceBudget=constrained` applies phone limits on a desktop, to the home
  screen backdrop and the scene alike. Use `?deviceBudget=standard` to remove
  them on a phone.
- `?diagnostics=startup` records each load stage in `localStorage`: kernel
  download and furnish, the trajectory worker, renderer setup with its pixel
  ratio, drawing buffer and WebGL context attributes, initial asset progress,
  each globe map uploaded, refused or released (a replaced map counts as
  released) with an estimate of its GPU bytes, WebGL context loss, and settling. A load settles once its initial
  assets are ready, no on-demand map is loading, and 30 frames have been drawn
  since; what happens after that is recorded separately. If the browser reloads
  the page, the home screen says where the last load stopped and offers a
  **Copy load report** button, and the console logs the same record as
  `window.__cosmolabeStartupDiagnostics`. The setting stays on for later
  reloads until `?diagnostics=off`.

## Limits

- The tier comes from browser-reported details, not measured memory. iOS does
  not report memory, so every iOS device uses `constrained`.
- GPU byte figures are estimates (RGBA8 with mipmaps, or the compressed
  payload), not measurements.
- The budget has not been accepted on a physical iPhone. Desktop mobile emulation
  does not reproduce WebKit's process limit.
