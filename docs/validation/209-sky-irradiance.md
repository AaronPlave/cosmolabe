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
| Slope 30°, sunward | 1.23 / 1.22 / 1.00 | 1.66 / 1.65 / 0.97 | 1.28 / 1.27 / 0.94 |
| Slope 30°, anti-Sun | 1.07 / 1.06 / 1.00 | 0.56 / 0.57 / 0.97 | 0.73 / 0.73 / 0.94 |
| Wall, sunward | 1.17 / 1.19 / 0.54 | 1.78 / 1.85 / 0.52 | 1.09 / 1.11 / 0.50 |
| Wall, anti-Sun | 0.98 / 1.01 / 0.54 | 0.30 / 0.32 / 0.52 | 0.39 / 0.40 / 0.50 |
| Wall, cross-Sun | 0.94 / 0.94 / 0.54 | 0.69 / 0.70 / 0.52 | 0.60 / 0.60 / 0.50 |
| Overhang 120°, sunward | 0.78 / 0.77 / 0.27 | 1.19 / 1.20 / 0.26 | 0.66 / 0.66 / 0.25 |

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

The isotropic and directional variants cost the same GPU time to within measurement noise (see Cost below), so the directional term is the default.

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

## Shadows, eclipses and baked imagery

The WebGL test renders a plane and a model through the production shader hooks. It renders into a linear float target, with no ambient light and no haze between the camera and the plane. It checks:

- **The two terms add up:** direct + sky = total, with nothing else on screen.
- **Sky light matches the lookup table:** the measured sky light equals the table to within 5% for flat ground, a sunward wall and an anti-sunward wall. On Earth at Sun 30°, the blue channel gives 0.0198 for the sunward wall and 0.0167 for the anti-sunward wall.
- **Terrain shadow on models:** terrain-shadow visibility 0 removes exactly the model's direct Sun and keeps its sky fill.
- **Terrain shadow on surfaces:** terrain solar shadows on surfaces scale only the direct terms, so ground in shadow keeps its sky fill. The Gale low-Sun and sunset rows show it.
- **Eclipse:** a planetary eclipse removes Sun and sky light together.
- **Night:** there is no sky light at night.
- **Baked pixels:** illumination-baked pixels are unchanged.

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

GPU time comes from timer queries at 1920×1080, as the median of five interleaved rounds of 15 frames, on an Apple M4 Max (Chrome, ANGLE Metal).

| Ground view | No sky light | Uniform sky | This PR |
| --- | ---: | ---: | ---: |
| Gale #417 pose, midday | 12.6 ms | 13.9 ms | 15.3 ms |
| Jezero #417 pose, midday | 3.14 ms | 3.78 ms | 3.85 ms |
| Earth eye level, sunward | 4.75 ms | 5.49 ms | 4.62 ms |

The sky term adds roughly 0.6 to 2.6 ms of whole-frame time at 1920×1080. The run-to-run spread is about 1 ms, which is larger than any consistent difference between the two sky models: the directional model was slower at Gale and faster at Earth.

The synthetic 1920×1080 surface quad in the WebGL test adds 0.04 ms on the GPU (0.84 vs 0.80 ms). Under SwiftShader, the constrained software configuration, it adds 12 ms to a 170 ms frame; a second run that shared the CPU with another browser measured 33 ms.

Building the lookup table costs, per atmosphere:

| Configuration | Build time |
| --- | ---: |
| M4 Max, after shader compilation | 5 to 6 ms |
| M4 Max, first build including shader compilation | 140 to 240 ms |
| SwiftShader | 150 ms |

No mobile GPU was available for this run.

## Reproduce

```sh
npm run test:sky-irradiance:webgl                 # SwiftShader; CL_SKY_GPU=1 for the local GPU
npm --prefix apps/viewer run dev -- --host 127.0.0.1 --port 5296
node scripts/capture-sky-irradiance.mjs http://127.0.0.1:5296 /tmp/sky-irradiance-captures
```
