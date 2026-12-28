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

`SceneBuffer` is a half-float RGBA target of the canvas's drawing-buffer size. It is
multisampled where the canvas is, so the constrained tier, which has no
antialiasing, has none here either. Passes keep their order, near and far planes and logarithmic
depth. The final pass also hands the canvas the depth of the bodies, and annotations
then draw on the canvas against it. Tiles and models have their own depth ranges, so
a stencil mask keeps annotations behind them.

| | Bytes per pixel | 1920 × 1080 |
| --- | ---: | ---: |
| 4 samples | 60 | 124 MB |
| No multisampling | 12 | 25 MB |
| Extra without multisampling, with tiles or models in view | 5 | 10 MB |
| Extra without multisampling, with a drape or rings in view | 8 | 17 MB |

`UniverseRenderer.getSceneBufferInfo()` reports the current size, samples, format and
bytes. The smaller `R11F_G11F_B10F` is not used: it has no alpha for the mask, no
negative values, which as-is colours need, and too few bits to return a photograph
within one level.

A device that cannot draw to a half-float target gets an 8-bit sRGB buffer through
the same passes. Light above 1 clips there, and bright photographs lose up to
several levels.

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
  8-bit level, white included, at any exposure.
- **Antialiased edges** are averaged as light, not as sRGB values. A thin bright
  part against black, such as a solar array, looks slightly brighter and wider.
- **Translucent model materials** blend as light, so they look lighter than before.
- **Haze over an as-is photograph** goes through the shoulder. The photograph's own
  colours change only where the haze attenuates it.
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
  depth. Call `showAsIs(material)` instead for an image that belongs to the scene and
  must be covered by haze or models.
- `THREE.CustomToneMapping` here is the exposure only. A host that shares this copy of
  Three.js and uses the same hook also gets that factor.
- A plugin that draws to the canvas itself must do so after the renderer's frame. During
  the scene passes the scene buffer is bound.

## Checks

```sh
npm run build
export CHROMIUM_PATH=/usr/bin/chromium CL_CHROMIUM=/usr/bin/chromium
node scripts/test-display-path-webgl.mjs         # response, dither, invariance, umbra, overlays, instrument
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

`node scripts/benchmark-scene-buffer.mjs --headed` (after `npm run build`) measures frame time and buffer
memory on this machine. Add `--baseline /path/to/built/checkout` to compare with
another version. Check the renderer it prints: timings from a software renderer say
nothing about a GPU.
