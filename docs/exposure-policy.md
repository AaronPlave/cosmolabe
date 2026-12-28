# Exposure and display contract

Issue [#212](https://github.com/AaronPlave/cosmolabe/issues/212). Surfaces, sky,
haze, Sun, stars and instrument views share one light unit, one exposure and one
display response. The result is a display rendering. It is not an absolute
radiometric calibration, and an instrument view is not a detector simulation.

## Contract

```text
surface light x transmittance + haze or sky, in one scene-linear unit
    x exposure multiplier            (1 by default)
    -> shared response               (identity up to 0.8, then a shoulder)
    -> sRGB encoding, with a static dither of at most half a level
then, untouched by exposure: annotations and photographs shown as-is
```

Every lit pass draws light × exposure into one scene-linear buffer. One final pass
per view then applies the response, the encoding and the dither, once per pixel.

### Scene buffer

`SceneBuffer` is a half-float RGBA target of the canvas's drawing-buffer size, with 4
samples per pixel on the standard tier and one on the constrained tier. Passes keep
their order, near and far planes and logarithmic depth. The final pass also hands the
canvas the depth of the bodies, and annotations then draw on the canvas against it.
Tiles and models have their own depth ranges, so a stencil mask keeps annotations
behind them.

| | Bytes per pixel | 1920 × 1080 | 3024 × 1964 |
| --- | ---: | ---: | ---: |
| 4 samples | 60 | 124 MB | 356 MB |
| 2 samples | 36 | 75 MB | 214 MB |
| No multisampling | 12 | 25 MB | 71 MB |
| Extra without multisampling, with tiles or models in view | 5 | 10 MB | 30 MB |
| Extra without multisampling, with a drape or rings in view | 8 | 17 MB | 48 MB |

The smaller `R11F_G11F_B10F` is not used: it has no alpha for the mask, no negative
values, which as-is colours need, and too few bits to return a photograph within one
level.

**Memory limit.** The [device budget](device-budget.md) sets `sceneBufferSamples` and
`sceneBufferBytes`: 4 samples and 512 MiB on `standard`, enough for 4K at 4 samples (5K
gets 2), and one sample and 60 MiB on `constrained`, enough for its largest canvas with
every copy.

**When it does not fit.** Over the limit, or when WebGL refuses the allocation, the
renderer tries in this order:

1. Fewer samples, among the counts the device supports for colour *and* depth.
2. No multisampling.
3. A lower resolution, 30% fewer pixels at a time. The canvas shrinks with the buffer,
   and the size that fits is kept for the session.
4. After five such steps, 8-bit storage.

An optional copy that does not fit is left out: a drape then blends without reading
what is under it, and annotations are tested against the depth of the last pass only.

**8-bit storage.** Eight bits have no room for light above 1 or for the negative values
as-is colours need. Each pass then stores the colour it will show, after the response.
Photographs, drapes, black and an opaque body match half-float storage within one level.
Light that overlaps, such as haze over ground or stars in a sky, is added after the
response instead of before, so it is approximate, and there is no dither. If the device
has no half-float targets at all, atmospheres, glare and bloom are turned off, because
their own tables need them too, and 8-bit storage is used at full resolution.

`UniverseRenderer.getSceneBufferInfo()` reports size, samples, format, storage, the
bytes in use with every copy, the most they can become, and in `limited` what was given
up: `samples`, `resolution`, `format` or `effects`. The viewer says so under display
settings, except for samples.

**The canvas keeps its own 4 samples** on the standard tier. Both are needed: with only
the buffer's, axes, trajectories and other lines are jagged; with only the canvas's,
bodies and thin model parts are. By format, the canvas's cost about 32 bytes per pixel
(66 MB at 1080p, 190 MB at 3024 × 1964), managed by the browser and not counted above.
The host option `antialias: false` turns both off.

### What combines with what

Every material is one of four kinds. They combine in this order:

| | Kind | How it is marked | What acts on it |
| --- | --- | --- | --- |
| 1 | **Physical light**: lit surfaces, sky, haze, stars, Sun | Default (`toneMapped: true`) | Exposure, haze, then the response once on the sum |
| 2 | **Photographs shown as-is** | `showAsIs(material)`, or the as-is share of an imagery layer | Not the exposure. Haze and light over it |
| 3 | **Map drapes**: vectors, rasters, projected images, rings | The material blends with `cosmolabeBlendOverScene` | Nothing. It reads what is shown beneath and blends in sRGB, in drawing order |
| 4 | **Annotations** | `setRenderPass(object, 'annotation')`, or the default for `toneMapped: false` | Nothing. Drawn after the response |

Kinds 1 to 3 share the buffer, so kinds 2 and 3 store the light that the response turns
into their colour. That is exact, within one level at 0, +2 and +6 stops, when nothing
acts on it afterwards, when only drapes do, and for any colour whose brightest channel is
at most 231 of 255 (the knee). **It is wrong for a brighter one under haze or on an
antialiased edge**, because the stored value, up to 24, is not a light level:

| At 0 stops | Shown | With colour kept apart from light |
| --- | --- | --- |
| White under haze that passes 50, 60, 70% | 245, 250, 255 | 203, 215, 226 |
| 255, 40, 0 under the same haze | 255, 0, 0 | 203, 86, 69 |
| White over dark ground, a quarter of the pixel covered | 254 | 141 |

The remedy is a second colour target of the same size and samples for kinds 2 and 3,
combined in the final pass. In eight bits it adds 20 bytes per pixel with 4 samples and
4 to 8 without: 41 MB at 1080p, 119 MB at 3024 × 1964. It is not built: that cost needs
a decision first. `scripts/test-scene-buffer-webgl.mjs` prints the full comparison.

Three.js `CustomToneMapping` still runs in each material, but only multiplies by the
exposure. It applies when drawing to the scene buffer or the canvas. Other render
targets (Sun source, bloom, lookup tables) stay without exposure.

### Unit

A white Lambertian surface lit by the Sun at normal incidence reads **2/π**. The
Sun light has intensity 2 and Three.js reflects `albedo / π` of it.

Atmospheric and solar radiance start in units relative to the photosphere's
centre, `(3.2, 3.08, 2.88)`, whose irradiance at distance `d` is
`E = centre × 0.8π (R_sun / d)²`. Multiplying by `2 / E` per channel converts them,
so a sky and the ground under it are lit by the same white Sun.

### Response

`peak-shoulder-0.8`, for the brightest channel `p` of the exposed colour:

- `p ≤ 0.8`: unchanged. There is no toe, so faint terminators and limbs keep their
  linear values.
- `p > 0.8`: `p' = 1 − 0.04 / (p − 0.6)`. All three channels scale together, then
  ease toward white by `1 − 1 / (0.15 (p − p') + 1)`.

The value and slope are continuous at 0.8. `displayResponse()` is the CPU twin of
the shader function.

Linear output, with the 8-bit sRGB level in brackets. `p` is in the unit above.

| p | Former materials (clip) | Former sky (Reinhard) | **Shared response** | ACES fit |
| ---: | ---: | ---: | ---: | ---: |
| 0.01 | 0.0100 (25) | 0.0047 (15) | **0.0100 (25)** | 0.0038 (12) |
| 0.1 | 0.1000 (89) | 0.0448 (60) | **0.1000 (89)** | 0.1258 (99) |
| 0.4 | 0.4000 (170) | 0.1567 (110) | **0.4000 (170)** | 0.5408 (194) |
| 2/π | 0.6366 (209) | 0.2270 (131) | **0.6366 (209)** | 0.6907 (217) |
| 0.8 | 0.8000 (231) | 0.2686 (142) | **0.8000 (231)** | 0.7523 (225) |
| 1 | 1.0000 (255) | 0.3133 (152) | **0.9000 (243)** | 0.8038 (232) |
| 2 | 1.0000 (255) | 0.4700 (182) | **0.9714 (252)** | 0.9149 (245) |
| 16 | 1.0000 (255) | 0.8356 (236) | **0.9974 (255)** | 1.0000 (255) |

ACES would darken faint detail, brighten midtones and shift hue per channel.

### Dither

A static screen-space pattern of at most ±0.49 sRGB level, limited by the light it
is applied to. Black and white stay exact, so umbra and empty sky are black. It is
applied once, in the final pass, to everything in the scene buffer. That includes
photographs, rasters, drapes and grids drawn on a body, which can therefore move by
one level. Annotations that float free of a surface draw after it and are exact, as
are glare and bloom.

## Exposure policies

```ts
new UniverseRenderer(canvas, universe, { solarExposure: { mode: 'normalized' } }); // default
renderer.setSolarExposurePolicy({ mode: 'fixed-reference' });
renderer.setSolarExposurePolicy({ mode: 'fixed-reference', stops: 3 });     // 8x
renderer.setSolarExposurePolicy({ mode: 'fixed-reference', multiplier: 8 }); // the same
```

**`normalized`** lights every body, and its atmosphere, as at its own distance from
the Sun. Titan at 9.5 AU is as bright as Earth. The camera's distance from the Sun
has no effect.

**`fixed-reference`** applies one multiplier to the whole scene and lets sunlight
fall as `(1 AU / d)²`. Surfaces, sky, Sun and stars all follow it. Use it to compare
bodies or to bracket an exposure. `?solarExposure=fixed` selects it in the viewer.

There is no auto-exposure, smoothing or histogram.

### What each part does in fixed mode

| Part | In `fixed-reference` |
| --- | --- |
| Sunlit surfaces, terrain, sunlit models | Sunlight, sky light and the ambient fill are dimmed by `(1 AU / d)²`, then exposed. |
| Sky and haze | The same factor, so the sky-to-ground ratio is unchanged. |
| Rings and cloud shells | The same factor, on their whole sunlit colour. |
| Eclipses, terrain and ring shadows | Fractions of the light, unaffected. |
| Airless photometry | Shape unchanged; its sunlight is dimmed and exposed. |
| `shadow` and `flood` lighting | Their substitute lights are dimmed and exposed. A photograph that the mode shows as-is keeps its colours. |
| Night imagery, emissive bodies and models | Follow the multiplier only. They are light sources, not sunlit. |
| Local lights added by a plugin | Follow the multiplier only. |
| Sun disk, unresolved core | Radiance does not fall with distance, so only the multiplier applies. |
| Stars | Physical flux (below). |
| Annotations, as-is photographs, mission-site `surfaceTiles` | Unchanged. The site tiles are photogrammetry with its light baked in. |

### Stars

| Policy | Star policy | Meaning |
| --- | --- | --- |
| `normalized` | `display-boost` | Magnitude 0 integrates to 0.6 CSS pixels of linear light. A legibility choice, far brighter than physical next to a sunlit surface. |
| `fixed-reference` | `physical-flux` | V magnitude against the Sun's −26.74, divided by the solid angle of the pixel, times the multiplier. |

Physical flux is conserved across pixel ratio, field of view and position in the
frame. At the exposure of a sunlit surface no star is visible; the bright ones
appear about 10 stops up. Sky brightness still fades stars by one scalar
([#219](https://github.com/AaronPlave/cosmolabe/issues/219)).

### Metadata

`renderer.getSolarExposureMetadata()`, or `getExposureMetadata()` on the test hook:

| Field | Value |
| --- | --- |
| `policy` (`mode` is the same) | `normalized` or `fixed-reference` |
| `multiplier`, `stops` | Exposure, linear and in stops |
| `response` | `peak-shoulder-0.8` |
| `unit` | `white-lambertian-normal-incidence=2/pi` |
| `starPolicy` | `display-boost` or `physical-flux` |
| `rendering` | `display`: not a sensor simulation |
| `exposure` | Fixed mode: the multiplier in the former relative-solar-centre unit. Otherwise `null`. |
| `referenceDistanceKm` | 1 AU |

## Render-path inventory

| Path | Light | Display |
| --- | --- | --- |
| Globes, terrain, DSK, models | Three.js materials in the scene unit | Final pass |
| `AerialPerspective` | Adds linear haze to transmitted surface light in the same shader | With its surface |
| `AtmosphereMesh` | `2 / E` conversion at its body | Two draws: the light behind × RGB transmittance, then scattered light added. Final pass |
| `RingMesh` | Sunlit colour | Blended as if in sRGB, reading the buffer under it. Final pass |
| `StarField` | Display boost or physical flux | Added as light, before the shells. Final pass |
| `SunVisual`, unresolved Sun core | Photosphere radiance through the atmosphere | Its own curve and limb profile, stored as the light that the final pass shows that way (exception) |
| `SunGlareEffect`, `BloomEffect` | Linear half-float sources | Shared response, added in display space (exception) |
| `InstrumentView`, window or full screen | Same materials, renderer and exposure | Same response |
| Lines, labels, axes, sprites, frustums, markers | Authored display colours | `toneMapped: false`, drawn on the canvas after the final pass |
| Grids and contours in a surface shader, geographic vectors, rasters and observation drapes | Authored display colours, blended as if in sRGB | Stored as the light that shows them. Final pass |
| Mission-site `surfaceTiles` | Baked photogrammetry under a full ambient light | As-is: the inverse of the response, no exposure. Final pass |
| Photographs and rasters shown as-is | Source pixels | As-is: the inverse of the response, then scene light over it. Final pass |

## Exceptions and limits

- **Sun disk curve.** The disk and its unresolved core use
  `0.94 c / (c + 2)` on each channel separately, at the same exposure as the scene.
  A low Sun is still tens of times brighter than display white, so the shared
  response would ease it to white and hide the atmosphere's reddening. This is the
  curve the Sun had before #212, in today's unit. Separate channels shift hue, so
  the shown colour is a display choice, not a measurement. Because the curve starts
  at slope 0.47, a Sun dimmed below display white, by low stops or a thick
  atmosphere, shows up to about half as bright as the shared response would show it.
- **Sun disk limb.** The limb profile multiplies the curve's output.
  Applying it before would flatten the whole disk to white.
- **Glare and bloom** are display effects. They follow the exposure and the
  response, then add to the finished image. Bloom's result is not sRGB-encoded.
- **As-is colours** go through the inverse of the response and come back within one
  8-bit level, white included, at any exposure. Above level 231, haze and antialiased
  edges are wrong: see [What combines with what](#what-combines-with-what).
- **Antialiased edges** are averaged as light, not as sRGB values. A thin bright
  part against black, such as a solar array, looks slightly brighter and wider.
- **Translucent model materials** blend as light, so they look lighter than before.
- **The instrument view** draws models in the bodies' pass, without a depth range of
  their own, so an annotation can show through a model there.
- **A lost WebGL context** that is restored gets a new buffer, but the lookup tables of
  atmospheres are not redrawn, so a body with an atmosphere stays dark until the scene
  is reloaded.
- **Instrument window.** The dither follows canvas pixels, so a window whose origin
  is offset from the main view can differ by one level. Differences in what the two
  views draw belong to [#194](https://github.com/AaronPlave/cosmolabe/issues/194).
- **Very distant bodies.** The shell's ray test uses 32-bit floats and loses its
  shape when a telephoto camera is more than about 0.02 AU away.

## Migration notes

- `{ mode: 'legacy-observer-adapted' }` is still accepted and means `normalized`.
  The former camera-distance adaptation is gone: seen from the outer solar system,
  an inner planet's haze is no longer brightened. Metadata reports `normalized`.
- `{ mode: 'fixed-reference', exposure }` still works and is deprecated. It is
  divided by 5760.9, the former 1 AU exposure. Use `multiplier` or `stops`.
- Fixed mode now dims surfaces and draws stars at physical flux.
- Metadata: `radianceUnits` is replaced by `unit`, and `response` is no longer
  `reinhard-0.94`.
- Material brightness has not moved below 0.8. Skies and haze are about twice as
  bright in linear light as before, matching the ground, and up to 10% bluer.
- The renderer now uses `THREE.CustomToneMapping`. A plugin material inherits
  `toneMapped: true`, so it is scene light and follows the exposure.
- A plugin object whose materials all have `toneMapped: false` is an annotation. It
  draws on the canvas after the final pass, with its exact colours and the scene's
  depth. `setRenderPass(object, 'scene' | 'annotation' | null)` says so explicitly.
  Call `showAsIs(material)` instead for an image that belongs to the scene and must be
  covered by haze or models.
- The renderer no longer changes an object's layers between frames. During a frame it
  moves annotations to layer 6 and back.
- `THREE.CustomToneMapping` here is the exposure only. A host that shares this copy of
  Three.js and uses the same hook also gets that factor.
- A plugin that draws to the canvas itself must do so after the renderer's frame. During
  the scene passes the scene buffer is bound.

## Checks

```sh
npm run build
export CHROMIUM_PATH=/usr/bin/chromium CL_CHROMIUM=/usr/bin/chromium
node scripts/test-display-path-webgl.mjs         # response, dither, invariance, umbra, overlays, instrument
node scripts/test-scene-buffer-webgl.mjs         # memory steps, 8-bit storage, authored colour, annotation routing
node scripts/test-sky-irradiance-webgl.mjs       # displayed sky/ground equals the physical ratio
node scripts/test-atmosphere-twilight-gpu.mjs    # gradients, contours, umbra
node scripts/test-starfield-webgl.mjs            # flux integral and exposure sweep
```

Set `CL_DISPLAY_BASELINE` to another built checkout to compare the airless Moon,
annotations and an as-is photograph with it.

`VR_SOLAR_EXPOSURE=paired VR_CAPTURE_ONLY=1 node scripts/visual-regression.mjs`
captures the reference scenes in both policies, with the metadata beside each image.

[`docs/validation/212/stage-poses.json`](validation/212/stage-poses.json) holds the
before-and-after views: `node scripts/capture.mjs batch --requests docs/validation/212/stage-poses.json`.

**Real GPU measurements are required before #497 merges**, and none exist yet. On a
desktop machine, build this branch and a checkout of its merge base, then run
`node scripts/benchmark-scene-buffer.mjs --headed --baseline /path/to/base/checkout` with
nothing else drawing, at least three times. Record the renderer it prints, the median
and p90 per scene, and GPU memory from the system's own tool. Repeat once on a phone
with `?diagnostics=startup`, watching for a page reload.

`node scripts/benchmark-scene-buffer.mjs --headed` (after `npm run build`) measures frame time and buffer
memory on this machine. Add `--baseline /path/to/built/checkout` to compare with
another version. Check the renderer it prints: timings from a software renderer say
nothing about a GPU.
