# Device budget: phones and low-memory devices

iOS Safari ends a page that uses too much memory and reloads it, with no error
in the new page. Several viewer resources scale with the device rather than the
scene, so the renderer runs under a **device budget** ([#88](https://github.com/AaronPlave/cosmolabe/issues/88)).

## Tiers

`UniverseRenderer` takes a `deviceBudget` option. The default, `'auto'`, uses
the `constrained` tier for:

- an iPhone, iPod or iPad, including an iPad that requests desktop sites;
- a browser that reports 4 GiB of memory or less.

Other devices use `standard`, which has no limits and matches earlier
behavior.

| Resource | `standard` | `constrained` |
| --- | --- | --- |
| Drawing-buffer pixel ratio | Native | At most 2, and at most 2.5 megapixels |
| Hardware MSAA | As requested | Off |
| Bloom targets | Full buffer | Half the buffer in each dimension |
| Globe maps (base, normal, displacement, bump) | Loaded at scene open | Loaded when the body is on screen and large enough, freed when it is not |
| Concurrent globe map decodes | Unbounded | One |
| Terrain tile cache | Catalog value, or 512 MiB | At most 128 MiB |
| Cube imagery page budget | Catalog value, or 160/512 MiB | At most 96 MiB |
| Trajectory-cache worker | Started when a cache is first built | Same, and released after 30 s idle |

A catalog's cache sizes never exceed the device's limit. A host can name a
tier or override individual limits:

```ts
new UniverseRenderer(canvas, universe, { deviceBudget: { tier: 'constrained', maxPixelRatio: 3 } });
```

### On-demand globe maps

A globe's colour map loads when its radius reaches 6 CSS pixels. Its relief
maps load at 128 pixels. Each map is freed after the body has been out of view,
below half that size, or covered by streamed terrain for 5 seconds. Maps that load later are not part of
the initial asset set, so a body that starts in view can appear untextured for
a moment after the scene reports ready. These maps use the same source files at
full resolution. Lower-resolution source variants are not available yet.

### Trajectory-cache worker

For each scene with SPK kernels, the viewer used to start a second CSPICE
instance (a 160 MiB initial heap plus copies of the kernels) when the scene
opened. The worker now starts on the first trajectory-cache build. A scene
that builds no caches never starts it.

## Testing in the viewer

- `?deviceBudget=constrained` applies phone limits on a desktop. Use
  `?deviceBudget=standard` to remove them on a phone.
- `?diagnostics=startup` records each load stage in `localStorage`, including
  kernel download and furnish, renderer setup, asset readiness, frames drawn
  afterward and WebGL context loss. If the browser reloads the page, the next
  page logs the last recorded stage and exposes the record as
  `window.__cosmolabeStartupDiagnostics`. The setting stays on for later reloads
  until `?diagnostics=off`.

## Limits

- The tier comes from browser-reported details, not measured memory. iOS does
  not report memory, so every iOS device uses `constrained`.
- The budget has not been accepted on a physical iPhone. Desktop mobile emulation
  does not reproduce WebKit's process limit.
- DSK visual tiles keep their fixed budgets (128 MiB tile cache, 96 MiB imagery),
  and instrument views do not affect when globe maps load.
