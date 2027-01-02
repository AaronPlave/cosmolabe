# Solar photosphere and optical glare

The catalog body named `Sun` uses `SunVisual` rather than a yellow, textured
emissive body. Other stars retain their existing material and texture path. The physical
sphere remains in the normal body positioning, picking and tracking system, at
its catalog radius even when `minBodyPixels` is nonzero.

The optical pass currently supports the one canonical `SunVisual` created for
the body named `Sun`. Multi-star catalogs still render their other stars through
the generic emissive/bloom path; they do not register additional solar optical
sources. The map-shaped internal API is not a multi-photosphere contract.
Generalizing it requires a separate source/mask transform and source target for
each photosphere (including overlapping resolved/unresolved sources), with a
two-source occlusion regression before enabling that feature.

The disk uses a broadband linear limb-darkening profile, `0.4 + 0.6 * mu`, and
warm-white linear HDR radiance `(3.2, 3.08, 2.88)`. `mu` is the normal/view cosine
at the actual sphere surface, including perspective at close range. Direct solar
and scattered atmospheric radiance use the scene's one unit and exposure, described
in the [exposure contract](exposure-policy.md). The photosphere has its own display
curve, `0.94 c / (c + 2)` per channel. The shared response would ease a low,
reddened Sun to white: with the Sun 0.3° up on Earth its centre would be (255, 255, 254), and with this curve it is (255, 246, 130). The resolved disk applies its limb profile after that curve
to preserve visualization contrast. Without this the whole disk would be nearly
flat. Low-contrast procedural granulation
fades in between 512 and 1400 physical pixels, with derivative filtering to avoid
aliasing. It is illustrative surface detail, not an epoch-specific observation,
and does not affect the HDR source used for glare.

`SOLAR_LAYER` draws the disk after atmosphere shells while retaining the opaque
body depth buffer. The nearest intersected atmosphere supplies its existing RGB
transmittance LUT and density profiles; transmission is applied before both the
disk response and optical glare. Through air the disk covers the sky only as far as it is itself bright, fully at its centre.
The dark limb of its profile would otherwise cut a grey edge, darker than the sky, into the glow around it.
The shell draws first, so its own RGB transmittance
dims the stars and bodies behind it but not the disk: each is attenuated once. The
numerical profile integration remains available when no LUT exists.
Direct transmission is extinction only (`atmRayTransmittance`), with no
reference-sphere shadow. The rendered body/depth buffer defines the resolved
horizon. Rays below the transmittance LUT's reference horizon integrate density
numerically rather than querying a binary analytic shadow. Scattering samples
retain their physical planet shadow through `atmSunTransmittance`.
The main scene draws bodies/atmosphere, then the solar disk, into the
[scene buffer](exposure-policy.md#scene-buffer). Layer-2 trajectory and sensor
overlays follow on the canvas, against the same depth.
Foreground overlays retain their final presentation; overlays behind the Sun
fail the solar depth test. Each dedicated pass restores the camera layer mask
before the existing surface-tile and model passes.

`SunGlareEffect` renders only solar radiance into a half-float source target.
A separate proxy scene reuses the selected depth-writing meshes from the main
body/terrain and camera-relative surface-tile display render lists. It snapshots
the main list before the solar/overlay passes replace it. For a core that crosses
a viewport edge, the pass also checks the bounds of visible meshes on the same
layers, so a selected mesh outside the display frustum can still block solar rays.
Only bounds intersecting the solar cone become source draws. Terrain LOD selection
still runs once. Hidden fallback globes and unloaded terrain provide no optical
occlusion.

Camera-relative tile matrices are translated back by the saved camera offset in
float64. Optical passes use the source camera's logarithmic depth. The tile pass's
tight-projection depth buffer is never reused.
Black optical material clones preserve geometry, side, alpha tests, clipping,
displacement, plugin shader flags and fade/discard hooks (including their live
uniforms), without modifying display materials. Cached masks are rebuilt on
material version changes and removed with deselected tiles. Intersecting art
models retain the bounded geometric proxy path with source-compatible log depth.
For a subpixel source, the photosphere and optical occluders share a remapped
projection with unchanged depth, preserving the original photosphere rays
through a terrain silhouette. Analytical sphere/ellipsoid occultation remains
available.
For normalized displacement-mapped globes, source bounds add the maximum absolute
displacement endpoint, `max(abs(bias), abs(bias + scale))`, before world scaling.
This includes outward relief with either scale sign. Displaced globes bypass the
nominal analytic sphere horizon: it would incorrectly hide inward-displaced
valleys. Their actual vertex-displaced optical mask supplies the silhouette,
including for an expanded subpixel source. Live scale/bias edits update cached
optical uniforms without requiring a material version change.
Opaque proxies contribute depth and black color; transparent shells, overlays,
lines, sprites, stars and other emissive content contribute no light. A bounded
quad composites two spatial Gaussian blurs of the source at half resolution: a
compact halo and a much fainter tail. Both retain the original occultation and
atmospheric transmission mask, so a rising Sun cannot produce a circular halo
around its hidden lower half. Their width is capped, so close-up solar views do
not grow a huge halo. The response suppresses glare over the luminous disk to
preserve its photospheric gradient. The optional halo fades with the disk
contribution through the optical transition.

The disk crossfades into a normalized Gaussian core as its projected minor
diameter drops from eight to three drawing-buffer pixels. Perspective stretches
the off-axis disk into an ellipse. Both ellipse axes contribute variance to the
core's shape, along with a 0.9 px optical blur. A 10 × 10 HDR/depth target maps
both axes to an eight-pixel footprint and leaves one clear texel on each side.
The reduction scales integrated radiance by the ellipse's projected area.
The full footprint fits even as the Sun crosses a display edge. The viewport
clips the final optical output.
Original solar rays are tested against the terrain depth mask and up to eight
nearby sphere/ellipsoid occluders. The physical sphere retains its catalog radius.
The reduction integrates visible texels using the same exposure, disk curve and limb
profile as the disk. It also measures the center of light so the core follows
the visible side of a partly occulted disk.

So below eight pixels the Sun is a point of light, not a disk of its true width. At half its peak it is 4 to 6.4 pixels wide.
Its faint edge, down to 1% of white, reaches about 12 pixels, glare or not. On Mars at 20° of view and 360
rows the true width is 6.2 pixels: the disk alone measures 6.4, both together 6.4 at half the peak, and 12.4 to the
faint edge. The disk itself is within half a pixel of its true width in every view that draws it.

The bloom toggle controls the optional solar halo and generic emissive bloom.
The unresolved core is part of the photosphere presentation and draws with either
setting. The core-only path uses the 10 × 10 source and 2 × 1 reduction targets.
The full-resolution source and three half-resolution blur targets are allocated
on the first frame that draws a halo and released when bloom is switched off.

All of them are half-float. On a device without half-float targets, or while there is no
memory for the core's, an unresolved Sun is drawn as a plain dot of at least 3 pixels,
without glare. `UniverseRenderer.opticalEffects` reports which.

This is a display rendering, not calibrated photometry. It uses the
first atmosphere crossed on the viewing ray; simultaneous transmission through
multiple planetary atmospheres and eclipse corona are outside this first pass.
The Gaussian core approximates the display optics. Its reduction uses two texels
to store the integrated light and its center. The two separable halo blurs use
nine taps per axis, scissored to the Sun and halo bounds.
The halo source and blur targets use scissored regions. Clearing includes the
previous footprint to prevent stale texels after camera motion.

### Displaced ridge regression (#242)

`test-sun-terrain-gpu.mjs` runs the production `UniverseRenderer` with a synthetic
two-tile ridge above the body's spherical horizon. Disk-only and glare-enabled
sweeps cover an unobstructed disk, approximately quarter/half/three-quarter
exposure, grazing contact and full occultation, followed by repeated hide/reveal
transitions. It reads the HDR source and unresolved point targets separately.
The same ridge also runs inside a real streamed surface overlay's camera-relative
pass. Equivalent coarse/fine meshes and the production tile fade shader exercise
selection and material changes. FOV/time sweeps check the subpixel source against
the main-scene ridge; camera-relative overlays intentionally disappear below
the renderer's ordinary surface-visibility threshold.

On the unchanged baseline, a fully blocked 26 px Sun still contributes 1396.49
summed red-channel HDR units (544 source pixels), equal to the unobstructed disk.
With the selected terrain masks, half exposure contributes 698.24 and complete
occultation contributes exactly zero. Disk-only pixels already match the ridge;
this fixture isolates the optical-pass mismatch. Captures are saved as
`work/sun-rendering/ridge-*.png`.

The same GPU script also exercises the production globe geometry and
`MeshStandardMaterial` displacement shader using constant normalized height
textures. It checks outward relief wholly outside the nominal source-overlap
bounds, grazing contact, negative displacement scale, inward bias at a subpixel
Sun, and live relief edits.

### Loaded lunar terrain (#243)

The viewer ran the `experiments/moon-terrain-cube` catalog in Chrome on an
Apple M4 Max (ANGLE Metal) at −88.0831° latitude, −41.37° longitude, and
`2029-03-30T12:46:04Z` with the `MOON_ME_DE421` surface loaded. The sampling
and timing checks used bloom off. At 20 km above the site, three positions from
2 px inside to 0.75 px outside the left edge matched the flux and centroid of
the interior reference cropped to the same positions. A 5.85 × 0.97 px Sun
in a 175° view varied by 0.14% in displayed flux across four subpixel phases.
The 2 px core went to zero behind loaded terrain at 1.5 km above the site and
returned to its original signal at 3.86 km.

The 3840 × 2160 timing comparison used the 3.86 km pose, a centered 5 px Sun,
60 visible terrain tiles, and 38 display draws each frame on both revisions.
Each revision ran two batches of 100 timed frames after warming up. CPU time
is the elapsed time for `renderFrame()`. GPU time comes from
`EXT_disjoint_timer_query_webgl2` around each frame.

| Revision | CPU median / p95 (ms) | GPU median / p95 (ms) |
| --- | ---: | ---: |
| `main` at `9434e093c` | 1.50 / 2.70 | 2.29 / 3.29 |
| Bounded optical core | 1.70 / 2.30 | 2.40 / 3.30 |

The core added 10 source draws and two quad draws for reduction and composition.
Its two RGBA16F attachments contain 816 bytes of color texels plus a
10 × 10 depth attachment, before driver overhead. The bloom-off comparison
allocated no full-size solar source or half-resolution blur targets.

## Relative radiance and preset audit

`SolarRadiometry` supplies one photospheric center radiance and derives incident
irradiance as `centerRadiance * 0.8 * pi * (solarRadius / distance)^2`. The 0.8 is
the disk integral of the limb profile. Shell single/multiple scattering and
terrain aerial-perspective inscatter use that irradiance instead of an unrelated
unit light source. The HDR optical source for glare stays in those relative units.

For display, solar and sky radiance are multiplied by `2 / irradiance` at the lit
body. That is the unit lit surfaces use, so sky and ground keep their physical
ratio. Seen through an atmosphere, the disk takes that body's distance; otherwise
1 AU. The camera's distance from the Sun is never used, and there is no
low-altitude Sun-only gain. In `fixed-reference` the reference is always 1 AU,
and irradiance falls with distance squared for surfaces and sky alike.

Venus's former red-heavy Rayleigh/absorption coefficients were atmosphere-color
tuning that produced an inverted direct filter. They now increase toward blue.
Titan retains its original effective broad-angle tholin scattering preset.
These coefficients represent legacy haze tuning rather than isolated molecular
Rayleigh; together with blue absorption, its total extinction already reddens
direct sunlight. Replacing that tuning changed its orbital color and phase
appearance unnecessarily. Earth keeps its wavelength-dependent
Rayleigh and ozone profiles. Mars retains colored dust scattering/extinction,
which can physically favor blue direct sunlight. These remain approximate
presets rather than measured wavelength-resolved atmosphere models.

## GPU verification

```sh
npm run build
node scripts/test-sun-gpu.mjs
# Or use an installed browser:
CHROMIUM_PATH=/usr/bin/chromium node scripts/test-sun-gpu.mjs
CHROMIUM_PATH=/usr/bin/chromium node scripts/test-sun-viewer-gpu.mjs
CHROMIUM_PATH=/usr/bin/chromium node scripts/test-sun-terrain-gpu.mjs
```

The check needs Chromium but no viewer assets or SPICE kernels. It tests limb
darkening in both distant and close views, neutral color, HDR values, compact
glare, spatial masking of partial occultation and sunrise, resolved and subpixel total
occultation, atmospheric dimming/reddening of the disk and glare, agreement
between LUT and numerical transmission, unresolved visibility, exclusion of
other content, physical radius, and restoration of scene/renderer state.
Captures are written under `work/sun-rendering/`.
The fixed-geometry FOV sweep runs in both zoom directions across 0.4–24 physical
pixels on two canvas sizes at DPR 1 and 2. It samples disk, core, and combined
output with and without the halo, including fractional-pixel camera shifts.
It checks for a dark center, saturation, and stable flux relative to projected
area. It pans the core across display edges, compares clipped flux and centroid
to an interior reference, and tests side-on and diagonal wide-FOV ellipses
through fractional pixel motion. It also checks cold bloom-off target allocation.
The production ridge regression checks zero solar contribution when
fully hidden and reduced, displaced core light at partial eclipse with bloom off
and on.

The viewer integration check runs the actual `UniverseRenderer` with Earth's
atmosphere, a streamed GLTF surface tile, and a 256-mesh GLTF model. It checks
visible tile and atmosphere pixels, solar-to-tile camera layer restoration, and
the size of the explicit solar occluder set and scissored source region. It also
uses the production `TrajectoryLine` and `SensorFrustum` materials to check
foreground content crossing the solar disk and occlusion behind it, comparing
rendered pixels against an overlay-free frame. It also approaches the coarse Earth globe's horizon at three viewing angles, using
a zero-extinction atmosphere to isolate geometric visibility. Every visible
solar pixel must match the atmosphere-hidden reference depth boundary; this
explicitly catches a second analytic horizon even when density is zero. It
reports warm-frame and glare timings with synchronous software WebGL; these
are fixture measurements, not hardware GPU performance estimates.
In the 768×512 reference run, the 256-mesh fixture uses one solar source proxy
and a 126×126 source region (4.04% of the target).

The same production check renders Titan from the front and back at both 1 AU
and 9.5 AU. A black surface isolates scattered haze from surface lighting.
Front-disk and back-limb output pixels must remain visible and match within
three channel levels between distances, and the shell must receive the same light. This catches the outer-system exposure regression that a
1 AU sunrise capture missed.

These images are synthetic GPU scenes using the production shaders, not
mission-epoch or solar-surface imagery. The horizon example deliberately uses a
large disk to expose transmission gradients and ground masking.

### Resolved disk in space

![Warm-white limb-darkened disk and compact glare](images/sun-resolved.png)

### Through Earth's atmosphere

![Dimming and reddening across a grazing solar disk](images/sun-horizon.png)

### Partial occultation

![Foreground sphere masks the disk and reduces its optical glare](images/sun-partial-eclipse.png)

### Close resolved disk

![Visible center-to-limb photospheric brightness gradient](images/sun-close.png)

### Large photosphere

![Low-contrast fine detail on a large resolved photosphere](images/sun-large-photosphere.png)

### Viewer atmosphere and surface tiles

![Real viewer atmosphere and streamed green tile with the Sun present](images/sun-viewer-atmosphere-tiles.png)

### Trajectory and sensor overlay depth

![Foreground blue trajectory and sensor cone cross the Sun; the rear trajectory is hidden](images/sun-viewer-overlays.png)

## Running viewer reference captures

These four images come from the running Svelte viewer app with its UI, bloom
enabled, and the production renderer. The self-contained fixed-point catalog
preserves the physical Earth/Sun radii, uses 1 AU solar distance, and places the Sun at Earth's spherical
horizon for the final view. Space apparent sizes are set by camera distance.
This is a reproducible visual reference rather than an epoch-specific SPICE
scene or a golden-image test. The photosphere/granulation mapping is unchanged.

```sh
npm --prefix apps/viewer run dev
# In a second terminal, after the server is ready:
CHROMIUM_PATH=/usr/bin/chromium node scripts/capture-sun-viewer.mjs
```

The script writes screenshots and camera poses to `work/sun-rendering/`.
The committed [reference poses](images/sun-app-reference-poses.json) record the
actual apparent sizes, camera positions/targets in km, FOV, and drawing buffer.
The sunrise camera is 10 km above Earth's surface at an 8° FOV. Its globe uses
1024×512 tessellation to avoid coarse polygon facets dominating the horizon;
the physical radius and atmosphere are unchanged. The direct disk remains
brighter than neighboring sky under the shared radiance/display convention.

### 150 px Sun in space

![150 pixel Sun in the running viewer](images/sun-app-space-150px.png)

### 35 px Sun in space

![35 pixel Sun in the running viewer](images/sun-app-space-35px.png)

### 5 px optical transition

![5 pixel physical Sun with optical glare in the running viewer](images/sun-app-space-5px.png)

### Near-surface sunrise

![Earth atmosphere and a partially hidden Sun at the physical horizon](images/sun-app-sunrise.png)

### Venus, Mars and Titan checks

```sh
SOLAR_REFERENCE_PRESET=Venus CHROMIUM_PATH=/usr/bin/chromium node scripts/capture-sun-viewer.mjs
SOLAR_REFERENCE_PRESET=Mars CHROMIUM_PATH=/usr/bin/chromium node scripts/capture-sun-viewer.mjs
git lfs pull -I apps/viewer/test-catalogs/textures/titan.dds
SOLAR_REFERENCE_PRESET=Titan CHROMIUM_PATH=/usr/bin/chromium node scripts/capture-sun-viewer.mjs
```

These reference views use the physical Sun at 0.72 AU (Venus), 1.52 AU (Mars),
and 9.5 AU (Titan), with cameras at 50 km, 10 km, and 200 km respectively, where
direct sunlight is visible through each model. `SOLAR_REFERENCE_AU` overrides
the solar distance for comparisons. Each script checks the displayed Sun's luminance
against adjacent sky and the absence of inverted blue filtering for
Earth/Venus/Titan. Mars's moderate blue direct filtering is retained.

| Preset | Sun RGB | Adjacent sky RGB |
| --- | --- | --- |
| Earth | 241, 241, 224 | 49, 34, 10 |
| Venus | 240, 178, 93 | 35, 6, 4 |
| Mars | 236, 240, 241 | 19, 25, 26 |
| Titan | 226, 228, 219 | 20, 23, 4 |

These are sampled output pixels, not physical radiance measurements. Even Venus's
strongly reddened Sun is about 28 times display white, so its shown hue depends on
the disk curve. The camera
poses and sample coordinates are reproducible through the capture script.

![Venus grazing direct sunlight](images/sun-app-venus-sunrise.png)

![Mars dust-filtered direct sunlight](images/sun-app-mars-sunrise.png)

![Titan tholin-filtered direct sunlight](images/sun-app-titan-sunrise.png)


### Titan orbital atmosphere at Saturn's distance

The front and back views use the catalog Titan DDS surface map and the restored
haze preset at 9.5 AU. The front view preserves haze over the visible surface;
the back view retains its atmospheric limb. These are fixed reference poses,
not mission-epoch scenes. [Titan camera poses](images/sun-app-titan-reference-poses.json)
record solar distance, camera geometry, and drawing buffer.

![Titan front-lit orbital haze at 9.5 AU](images/sun-app-titan-front.png)

![Titan back-lit atmospheric limb at 9.5 AU](images/sun-app-titan-back.png)
