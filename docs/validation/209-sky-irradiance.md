# Atmospheric sky light on surfaces and models (#209)

Terrain, globes and vehicle models under an atmosphere now receive two incident terms from the shared atmosphere model:

- the direct Sun, attenuated along its path through the atmosphere;
- diffuse light from the sky. It depends on which way the surface faces.

Both are in the units of the Sun light the materials already use. Illumination-baked imagery receives neither. Airless bodies are unchanged.

## How the sky term is computed

Each atmosphere builds one extra lookup table when it is created. For every Sun elevation and altitude, the build does two things:

1. It integrates the sky radiance the visible sky is drawn from, over the upper hemisphere. That radiance covers single scattering with the shell's phase functions plus the multiple-scattering table.
2. It projects the result onto order-2 spherical harmonics. The projection is convolved with the cosine falloff (Ramamoorthi and Hanrahan 2001).

In a frame with the Sun's azimuth on one axis the sky is mirror-symmetric, so six RGB terms remain. Per fragment, this costs six texture reads and a few multiplies. [SkyIrradianceLUT.ts](../../packages/three/src/SkyIrradianceLUT.ts)

The first version of this PR used one horizontal value and assumed a uniform sky, scaling by (1 + cos tilt)/2. A 4096-direction reference integral of the same radiance shows that model is wrong where it matters most. On Mars at a 10° Sun, a sunward wall gets 1.78× the horizontal sky light and the opposite wall 0.30×; the uniform-sky model gives both 0.52×. Earth's thin sky is brightest near the horizon, so walls and slopes there receive more sky light than flat ground, not less.

The table gives each receiver's sky light as a fraction of the light on flat ground. In each cell, the first value is the reference integral, the second is this PR's lookup table, and the third is the uniform-sky model it replaces.

| Receiver | Earth, Sun 30° | Mars, Sun 10° | Titan, Sun 10° |
| --- | --- | --- | --- |
| Slope 30°, sunward | 1.23 / 1.22 / 1.01 | 1.66 / 1.64 / 0.97 | 1.28 / 1.27 / 0.94 |
| Slope 30°, anti-Sun | 1.07 / 1.07 / 1.01 | 0.56 / 0.57 / 0.97 | 0.73 / 0.73 / 0.94 |
| Wall, sunward | 1.17 / 1.19 / 0.54 | 1.78 / 1.82 / 0.52 | 1.09 / 1.10 / 0.50 |
| Wall, anti-Sun | 0.98 / 1.01 / 0.54 | 0.30 / 0.32 / 0.52 | 0.39 / 0.39 / 0.50 |
| Wall, cross-Sun | 0.94 / 0.94 / 0.54 | 0.69 / 0.70 / 0.52 | 0.60 / 0.60 / 0.50 |
| Overhang 120°, sunward | 0.78 / 0.76 / 0.27 | 1.19 / 1.17 / 0.26 | 0.66 / 0.65 / 0.25 |

Both ratios are taken against the reference integral's flat-ground value. An earlier revision of this table showed 1.85 for the Mars sunward wall, copied from an earlier build. The current build gives 1.82, which is consistent with the reported worst Mars error of 0.05.

The largest error tested is measured as a fraction of the light on flat ground, across 11 orientations and Sun elevations from 60° to −3°:

| Body | This PR | Uniform-sky model |
| --- | ---: | ---: |
| Earth | 0.08 | 0.94 |
| Mars | 0.05 | 1.31 |
| Titan | 0.02 | 0.62 |

The worst remaining cases are on Earth:

- **Overestimate for flat ground:** horizontal surfaces get +6 to 8% too much light. This is an artefact of fitting a sky that stops sharply at the horizon with only six terms.
- **Downward-facing surfaces:** they receive 5 to 8% of the flat-ground value, where the reference gives none.

Neither affects how a sunward surface ranks against an anti-sunward one. Extra fitting terms would add texture reads for these few percent.

The directional term is the default. Its cost is measured under Cost below.

## Altitude and what is left out

The sky term covers light from the sky above the receiver's horizontal plane. It falls smoothly to zero at the top of the atmosphere shell, and the shader stops evaluating it above the shell.

A 201-step altitude sweep found no step larger than the atmosphere's own falloff. On Earth with the Sun at 30°, horizontal sky light runs:

| Altitude | Horizontal sky light |
| ---: | ---: |
| 0 km | 0.0328 |
| 20 km | 0.0032 |
| 40 km | 0.0003 |
| 100 km (shell top) | 0 |

Three sources of light are deliberately left out:

- light from the atmosphere below an elevated receiver's horizon;
- light reflected by the ground ("ground bounce");
- light reflected by the planet onto spacecraft above the shell.

These belong together. Adding only the atmospheric part would make a vehicle's underside glow while leaving out the larger ground reflection. Ground reflection remains a follow-up.

## Which atmosphere lights a model

A model is lit by an atmosphere chosen by where it physically is, not by catalog ancestry:

- **Inside a shell:** that atmosphere. A landed rover gets Mars, day and night.
- **Outside every shell:** an atmosphere only if the model's straight ray to the Sun passes through that shell. This covers a spacecraft behind Earth's limb, and the Moon during a lunar eclipse.
- **Otherwise:** none. A lunar orbiter is no longer lit through Earth's atmosphere just because the Moon's parent is Earth.

Once chosen, an atmosphere is kept while the model stays within two shell radii of the planet. An orbit that crosses the terminator therefore recompiles the model's shaders at most once, not twice per revolution. While the model is outside the shell, the shader still leaves the Sun unattenuated wherever the solar ray misses the gas, and adds no sky light.

For models, the direct Sun gets extinction only, including limb paths that start outside the shell. Whether the planet blocks the Sun is left to the model's existing eclipse shadow, which models the finite Sun and its penumbra. The binary reference-sphere test that surfaces use no longer overrides it.

[UniverseRenderer.ts](../../packages/three/src/UniverseRenderer.ts) `modelAtmosphere` makes the selection. [scripts/test-model-atmosphere.mjs](../../scripts/test-model-atmosphere.mjs) checks it in the live viewer, and the vitest suite checks the geometry, including an Earth spacecraft crossing the shell boundary:

| Case | Result |
| --- | --- |
| Curiosity at Gale, catalog epoch and half a sol later | Mars, both times |
| ISS over one 93-minute orbit, sampled each minute | none on the dayside, Earth from the limb crossing onward; 1 recompile |
| LRO over 2 hours in a scene where Earth has an atmosphere | none; 0 recompiles |

## Shadows, eclipses and baked imagery

The WebGL test renders a plane and a model through the production shader hooks. It renders into a linear float target, with no ambient light and no haze between the camera and the plane. It checks:

- **The two terms add up:** direct + sky = total, with nothing else on screen.
- **Sky light matches the lookup table:** the measured sky light equals the table to within 5% for flat ground, a sunward wall and an anti-sunward wall. On Earth at Sun 30°, the blue channel gives 0.0198 for the sunward wall and 0.0167 for the anti-sunward wall.
- **Terrain shadow on models:** terrain-shadow visibility 0 removes exactly the model's direct Sun and keeps its sky fill.
- **Terrain shadow on surfaces:** terrain solar shadows on surfaces scale only the direct terms, so ground in shadow keeps its sky fill. The Gale low-Sun and sunset rows show it.
- **Eclipse:** a planetary eclipse removes Sun and sky light together.
- **Night:** there is no sky light at night.
- **Baked pixels:** illumination-baked pixels are unchanged.
- **Model penumbra:** a model 10 km up while the Sun sets behind the planet. The eclipse shadow is the planet, and the receiver is a sunward wall. Its direct Sun falls continuously and monotonically to zero. Relative to 1° above the limb it is 0.17 at 0.5°, 0.004 at the limb and 0 by 0.2° below. Extinction follows the ray to the Sun's centre. Below the limb that ray integrates through the solid planet at ground density, so the penumbra's upper limb, which passes higher, is underestimated. This is a documented approximation, not an exact penumbral extinction.

## Texture units

The sky table is one more fragment sampler. Mars terrain with imagery and #205 shadows was already at 16, the limit on this GPU (and WebGL 2's minimum), so the sky table pushed it to 17:

- Ingenuity failed to link.
- Gale terrain lost its shadows.

The fix: a body without rings compiles the ring lookup out (`COSMOLABE_NO_RING_MAP`), and the program cache key includes this. A ringed body sets its ring up when the scene is built: it compiles the ring variant with a transparent 1×1 stand-in, and the loaded texture later replaces the stand-in's uniform value. Materials compiled before the texture arrives therefore stay valid, and no material needs invalidating when it does.

[scripts/test-texture-units.mjs](../../scripts/test-texture-units.mjs) reads every linked program in the live viewer. It counts active sampler elements (arrays per element) against `MAX_TEXTURE_IMAGE_UNITS` and fails on any link or shader error. It also checks that the programs draw:

| Scene | Most units in one program | Also checked |
| --- | ---: | --- |
| Gale, #205 shadows on | 15 / 16 | Shadows draw at a 1.6° Sun (visibility debug view), before and after toggling |
| Jezero + Ingenuity, shadows on | 16 / 16 | The same at 2.5° |
| Saturn | 6 / 16 | The ring variant is compiled with AP, and the loaded ring texture is bound |
| Earth, GIBS overlays | 6 / 16 | Room remains for a full overlay stack |

**Gale shadows.** At the #417 Gale pose, terrain shadows are absent on `main` as well until the Sun is about 4° above the horizon. At 2°, `main` darkens 30% of the frame's pixels by more than 30%; this branch darkens 0.75%. The cause is the sky light: on Mars at that Sun, sky light on the ground is several times the direct Sun, so shadowed ground stays visible. The overall change the shadows make to the frame is about the same in both (0.7–0.8 grey levels on average).

**Overlays.** On terrain that is not a cube sphere, each imagery overlay is one sampler. The overlay limit is now the lower of 10 and what the rest of the tile program leaves free: map, dfgLUT, the Sun shadow map, the three atmosphere tables (+ ring), and the nine #205 clipmap samplers. Turning #205 shadows on at run time hides the overlays added last that no longer fit, with a warning. The count of reserved samplers is a fixed tally, and the script checks that it is never below the measured count. Cube-sphere imagery pages layers through one texture array, so it is unaffected. Jezero has no headroom left: general sampler budgeting, and packing the static atmosphere tables into one atlas, are follow-up work (#428).

**Update (#428).** The #205 clipmap now samples three atlases instead of nine textures: one for every level's heights, one for their horizon maps, and one for the horizon maps copied before a site move. Each level keeps its own tile, resolution and filtering, and reads clamp half a texel inside the tile, so a tap reads what it read from a texture of its own. A completed level reaches its tile with one GPU copy, as large as the level, and the atlas keeps no CPU copy once allocated. Memory and uploads therefore match a texture per level: in a node benchmark of the default four 256-texel levels, `main` and this branch both hold 8 MiB of level data on the CPU and send eight 1 MiB uploads for a build and a site move, and take the same CPU time (73–80 ms for all four levels, within run-to-run noise). The atlases are up to twice the largest level on a side; a configuration whose atlas exceeds the device's `maxTextureSize` leaves shadows off with a stated reason. Counted from the samplers each program declares, and with the atmosphere atlas below, Jezero should drop from 16 to 8 units and Gale from 15 to 7. `scripts/test-texture-units.mjs` fails if either terrain program uses more than 14 of WebGL 2's 16, whatever the GPU's own limit.

The texture budget (`packages/three/src/TerrainTextureBudget.ts`, `TerrainManager.reconcileTextureBudget`) is preventive. Before a tile program compiles, the budget counts its base samplers: imagery, its own maps, three.js's dfgLUT and the Sun's shadow map, and the atmosphere. It takes the largest of a feature estimate, every tile variant compiled so far, and the linked program's own count, which is a check rather than the source. #205 shadows are compiled into a tile program only while that base and their three units fit, and each material checks its own samplers too, so a richer variant never links over the limit. A change in features recompiles the loaded tiles with or without shadows: turning a uniform off would not free its units. Overlays get what is left, and those switched off for want of units are marked in the imagery panel. The Display panel names each body whose chosen shadows do not fit. [`scripts/test-terrain-texture-budget-webgl.mjs`](../../scripts/test-terrain-texture-budget-webgl.mjs) links a real TerrainManager's tile programs under WebGL with the limit cut below what they ask for, and checks that every program links, never with shadows that do not fit, through a late ring map and a richer variant.

**Update (#428): atmosphere atlas.** Aerial perspective now reads the three static atmosphere tables through one sampler. The transmittance (256×64), multiple-scattering (32×32) and sky-irradiance (384×16) tables are copied texel for texel into one 384×80 half-float atlas (`packages/three/src/AtmosphereLUTAtlas.ts`), built once with the tables in the `AtmosphereMesh` constructor. Transmittance and multiple scattering sit side by side in the bottom row, and sky irradiance above them. Programs that aerial perspective is injected into (terrain, globe and model materials) compile the `COSMOLABE_ATM_ATLAS` variant when their uniforms carry the atlas, and the program cache key gains `_atlas`. Each read clamps half a texel inside its table, as clamp-to-edge does at the table's own border, so filtering never reaches a neighbouring table. Aerial perspective drops from three units to one, and model lighting from two to one. The sky shell, the sky-view LUT and the Sun keep the separate tables. [`scripts/test-atmosphere-lut-atlas-webgl.mjs`](../../scripts/test-atmosphere-lut-atlas-webgl.mjs) checks, for Earth and Mars, that the atlas holds every table texel for texel. It also renders a globe, terrain and a model with both variants, checks that their float pixels match, and checks that the linked atlas programs use two fewer units (one fewer for models).

## Ground-level captures

[`scripts/capture-sky-irradiance.mjs`](../../scripts/capture-sky-irradiance.mjs) renders each row three times at the same camera, epoch, exposure, terrain and imagery, by recompiling the same materials:

- **No sky light:** the sky line removed, as on `main`.
- **Uniform-sky model.**
- **This PR.**

The script applies the pose once and freezes playback. It waits for streamed terrain to finish, judged by coverage and idle state. Between variants it checks that the epoch, the camera and the exposure did not move. It also reads back the linked shaders, to check that each variant really compiled.

Mars uses the #417 Gale and Jezero ground poses ([shared module](../../scripts/lib/mars-ground-poses.mjs)). Gale is held fixed to the ground while the epoch moves through one afternoon. The viewer's default exposure policy and terrain-shadow mode are used.

![Gale through one afternoon, Curiosity seen across the Sun's azimuth, and Jezero](209-sky-lighting-mars.jpg)

![Earth at eye level, the climb through the atmosphere, and the Titan and Moon controls](209-sky-lighting-earth-controls.jpg)

![Curiosity at 7 m with the Sun at 15°: no sky light, uniform-sky model, this PR](209-rover-low-sun.jpg)

The table gives median linear luminance of the lower half of each frame, which is mostly ground, for the three variants.

| Row | Sun | No sky light | Uniform sky | This PR |
| --- | ---: | ---: | ---: | ---: |
| Gale #417 pose, midday | 60.2° | 0.144 | 0.168 | 0.168 |
| Gale, low Sun | 15.0° | 0.032 | 0.045 | 0.045 |
| Gale, sunset | 0.0° | 0.0006 | 0.0040 | 0.0040 |
| Gale, twilight | −4.0° | 0.0003 | 0.0012 | 0.0012 |
| Gale, night | −25.0° | 0.0003 | 0.0003 | 0.0003 (identical frames) |
| Curiosity at 7 m, low Sun | 15.0° | 0.014 | 0.021 | 0.021 |
| Jezero #417 pose, midday | 85.2° | 0.058 | 0.067 | 0.067 |
| Jezero, low Sun | 15.0° | 0.009 | 0.014 | 0.014 |
| Earth eye level, sunward | 30° | 0.025 | 0.026 | 0.026 |
| Titan control | 30° | 0.047 | 0.065 | 0.065 |
| Moon control | 30° | 0.127 | 0.127 | 0.127 (identical frames) |

Medians of mostly flat ground match between the two sky models by construction: for an upward-facing surface they are the same number. The directional model differs on slopes, walls and the rover's faces, and the 10th-percentile shadow values diverge there. The rover crop above shows the shaded side picking up warm fill.

Daylight stays daylight, and dust keeps its colour. The sky term lifts and warms shaded ground and the rover's shaded side, and brings back terrain that the Sun-only renderer leaves black at sunset and in civil twilight. At night, with the Sun at −25°, every variant is identical. On the airless Moon the three variants are identical byte for byte, and no sky term is compiled.

Titan's surface view shows blocky colour regions in the visible sky that are identical on the previous branch state. The visible sky is not changed by this PR. They are recorded below for #134.

Qualitative references: [Curiosity Mastcam approaching Dingo Gap](https://science.nasa.gov/resource/curiosity-mars-rover-approaches-dingo-gap-mastcam-view/), the same reference #417 used. It differs in pose, detector and dust conditions and is not a pixel target.

## Why the daytime sky and ground still look dark

> Measured before #212. Point 2 is resolved: sky and ground now share one unit and
> response, and the displayed ratios equal the physical ones. See the
> [exposure contract](../exposure-policy.md). Points 1 and 3 still apply.

The sky light and the visible sky come from one shared atmosphere model. Each part of the darkness was measured separately, in linear units before display.

### 1. The atmosphere presets are optically thin (#134 / #208)

| Body | Vertical extinction (green) | Diffuse share, Sun 60° | Diffuse share, Sun 30° | Typical real conditions |
| --- | ---: | ---: | ---: | --- |
| Earth | 0.09 | 4.5% | 7.3% | Close to Rayleigh scattering with almost no aerosol. Clear-sky broadband diffuse fractions at high Sun are typically 10 to 20%. |
| Mars | 0.18 | 15% | 22% | Gale dust optical depth is typically 0.4 to 1, where diffuse light becomes a large share of the total. |
| Titan | 0.35 | 19% | 29% | Huygens found the surface lit mostly by diffuse light. |

These shares are all low against reality. Raising aerosol and haze loading belongs to the presets. Because the lookup table is built from the same model, any preset change flows into this sky light automatically. Changing coefficients here to compensate would break that link.

The phase functions were checked as well. The sky term uses the shell's convention, in which a negative asymmetry factor puts the bright aureole sunward. On Mars at a 10° Sun, the horizon 5° above the ground is 12 times brighter sunward than anti-sunward.

### 2. The sky and the ground are displayed with different gains (#212)

- **The visible sky:** sky and haze pass through `radianceToDisplay`, a Reinhard curve with exposure 1/E. In that mapping, a white surface lit by the Sun at normal incidence would display at 0.23.
- **Lit materials:** they use a Sun light of intensity 2 with a Lambertian surface (reflected light = albedo/π × irradiance), so the same surface displays at 0.64.

The sky is therefore shown at about 0.47× its physical brightness relative to the ground.

| Scene | Horizon sky ÷ lit ground of albedo 0.25, physical | As displayed |
| --- | ---: | ---: |
| Earth, Sun 60° | 0.57 | 0.26 |
| Earth, Sun 30° | 0.91 | 0.42 |
| Mars, Sun 30° | 1.23 | 0.55 |

The measured zenith pixel matches this mapping. At Earth eye level with the Sun at 30°, the predicted linear display value is 0.005 and the measured one is 0.006.

The `fixed` exposure policy normalizes to 1 AU. Materials are not dimmed with distance, so under that policy the sky at Mars is dimmed by another factor of 0.43.

This is a property of the shared display pipeline, not of incident lighting. It changes every atmosphere golden. It is left for #212, which owns the HDR and exposure path. A sky-only multiplier here would fix one screenshot and break both the consistency between ground light and sky and the twilight and night behaviour.

### 3. Eye-level Earth frames also show ocean and distant ground through haze

The haze in front of distant ground is correct, but in these frames it hides most of the ground light.

## Cost

### Method

Each scene holds the camera, epoch, resident terrain and imagery fixed. The figure is synchronized frame throughput: 30 back-to-back whole frames after 10 warm-up frames, ended by a 1-pixel `readPixels`.

The timings are the median of nine rounds, with the variant order rotated each round; the range across rounds is in brackets. The run is on an Apple M4 Max with Chrome and ANGLE Metal, reproduced with `SKY_PROFILE=1` (see Reproduce).

Timer queries are not used. On this stack, identical batches of the main body pass measured anywhere from 15 to 135 ms, and the Gale whole-frame median moved from 9.5 to 17.7 ms between runs. The timer-query table in the previous revision (Gale 12.6 → 15.3 ms) therefore overstated both the frame time and the increment. A throughput figure still bounds GPU time from above, and the CPU share is identical across shader variants.

### Results

| Scene (draws, triangles) | Resolution | No sky line | This PR | Increment | Sky evaluated 4× |
| --- | --- | ---: | ---: | ---: | ---: |
| Gale #417 pose (66, 0.70 M) | 1920×1080 | 3.69 [3.47–4.23] | 4.21 [4.08–4.91] | +0.52 | 5.48 |
| Gale #417 pose | 1280×720 | 2.82 [2.52–3.32] | 3.12 [2.85–3.65] | +0.30 | 4.04 |
| Jezero #417 pose (105, 0.73 M) | 1920×1080 | 9.36 [8.96–9.78] | 9.50 [9.07–9.84] | +0.14 | 9.87 |
| Jezero #417 pose | 1280×720 | 8.84 [8.58–9.25] | 9.05 [8.77–10.06] | +0.21 | 9.12 |
| Earth eye level, sunward (2, 0.09 M) | 1920×1080 | 0.253 | 0.290 | +0.04 | 0.377 |
| Earth eye level, sunward | 1280×720 | 0.183 | 0.210 | +0.03 | 0.253 |

All times are in ms per frame.

The worst case is Gale at 1080p: +0.52 ms, a 14% increase, with the whole frame at 4.2 ms. Jezero's frame is about 9 ms and bound by other work, so the sky term barely shows. The Earth view matches the synthetic quad in the WebGL test: +0.04 ms at 1080p.

### Why Gale costs more than the quad

The sky term's cost scales with the number of lit fragments shaded, not with draws or setup. Two measurements show it:

- **Per evaluation:** the 4× variant adds about 0.42 ms per extra evaluation at Gale and 0.03 ms at Earth eye level, at the same resolution.
- **Texture reads:** a variant with the six LUT reads replaced by arithmetic measured 4.22 ms at Gale, the same as the full term.

So Gale shades many more lit fragments per pixel than a single full-screen quad, in a heavier shader. Its 66 draws include terrain LOD overlap and the globe beneath the terrain. Each sky evaluation there costs about 14 times what it costs on the quad. The cost falls with resolution (+0.30 ms at 720p), as fragment work should.

### Changes made

- **Sky weight zero:** when the sky weight is zero (the `direct` debug mode), the shader now returns before any lookup. When no Sun light reaches the fragment (Flood, Sun off), the lookup is skipped by a uniform-coherent branch.
- **Fully acquisition-lit fragments:** the lookup is skipped where the fragment is fully acquisition-lit (as-is imagery, or layered overlays with no relit share). Partly baked or partly transparent overlays still evaluate it.
- **One atlas coordinate:** the six atlas reads now share one computed coordinate.

The early return measured 4.13 ms at Gale against 4.21 ms for the full term, which is within the spread. No Sun-elevation cutoff was added, so twilight is not clipped.

### Evaluated and not adopted

- **Pretransforming the Sun and camera on the CPU:** this would move the frame-constant Sun and camera into planet space on the CPU. An exact in-page variant measured no gain: Earth 0.287 vs 0.290 ms, and Gale was slower (4.84 ms), probably from the extra uniforms. It would also change the uniform contract that six GPU harnesses set directly.
- **Sharing the surface point and Sun geometry across the three functions:** compilers inline these functions, and a separate evaluation costs 0.42 ms at most (the 4× slope, whose inputs are deliberately distinct). There is no evidence that sharing would pay off.
- **Per-vertex or per-tile coefficients:** not warranted at +0.3 to 0.5 ms with frames of 4 to 9 ms. The final per-fragment SH evaluation is kept for normal maps and steep slopes.

### Lookup-table build and other configurations

| Configuration | Build time per atmosphere |
| --- | ---: |
| M4 Max, after the build shader is compiled | 5 to 9 ms |
| M4 Max, first build including shader compilation | 140 to 240 ms |
| SwiftShader | 150 ms |

The build program is compiled once and shared by every atmosphere. A scene with several atmospheres therefore pays one compilation, plus about 5 ms per atmosphere. The solar-system catalog has five, so about 25 ms after compilation. Building lazily for inactive atmospheres was not warranted at that cost.

Under SwiftShader, the constrained software configuration, the 1920×1080 quad goes from 170 to 182 ms. No mobile or other constrained real GPU was available, so mobile cost remains unmeasured.

## Reproduce

```sh
npm run test:sky-irradiance:webgl                 # SwiftShader; CL_SKY_GPU=1 for the local GPU
npm --prefix apps/viewer run dev -- --host 127.0.0.1 --port 5296
node scripts/capture-sky-irradiance.mjs http://127.0.0.1:5296 /tmp/sky-irradiance-captures
SKY_PROFILE=1 node scripts/capture-sky-irradiance.mjs http://127.0.0.1:5296 /tmp/sky-profile   # cost table above
node scripts/test-model-atmosphere.mjs http://127.0.0.1:5296                                     # model atmosphere selection
node scripts/test-texture-units.mjs http://127.0.0.1:5296                                        # linked sampler budget, shadows, rings
```
