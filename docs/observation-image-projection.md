# Observation image projection

Cosmolabe can project a historical camera image onto the physical surface of
its target: a reference globe, streamed terrain, a DSK or another shape model.
The image is registered by its **acquisition-time** camera pose and stays fixed
to the body as the replay clock advances. This is the surface-draping path of
[#150](https://github.com/AaronPlave/cosmolabe/issues/150). It is separate from
footprints and instrument-view comparison (#28, #192–#194), from map imagery
(#123, #136) and from scalar rasters (#285).

Status: **library API, first slice.** The projector is available on
`UniverseRenderer.observationProjections` for hosts and trusted plugins. There
is no viewer UI, catalog field or `ViewerControl` verb for it yet (see
[Integration](#integration-with-28-and-107)).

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
- `image` takes host pixels (an `ImageBitmap`, canvas, `ImageData` or raw RGBA8
  rows). Pass `owned: true` to have the layer close the image on removal.
- `loader` leaves retrieval and conversion to the host, which receives an
  `AbortSignal`.

No archive, public URL or imagery service is required.

The status distinguishes the reasons a projection does not appear:

- **Load state:** `loading`, `ready`, `evicted`, or `unavailable` with reason
  `image-failed`, `calibration-mismatch` or `budget`.
- **This frame's `display`:** `hidden`, `outside-display-window`, `not-ready`,
  `no-target-body`, `frame-mismatch`, `missing-surface`, `outside-view` or
  `draw-budget`.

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

The depth map does not change with the replay clock or the body's motion. It is
re-rendered only when the resident surface geometry changes (for example terrain
LOD or a DSK finishing loading), and at most `maxDepthRendersPerFrame` per
frame. The image is drawn unlit, because it already carries acquisition-time
illumination.

Bounded resources (constructor options):

| Option | Default | Limits |
| --- | --- | --- |
| `maxProjections` | 32 | Descriptors held. |
| `maxResidentBytes` | 256 MiB | Decoded RGBA8 images, with mips. |
| `maxDepthSize` | 1024 | Depth texels on the longest side (8 bytes per texel). |
| `maxDrawnProjections` | 8 | Projections drawn per frame. |
| `maxDepthRendersPerFrame` | 2 | Depth maps re-rendered per frame. |

Eviction:

- Only hidden, unpinned images are evicted, least recently shown first.
- A visible image is never evicted to make room. A newcomer that does not fit is
  marked `unavailable: budget` and retried when space frees.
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
Chromium (SwiftShader). The scene uses scale 1e-6, a rotated and offset body and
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
| Cost (SwiftShader, 256² canvas) | 3 visible projections: 3 proxy draws. Image bytes: 256²·4·4/3 each. Depth: 1024²·8 bytes each. Steady view: 0 depth renders per frame. Frame time 6.7 ms with no projections and 35.6 ms with four (software rasterizer; not a hardware or mobile claim). |

The scientific check is separate from the GPU check. `controlPointResiduals`
casts pixel rays through any intersector (an ellipsoid, `CpuMeshSurface`, or
resident terrain through `PhysicalSurface`) and reports error in km and in
reprojected pixels. The Cassini registration table above comes from
`packages/core/src/__tests__/image-projection.test.ts`.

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
- **Display only.** It does not certify a footprint, and it never bakes into
  terrain or map imagery.
- Geo-referenced rasters belong in the imagery layers, and footprint-only
  coverage is not pixel registration.

## Integration with #28 and #107

Recommendations:

- **#28 / #408.** Make `ImageProjectionInput` the projection component of an
  observation record. Use the same `id`, `recordId` and `productId`, so a
  preview, a footprint, an instrument-window comparison and a drape agree at
  control points. Expose `add`, `remove`, `replace`, `setVisible`, `setOpacity`,
  `setPinned` and `status` through the instance-bound `ViewerControl`, once the
  observation API lands. They already have the right shape (synchronous status,
  no globals).
- **#107 (Rosetta).** The projector already accepts DSK and mesh bodies
  (`surface: 'dsk' | 'mesh'`). The remaining work is a calibrated OSIRIS frame
  with CK coverage. Per the December pilot note, prefer an accessible calibrated
  Bennu (#426) or Ryugu (#425) observation for the real irregular-body check.
- **#282.** When the shared pixel-ray contract arrives, replace
  `pixelToCameraDirection` and the shader's pinhole step with it. Keep the depth
  map and the status model.
