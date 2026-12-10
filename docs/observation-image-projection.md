# Observation image projection

Cosmolabe can project a historical camera image onto the physical surface of
its target: a reference globe, streamed terrain, a DSK or another shape model.
The image is registered by its **acquisition-time** camera pose and stays fixed
to the body as the replay clock advances. This is the surface-draping path of
[#150](https://github.com/AaronPlave/cosmolabe/issues/150). It is separate from
footprints and instrument-view comparison (#28, #192–#194), from map imagery
(#123, #136) and from scalar rasters (#285).

Status: **first slice, not a finished workflow.** The projector is available on
`UniverseRenderer.observationProjections` for hosts and trusted plugins. A
projection is built from an existing #28 observation record: an exposure group
can declare its image product in data (`image`, see
[Declaring an image on a record](#declaring-an-image-on-a-record)), and
`ViewerControl` lists declared images, projects one from its record, and shows,
hides and removes projections (see [Integration](#integration-with-28-and-107)).
There is no archive product resolution, and the command-palette entry is a
developer stopgap until the observation browser (#408): one action for the
selected exposure, never one per image.

## What a projection is

A projection is an immutable descriptor (`@cosmolabe/core`, `createImageProjection`):

| Field | Meaning |
| --- | --- |
| `camera` | A calibrated **pinhole** camera: `widthPx`, `heightPx`, `focalLengthPx [fx, fy]`, `principalPointPx [cx, cy]`, and `calibration.source`. |
| `pose.target`, `pose.frame` | The observed body and its body-fixed frame. The frame must match the body's rendered frame, or the drape reports `frame-mismatch`. |
| `pose.acquisitionEt` | Observer (shutter) epoch, ET (TDB seconds past J2000). |
| `pose.targetEpochEt` | Epoch at which the target frame is evaluated. It equals `acquisitionEt` for `NONE`. |
| `pose.positionKm` | Camera optical centre in the target frame, km. |
| `pose.cameraToTarget` | Scalar-first unit quaternion `[w, x, y, z]`, taking camera-frame vectors to target-frame vectors (v_t = q v_c q*). |
| `pose.correction` | `NONE`, `LT` or `LT+S` (see [Registration convention](#registration-convention)). |
| `pose.source` | `spice`, `mission-state` or `explicit`. |
| `provenance` | `observed`, `planned` or `simulated`. |

Conventions:

- **Camera frame:** +Z is the boresight, +X points toward increasing sample (image
  right) and +Y toward increasing line (image down).
- **Pixel coordinates:** `(0, 0)` is the outer corner of the top-left pixel, and
  pixel centres are at `+0.5`. `sample = cx + fx·x/z` and `line = cy + fy·y/z`.
- **Image rows** are uploaded in detector order, with line 0 first. Orientation
  and colour space are never rewritten.

The descriptor is deep-frozen. A corrected record is a new projection
(`layer.replace(spec)`); an existing projection never changes in place.

## Obtaining the pose

The projector needs only a resolved, target-fixed pose. SPICE is one way to
get it, not a requirement.

- **Explicit pose.** Hosts, catalogs or plugins supply `positionKm` and
  `cameraToTarget` directly. No spacecraft kernels, synthetic spacecraft entity
  or archive ID are involved. `lookAtCameraToTarget` helps build synthetic poses.
- **SPICE** (`resolveSpiceAcquisitionPose`): give the observer, target,
  `fixref`, instrument frame, `et`, `abcorr`, and a `cameraToInstrument`
  mounting that relates the detector axes to the IK frame. The resolver
  evaluates `spkpos` and `pxform` once, at the acquisition epoch, never per
  vertex or per frame.
- **Mission state** (`resolveMissionStateAcquisitionPose`): uses the
  Universe's own state resolution (SPICE or external MissionState, PR #305) for
  an observer entity plus a camera mounting. It is geometric (`NONE`) only.

Missing ephemeris, frame or attitude data returns `{ status: 'unavailable', reason, message }`.
The resolvers never substitute the present-day pose or predicted pointing.

### Declaring an image on a record

An observation group (#28, Cosmographia `Observations` geometry) can declare
the image product of its exposure. Identity, target, shutter epoch and
provenance stay the record's; the block adds only what the record cannot hold:

```json
{ "startTime": "…", "endTime": "…", "recordId": "co-iss-n1467453843", "exposureTime": "2004-07-02T09:39:24.630Z",
  "image": {
    "url": "observations/N1467453843_2.png",
    "productId": "N1467453843_2",
    "camera": { "widthPx": 1024, "heightPx": 1024, "focalLengthPx": [166953.3, 166953.3],
                "principalPointPx": [512, 512], "calibrationSource": "cas_iss_v10.ti …" },
    "acquisition": { "source": "spice", "observer": "CASSINI", "instrumentFrame": "CASSINI_ISS_NAC",
                     "cameraToInstrument": [0, 0, 0, 1], "abcorr": "LT+S" },
    "provenance": "observed",
    "credit": "…"
  } }
```

`acquisition` is one of:

- `{ "source": "spice", observer, instrumentFrame, cameraToInstrument?, abcorr? }`;
- `{ "source": "mission-state", observer, cameraToObserver }`: the observer
  entity's own state and attitude in the Universe (SPICE or MissionState),
  composed with the camera mounting, geometric;
- `{ "source": "explicit", positionKm, cameraToTarget }`: a resolved pose in the
  target's body-fixed frame.

`url` is catalog-relative, like other catalog assets. `show: "observation"` or `"always"` makes the viewer project the image when the catalog loads, with that time display (`setObservationProjection`'s `timeDisplay`); without `show` it is only listed. `provenance` defaults to
`observed` for a group with a recorded `exposureTime` and is required
otherwise. Quaternions must be unit length.

`resolveObservationImageProjection` (core) turns a record plus anything it does
not declare into a projection, always at the record's shutter epoch: the
recorded `exposureTime` when there is one, else the group midpoint. A pose
must be at the recorded shutter epoch (±1 ms), not merely inside the group's
window; a group without one keeps the window check. A SPICE acquisition with no
SPICE engine, or unavailable mission state, is an error, never a fabricated pose.

## Registration convention

`NONE` is purely geometric. `LT` and `LT+S` freeze **one rigid transform**,
evaluated for the target centre:

- The target frame is evaluated at `et − lt`.
- The camera sits at the light-time position.
- For `+S`, one rotation turns the image rays from the centre's apparent
  direction to its true direction.

This is an approximation, not an exact per-pixel corrected solution. It is
measured, not assumed, against a real acquisition: a Cassini ISS NAC frame of
Titan (N1467426187, SOI), using reconstructed CK and the IK's own calibration.
The camera model is f = 2003.44 mm, 12 µm pixels, CCD centre 512.5, with
detector samples and lines increasing toward −X and −Y (a 180° turn about the
boresight):

| Convention | Max error vs per-ray `sincpt`, 47 pixels across the frame |
| --- | --- |
| `NONE` | 7·10⁻¹¹ px (exact) |
| `LT` | 0.044 px |
| `LT+S` | 0.050 px |

Ground distance is not a useful bound near the limb: in this frame, 0.05 px at
grazing pixels spreads over about 460 m. Use `controlPointResiduals` to report
both kilometres and pixels for your own control points.

## Displaying a projection

```ts
import { createImageProjection, resolveSpiceAcquisitionPose } from '@cosmolabe/core';

const pose = resolveSpiceAcquisitionPose(spice, {
  observer: 'CASSINI', target: 'TITAN', fixref: 'IAU_TITAN',
  instrumentFrame: 'CASSINI_ISS_NAC', et, abcorr: 'LT+S',
  cameraToInstrument: [0, 0, 0, 1],
});
if (pose.status !== 'resolved') throw new Error(pose.message);
const projection = createImageProjection({ id: 'N1467426187', camera, pose: pose.pose, provenance: 'observed' });

const layer = renderer.observationProjections;
layer.add({
  projection,
  image: { kind: 'url', url: imageUrl },           // or { kind: 'image', image } / { kind: 'loader', load(signal) }
  opacity: 0.8,
  display: { startEt: et - 3600, endEt: et + 3600 }, // when to show it; never where
});
layer.status('N1467426187');   // state, reason, display, surface, occlusion, bytes
layer.setOpacity(id, 0.5); layer.setVisible(id, false); layer.setPinned(id, true);
layer.remove(id);              // cancels an in-flight load and frees GPU memory
```

Image sources:

- `url` loads with `fetch` and `createImageBitmap`.
- `image` takes host pixels as `{ width, height, source }`, where `source` is
  an `ImageBitmap`, canvas, `ImageData` or raw RGBA8 rows. Host pixels cannot be
  reloaded, so they are never evicted:
  - With `owned: true` the image is the layer's from `add` to `remove`. It counts
    in `residentBytes` the whole time, `add` throws (ownership stays with the
    caller) when it cannot fit, and the layer closes it exactly once, on refusal
    (`calibration-mismatch`) or removal.
  - A borrowed image stays the host's. It is never closed and is reported as
    `borrowedBytes`, outside the budget.
  - Use a `url` or `loader` source for images that should be evictable.
- `loader` leaves retrieval and conversion to the host, which receives an
  `AbortSignal`.

No archive, public URL or imagery service is required.

The status distinguishes the reasons a projection does not appear:

- **Load state:** `loading`, `ready`, `evicted`, or `unavailable` with reason
  `image-failed`, `calibration-mismatch` or `budget`.
- **This frame's `display`:** `hidden`, `outside-display-window`, `not-ready`,
  `no-target-body`, `frame-mismatch`, `missing-surface`, `placeholder-surface`
  (only a deferred DSK's visual proxy is resident), `outside-view`,
  `draw-budget` or `occlusion-pending` (its occlusion map is out of date and
  waits for the per-frame depth budget).
- **`occlusion`:** `depth-map`, `resident-geometry` (streamed terrain, site
  or DSK tiles), `pending`, or `unsupported`. With more than four site overlays in its
  acquisition view, no depth map holds the true acquisition surface, so the
  projection is not drawn at all (`display: 'unsupported-surface'`,
  `occlusion: 'unsupported'`).
- **Memory:** `imageBytes` (decoded, CPU), `textureBytes` and `depthBytes`
  (GPU, zero when the projection is not being drawn).

An image whose size differs from its calibrated detector is refused, never
stretched.

## How it renders

The layer draws a second pass over the exact triangles the body already drew,
using the proxy pattern of the geographic and raster drapes. Each fragment's
body-fixed position goes through the frozen pose and pinhole intrinsics. The
fragment is kept only if all of these hold:

1. **Frustum:** it is in front of the camera and on the detector.
2. **Backside and limb:** the drawn triangle faces the acquisition camera.
3. **Self-occlusion:** it is the nearest surface along its pixel ray. This uses
   a depth map rendered from the acquisition camera over the same surface meshes,
   in body-fixed coordinates.

Facing triangles alone would paint image onto the hidden side of a concavity,
so step 3 is required.

The depth map does not change with the replay clock or the body's motion. A
map is current only while its key matches this frame's in-view surface. The key
covers every occluder's body-fixed placement, the site boxes, and its
**geometry revision**:

- geometry and material identity (a new geometry, as terrain LOD or a DSK
  finishing loading produces);
- position, normal, uv and index versions, so an in-place edit is seen exactly
  when three.js itself re-uploads it (`needsUpdate`);
- the ground group used for terrain tiles;
- the displacement map, its version, UV transform, scale and bias.

A surface that returns to the mapped one (for example a LOD swap that is
undone) makes the map current again without a refresh. Out-of-date maps are
re-rendered at most `maxDepthRendersPerFrame` per frame **across all bodies**,
least recently refreshed first, so every projection progresses under
continuous LOD changes. A projection whose map is out of date is **not drawn**
until it is refreshed (`occlusion-pending`): a stale map can paint occluded
ground or hide visible ground. The image is drawn unlit, because it already
carries acquisition-time illumination.

**One acquisition surface across passes.** High-resolution site tiles are
display-only meshes, drawn in a separate camera-relative pass, that replace the
globe inside their coverage box. Each projection has one depth map for both
passes: the base surface (globe, terrain, DSK or model) *outside* every site's
coverage box, plus the site tiles placed body-fixed. The main pass drapes the
base surface and the overlay pass drapes the site tiles, both against that map.
So a crater floor lying below the coarse globe is occluded by its own rim, not
by the globe it replaces, and a site ridge hides base terrain beyond the site.
Up to four site overlays per body are composited; beyond that the projection
is suppressed (`unsupported-surface`) rather than draped on a surface its map
does not describe.

**Imported shape models.** Art models (an imported `Mesh` such as Phoebe's
`.cmod`) are drawn after the surface pass, in the model pass, with standard
depth and a tight near/far range. Their drape is drawn in that same pass, after
the models, with a matching standard-depth material, so the model cannot paint
over it. DSK shapes are drawn in the surface pass and drape there.

**Streamed irregular bodies (Bennu, Ryugu).** A DSK body with a `refinement`
draws one selected visual cut at a time, and the projection uses exactly that
cut, through `BodyMesh.getDskDepthMeshes()` (the same selection the solar
shadows use), as both receiver and acquisition occluder:

- **Streamed tiles** (OLA v21 for Bennu), including ancestors committed as
  fallback while a child cover is incomplete. The tiles are in metres; their
  world matrices carry the 0.001 scale, so the body-fixed transform is in
  kilometres like every other surface. Occlusion is reported as
  `resident-geometry`: the map holds the cut resident when it was drawn, and
  off-screen parts of it may be coarse.
- **The coarse DSK** (OLA v20 3.25 m plates) while the refinement is suspended
  or not yet committed, with occlusion `depth-map`. Under visible tiles its
  material is hidden, and a mesh with a hidden material is never a receiver.
- **The visual proxy** (about 1,100 triangles) of a deferred DSK is a
  placeholder, not geometry an image can be registered against. Nothing is
  drawn on it: `display: 'placeholder-surface'`, `surface: 'dsk-proxy'`.

The map is re-rendered when the selected cut changes (its meshes or their
placement), not when only imagery refines or the basemap changes. Scientific
ray queries stay on the authoritative plates (`getDskMeshes()` and the OLA v21
physical product); the drape is a display of the resident approximation.

**Geometry groups.** Only streamed terrain tiles treat later geometry groups
as skirts or caps. DSK, model and site meshes drape and occlude with every
group, so a multi-material shape model keeps all its faces.

Bounded resources (constructor options):

| Option | Default | Limits |
| --- | --- | --- |
| `maxProjections` | 32 | Descriptors held. |
| `maxResidentBytes` | 256 MiB | Decoded RGBA8 images, with mips (CPU). |
| `maxDepthSize` | 1024 | Depth texels on the longest side (8 bytes per texel). |
| `maxDrawnProjections` | 8 | Projections drawn per frame, and so GPU copies held. |
| `maxDepthRendersPerFrame` | 2 | Depth maps re-rendered per frame. |

Memory is held in two places, bounded separately:

- **CPU:** decoded images, by `maxResidentBytes`.
- **GPU:** an image texture (with mips) and one depth map per projection, held
  only while it is drawn. They are freed when it is hidden, leaves its display
  window or view, loses its draw slot, or is evicted. So GPU memory is bounded
  by `maxDrawnProjections` × (texture + depth map).

Residency:

- A projection is **active** when it is visible *and* inside its display
  window. Only active projections load; inactive ones are evictable, so a set of
  historical observations with disjoint windows needs budget for the ones on
  screen, not all of them.
- The calibrated detector size fixes the bytes before fetching. A load starts
  only if it fits beside resident images and other loads in flight, which bounds
  concurrent fetch and decode work by the same budget.
- Only inactive, unpinned images are evicted, least recently shown first. An
  active image is never evicted to make room. A newcomer that does not fit is
  `unavailable: budget` and is retried when space frees: on removal,
  deactivation, unpinning, or a load finishing into a projection that is no
  longer active (its bytes become evictable).
- Host pixels (`kind: 'image'`) are admitted at `add` and never evicted (see
  Image sources).
- Map-imagery and terrain caches are independent of this budget.

### Technique choice

The issue asked for a comparison of (a) per-surface lookup through
acquisition-time camera rays and (b) a screen-space depth or stencil projector.
This slice implements (a), for these reasons:

- It reuses the drawn triangles, so tile seams, LOD cross-fades (dither masks),
  displacement maps, skirts (excluded) and logarithmic depth all behave like the
  existing drapes.
- It needs no reconstruction of world position from the main logarithmic depth
  buffer, which (b) would require at every precision scale from metres to AU.
- Its occlusion map is body-fixed, so it is computed once rather than per view.

Option (b) was not built. Its cost per frame is one full-screen pass per
projection, regardless of how much of the projection is visible.

## Acceptance evidence

`npm run test:image-projection:webgl` runs the real shaders in headless
Chromium (SwiftShader); `CL_PROJECTION_GPU=hardware` runs them on the machine's
GPU. Both pass with the same numbers within a few pixels. The scene uses scale 1e-6, a rotated and offset body and
a logarithmic depth buffer. The projected image encodes each pixel's own
`(sample, line)`, so reading the framebuffer back measures registration in image
pixels against CPU ground truth.

| Check | Result |
| --- | --- |
| Globe, 256² image, acquisition limb in view | Registration median 0.42 px, p95 0.79 px. 0 image pixels beyond the limb and 0 gaps on the visible side, among 40,364 surface pixels (excluding a ±1.5 px boundary band). |
| Concave mesh (wall on ground, low oblique acquisition) | 4,201 sampled view pixels are occluded by the wall. 0 image on occluded ground and 45 missing pixels among 34,181. Registration p95 0.60 px. Truth comes from `CpuMeshSurface` ray casts. |
| Playback: body moved and rotated, clock advanced | Identical registration. The depth map was not re-rendered (1 render in total). |
| Display window | Outside the window, 0 pixels are drawn and the status reads `outside-display-window`. |
| Several observations, budget of 3 images | The 4th is `unavailable: budget`. Hiding one evicts it and the 4th loads. Removing during load aborts the loader. A wrong-size image is reported as `calibration-mismatch`. After teardown: 0 image bytes, 0 depth bytes, 0 textures. |
| Eviction releases GPU memory | The evicted projection reports 0 texture and 0 depth bytes; 3 textures and 3 depth maps remain for the 3 drawn. Four hide/show/replace cycles leave the renderer's own texture count unchanged (6 before, 6 after). |
| Display windows drive loading | A projection outside its window is never fetched (0 loader calls); advancing the clock into the window loads it. |
| Stale occlusion | New surface geometry with three projections and 1 depth render per frame: frame 1 draws 1 and gates 2 (`occlusion-pending`), frame 2 draws 2, frame 3 draws all 3. |
| Multi-group mesh | The concave fixture split into ground and wall groups: still 0 image on occluded ground. Control: with the old first-group-only rule, 12,943 occluded pixels are painted. |
| Site overlay crater below the globe | A 2 km-deep crater in site tiles under a coarse globe, oblique acquisition. 3,969 sampled crater pixels lie below the globe sphere and 220 are hidden by the near rim. 40 false and 1 missing among 33,330; registration p95 0.65 px. Control: without the site clip, 13,787 crater pixels are missing. |
| One surface across passes | A 3 km site ridge, oblique acquisition from the far side: 2,022 sampled base-globe pixels *outside* the site lie in its shadow, and 0 of them are drawn. 0 false and 0 missing among 7,396 sampled; registration p95 0.79 px. |
| Geometry revision | An in-place `needsUpdate`, a displacement-map UV offset and a geometry swap each invalidate the map (`occlusion-pending`, then redrawn). Swapping back makes the map current again with no extra render. |
| Fairness across bodies | Body A's surface changes every frame with 1 depth render per frame: body B's projection is refreshed on the second frame, and A's on every other. |
| Cost, Apple M4 Max (Metal), ~1M-triangle globe, 1024² images, 256² canvas | Median frame 0.6 / 0.7 / 1.4 / 2.2 ms with 0 / 1 / 4 / 8 projections; one proxy draw each; 0 depth renders in a steady view. Per projection: 5.3 MiB image (CPU), 5.3 MiB texture and 8 MiB depth (GPU). A frame re-rendering two depth maps after a geometry swap took 47 ms, including uploading the new 1M-triangle geometry. The small canvas does not measure fill rate; see *Bennu performance* below for full resolution on the streamed surface. |
| Cost, SwiftShader, same scene | 53 / 103 / 258 / 460 ms (software rasterizer; repeatable, not a hardware claim). |

The scientific check is separate from the GPU check. `controlPointResiduals`
casts pixel rays through any intersector (an ellipsoid, `CpuMeshSurface`, or
resident terrain through `PhysicalSurface`) and reports error in km and in
reprojected pixels. The Cassini registration table above comes from
`packages/core/src/__tests__/image-projection.test.ts`.

### Bennu: real PolyCam acquisitions on the streamed surface

`apps/viewer/test-catalogs/bennu-observations.json` requires the normal Solar
System Bennu (deferred OLA v20 DSK, OLA v21 streamed tiles, original
photography / normal albedo / neutral relief) and adds one observation, *OCAMS
PolyCam → Bennu*, with three real calibrated frames of Benben Saxum from the
Detailed Survey on 2019-03-21, plus three named viewpoints: a whole-body
overview, a close view along the acquisition direction, and an oblique surface
view. The frames declare `show: "always"`, so opening the catalog shows them
with no product ID, palette action or seeking:

```
?catalog=test-catalogs/bennu-observations
```

| Frame (`_pol_iofL2pan`) | Shutter (mid_obs, UTC) | Slant range | GSD |
| --- | --- | --- | --- |
| 20190321T192345S952 | 19:23:45.953 | 3.587 km | 4.9 cm |
| 20190321T192734S090 | 19:27:34.091 | 3.557 km | 4.8 cm |
| 20190321T192929S812 | 19:29:29.813 | 3.557 km | 4.8 cm |

How each record was built (`scripts/generate-bennu-polycam-fixtures.mjs`,
reproducible from the public archives it names):

- **Pixels.** Level 2 calibrated I/F from PDS SBN `orex.ocams`
  (`data_calibrated/detailed_survey`), linearly stretched to the 99.9th
  percentile, JPEG. Rows are in the label's display order (lines bottom to
  top), so the detector-to-instrument mounting is a proper rotation: image x is
  instrument +Y, image y (down) is −X (`orx_ocams_v07.ti` SPOC_FITS_NAXIS1/2).
- **Camera.** Pinhole, f = 628.21 mm (in-flight calibration at focus 16650,
  Golish et al. 2020 Table 7a), 8.5 µm pixels, centre 511.5. PolyCam's radial
  distortion is not modelled: it is at most about 1.2 px at the corners and
  0.45 px at edge midpoints. All three frames are at focus 16650; the script
  refuses any other.
- **Pose.** LT+S at the label's mid-exposure epoch, from NAIF's archived
  reconstructed CK (`orx_sc_rel_190318_190324_v02.bc` with
  `orx_struct_polycam_v01.bc`), OD125 SPK, `orx_v14.tf` and `bennu_v17.tpc`,
  through the same `resolveSpiceAcquisitionPose` the viewer uses, then declared
  as an explicit body-fixed pose so the viewer loads none of those kernels
  (about 90 MB). The CK boresight differs from SPOC's own label pointing by
  24 µrad (1.8 px) in all three frames.

Acceptance (`npm run test:observation-image:bennu`, M4 Max, Metal):

- **Against independent data.** Through each acquisition camera, the drape is
  cross-correlated (band-passed) with the viewer's photography basemap, which
  is #429's PolyCam mosaic, orthorectified and controlled independently of
  this pose. All three frames match distinctly (peak r 0.41–0.50, next peak
  0.14–0.19) at a consistent offset of 1.16–1.32 m (24–27 image px), almost
  entirely along image rows. Because the offset is the same in all three
  frames, it is a bulk difference between the reconstructed pose and the
  mosaic's control, not scatter. It is consistent with metre-level
  spacecraft-position reconstruction error, and is not corrected here.
- **Between overlapping acquisitions.** Each frame is compared with each other
  frame inside the area both detectors cover (41–68 % of the view): 0–0.18 m
  (0–2.7 image px, the 2-screen-px search step), peak r 0.65–0.92. These are
  separate shutter epochs and separate CK/SPK samples.
- **Controls and lifecycle.** Opacity and visibility are independent per frame.
  A day later, with the clock advanced, all three are still drawn and unpinned
  (`timeDisplay: 'always'`).
- **Streamed geometry** (simulated checkerboard on the same Bennu, see *How it
  renders*). At least 99.9 % of samples land on their own cells, against less
  than 0.1 % for a one-cell shift, at every cut: far (1 tile), mid (8),
  near (62), oblique close (85), zoomed back out, and the coarse-DSK fallback.
  Each pixel is ray-cast against the selected meshes and re-projected, so this
  is independent of the view. A settled view or an imagery-only basemap switch
  re-renders 0 depth maps; a cut change does. Selecting the hidden coarse DSK
  reports `missing-surface`. While only the visual proxy is resident, nothing is
  drawn (`placeholder-surface`).

### Bennu performance

`node scripts/benchmark-observation-image-bennu.mjs` (viewer running; hardware
GPU by default). Apple M4 Max, Chrome/ANGLE Metal, 1920×1080 drawing buffer,
default appearance, Medium terrain shadows unchanged throughout. 1 and 3 are
the real PolyCam frames; 8 adds the simulated frame and copies of the real
ones under distinct ids. Every scenario is measured with the same projections
shown and hidden, alternated twice, at the same time and view; "+" is the
difference of the medians.

| Projections | Settled | Orbit | Zoom 2 → 0.35 → 2 km | Basemap switch | 3600× playback |
| --- | --- | --- | --- | --- | --- |
| 0 (whole frame, median / p95 ms) | 5.5 / 9.0 | 5.7 / 10.8 | 3.8 / 8.4 | 6.7 / 10.3 | 5.4 / 8.6 |
| 1: + median ms | +0.38 | −0.26 | −0.37 | −0.55 | +0.08 |
| 3: + median ms | +0.78 | −0.01 | −0.33 | −0.11 | +0.01 |
| 8: + median ms | −0.06 | +0.05 | +0.03 | +0.43 | −0.66 |

- **GPU cost.** No configuration costs more than the frame-to-frame
  variation of these whole-frame timer queries: every increment is within
  ±0.8 ms of medians that vary by about ±1.5 ms between identical runs. Timer
  queries around the layer's own passes are not reported: on ANGLE/Metal they
  include pipeline gaps and read 3–6 ms even for one projection.
- **CPU.** Render-call medians grow from 2.8 to 3.8 ms (settled) and 4.0 to 5.4
  ms (orbit) between 0 and 8 projections.
- **Draw calls.** One per selected tile in view per projection: 10, 30 and
  398 per frame in the settled view.
- **Depth refreshes.** 0 while settled, during the basemap switch (imagery
  only) and during playback (Bennu rotates; its body-fixed cut does not
  change). With 8 projections: 168 while orbiting and 184 while zooming, at
  most 2 per frame, the default budget.
- **Temporary disappearance.** A projection whose map waits for that budget
  is not drawn (`occlusion-pending`). Out of all projection-frames: 0 for one
  projection; 7 of 540 (orbit) and 28 of 720 (zoom) for 3; 92 of 1,440 and
  320 of 1,920 (17 %) for 8. Raise `maxDepthRendersPerFrame` to trade frame
  time for fewer gaps.
- **Memory.** Per real frame: 5.3 MiB decoded image with mips (CPU), 5.3 MiB
  texture and 8 MiB depth map (GPU), so 13.3, 40.0 and 98.7 MiB GPU for 1, 3 and 8.
- **Requests.** One image fetch per projection shown. Hide and show-again make
  no request and take under 0.1 ms. Replacing re-fetches the image (30 ms, 2
  frames), and a cold show takes 45 ms, also 2 frames. Removal takes 0.3 ms and
  frees the GPU memory.

### Real data

![Cassini N1467453843 draped on Titan, seen from the acquisition camera, beside the recorded frame](images/observation-image-projection/cassini-titan-registration.png)
![The drape inside the ISS NAC footprint of the #28 observation layer](images/observation-image-projection/cassini-titan-context.png)
![Simulated coded image on Phoebe's imported model: through the acquisition camera, obliquely, and hidden](images/observation-image-projection/phoebe-imported-model.png)
![Simulated acquisition on streamed Gale terrain, regional to very close](images/observation-image-projection/mars-gale-streamed-terrain.png)
![WebGL acceptance: site crater below the coarse globe, and a site ridge shadowing base globe](images/observation-image-projection/webgl-site-and-ridge.png)

- **Recorded pixels, Cassini ISS NAC N1467453843 of Titan**
  (`image-projection-cassini-pixels.test.ts`, calibrated I/F from PDS
  COISS_2004, packaged in `apps/viewer/test-catalogs/observations/`). For each
  of 62 detector lines the recorded limb (half-maximum against dark sky) is cast
  through the SPICE pose (`LT+S`, reconstructed CK, IK calibration). The limb
  lies 191 km above the IAU ellipsoid (Titan's haze), with a spread of 8.1 km
  (4.0 px). Controls: a 180°-turned detector or a 600 s epoch error finds no
  limb at all, and an 8 px principal-point shift moves the result by more than
  5 px.
- **In the viewer** (`npm run test:observation-image:viewer`). The same frame
  is draped through the #28 record `ISS_000TI_SPOLEB001_PRIME (ISS NAC → Titan)`
  / `co-iss-n1467453843` via `ViewerControl`. Seen through the acquisition
  camera, the drawn view matches the recorded frame with a 0.003 detector-pixel
  shift (correlation 0.99997, over 68 % of the view kept 12 px clear of the
  solid-surface limb). This checks the viewer's drape chain, not SPICE, since
  the view and the projector share the pose. From a wider view, the drape sits
  inside the ISS NAC footprint drawn independently by the observation layer.
  Hide, show, display window and removal are checked through the control API.
  Nothing but the record is passed: the frame, camera and SPICE acquisition
  are the `image` block the record declares in `cassini-observations.json`.
- **Imported shape model** (`npm run test:observation-image:imported-shape`).
  The fixture catalog `observation-image-imported-shape.json` declares a
  *simulated* coded checkerboard on a Phoebe observation record, with an
  explicit body-fixed pose (no SPICE). Phoebe is an imported `.cmod` drawn in
  the model pass. Seen through the acquisition camera, 100 % of 23,126 samples
  land on their own checker cells (0 % for a one-cell shift), and the drape is
  drawn from an oblique view too. Control: with the model-pass drape disabled,
  the projection is not drawn and the check fails.
- **Streamed Mars terrain** (`npm run test:observation-image:terrain`, Gale
  crater, quantized-mesh terrain plus WMTS imagery, network required). A
  simulated pinhole acquisition is frozen at a close viewpoint, then the view
  moves from regional to very close through LOD changes. At every stop the image
  is drawn on `terrain` with `resident-geometry` occlusion, and no depth map is
  re-rendered while the view is steady. At the acquisition viewpoint a coded
  checkerboard lands on its screen cells: 99.8 % of 21,316 samples agree, against 2.4 % for a one-cell shift.
  Frame times and draw calls are reported with the image shown and hidden; on
  SwiftShader they are not hardware numbers, so run it with
  `CL_PROJECTION_GPU=hardware`.

## Limitations

- **Pinhole only.** There is no lens distortion, CAHVOR/CAHVORE or line-scan
  timing. An IK `getfov` frustum is not a calibration: build the camera from the
  calibrated focal length, pixel pitch and principal point, and record where
  they came from. Distortion support belongs to #282. Line-scan and
  control-point warping are later extensions.
- **Rigid light-time correction** (see above). Its error is measured per scene,
  not guaranteed.
- **Occlusion uses resident display geometry.** On streamed terrain
  (`occlusion: 'resident-geometry'`), an off-screen ridge that is not loaded
  cannot occlude. The depth map has a finite resolution, and its comparison bias
  grows at grazing incidence.
- **Streamed irregular bodies.** The drape is a display of the resident visual
  cut (OLA v21 tiles), not of the scientific products. A steep face nearly
  parallel to the acquisition rays (a boulder's side seen obliquely) receives
  a few stretched image pixels. Faces the acquisition camera could not see stay
  undraped. The 1.2 m offset against the Bennu mosaic is reported, not
  corrected.
- **Display only.** It does not certify a footprint, and it never bakes into
  terrain or map imagery.
- Geo-referenced rasters belong in the imagery layers, and footprint-only
  coverage is not pixel registration.

## Integration with #28 and #107

Recommendations:

- **#28.** Done in this slice. `imageProjectionForObservation` builds the
  projection from an observation record, with no second source of truth:
  - target, acquisition epoch and span come from the record and its group;
  - the id is `${observation}#${recordId}`;
  - provenance is `observed` only when the record has an exposure epoch.

  `UniverseRenderer.projectObservationImage` resolves the pose from the
  declared or supplied acquisition (SPICE, mission state or explicit) at the
  shutter epoch, and the display window defaults to the record's span.
  `ViewerControl` exposes `listObservationImages`, `showObservationImage`
  (project a declared image from its record, or show it again if hidden,
  keeping its opacity, pinning and time display), `listObservationProjections`,
  `setObservationProjection` and `removeObservationProjection` to agents and
  scripts. `setObservationProjection` takes `visible`, `opacity`, `pinned` and
  `timeDisplay`: `observation` shows the image only inside its record's window,
  `always` at any simulation time, so historical acquisitions can be compared
  without moving the clock. Each projection reads back `timeDisplay`
  (`observation`, `always` or `custom` for a host-set window) and its
  `displayWindow`. Time display and pinning are independent: pinning only
  exempts a hidden image from eviction. `projectObservationImage` is a trusted
  host operation for images the data does not declare: the host vouches for the
  image URL, the calibrated camera and the acquisition geometry. The command
  palette offers one "Project … image … onto …" action for the selected
  exposure only; #408's browser replaces it. There is no mission-specific code.
- **#408.** Archive product resolution (finding the product and its
  calibration) and the real UX belong to the observation browser. It can emit
  the same `image` block, or call `projectObservationImage`, unchanged.
- **#107 (Rosetta), #425/#426.** The projector already accepts DSK and mesh
  bodies (`surface: 'dsk' | 'mesh'`). A real calibrated Bennu (OCAMS) or Ryugu
  (ONC) acquisition is still to do: those PDS products are served by
  sbnarchive.psi.edu, which the environment used for this slice could not
  reach.
- **#282.** When the shared pixel-ray contract arrives, replace
  `pixelToCameraDirection` and the shader's pinhole step with it. Keep the depth
  map and the status model.
