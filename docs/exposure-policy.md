# Exposure and display contract

Issue [#212](https://github.com/AaronPlave/cosmolabe/issues/212). Surfaces, sky,
haze, Sun, stars and instrument views share one light unit, one exposure and one
display response. The result is a display rendering. It is not an absolute
radiometric calibration, and an instrument view is not a detector simulation.

## Contract

```text
surface light x transmittance + haze or sky, in one scene-linear unit
    x exposure multiplier            (metered for each view by default)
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

A second target of the same size and samples, 8-bit sRGB, holds **authored colour**:
photographs shown as-is, drapes and rings. It is made in the frame that first draws one,
and freed 120 frames after the last. Without one in view it costs nothing, and the frame
is drawn exactly as if it did not exist.

| Bytes per pixel, and MB | Light only | With authored colour |
| --- | ---: | ---: |
| 4 samples | 60 | 80 |
| at 1920 × 1080 | 124 | 166 |
| at 3024 × 1964 | 356 | 475 |
| at 3840 × 2160 | 498 | 664 |
| 2 samples | 36 | 48 |
| No multisampling | 12 | 16 |
| No multisampling, with every copy | 25 | 33 |
| largest phone canvas, 2.5 Mpx | 63 | 83 |

Copies are made only without multisampling, where a pass cannot read what is under it:
5 bytes with tiles or models in view, 8 more (12 with authored colour) with a drape or
rings.

The smaller `R11F_G11F_B10F` is not used for light: it has no alpha for the mask.

**Memory limit.** The [device budget](device-budget.md) sets `sceneBufferSamples` and
`sceneBufferBytes`: 4 samples and 512 MiB on `standard`, enough for 4K at 4 samples (5K
gets 2), and one sample and 60 MiB on `constrained`, enough for its largest canvas with
every copy. `sceneBufferAuthoredBytes` is added to that limit only while authored colour
exists: 171 MiB and 20 MiB. So 4K may reach 633 MiB and a phone 79 MiB, at the same
samples and resolution as without a photograph.

**When it does not fit.** Over the limit, or when WebGL refuses the allocation, the
renderer tries in this order:

1. Fewer samples, among the counts the device supports for colour *and* depth.
2. No multisampling.
3. A lower resolution, 30% fewer pixels at a time. The canvas shrinks with the buffer.
4. At startup only: after five such steps, 8-bit storage.

If the authored target is what does not fit, the frame is drawn once more after these
steps, so the first picture with a photograph is already right. An optional copy that
does not fit is left out: a drape then blends without reading what is under it, and
annotations are tested against the depth of the last pass only.

**When memory runs out later**, on a resize or when a photograph appears, the steps are
the same but the format stays, because materials are already compiled for it. After ten
resolution steps, to 3% of the pixels, nothing fits: `limited` is `['memory']`, the
picture stops, the console gets one warning and the viewer says why. No frame throws.
The renderer tries again every two seconds, and the picture returns without a reload.
Pixels given up are asked for again when the canvas changes size or the authored target
is freed.

**8-bit storage.** Eight bits have no room for light above 1. Each pass then stores the colour it will show, after the response.
Photographs, drapes, black and an opaque body match half-float storage within one level.
Light that overlaps, such as haze over ground or stars in a sky, is added after the
response instead of before, so it is approximate, and there is no dither. If the device
has no half-float targets at all, atmospheres, glare and bloom are turned off, because
their own tables need them too, and 8-bit storage is used at full resolution.

`UniverseRenderer.getSceneBufferInfo()` reports size, samples, format, storage, the
bytes in use with every copy, the most they can become, and in `limited` what was given
up: `samples`, `resolution`, `format`, `effects` or `memory`. `authored` tells whether the
second target exists. The viewer says so under display settings, except for samples.

**Glare and bloom** need half-float targets of their own. `UniverseRenderer.opticalEffects`
reports `bloom`, `glare`, `sun` and `atmospheres`, each `on`, `off` (not asked for),
`unsupported` (no half floats on this device) or `memory` (no room at present). Without
the Sun's optical targets, an unresolved Sun is a plain dot of at least 3 pixels.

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
| 2 | **Photographs shown as-is** | `showAsIs(material)`, or the as-is share of an imagery layer | Not the exposure. Haze dims it and adds light over it |
| 3 | **Map drapes**: vectors, rasters, projected images, rings | The material blends with `cosmolabeBlendOverScene` | Not the exposure. It reads what is shown beneath and blends in sRGB, in drawing order. Haze as for a photograph |
| 4 | **Annotations** | `setRenderPass(object, 'annotation')`, or the default for `toneMapped: false` | Nothing. Drawn after the response |

A pixel keeps light `L` and authored colour `A` apart, and the final pass shows

```text
A + response(A + L) - response(A)
```

Light alone is `response(L)`, an authored colour alone is exactly `A`, and light over it
goes through the shoulder where the two together are bright. Haze and translucent light
multiply both by what they let through and add only to `L`. An antialiased edge averages
both. White under haze that passes 50, 60, 70% shows 203, 215, 226. A drape or ring puts
its blend with everything beneath it into `A` and takes it out of `L`.

Every fragment shader drawn into the buffer writes `A`, or 0 with its own alpha:
`SceneBuffer` adds that output when the shader is compiled (`withAuthoredOutput`). A
surface that shows part of itself as-is sets `cosmolabeAuthored` through
`cosmolabeAuthor`. WebGL refuses to draw a shader without the output.

The first drape or ring over nothing authored replaces `A` instead of blending with it
(`OES_draw_buffers_indexed`, where the browser has it), and a layer that knows its place
on screen has `A` copied from there only. Neither changes a pixel. Both matter to
software renderers, which convert sRGB for every sample they blend or resolve.

Grids and contours painted inside a surface shader over plain light still store the light
that the response turns into their colour. That is exact, but as light: haze over a line
brighter than level 231 is too bright. Eight-bit storage keeps one shown colour and needs
no second target.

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
new UniverseRenderer(canvas, universe, { solarExposure: { mode: 'automatic' } }); // default
renderer.setSolarExposurePolicy({ mode: 'normalized' });
renderer.setSolarExposurePolicy({ mode: 'fixed-reference' });
renderer.setSolarExposurePolicy({ mode: 'fixed-reference', stops: 3 });     // 8x
renderer.setSolarExposurePolicy({ mode: 'fixed-reference', multiplier: 8 }); // the same
```

**`automatic`** lights bodies as `normalized` does, and meters each view at its camera.
See [below](#automatic-exposure).

**`normalized`** lights every body, and its atmosphere, as at its own distance from
the Sun. Titan at 9.5 AU is as bright as Earth. The camera's distance from the Sun
has no effect, and the multiplier is always 1. `?solarExposure=normalized` selects it.

**`fixed-reference`** applies one multiplier to the whole scene and lets sunlight
fall as `(1 AU / d)²`. Surfaces, sky, Sun and stars all follow it. Use it to compare
bodies or to bracket an exposure. `?solarExposure=fixed` selects it in the viewer.

### Automatic exposure

`ExposureMeter` works out how much light reaches a camera from where the camera is and looks, the
Sun, the bodies, their atmospheres and eclipses. It reads no pixels and remembers no
earlier frame. The same moment and camera give the same picture, whether played, sought
or captured.

```text
place = max(ground, (ground + sky around the horizon / 0.18) / 2)
view  = max(ground, mean over the picture of: sky / 0.18, or ground below the skyline)
light = air x place x (view / place)^0.75
      + (1 - air) x sunlight on the ground
      + other sunlit worlds in the picture, by the share they fill
stops = weight x limit(log2(pi / 2) - 0.6 x log2(light)) + open + compensation
```

| Term | Meaning |
| --- | --- |
| `light` | Relative to unshaded sunlight on a surface that faces the Sun |
| `ground` | Sunlight, dimmed by the air, an eclipse and the horizon, plus skylight. Half the view is gray ground and half is sky, so a sky brighter than what it lights also counts |
| `place` | The light where the camera stands, the same in every direction |
| `view` | The light in the picture: 96 directions spread over it, closest together in the middle, so that it counts most. The skyline is 12° wide, so tilting has no step |
| `air` | 0 without an atmosphere, 1 in one, changing smoothly where it gets thin |
| `weight` | 1 on the ground, falling to 0 in open space |
| `open` | Takes over from `weight` in open space: 0 with anything sunlit in or near the picture, 15 with nothing. See [Open space](#open-space) |
| `log2(pi / 2)` | 0.65 stops at full sunlight |
| `0.6` | Share of a change in light that exposure makes up for |
| `limit` | At most 15 stops, eased into over the 2 below and above, so there is no corner |

**Why these numbers.**

- *Full sunlight.* A photograph exposed by an incident-light meter shows a surface at its
  own reflectance: an 18% gray card at 18% of white, sRGB level 118. `normalized` shows a
  white surface at 2/π, which puts the card at 95. The 0.65 stops are the difference.
- *Partial adaptation.* Daylight is about 100,000 lux, sunset about 400 and the end of
  civil twilight about 3, or 15 stops. Making up for all of it would show noon and dusk
  alike. Photographers underexpose dusk for the same reason, and eyes adapt only in part.
  0.6 is a display choice within that practice, not a measured constant. At 0.8 Earth's sky
  toward a Sun 3° down was as bright as at noon (sRGB 124 and 125, 10° up). At 0.6 it is 80, and
  noon is within 3 levels of what it was.
- *View.* A level meter let the sky near a low Sun wash out, up to level 216 at Gale with the
  Sun at 14°. With all of the view counted, the ground would change by over two stops in one
  turn on Mars. A share of 0.75 keeps the glow's shape and colour and the ground readable. A sky darker
  than the ground never opens the exposure further.
- *Directions.* They lie in mirrored pairs, each at its own height and distance from the middle.
  In twilight most light is in a band at the horizon a few degrees high. Six rows of samples, as
  before, crossed it one after another while the camera tilted, and the exposure changed
  direction up to seven times in one tilt.
- *Other worlds.* A bright Moon or planet counts by the share of the picture it fills, weighed
  as the sky is: nothing at the edge and most in the middle. So it
  matters in a narrow view and hardly in a wide one. One below the horizon, behind another
  body or in shadow does not count.
- *Limit.* It sets how many stars a night shows. At 10 stops, the limit before stars had their true
  brightness, a star of magnitude 0 peaked at level 21 of 255, so a true night had next to none. Peak
  levels in a view 60° and 1080 rows high, with no air in front:

  | Limit | Magnitude 0 | 3 | 5 | 6 |
  | ---: | ---: | ---: | ---: | ---: |
  | 10 | 21 | 2 | 0 | 0 |
  | 13 | 69 | 12 | 2 | 1 |
  | **15** | **134** | **33** | **8** | **3** |
  | 17 | 242 | 70 | 25 | 12 |

  Fewer rows, or a wider view, spread a pixel over more sky, and a star in it is darker by as much.
- *Last light.* The glow left at the horizon is hundreds of times as bright as the sky overhead. So
  between 7 and 10 stops the share of the view falls from 0.75 to 0.2. A tilt would otherwise open up by 6 stops.

An 18% card facing up, seen from straight above, as sRGB levels read from rendered frames,
`normalized` → `automatic`:

| Sun | Earth | Mars | Titan | Moon |
| ---: | ---: | ---: | ---: | ---: |
| 60° | 89 → 118 (+0.8 stops) | 87 → 114 (+0.8) | 84 → 114 (+0.9) | 89 → 114 (+0.8) |
| 30° | 66 → 102 (+1.1) | 64 → 98 (+1.2) | 59 → 96 (+1.3) | 68 → 102 (+1.2) |
| 10° | 32 → 72 (+1.6) | 32 → 70 (+1.9) | 28 → 69 (+1.9) | 39 → 78 (+1.9) |
| 0° | 4 → 40 (+3.4) | 7 → 45 (+3.2) | 12 → 51 (+2.9) | 1 → 1 (+2.3) |
| −6° | 1 → 11 (+8.7) | 1 → 28 (+5.7) | 5 → 44 (+3.9) | 1 → 1 (+2.3) |

Below 10° the card is darker because the sky, not the ground, is then the bright part of the
place. Exposing for the card would make dusk look brighter than noon. Looking toward the
Sun it is darker still, to keep the sky from burning out.

Dusk on Mars and Titan stays bright longer than on Earth, toward the Sun most of all. Their air
scatters that light in these models, and exposure alone cannot tell it from day. The models are
calibrated in a later step of #212.

**Compensation** makes every automatic picture brighter or darker by a number of stops, as
the dial on a camera does:

```ts
renderer.setSolarExposurePolicy({ mode: 'automatic', compensation: 1 }); // twice as bright
```

It takes −10 to 10, is 0 by default, and also applies in open space.
View links and capture records keep it.

**Without air** the ground opens exposure by at most 2.3 stops. Nothing lights the ground in shadow
there, so more would only burn out sunlit peaks and other bodies in the sky. In the dark, with nothing
sunlit in the picture, it opens as in open space: the Moon has no stars by day over sunlit ground, and
has them by day in a picture of its black sky alone.

### Open space

A photograph of a sunlit planet has no stars, and one of empty sky has. So exposure opens fully only when
nothing sunlit is in the picture or near it. What counts as sunlit:

| In the picture | Counts |
| --- | --- |
| A planet, moon or small body | Its brightest lit part, less what an eclipse or a body in front takes. From half a pixel in radius, fully from five |
| Its air, and the twilight past the terminator | By its light |
| Rings, except in the planet's shadow | Yes |
| A spacecraft | As much as its model is drawn: from a radius of 2 pixels, where it starts to fade in, fully from 5. Less what an eclipse takes |
| The Sun | Out to 100 AU, until it is well behind a body. A body hardly larger than the Sun hides it enough in the middle of a total eclipse, and one that leaves a ring or a crescent never does |
| Markers, and a dot that stands in for a model too small to draw | No |

Exposure is already closed when such a thing enters. It closes over half the picture's height around the
frame, as a photographer shades a lens from a light just outside it. So nothing jumps, and no earlier frame
is remembered. It knows nothing of terrain at the camera: a mountain in front of a sunlit moon does not open it.
A catalog without a Sun stays at 0.

How fast it changes follows how fast the picture does. Largest change in one frame of 60 a second, at the viewer's own speeds
(`scripts/test-exposure-motion-webgl.mjs`):

| Move | Stops | Largest change |
| --- | --- | ---: |
| Past Earth's limb, 60° a second | 15 → 0 → 15 | 0.75 |
| Across Saturn's rings, 50° a second | 15 → 0 → 15 | 0.6 |
| Zoom on the Moon, 4× a second | 7.4 → 0 → 7.4 | 0.23 |
| Flight to a spacecraft from 50 km in a second | 15 → 0 | 5.5 |
| Sunset from orbit, a minute each second | 0 → 13.4 | 0.17 |
| Total eclipse, toward the Sun, ten minutes each second | 0 → 11.3 → 0 | 3.5 |
| Partial and annular eclipse | 0 | 0 |

With four times the frames each step is at most half as large, so none is a jump. The flight is quick because the
spacecraft grows from 2 to 5 pixels within three frames.

**Each view meters for itself.** An instrument in orbit and a main camera on the ground
stand in different light, and an instrument picture must not change with where the user
looks from. Which models are drawn is also decided at the instrument's own camera and image size. The spacecraft
that carries it is left out when the camera is inside its model. The two can therefore show the same surface at different brightness. For the
same exposure in both, use `normalized` or `fixed-reference`.

**In the viewer**, Display settings has an Exposure control: Automatic, Constant (`normalized`) or
Fixed, with stops. Automatic has a compensation slider of ±5 stops and a reset. It shows the mode that is in effect, also when a view link set it, and offers a way back to
Automatic. It is not a saved preference; view links carry it.

**What does not get brighter.** Ambient fill light and city lights are divided by the
multiplier, and enhanced stars never have it, so all three look as in `normalized`.
Annotations and as-is photographs keep their colours, so photographed ground can look
dark beside a brighter sky.

**Limits.**

- The meter does not know terrain shadows, clouds or relief at the camera. A mountain in front
  of the Moon does not hide it from the meter, which shows only in narrow views.
- The ground gets a little darker or brighter as the camera turns under a low Sun: by 1 to 1.8
  stops on Earth and Mars, with the Sun 14° up or lower. A turn has no steps.
- The Sun's disk follows the exposure with [its own curve](#exceptions-and-limits), so a
  low Sun looks whiter than in `normalized`.
- `shadow` and `flood` lighting are not metered. They show as in `normalized`, with its stars.
- In the middle of a total eclipse the picture opens by about 11 stops, and sunlight that grazes the edge of the Moon shows as a
  broken ring less than a pixel wide. There is no corona.
- A model that finishes loading while it is in view changes the exposure at once, as it changes the picture.
- The first frame inside an atmosphere takes about 20 to 40 ms longer, once. A jump in time or
  place can add up to 9 ms, playing through a sunset up to 3 ms, and a steady view 0.2 ms.
- Metered bodies are planets, moons, dwarf planets, asteroids and comets with a radius.

### Why not a histogram

Game engines usually meter the finished picture on the GPU, with a histogram
or an average, and ease toward the result over about a second
([Unreal](https://dev.epicgames.com/documentation/en-us/unreal-engine/auto-exposure-in-unreal-engine),
[Unity](https://docs.unity3d.com/Packages/com.unity.render-pipelines.high-definition@15.0/manual/Override-Exposure.html)).
SpaceEngine offers an automatic mode, with compensation keys, and a manual one
([users' notes](https://steamcommunity.com/app/314650/discussions/0/1639787494972613066)).
Cosmolabe calculates the light instead.

| | Calculated (here) | Histogram of the picture |
| --- | --- | --- |
| Same moment, same picture | Yes, also when seeking or capturing | Only if easing is off, and the result is used in the same frame |
| Speed | 0.1 ms of CPU in a steady view, up to 9 ms after a jump, 20 to 40 ms once | One or two GPU passes. Reading back to the CPU waits, or lags by a frame or more |
| Memory | A few small arrays | Buffers per view |
| Sees clouds, terrain shadows, relief, dark or bright ground | No | Yes |
| Steady while tiles, stars or labels load | Yes | No |
| Dark and bright ground | Stay dark and bright | Both drift toward gray |
| New kinds of light | Each has to be added to the meter | Counted by itself |

The first row decides it: a time, a link and a capture must always give the same picture.
A histogram would become the better choice if scenes came to depend on light the meter cannot
calculate, such as volumetric clouds, city light at night or deep canyons. It would then have to be
applied in the same frame, without easing. There should be only one meter, not two.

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

Someone who turns the star field on gets stars in every dark sky. True flux can show them only at an exposure that suits the dark:

| Star policy | Meaning |
| --- | --- |
| `physical-flux`, in `automatic` and `fixed-reference` | V magnitude against the Sun's −26.74, divided by the solid angle of the pixel, times the multiplier |
| `display-boost`, where nothing meters the light: `normalized`, `shadow` and `flood` lighting, and a catalog without a Sun in `automatic` | Magnitude 0 integrates to 0.6 CSS pixels of linear light at any exposure. Faded smoothly by a daytime sky |
| `display-boost`, **Enhanced stars** | The same, as an option, off by default, and not dimmed by day |

Turn the option on in Display settings, with `renderer.enhancedStars = true` or with `?enhancedStars=1`. View links carry it.

Physical flux is conserved across pixel ratio, field of view and position in the
frame. `fixed-reference` keeps it too, because comparing brightness is its purpose. At 0 stops it shows no
star, and Display settings says how many stops they need.

One pixel of a star holds at most 16,376, a quarter of the largest half float (65,504), so that samples, neighbours and bloom can add up.
Sirius gets there below about 0.45° of view at 15 stops and 1080 rows. Its flux is exact until then, and it is white long
before and after. The final pass reads light beyond the largest half float as white, whatever put it there.

Nothing fades physical stars by day. They are in the picture, far darker than the sky in front of them. The air
dims them once: the shell, drawn after them, multiplies what is behind it by its transmittance, by direction and
colour ([#219](https://github.com/AaronPlave/cosmolabe/issues/219)). That is within 5% of an integral along the
ray, from the zenith to the horizon and from the ground to orbit, and the edge of the shell is no step.
`scripts/test-star-visibility-webgl.mjs` checks it. `AtmosphereMesh.getDaytimeSkyBrightness` and `StarField.setSkyBrightness` are gone.

An instrument view draws stars at its own exposure.

### Metadata

`renderer.getSolarExposureMetadata()`, or `getExposureMetadata()` on the test hook:

| Field | Value |
| --- | --- |
| `policy` (`mode` is the same) | `automatic`, `normalized` or `fixed-reference` |
| `multiplier`, `stops` | Exposure, linear and in stops. In `automatic`, as metered for the last frame of the view asked for: `getSolarExposureMetadata('instrument')` for an instrument view |
| `response` | `peak-shoulder-0.8` |
| `unit` | `white-lambertian-normal-incidence=2/pi` |
| `starPolicy` | `display-boost` or `physical-flux`: what is drawn, which can be the first without the option |
| `rendering` | `display`: not a sensor simulation |
| `exposure` | Fixed mode: the multiplier in the former relative-solar-centre unit. Otherwise `null`. |
| `referenceDistanceKm` | 1 AU |

## Render-path inventory

| Path | Light | Display |
| --- | --- | --- |
| Globes, terrain, DSK, models | Three.js materials in the scene unit | Final pass |
| `AerialPerspective` | Adds linear haze to transmitted surface light in the same shader | With its surface |
| `AtmosphereMesh` | `2 / E` conversion at its body | Two draws: the light behind × RGB transmittance, then scattered light added. Final pass |
| `RingMesh` | Sunlit colour | Blended as if in sRGB, reading the buffer under it. Authored target. Final pass |
| `StarField` | Physical flux, or display boost as an option | Added as light, before the shells. Final pass |
| `SunVisual`, unresolved Sun core | Photosphere radiance through the atmosphere | Its own curve and limb profile, stored as the light that the final pass shows that way (exception) |
| `SunGlareEffect`, `BloomEffect` | Linear half-float sources | Shared response, added in display space (exception) |
| `InstrumentView`, window or full screen | Same materials, renderer and policy; metered at its own camera in `automatic` | Same response |
| Lines, labels, axes, sprites, frustums, markers | Authored display colours | `toneMapped: false`, drawn on the canvas after the final pass |
| Geographic vectors, rasters and observation drapes | Authored display colours, blended as if in sRGB | Authored target. Final pass |
| Grids and contours in a surface shader | Authored display colours, blended as if in sRGB | Stored as the light that shows them. Final pass |
| Mission-site `surfaceTiles` | Baked photogrammetry under a full ambient light | As-is: authored target, no exposure. Final pass |
| Photographs and rasters shown as-is | Source pixels | As-is: authored target, with haze and scene light over it. Final pass |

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
- **As-is colours** come back within one 8-bit level, at any exposure. The 8-bit target
  rounds after each layer, so a stack of haze and drapes can lose up to one level.
- **A plugin's own object inside an atmosphere** gets no haze: the shell is drawn behind it.
  Haze acts on what lies beyond the atmosphere, and on bodies, terrain and models.
- **Without a copy to read**, a drape is exact over black and mid-grey and close between.
- **A distant unresolved Sun** fades with distance in `automatic` and `normalized` too: in a small canvas
  it is hard to see beyond about 10 AU without glare. That is unchanged here.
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

## Migration notes

- **The default is now `automatic`.** Pass `{ mode: 'normalized' }` for the former look.
  Views in open space do not change while anything sunlit is in or near them.
- A shared view carries its exposure. One made before, without it, opens in `normalized`
  and looks the same. Catalogs, viewpoints and scripts carry none and open in the default.
- `{ mode: 'legacy-observer-adapted' }` is still accepted and means `normalized`.
  The former camera-distance adaptation is gone: seen from the outer solar system,
  an inner planet's haze is no longer brightened. Metadata reports `normalized`.
- `{ mode: 'fixed-reference', exposure }` still works and is deprecated. It is
  divided by 5760.9, the former 1 AU exposure. Use `multiplier` or `stops`.
- Fixed mode now dims surfaces.
- **Stars have their physical brightness in `automatic` and `fixed-reference`.** `normalized`, the `shadow` and `flood` lighting
  modes and catalogs without a Sun keep the brighter ones, faded by day, so a view shared before looks as it did.
  `enhancedStars` draws them everywhere, by day too.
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
- A plugin's own shader may be GLSL ES 3.00 or 1.00. WebGL refuses 1.00 shaders while a
  photograph, drape or ring is in view, so they are translated when compiled. If one cannot be
  translated, the console says so and the object is missing from those views.
- A plugin that draws to the canvas itself must do so after the renderer's frame. During
  the scene passes the scene buffer is bound.

## Checks

```sh
npm run build
export CHROMIUM_PATH=/usr/bin/chromium CL_CHROMIUM=/usr/bin/chromium
node scripts/test-display-path-webgl.mjs         # response, dither, invariance, umbra, overlays, instrument
node scripts/test-automatic-exposure-webgl.mjs   # gray card, no steps, seek and replay, unchanged parts, instrument view, view directions
node scripts/test-exposure-motion-webgl.mjs      # exposure on drawn frames while the view moves, and as a spacecraft appears
node scripts/test-star-visibility-webgl.mjs      # stars by day and night, narrow views, every policy; the Sun's width
node scripts/capture-exposure-scenes.mjs gale    # real scenes in several modes, with a dev server running
node scripts/atmosphere-reference.mjs            # Earth's air against an independent path tracer
node scripts/test-scene-buffer-webgl.mjs         # memory steps and recovery, 8-bit storage, authored colour, missing half floats
node scripts/test-sky-irradiance-webgl.mjs       # displayed sky/ground equals the physical ratio
node scripts/test-atmosphere-twilight-gpu.mjs    # gradients, contours, umbra
node scripts/test-starfield-webgl.mjs            # flux integral and exposure sweep
```

`capture-exposure-scenes.mjs` draws the viewer as people see it, with stars, antialiasing and
bloom. `--test-mode` turns those off. A picture is marked `incomplete` when something it needs is
missing, which fails the run, and `finer-imagery-pending` when only sharper tiles are still loading.
Its JSON has the pose, field of view, time, exposure, terrain and display settings.
[The scene set](validation/212/scene-set.md) is the small group of real places shot at every stage of #212.

Set `CL_DISPLAY_BASELINE` to another built checkout to compare the airless Moon,
annotations and an as-is photograph with it.

`VR_SOLAR_EXPOSURE=paired VR_CAPTURE_ONLY=1 node scripts/visual-regression.mjs`
captures the reference scenes in the default and the fixed policy, with the metadata beside each image.

[`docs/validation/212/stage-poses.json`](validation/212/stage-poses.json) holds the
before-and-after views: `node scripts/capture.mjs batch --requests docs/validation/212/stage-poses.json`.

**Real GPU measurements are required before #497 merges**, and none exist yet. On a
desktop machine, build this branch and a checkout of its merge base, then run
`node scripts/benchmark-scene-buffer.mjs --headed --baseline /path/to/base/checkout` with
nothing else drawing, at least three times. Record the renderer it prints, the median
and p90 per scene (`photo` and `drape` use the second target), and GPU memory from the system's own tool. Repeat once on a phone
with `?diagnostics=startup`, watching for a page reload.

`node scripts/benchmark-scene-buffer.mjs --headed` (after `npm run build`) measures frame time and buffer
memory on this machine, with a photograph and with drapes in view as well. Add `--baseline /path/to/built/checkout` to compare with
another version. Check the renderer it prints: timings from a software renderer say
nothing about a GPU.
