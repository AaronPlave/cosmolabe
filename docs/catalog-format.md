# Catalog format

A **catalog** is a JSON file that describes a 3D mission scene — which bodies are present, where they are, how they rotate, what they look like, and how the camera sees them. It is the primary configuration format for Cosmolabe.

You write a catalog once; the viewer renders it. There is no code path to wire up bodies, trajectories, or instruments in TypeScript unless you want to.

> **Background.** The format originated with NASA JPL's [Cosmographia](https://naif.jpl.nasa.gov/naif/cosmographia.html), a desktop visualization app. Cosmolabe implements a subset with its own extensions. Check the trajectory, frame, geometry and asset types below before adapting a third-party catalog; neither full catalog parity nor compatibility with Cosmographia Python scripts is assumed.

## A 30-second example

```json
{
  "name": "Earth + ISS",
  "defaultTime": "2025-01-01T00:00:00Z",
  "items": [
    {
      "name": "Earth",
      "class": "planet",
      "trajectory": { "type": "Builtin", "name": "Earth" },
      "geometry": { "type": "Globe", "radius": 6378, "baseMap": "earth.jpg" },
      "items": [
        {
          "name": "ISS",
          "class": "spacecraft",
          "center": "Earth",
          "trajectoryFrame": "J2000",
          "trajectory": {
            "type": "TLE",
            "line1": "1 25544U 98067A   25001.50000000  .00010000  00000-0  18000-3 0  9990",
            "line2": "2 25544  51.6400  90.0000 0005000 100.0000 260.0000 15.50000000400000"
          },
          "trajectoryPlot": { "color": "#ffcc00", "duration": "1.5h" }
        }
      ]
    }
  ]
}
```

Drop this file into the viewer (or pass it to `CatalogLoader.load()`) and you get an Earth globe with ISS orbiting it, rendered at the configured time.

## Top-level structure

| Field | Meaning |
|---|---|
| `name` | Display name for the scene |
| `version` | Optional schema version string |
| `defaultTime` | ISO-8601 timestamp the scene opens at |
| `missionExtent` | Optional `{ "start", "end" }`: the span the timeline's range control names **Mission**. Without it, that is every `spacecraft`’s existence window (or coverage) together with every activity. A scene with neither shows the span of its data, named **Full range**. Times outside it stay reachable |
| `defaultViewpoint` | Name of a `Viewpoint` item to start the camera on |
| `items` | Array of bodies, viewpoints, and visualizers |

Each entry in `items` is either:

- A **body** (the default — no `type` field, or any other type the loader doesn't otherwise recognize),
- A **`Viewpoint`** — a named camera preset, or
- A **`Visualizer`** / **`FeatureLabels`** — legacy overlay metadata; currently ignored by the core loader. Geographic vectors use the separate top-level [`geographicLayers` contract](geographic-layers.md), not these placeholders.

Bodies can nest other bodies via their own `items` array, which is how you build hierarchy (Sun → Earth → Moon).

## Body fields

| Field | Type | Notes |
|---|---|---|
| `name` | string | Required. Used as the body's lookup key (`universe.getBody('LRO')`). |
| `class` | string | `star`, `planet`, `dwarf planet`, `moon`, `spacecraft`, `asteroid`, `comet`, `location` — controls default styling |
| `center` | string | Name of the parent body whose state coordinates are relative to. Defaults to the Sun. |
| `trajectory` | object | How position evolves over time. See [Trajectories](#trajectories). |
| `rotationModel` | object | How orientation evolves over time. See [Rotation models](#rotation-models). |
| `geometry` | object | What gets drawn at the body's position. See [Geometry](#geometry). |
| `trajectoryFrame` | string | Frame the trajectory is expressed in, by name (e.g. `"J2000"`, `"EclipticJ2000"`, `"ICRF"`, `"TEME"`, `"IAU_MARS"`, `"BodyFixed"`). See [Frames](#frames). Defaults to `EclipticJ2000`. Also accepted on each `arcs[]` entry. A `Spice` trajectory is queried in this frame too; there is no `frame` inside the trajectory. |
| `bodyFrame` | string | The inertial frame a `Uniform`, `Fixed` or `FixedEuler` rotation is stated in, when the rotation model does not name one with `inertialFrame`. Other rotation types are oriented by their own frame and do not read it. |
| `label` | object | `{ "color": [r, g, b], "visible": false }` for the on-screen label |
| `trajectoryPlot` | object | Orbit-trail config: `{ "color", "fade", "duration", "lead", "opacity", "visible", "sampleCount", "lineWidth" }`. `visible` belongs here, not inside `trajectory`. |
| `naifId` | number | NAIF ID, for SPICE radius lookup |
| `mass` | number or string | kg, or with a unit suffix (see [Values and units](#values-and-units)) |
| `radii` | array | `[a, b, c]` triaxial radii in km (overrides SPICE and `geometry`) |
| `arcs` | array | Mission phases, each `{ "startTime", "endTime", "center", "trajectoryFrame", "trajectory", "showLine", "numKeySamples" }`; the same as a `Composite` trajectory |
| `startTime` / `endTime` | string | Bounds of the first and last `arcs` entry when they leave them out. On an item without `arcs` they are accepted (Cosmographia writes them) but do not yet limit when the body is shown. |
| `spiceKernels` | array | Kernels this item needs, added to the catalog's list |
| `items` | array | Children — bodies whose `center` is implicitly this one |
| `startTime` / `endTime` | UTC string or JD | The body's existence window. Outside it the body — model, label and any sensors on it — is not in the scene, as in Cosmographia. Either may be omitted. See [Existence](#existence). |

### Existence

A body is drawn only while it is **present**: inside its own `startTime` /
`endTime` window, inside the window of every body it is placed relative to
(following the active arc's `center`), and with a position to draw at. A
spacecraft whose SPK has not started yet, or a lander before separation, is
hidden rather than left frozen where it was last computed; a camera on a
spacecraft goes with it. Trail samples are clamped to the existence window. Completed historical trails remain visible until their configured duration expires; they do not imply the body is still present.

`Universe.isPresentAt(name, et)` answers the window part for headless use; an
ephemeris gap inside the window shows up as a `NaN` position, which the
renderer treats the same way. Hiding a body in the viewer and the body leaving
its window are independent: each is restored without undoing the other.

### Arcs

A body whose motion changes source, centre or frame over a mission lists its
phases as `arcs` on the item (or as a `Composite` trajectory). Each arc has a
`startTime`, an `endTime` (defaulting to the next arc's start), a `center`,
a `trajectoryFrame` and a `trajectory`, and may carry its own
**`rotationModel`**: the attitude model while that arc is active. An arc
without one uses the item's `rotationModel`.

An arc's optional `description` identifies the active source in Body Info.
`trajectoryPlot.cacheToleranceKm` gives the adaptive display cache's chord
deviation threshold, currently used for composite trails. Despite its name, the
renderer reads it as a fraction of the chord's length, 0.001 by default. It
affects trail sampling only. A long chord can pass that test and still be several
kilometers off a close flyby, so `trajectoryPlot.cacheMaxDeviationKm` adds a limit in
kilometers: a chord is also split where its midpoint is farther than this from the
path. There is no such limit by default.

Use separate arc bounds when adjacent source solutions can jump. An outgoing
arc's last sample should belong to its own source.

A lander that rides its mothership until separation is the case this is for:

```json
{
  "name": "Philae",
  "rotationModel": { "type": "Spice", "bodyFrame": "ROS_LANDER" },
  "arcs": [
    {
      "startTime": "2004-03-02T07:17:44Z", "endTime": "2014-11-12T08:35:00Z",
      "center": "Rosetta", "trajectoryFrame": { "type": "BodyFixed", "body": "Rosetta" },
      "trajectory": { "type": "FixedPoint", "position": [0, 0, 0] },
      "rotationModel": { "type": "Spice", "bodyFrame": "ROS_SPACECRAFT" }
    },
    {
      "startTime": "2014-11-12T08:35:00Z",
      "center": "67P/Churyumov-Gerasimenko",
      "trajectory": { "type": "Spice", "target": "PHILAE", "center": "1000012" }
    }
  ]
}
```

Each arc's rotation is built as if the arc were the item — its `center` and
`trajectoryFrame` — and re-expressed into one inertial source frame, so the
renderer composes it like any other rotation.

An arc may also carry its own **`trajectoryPlot`** (a cosmolabe extension),
overriding the item's field by field: Rosetta keeps ten years of trail on its
cruise arc and thirty days around 67P, in the item's colour. `"visible": false`
on an arc hides that arc's trail only.

## Trajectories

Picked by `trajectory.type`:

| Type | When to use | Key fields |
|---|---|---|
| `FixedPoint` | A body that doesn't move | `position: [x, y, z]` (km) |
| `FixedSpherical` | Surface point given as lat/lon | `latitude`, `longitude`, `radius` |
| `Keplerian` | Closed-form analytic orbit | `semiMajorAxis`, `eccentricity`, `inclination`, `ascendingNode`, `argOfPeriapsis` (or `argumentOfPeriapsis`), `meanAnomaly`, `epoch`, optional `period` |
| `Builtin` | JPL DE ephemeris for solar-system bodies | `name` (e.g. `"Earth"`, `"Mars"`) |
| `Spice` | High-precision SPK kernel ephemeris | `target`, `center`; the frame is the item's `trajectoryFrame` |
| `InterpolatedStates` | Tabulated state vectors (e.g. sim output) | `source` (`.xyzv` URL) **or** inline `samples: [{ et, position, velocity }]` |
| `OEM` | A CCSDS Orbit Ephemeris Message (needs an LSK) | `source` (the OEM file) |
| `ChebyshevPoly` | Pre-fit Chebyshev coefficients | `source` (a `.cheb` file), optional `period` |
| `TLE` | NORAD two-line elements (SGP4/SDP4) | `line1`, `line2`, optional `windowDays` |
| `LinearCombination` | Weighted sum of two trajectories | `trajectories: [a, b]`, `weights: [wa, wb]`, optional `period` |
| `Composite` | Time-switched arcs of different sources | `arcs: [{ startTime, endTime, center, trajectoryFrame, trajectory, rotationModel }]` (`segments` is accepted for `arcs`) — see [Arcs](#arcs) |
| `Waypoints` | A surface track through timed lat/lon/alt points | `referenceRadius`, `epoch`, `waypoints: [{ t, lat, lon, alt }]`, optional `useAbsoluteAlt` |
| `TASS17`, `L1`, `Gust86`, `MarsSat` | Analytic theories for the moons of Saturn, Jupiter, Uranus and Mars | `satellite` (defaults to `name`, then the item's name) |

A Keplerian orbit propagates with the center's GM, from a built-in table of the Sun and planets. A `period` (days, or with a unit suffix such as `"11.97h"`) overrides it, and is required for a center the table does not list.

Some trajectory types know their own frame, and that frame is used whatever `trajectoryFrame` says: **TLE** output is TEME, **FixedSpherical** and **Waypoints** are body-fixed to the item's `center`, an **OEM** file's `REF_FRAME` is its frame, and a **Spice** trajectory is in the frame it is queried in. TLE items no longer need `trajectoryFrame: "J2000"` (it is ignored), and TEME is now rotated into J2000 with precession and nutation instead of being treated as J2000. That rotation is about 20 arcminutes by 2026, or tens of km at LEO.

Absolute surface inputs may add an item-level `surfaceTrajectory` with `frame`,
`positionUnits: "km"`, a physical `datum` (`referenceShape`, `verticalDatum`,
`heightConvention`), `purpose: "supplied" | "synthetic-demo"`, and optional
`terrainRevision` used in planning. This records provenance and prevents terrain
adjustment; it never requests snapping or adds a datum offset. Frame declaration
conflicts withhold placement. Frame/datum/revision comparisons are available via
`Universe.surfaceTrajectoryStatus` and the body inspector. See the
[lunar audit and migration guide](validation/lunar-frames/README.md) for the
complete schema, numerical comparisons, uncertainty and legacy behavior.

## Rotation models

Picked by `rotationModel.type`:

| Type | Purpose |
|---|---|
| `Builtin` | A solar-system body's IAU body-fixed frame. Optional `name` (default `IAU_<BODY>`). See [Planets and moons](#planets-and-moons). |
| `Uniform` | Constant rotation rate. Fields: `period`, `inclination`, `ascendingNode`, `meridianAngle` |
| `Fixed` | A constant orientation. Fields: `quaternion: [w, x, y, z]`, or `inclination`, `ascendingNode`, `meridianAngle`; optional `inertialFrame` |
| `FixedEuler` | A constant orientation given as Euler angles. Fields: `sequence: "XYZ"`, `angles: [a, b, c]` (degrees); optional `inertialFrame` |
| `Interpolated` | Tabulated quaternions, SLERP-interpolated. Fields: `source` (a `.q` file) or inline `records: [{ "et": …, "q": [w, x, y, z] }, …]`; optional `inertialFrame` |
| `Spice` | Any SPICE frame (CK, PCK or frame kernel). Fields: `bodyFrame` (default `IAU_<BODY>`), `inertialFrame` (default is the item's `trajectoryFrame`), optional `coverage`, `fallbackFrame` and `ckId` |

A `Spice` rotation can declare inclusive `coverage` windows as
`[{ "start": epoch, "end": epoch }]`. Outside those windows it reports
pointing unavailable or uses the declared `fallbackFrame`. Within a
declared window, SPICE failures retain their diagnostics. Catalogs without
declared coverage can use `fallbackFrame` for a SPICE-reported missing CK link.

A rotation in a CK frame reads its CK structure from the frame definition
(`frinfo`), so no catalog has to state it. An epoch outside that
structure's coverage then reports *before coverage*, *after coverage* or a
*gap*, with the coverage boundaries, the epoch and the C-kernels around it
(the ones holding the nearest boundary), behind a compact pointing notice in
the inspector. These are candidates, not the segment SPICE evaluated: where
reconstructed and predicted CKs overlap, which one supplied an epoch is not
determined. In a streamed catalog (`kernelStreaming`), coverage is what the
whole manifest holds, and an epoch whose covering kernels are not loaded yet
is *loading* (or *load failed*), never a gap.

PCK, inertial and fixed frames read no C-kernels. A TK, dynamic or switch
frame is not followed to a CK it may sit on: its structure stays unknown
rather than guessed. For such a frame, optional `ckId` states the structure
as an override; it is never inferred from the frame name, and an id that no
loaded CK carries leaves the attitude to SPICE. Declared `coverage` takes
precedence over both.
| `Nadir` | Spacecraft pointed at a target body's nadir vector. Fields: `target`, `center`, optional `inertialFrame` |
| `SurfaceUp` | A surface vehicle whose +X axis follows local up on its parent. No fields |

`Uniform` also takes `epoch`, and `ascension`/`declination` (the pole's RA/Dec directly) in place of `inclination`/`ascendingNode`.

### Planets and moons

Use `{ "type": "Builtin" }` for any body that has an IAU orientation model. When a PCK with the body's data is loaded (`base/naif.json` loads `pck00011.tpc`), the globe is oriented by SPICE's `IAU_<BODY>` frame at the current epoch. That frame includes the pole, the prime meridian, pole precession, and the nutation and libration terms in the PCK. It is the same transform that sub-points, footprints and event searches use, so the rendered globe and the analysis cannot disagree. Without SPICE, or when the loaded kernels have no orientation data for the body, `Builtin` falls back to a constant-rate IAU model for the Sun, the major planets and Pluto. That model is within about 1° of the PCK. The Moon's fallback carries the PCK's periodic terms, so it is `IAU_MOON`. Earth's fallback is the analytical Earth-fixed frame the SPICE-free `ITRF` uses (IAU-1976 precession, IAU-1980 nutation and GMST), so Earth imagery, geographic coordinates and J2000 states from an embedding host agree on the drawn globe. It takes UT1 ≈ UTC and leaves out polar motion, which is up to about 0.4 km at the surface. On that path `IAU_EARTH` resolves through the drawn globe, as it does for every body's fallback, so it means the true Earth rather than NAIF's constant-rate `IAU_EARTH`. An explicitly requested `ITRF93` still comes from SPICE when a binary Earth PCK is loaded. Other moons have no fallback, so they stay unrotated without a PCK.

Keep `Uniform` for bodies with no IAU model: synthetic objects, most asteroids, and chaotic rotators like Hyperion. Its `inclination` and `ascendingNode` place the pole at RA = `ascendingNode` − 90° and Dec = 90° − `inclination`, in the J2000 **equatorial** frame unless `inertialFrame` says otherwise. Do not copy a planet's axial tilt relative to its orbit into `inclination`: that is measured from a different plane. For Jupiter it puts the pole about 25° from where it belongs.

## Geometry

What gets drawn at the body's position. Picked by `geometry.type`:

| Type | What it draws | Key fields |
|---|---|---|
| `Globe` | Textured sphere; optionally with streamed imagery and terrain | `radius`, `baseMap`, `normalMap`, `textureVariants` ([lower-resolution maps for constrained devices](device-budget.md#globe-map-variants)), `atmosphere`, `imagery`, `terrain` |
| `Mesh` | A 3D model (GLTF/GLB, OBJ, CMOD, 3DS) | `source`, `size`, `meshRotation` |
| `Dsk` | A SPICE DSK plate model in body-fixed km | `source` (or Cosmographia's `kernel`), `color`, `baseMap`, `deferLoad`, `radius`, `refinement`, `surfaceMethod`; `"DSK"` is accepted for the type |
| `Sensor` | Instrument FOV cone, terminated at the first solid body surface each boundary ray hits | `target`, `shape` (`circular` / `elliptical` / `rectangular`), `horizontalFov`, `verticalFov`, `range` (maximum visualization range; defaults to the target-center distance), `displayLength`, `frustumColor`, `frustumOpacity` |
| `Rings` | Planetary rings | `innerRadius`, `outerRadius`, `texture` |
| `Axes` | Reference frame axes (no renderer yet) | `length` |
| `KeplerianSwarm` | Many bodies sharing a parent (no renderer yet) | `bodies: []` |
| `ParticleSystem` | Plumes, exhaust, dust (no renderer yet) | (renderer-specific) |
| `TimeSwitched` | Different geometry at different times (Cosmographia) | `sequence: [{ startTime, endTime, geometry }]` — see [TimeSwitched](#timeswitched) |


Any geometry also takes `emissive: true` (self-lit, e.g. the Sun), `castShadow: true`, and `surfaceLock` (keep a surface body on the terrain: `true`, `"aboveTerrain"` or `{ "mode": "aboveTerrain" }`).

`Axes`, `KeplerianSwarm` and `ParticleSystem` load for Cosmographia compatibility, but nothing draws them yet: the body gets the default placeholder, and their fields are not checked. Sensor fields sit directly on the geometry, not in a nested `sensor` object. `Mesh` also takes `scale` (for `size`), `meshOffset` and `bumpMapType`; `Sensor` takes `spiceId`, `spiceFrame` and `orientation`; a Globe's `displacementMap` takes `displacementScale` and `displacementBias`, and `bumpMap` takes `bumpScale`.

### How far a sensor's cone is drawn

A sensor's `range` says how far its field of view is traced. `displayLength` says only how much of the cone is drawn, and changes neither the field of view, its coverage nor the outline on the ground:

- `"adaptive"`: half the distance from the camera to the sensor, so the cone never fills a close-up of the spacecraft and still reaches the ground from farther out. Use it for a spacecraft with several wide instruments.
- a length, as km or `"50 m"`: never longer than that.
- left out: to the surface it sees. A field of view that meets no surface has no end to show, so it is drawn as with `"adaptive"`.

A sensor is pointed by the frame of its instrument kernel (`spiceId`). Where that kernel is not loaded, give the frame's name as `spiceFrame`, with the angles in `horizontalFov` and `verticalFov` around the frame's +Z axis.

### Model formats

`Mesh` picks its loader from the `source` extension:

- **GLB / glTF** — the preferred format for new visual models.
- **OBJ** — interchange and legacy.
- **CMOD** — Cosmographia / Celestia compatibility.
- **3DS** — legacy compatibility, for the mission models Cosmographia packages
  still ship (Rosetta's among them). Material maps resolve relative to the model
  file. Prefer converting to GLB for anything you author.

For 3DS assets that store a tangent normal map in the legacy bump slot, set
`"bumpMapType": "normal"` on that `Mesh` geometry. This is explicit metadata;
ordinary bump maps keep their height-map interpretation. Colour maps use sRGB,
while normal maps remain linear. The option also works on `TimeSwitched` entries.

A **DSK** is not a model format: it is a body's authoritative surface, and has
its own geometry type, [`Dsk`](#dsk).

### Asset paths

Relative paths in `Mesh.source`, `Dsk.source`, `Dsk.baseMap`, a Globe's `baseMap`, `normalMap`, `displacementMap`, `bumpMap`, `textureVariants` sources and tile `template`/`topLayer`, `terrain.url`, `imagery[].url`, `terrain.imagery[].url`, `surfaceTiles[].url` and `Rings.texture` resolve against **the catalog file that contains them**. This matches how `require` and `spiceKernels` already resolve. A catalog at `…/scenes/main.json` that says `"source": "../models/spacecraft.glb"` loads `…/models/spacecraft.glb`, wherever the viewer itself is hosted. Absolute URLs and root-relative paths (`/tiles/`) are used as written.

#### Fixed mission-site meshes (`Globe.surfaceTiles`)

Each entry uses the existing 3D Tiles loader and requires `name`, `url`,
`sourceVersion`, `registration`, source-local metre `coverage: {min:[x,y,z],
max:[x,y,z]}`, `physicalQueryPolicy: "visual-only"` and `overlapPolicy:
"composite"`. Optional `priority` orders coincident sites; `errorTarget` and
`maxCacheBytes` control streaming. Multiple entries are independent.

`registration` requires `version`, `bodyFixedFrame`, `provenance`, `status`
(`estimated` or `controlled`), `uncertaintyKm` (absolute accuracy, `null` if
unknown), and `bodyFixedKmFromLocalMeters`: a column-major affine 4×4 matrix
mapping original local metres to declared body-fixed kilometres. Its basis must
be rigid, right-handed and scaled by 0.001. Source axes must be established
offline; glTF's up-axis alone does not establish planetary orientation. The
body needs a rotation with an explicit matching destination frame. `Spice`
rotation uses `bodyFrame`; synthetic/non-SPICE bodies may use `Fixed` rotation
with `bodyFixedFrame` and an explicit `inertialFrame`. A frame label declares
the axes represented by that orientation; it does not certify registration.
An absent or mismatched destination frame is rejected. The matrix remains fixed across
camera changes, time, terrain LOD, eviction, retries and reloads. Legacy
`lat`/`lon`/`altitudeOffset` placement is replaced by this explicit contract.

The coverage box is a display envelope, not a trusted physical mask. Loaded
local pixels composite over near-side globe pixels and local triangles visually
occlude models. Cube terrain remains active beneath gaps and failures and owns
picking, measurements and clearance/navigation; local rocks and overhangs do
not become query ground truth. No authoritative local-mesh query policy is
implemented. See the [Dingo Gap source audit](validation/curiosity-gale/source-registration.md)
and the [small ENU fixture](../apps/viewer/test-catalogs/fixtures/site-mesh/tileset.json)
for two source-axis conventions and explicit uncertainty.

### `Globe.imagery`

Streamed, tiled surface imagery that replaces the static `baseMap` as the camera approaches. It is independent of terrain: a Globe with `imagery` and no `terrain` draws the imagery on the body's ellipsoid, and a Globe with both drapes the same imagery over the terrain. Imagery detail is chosen from the source's own levels and the projected image size, never from the terrain mesh's LOD.

`imagery` is one layer or a list, bottom to top:

```json
"geometry": {
  "type": "Globe",
  "baseMap": "textures/mars.dds",
  "imagery": [
    { "name": "Viking MDIM 2.1", "url": "https://…/{z}/{y}/{x}.jpg", "levels": 8 },
    { "name": "Jezero HiRISE (25 cm)", "url": "https://…/{z}/{y}/{x}.png", "levels": 17,
      "bounds": [77.22, 18.31, 77.58, 18.67], "minZoom": 9 }
  ]
}
```

The bottom layer is the **base**: it should cover the whole body, and it is always shown. Each layer above it is an **overlay** that can be global or regional. Where a regional overlay has no data (outside its `bounds`, below its `minZoom`, transparent or missing tiles), the layers beneath it show through.

| Field | Meaning |
|---|---|
| `url` | Tile URL template (`{z}`, `{y}`, `{x}`), or the GetCapabilities URL for `wmts-capabilities` |
| `type` | `xyz` (default), `tms`, `wms`, `wmts`, `wmts-capabilities`, or `cube` (a preprocessed cube-face product; cube terrain only) |
| `levels` | Number of zoom levels the source has (the deepest is `levels − 1`). Default 8 |
| `dimension` | Tile size in pixels. Default 256 |
| `projection` | `EPSG:4326` (default) or `EPSG:3857`, for `xyz`. The default applies to the base layer too. Web Mercator sources such as GIBS `GoogleMapsCompatible` need `EPSG:3857`. |
| `bounds` | Coverage `[west, south, east, north]` in degrees. Tiles outside it are not requested |
| `latitudeConvention` | `geodetic` (default) or `planetocentric`: the latitude of the source's grid and `bounds`. It matters over cube terrain on an ellipsoidal body, where the source is resampled into cube tiles: declare `planetocentric` for grids on a planetocentric datum (e.g. Mars 2000 sphere mosaics). Cube products are always planetocentric |
| `minZoom` | First zoom level with data. Regional products have none below it |
| `opacity`, `color` | Overlay opacity (0–1) and tint. Ignored on the base of an imagery-only Globe |
| `interpolation` | Initial pixel sampling on cube terrain. `smooth` (default) blends adjacent pixels. Use `nearest` for layers such as categorical maps to preserve source sample colors. The setting applies per layer. |
| `time` | ISO date, or `"yesterday"`, for time-dimensioned services such as NASA GIBS. A fixed date; the same system as `temporal` below |
| `temporal` | Time-indexed imagery: which observation day the layer depicts and how it is chosen. See [time-indexed imagery](#time-indexed-imagery) |
| `layer`, `tileMatrixSet`, `crs`, `format`, `styles`, `version`, `transparent` | WMS/WMTS service parameters |
| `id`, `name`, `attribution` | How the viewer's Imagery control identifies the layer. Defaults: `layer-<index>`, the product name in the URL path, the service host. Keep `name` short (`Jezero · HiRISE`) |
| `description` | The full product name, shown in the layer's details |
| `resolutionMeters` | Native ground resolution in m/px, as the provider advertises it. The control shows it under the name. The tile pyramid's pixel size is listed separately, in details, since providers often pad levels past the data |
| `visible` | `false` makes an overlay start switched off. It requests nothing until it is switched on |
| `illumination` | `reflectance`, `baked`, `night` or `unknown` (default). What the pixels mean for relighting: `baked` imagery is shown as-is where the layer draws (never lit by the Sun a second time), `reflectance` and `unknown` are lit, and `night` (emitted light such as city lights, e.g. GIBS `VIIRS_Night_Lights`; the pixels must be light alone, not lights drawn over geography) is added over the layers beneath on the night side only, fading in across the terminator, and covers nothing. `night` is for overlays: on the base layer or `terrain.illumination` it is reported and the surface is refused. Applied per pixel, weighted by the layer's own alpha, so layers of different provenance can be stacked. Cube imagery is declared as `terrain.imagery[]` layers with `type: cube`. This is **not** `temporal.illumination`, which only labels a dated image's acquisition lighting. See [surface-illumination.md](surface-illumination.md) |

**Over cube terrain.** When `terrain.cubeSphere` is set, every layer of the stack is drawn by the cube imagery renderer, with one texture budget, one request limit and the same controls. `type: cube` products are used as built. `xyz`, `tms`, `wmts` and `wmts-capabilities` layers are **virtual cube sources**: the viewer resamples their tiles into registered cube tiles on demand, in a worker, at the detail the view needs, independently of terrain depth and with no preprocessing or extra service (issue #136). Their availability is computed from the source's levels and coverage, never listed, so any valid upstream location can be browsed at the source's native resolution. A declared gap (HTTP 404/204) stays transparent; a failed tile is drawn from its true parent and reported as *Lower res*, never from another day or source. Dated layers keep the `temporal` contract below: a day change replaces the layer's tiles atomically. Geographic (`EPSG:4326`, or a WMTS `CRS84` matrix set) and Web Mercator (`EPSG:3857`) sources are supported. Any other `projection` or matrix-set CRS is refused with an error, as is `wms`. `color` tints a layer as elsewhere. Web Mercator polar caps beyond 85.05° are transparent (as with `endCaps: false`). Web Mercator sources go deeper toward the poles, where their pixels are finer. Declared `bounds` are in the layer's `latitudeConvention`. A native `cube` product may sit over a virtual base (for example a mission region over global CTX). It must share the terrain body and the virtual tile geometry, 256 px with a 4 px gutter by default (`cubeSphere.imagery.virtualTileSize` / `virtualGutter`). See [the validation notes](validation/virtual-cube-imagery/README.md).

**Distance transition.** From far away the Globe draws its static `baseMap`. Streaming starts once the body is `preloadAtPixels` (default 40) tall on screen, behind the static map. At `showAtPixels` (default 80) the streamed surface replaces it, but only once the coarsest tiles in view (the level-0 tiles of an imagery-only Globe) have loaded, and then once the request queue has drained, or after 1.5 s of continuous loading if the camera keeps moving. Backing out returns to the static map. If the stream fails outright (the base layer cannot be set up, the root tileset or one of those coarsest tiles fails, or tiles fail before any loads and nothing else is loading), the static map stays for the rest of the session and nothing more is requested. A failed overlay never triggers this, because the layers beneath it still render.

**Imagery control.** Selecting a body (or a spacecraft on it) shows an *Imagery* section in its info panel. It lists the layers top first, one row each: a checkbox (a lock for the base, which is always on), the name, and the source and native resolution beneath. A row's expander holds its opacity, order and details: the full product name, coverage, the source's resolution next to the finest its tile pyramid offers, what the view is drawing, and the session's request counts. A badge appears only when it explains why an enabled layer is not showing, or is showing worse than it can, judged against the tiles on screen (in the main camera's frustum and facing it): *Out of view* (none of its coverage is on screen), *Zoom in* (too far out for its data), *Cache full* (close enough, but the tile cache is full so finer tiles cannot load; raise `maxCacheBytes`), *Gaps* (tiles in view could not load it, so the layers beneath show through), *Lower res* (failed source tiles in view are drawn from coarser ones) and *Unavailable* (the source failed). These settings last for the session and do not change the catalog. Switching a layer off stops its requests; opacity and order changes do not refetch tiles. Hovering a regional layer outlines its footprint, faint where it lies past the horizon, and its crosshair button flies the camera over it in free orbit. At most ten layers can be shown at once.

#### Time-indexed imagery

A layer may depict one **observation (acquisition) day**, which is not the simulation epoch the Sun, bodies and spacecraft are drawn at. `time` fixes that day; `temporal` also lets it follow simulation time. Both go through one date substitution (a `/default/YYYY-MM-DD/` path segment, or a WMTS `{Time}` dimension), so existing `time` layers behave as before. Daily products are only as old as their publication, so nothing is ever shown for a day later than the clock allows.

```json
{
  "id": "modis-daily", "name": "MODIS daily true colour",
  "url": "https://…/MODIS_Terra_CorrectedReflectance_TrueColor/default/2024-06-01/GoogleMapsCompatible_Level9/{z}/{y}/{x}.jpeg",
  "levels": 9, "projection": "EPSG:3857",
  "temporal": { "policy": "follow-simulation", "start": "2000-02-24", "end": "present", "latencyDays": 1 }
}
```

| `temporal` field | Meaning |
|---|---|
| `policy` | `fixed` (the UTC `date`), `follow-simulation` (the simulation's UTC day) or `latest` (the newest day the provider declares; `wmts-capabilities` sources only, never guessed). Default `fixed` with a `date`, else `follow-simulation` |
| `date` | The `fixed` day, `YYYY-MM-DD` |
| `start`, `end` | First and last day the source has; `end: "present"` leaves it to the clock. A `wmts-capabilities` source fills in what the catalog leaves out from its time dimension, including the gaps between runs of days (a day in a gap is *No data*) |
| `latencyDays` | Days between acquisition and publication; the newest day shown is today (UTC) minus this. Default 0 |
| `outOfRange` | For `follow-simulation` outside `[start, end]`: `hide` (default; the layers beneath show) or `nearest` (the closest available day, labelled as such). An explicit `fixed` date is never swapped |
| `semantics`, `cadence` | `acquisition` and `day`, the only values so far |
| `illumination` | `baked` (default): the image carries its acquisition-time Sun, and the viewer still shades the globe by the simulated Sun, so the two stack (nothing un-lights the image); `reflectance` when the product has no baked lighting |

Following is throttled to the source cadence: a new day must hold 0.4 s, no two changes are less than 1 s apart, and one is forced after 3 s of continuous change, so fast playback or scrubbing asks for a handful of days, not one per frame. A day change replaces the layer's overlay: the old day's fetches are aborted and its textures released before the new day's loads, so two days never share a layer. The base layer can only be `fixed` (put a daily layer above a static backdrop). `Imagery` shows the acquisition day under the layer's name, with date mode, a date picker, cadence, range and the lighting note in the expander, and badges for *Before data*, *After data*, *No data*, *Not published*, *Nearest day* and *No imagery*. Full notes and the Earth GIBS pilot: [time-indexed imagery](time-indexed-imagery.md).

`terrain.imagery` (below) is still accepted. When both are present, `imagery` wins and a warning is logged. Tuning fields for an imagery-only Globe (`showAtPixels`, `preloadAtPixels`, `overlayResolution`, `errorTarget`, …) go in a `terrain` block of `"type": "imagery"` with no layers of its own; it then takes the sibling stack:

```json
"imagery": [ … ],
"terrain": { "type": "imagery", "showAtPixels": 120 }
```

A tiled `baseMap` (Cosmographia `NameTemplate`/`MultiWMS`) still loads only its level-0 tiles as the static map. Declare its deeper levels through `imagery` to stream them.

### `Dsk`

A DSK (SPICE Digital Shape Kernel, `.bds`) is a small body's authoritative
surface: a triangle mesh whose vertices are kilometres in the body-fixed frame,
centred on the body. `Dsk` draws it as it is, which is what an irregular,
concave or bilobed body (67P, Arrokoth, Phobos) needs and a `Globe`'s
ellipsoid-plus-heightfield cannot represent.

```json
{
  "name": "486958 Arrokoth",
  "naifId": 2486958,
  "rotationModel": { "type": "Uniform", "period": "15.92h", "ascension": 317.5, "declination": -24.9 },
  "geometry": { "type": "Dsk", "source": "models/arrokoth_mu69_lopoly.bds", "color": [0.72, 0.55, 0.45] }
}
```

- **No sizing or alignment.** `size`, `meshRotation` and `meshOffset` do not
  apply and are ignored: the file already says where every vertex is.
- **The rotation model places it**, so give the body one whose body-fixed frame
  is the DSK's. With a `Spice` rotation, `bodyFrame` should name the frame the
  DSK segments are written in; a body with no rotation model draws the shape
  fixed in the inertial frame.
- **The file is checked against the body.** The DSK's segment descriptor carries
  the body it describes and its frame. A NAIF ID that differs from the item's
  `naifId`, or a frame that differs from a `Spice` rotation's `bodyFrame`, is
  an asset-load failure; the incompatible shape is not installed. Spacecraft structure origins are distinct from their centres of mass: use the actual DSK centre trajectory, not an ID multiplication rule.
- **Every type-2 segment is merged** into one mesh; segments of another data
  type are skipped. Segments for different bodies or frames are refused.
- **The file is read, not furnished.** It needs a SPICE engine to parse — the
  viewer brings one up for a scene with a `Dsk` even when it lists no kernels —
  but it adds nothing to the kernel pool. Listing the same file in `spiceKernels`
  as well is harmless, and is how you would also make it available to SPICE
  surface computations.
- **Transport gzip is undone** by magic bytes, so `.bds.gz` works.
- `color` is optional (`[r, g, b]` in 0–1 or a CSS colour); the default follows
  the body's `class`.
- An optional `baseMap` on a standalone `Dsk` is a URL to a full-wrap, north-up
  equirectangular sRGB reflectance display image in the DSK's own body-fixed
  frame. Its left edge is 0°E, longitude increases eastward and latitude is
  planetocentric. Use transparent pixels for missing observations. The map
  supplies the lit material's diffuse color where present. Neutral relief uses
  `color`. The map can be hidden under **Surface layers**.
- `deferLoad: true` with a catalog `radius` in kilometres loads the plates and
  base map when the body is in view and large enough on screen. The radius
  supplies the distant display marker. Physical rays report an unavailable
  shape while the DSK is absent.
- `refinement` supplies optional visual detail. Set its `url` to a Cartesian
  3D Tiles tileset with body-fixed coordinates in metres, `frame` to the DSK's
  body-fixed frame, and `sourceVersion` to the visual shape's product version.
  Its `imagery` entries declare `id`, `name`, `url`, `attribution`, `maxLevel`,
  native `resolutionMeters` and `illumination` (`reflectance`, `baked`, or
  `unknown`). `refinesBaseMap: true` marks an entry as finer detail of the
  body's own `baseMap` (the same source at a higher resolution): the two are
  listed as one imagery layer, whose visibility, opacity and interpolation
  apply to both, and the base map shows wherever the detail is not drawing.
  `type: "cube"` points at a registered cube imagery manifest.
  The default `type: "xyz"` uses `{z}/{x}/{y}` for a north-origin geographic
  grid with two 256-pixel columns and one row at level zero. The viewer maps
  both sources from body-fixed fragment positions and streams imagery
  independently of geometry. Transparent pixels reveal lower layers in
  catalog order.
  `interiorRadiusMeters` is used for horizon culling and must fit inside the
  closed visual mesh at every level. `outerRadiusMeters` should bound the
  entire visual surface for conservative imagery visibility.
  Visual depth uses the selected tiles. Physical rays and the radial orbit
  floor use the resident DSK and its declared source.
  Refinement asset URLs resolve relative to the declaring catalog. Use
  versioned URLs for production tiles so revisits can reuse cached responses,
  and a renderable root that covers the entire body during refinement.
- `surfaceMethod` overrides the SPICE shape method that observation and
  archive-image footprints use for this target, which is `DSK/UNPRIORITIZED`
  by default for a `Dsk`. That default needs the DSK in the scene's SPICE
  kernels (`spiceKernels`, or a streamed manifest); set `"ELLIPSOID"` when
  they do not furnish it.
- `baseMapDetails` (`name`, `description`, `resolutionMeters`,
  `attribution`) describes `baseMap` in the imagery panel; `name` defaults to
  "Normal albedo".

The viewer also accepts a dropped `.bds` alongside a catalog that names it.

An open Instrument View contributes its camera and fitted image size to the same DSK geometry and imagery selection as the main view. Full-canvas Instrument mode uses the optical camera for terrain demand. Insets share the tile and texture budgets with the main camera. Both views receive the global terrain shadow, and a single bounded local shadow window follows the view with the finest surface footprint.

The scene frustum and live image-center readout test the resident physical DSK plates at the display epoch. The readout distinguishes a miss from a ray whose result depends on unavailable plates. Footprints use separate acquisition geometry and corrections.

Cosmographia's own spelling, `{ "type": "DSK", "kernel": "..." }`, is accepted
and means the same thing for this geometry spelling; other parts of a third-party
catalog may still need adaptation.

### Attached spacecraft components

Set `"attached": true` on a child item that represents part of its parent's model, such as an articulated solar array. The viewer draws it when the parent is visible, has attitude, and is large enough to show its model. The component also needs a resolved model and a valid rotation. Attached items remain inspectable and have no independent glyph or trajectory. Scene labels default to off. A separately flying lander or capsule should use an ordinary item.

### `Observations` surface placement

Computed footprints retain their body-fixed SPICE intercepts. Ellipsoid coverage is tessellated on its reference surface. The viewer corrects the depth of the rendered chords in perspective views while keeping the vertex coordinates fixed. DSK coverage uses straight segments and triangles between its intercepts. Relief between samples can occlude this geometry.

A catalog can furnish the DSK in `spiceKernels` so the footprint calculation can use it even when the renderer loads the visible surface on demand. When the sensor has a `Spice` trajectory, the trajectory target supplies its aperture position. Sensors with only pointing data use their parent spacecraft as the observer.

Supplied longitude and latitude polygons, including holes, use the target's catalog reference ellipsoid. This represents reference-surface coverage. It supplies no terrain elevations.

`footprintOpacity` and `fillInObservations` retain their authored meanings. The viewer's **Display** controls can hide coverage, multiply its opacity, or retain earlier coverage. The main view draws footprints on the analytical overlay layer. Instrument cameras show their independent scene imagery. Observation scenes default to **Auto** frustums when there is no saved visibility preference. An optional `recordId` on a group identifies a single exposure. `exposureTime` specifies its geometry epoch inside the group and defaults to the midpoint. The group's `intendedTarget` and `archiveTarget` preserve the archive description and target name. `geometryReferences` lists reference bodies from archive geometry tables. Those records can nominate surface bodies for intersection at the exposure epoch. Multiple surface components share one timeline mark, and the component marked `primary` opens from that mark regardless of camera tracking. Selecting a Cassini campaign span frames its full time window and opens the primary component of its earliest exposure.

For ellipsoids, the sampled contour follows the FOV edge and the acquisition-time limb, including an off-axis disk wholly inside the FOV. Each contour vertex is a SPICE surface intercept. Contours are sampled, so extremely small near-tangent overlaps can be unresolved. When a swath crosses a clipped contour, the viewer draws the individual footprints because their boundaries have no ray-for-ray correspondence. DSK limb closure and terrain or foreground-body occultation within the acquisition FOV are outside this coverage model. Reference-surface coverage can be occluded by displaced terrain above it or appear above depressions. At very shallow angles the faceted display globe and the reference ellipsoid can have different silhouettes. [Continuous clipped swath follow-up](https://github.com/AaronPlave/cosmolabe/issues/409)

A recorded group can include `previewImage`, an HTTP(S) browse-image URL or a
path relative to a URL-loaded catalog. Selecting that exposure on the
timeline opens its preview in Body Info. The preview is a separate archive
image and has no effect on geometry.

The retained eager [Cassini observation fixture](https://aaronplave.com/cosmolabe/?catalog=test-catalogs/cassini-observations) opens the observation replay on Titan at 09:45:24.608 UTC on July 2, 2004 (NAC exposure `co-iss-n1467454230`). Expand the timeline using the exposure count. Select **ISS_000TI_SPOLEB001_PRIME** to frame the south-pole campaign, then select individual exposures to inspect their coverage and open Instrument View for the reconstructed pointing. Use **Iapetus · ISS NAC exposure** for an off-axis full-disk acquisition or **Saturn · SOI ring scan** for the archived scan and the view of Saturn and its rings. The footprint solver tests solid reference bodies. Ring intersections and ring-surface coverage are unsupported. The original `?catalog=test-catalogs/cassini-soi` link still opens the base tour. For ordinary mission exploration, choose **Cassini Full Mission** in the picker and use the observation archive browser.

The developer catalogs include these replay scenes.

| Catalog query | Replay |
|---|---|
| `?catalog=test-catalogs/observation-validation` | Start paused at 12:02:00 UTC on January 1, 2000. Use **Wide orbital**, **Local overhead**, **Low altitude · 100 m**, **Grazing · 100 m**, **Overlap**, **Hole and concave edges**, **Antimeridian**, and **South pole**. Flood lighting helps compare the far side and the polar texture. Scrub to 12:04:00 UTC for the gap and 12:06:00 UTC for the second window. |
| `?catalog=test-catalogs/observation-validation-swath` | **Lunar swath** uses a 4 KiB synthetic SPK and a fixed camera frame. On January 1, 2000 inspect the leading edge at 12:02:07 UTC, the ephemeris gap at 12:03:05 UTC and the resumed acquisition at 12:04:07 UTC. |

For the Cassini optics comparison on July 2, 2004, use NAC at 01:58:32.775 UTC for a partial Titan limb and 04:54:24.706 UTC for a frame with four valid corners. At 03:34:09.715 UTC WAC (`co-iss-w1467431905`) encloses the complete Titan disk while its center and perimeter miss the surface. At 09:45:24.608 UTC NAC sees Titan and its rays miss Saturn. On July 3 at 11:22:33.392 UTC, NAC (`co-iss-n1467546410`) encloses Iapetus off-axis and the archive identifies Iapetus as the intended target. Use the [COISS_2004 image index](https://pds-rings.seti.org/holdings/volumes/COISS_2xxx/COISS_2004/index/index.tab) to refresh the committed index extract with `node scripts/generate-observation-catalog.mjs --index /path/to/index.tab`. Without `--index`, the generator uses the committed extract.

An exposure group can also declare the image product it produced, so the viewer can project its pixels onto the target at the acquisition-time pose. The optional `image` object holds a catalog-relative `url`, an optional `productId` and `credit`, a calibrated pinhole `camera` (`widthPx`, `heightPx`, `focalLengthPx`, `principalPointPx`, `calibrationSource`) and an `acquisition`: `spice` (`observer`, `instrumentFrame`, optional `cameraToInstrument` and `abcorr`), `mission-state` (`observer`, `cameraToObserver`) or `explicit` (`positionKm`, `cameraToTarget` in the target's body-fixed frame, with optional `frame`, which must be that frame, `correction` `NONE`/`LT`/`LT+S`, the `targetEpoch` an `LT`/`LT+S` pose requires, and a `derivation` note). `provenance` (`observed`, `planned` or `simulated`) defaults to `observed` only for a group with an `exposureTime`. `show` projects the image when the catalog loads. Use `observation` for its own exposure window, `campaign` for the span of all exposure windows of the same observation item, or `always` to keep it visible at any time; without it the image is listed and projected only on request. The record keeps its identity, target and epoch. See [Observation image projection](observation-image-projection.md#declaring-an-image-on-a-record).

### `TimeSwitched`

For a `Mesh` or `TimeSwitched` spacecraft model, set
`"requireAttitude": true` on the geometry to hide the oriented model through
SPICE pointing gaps. The position marker remains available wherever trajectory
coverage exists.

One shape per time window, as in Cosmographia: a spacecraft whose configuration
changes during the mission. Rosetta carries Philae on its bus until separation
and flies without it afterwards:

```json
"geometry": {
  "type": "TimeSwitched",
  "sequence": [
    { "startTime": "2004-03-02T09:25:18Z", "endTime": "2014-11-12T08:35:15Z",
      "geometry": { "type": "Dsk", "source": "kernels/rosetta/ROS_SC_BUS_LR_V02.BDS" } },
    { "startTime": "2014-11-12T08:35:15Z",
      "geometry": { "type": "Dsk", "source": "kernels/rosetta/ROS_SC_BUS_V01.BDS" } }
  ]
}
```

- Each entry's `geometry` is a `Dsk` or a `Mesh`. A Mesh entry takes its own
  `size`, `meshRotation` and `meshOffset`; a Dsk entry, as always, none.
- Windows are start-inclusive and end-exclusive. A missing `endTime` runs to the
  next entry's `startTime` (the last to forever); a missing `startTime` reaches
  back to the beginning. Outside every window the body draws no shape.
- An entry that fails to load is reported and left out; the others still draw.

### `Globe.terrain`

Streaming terrain over the basemap. Supports these sources:

```json
"terrain": { "type": "quantized-mesh", "url": "…/layer.json-directory/" }
"terrain": { "type": "3dtiles", "url": "…/tileset.json" }
"terrain": { "type": "cesium-ion", "cesiumIonAssetId": 3644333 }
"terrain": { "type": "imagery", "imagery": { "url": "…/{z}/{y}/{x}.jpeg", "levels": 8 } }
```

`terrain.imagery` drapes an imagery stack over the terrain, with the same layer fields as `Globe.imagery`. New catalogs should use the sibling `imagery` field instead.

#### `overlayResolution`

On terrain (and for overlays on an imagery-only Globe), each terrain tile gets one composited texture per shown layer, `overlayResolution` pixels square (default 256). It caps how sharp draped imagery can look within one tile. Each tile layer takes R² × 4 bytes plus mipmaps: 256 → 0.33 MB, 512 → 1.3 MB, 1024 → 5.3 MB.

Those textures count against the tile cache (`maxCacheBytes` in the `terrain` block, in bytes, default 512 MB). Memory is the limit, not frame time. When the composites fill the cache, the renderer stops refining and starts evicting tiles it still needs, so a higher resolution comes out blurrier, not sharper. Measured on an Apple M4 Max (Chrome, Metal), from a cold cache at each viewpoint:

| Scene | R | Cache used | Tiles shown | Overlay requests (whole run) | Settle |
|---|---|---|---|---|---|
| Apollo 15 landing site (1 overlay) | 256 | 165 MB | 126 | 402 | 6 s |
| | 512 | 307 MB | 126 | 1405 | 18 s |
| | 1024 | 516 MB (full) | 25 | 5201 | 60 s |
| Jezero crater (3 overlays) | 256 | 207 MB | 194 | 59 | 2 s |
| | 512 | 512 MB (full) | 107 | 227 | 3 s |
| | 1024 | 516 MB (full) | 20 | none new: loading stalled | – |

At Jezero crater at 1024, HiRISE never loaded. Even with `maxCacheBytes` at 2 GB, the three-overlay stack at 1024 filled the cache. Frame cost stayed flat at every setting: 1–2 ms CPU and 1–6 ms GPU per frame, at a steady 120 fps. Compositing took under 15 ms of main-thread time per view in total. Going from 256 to 512 visibly sharpens the HiRISE close-up at Wright Brothers Field. Going from 512 to 1024 adds little, even with room in the cache.

Policy:

- Keep the default at 256.
- Use 512 per catalog for a showcase scene with one or two overlays shown.
- With three or more overlays at 512, raise `maxCacheBytes` to about 1 GB as well.
- Do not use 1024.

To check a scene, use the debug panel. The *Composite* control switches 256/512/1024 live for one body. When *Cache* reaches its limit, the setting is too high for that scene. *GPU est.* and *Imagery* show texture memory and request counts to compare.

#### `solarShadows`

`"solarShadows": true` enables terrain-cast Sun shadows and horizon occlusion from resident source heights (#205). It is off by default. On relit terrain it attenuates the direct Sun term. On baked imagery it applies current-Sun visibility over the source photograph, whose acquisition shadows remain. Missing height coverage on baked imagery falls back to the reference-sphere horizon. Flood disables both simulated terrain shadows and the photographic day/night gate. Nearby modeled vehicles use their own point visibility in the near clipmap.

The viewer's Display panel has an Off / Low / Medium / High control that turns it on for any terrain with CPU heights, whatever the catalog says. An object tunes it: `levels` (`[{ "halfKm": 8, "size": 256 }, …]`, finest first, at most four, `size` a power of two; default 8 / 24 / 80 / 320 km at 256²), `quality` (`high` default, `medium`, `low`), `budgetMs` (CPU per frame while a level fills, default 3), `biasKm`, `maxAltitudeKm`, `unknownReliefKm`. Design, accuracy, cost and limits: [terrain-solar-visibility.md](terrain-solar-visibility.md).

`"orbitalSolarShadows": { "halfKm": 1500, "size": 256, "maxAltitudeKm": 1150 }` adds an optional coarse level for validated cube terrain above the near range. It does not enable shadows by itself. The active tier uses the same quality selector. The viewer blends through the reference horizon at tier changes and at the outer range.

The other tuning keys (`errorTarget`, `referenceRadiusOffsetKm`, `skirtScale`, `fadeDurationMs`, …) are listed with the rest of the accepted keys in `packages/core/src/catalog/CatalogSchema.ts`.

## Frames

Frames are named, and every name resolves through one registry (`Universe.frames`, a `FrameRegistry`). Each frame knows its rotation to ICRF at any epoch, and a conversion between two frames is composed from those rotations. `Universe.absolutePositionOf` applies the right rotation on every leg of the parent chain, so a J2000 moon of an ecliptic planet, a TEME satellite and a surface point all land in the ecliptic scene frame without any rotation done in the app. Names are case-insensitive.

| Frame | Aliases | Kind | SPICE path | SPICE-free path |
|---|---|---|---|---|
| `ECLIPJ2000` | `EclipticJ2000`, `ecliptic` | inertial (the scene frame, and the default) | fixed matrix | same |
| `EME2000` | `J2000`, `EquatorJ2000`, `equatorial` | inertial | fixed matrix | same |
| `ICRF` | `GCRF` | inertial | identity to EME2000, as in SPICE | same |
| `EME2000_IERS` | | inertial | FK5 J2000 with the IERS 2003 frame bias (~23 mas from ICRF); for data from bias-aware producers | same |
| `B1950`, `FK4`, `ECLIPB1950`, `GALACTIC` | `EquatorB1950` | inertial | SPICE's fixed matrices | same |
| `MOD`, `TOD`, `TEME` | `TETE` (TOD) | inertial, time-dependent | IAU-1976 precession, IAU-1980 nutation | same (SPICE has no TEME) |
| `ITRF` | `ITRF93`, `ITRF2000`…`ITRF2020`, `ECEF`, `TDR` | Earth-fixed | SPICE `ITRF93` when a binary Earth PCK is loaded | TEME + GMST, with UT1 ≈ UTC (≤ 0.4 km at the surface) |
| `IAU_<BODY>` | | body-fixed | the body's rotation if its declared target is this frame, else SPICE's PCK frame | the matching body's `rotationModel` |
| `BodyFixed` | `body-fixed` | body-fixed to the item's current `center` | resolves to the centre's declared target frame (default `IAU_<CENTER>`) | same |
| any SPICE frame | | per SPICE | `pxform` (CK, TK and dynamic frames, `MOON_ME`, …) | not resolvable |

The static inertial frames use their fixed matrices even when SPICE is loaded. They are identical to SPICE's built-in definitions (the tests check this to 1e-12) and keep `pxform` off the per-frame path. EME2000 and ICRF are distinct names with an identity rotation between them. SPICE treats `J2000` as ICRF-aligned, and every JPL ephemeris is delivered that way, so applying the ~23 mas frame bias would offset SPICE-driven planets by about 17 km at 1 AU. What "EME2000" means depends on who wrote the file. From JPL and SPICE tools it is SPICE's J2000, which is ICRF-aligned; from Orekit, STK or GMAT it is FK5 J2000, which carries the bias. For the second kind, set `"trajectoryFrame": "EME2000_IERS"`: on an OEM whose `REF_FRAME` is EME2000 or ICRF, that declaration refines the file's label rather than being reported as a mismatch.

Rendered accuracy is pinned end to end in `spice-oracle.test.ts`: positions after the renderer's floating-origin, scale and float32 step are checked against SPICE. Error is float32 rounding relative to the tracked body, about 1e-7 of the distance (tens of metres across the Saturn system from Cassini).

When a catalog frame reaches SPICE (a `Spice` or `Builtin` trajectory, a `Spice` rotation), it goes out in SPICE's spelling (`EclipticJ2000` → `ECLIPJ2000`, `EME2000` → `J2000`). Frames SPICE cannot know (TEME, declared frames) are queried in J2000 and labelled as such.

Cosmographia's structured form `"trajectoryFrame": { "type": "BodyFixed", "body": "Mars" }` is accepted on items and arcs. It means `IAU_MARS`, the named body's frame, which need not be the center. Without `body` it means `BodyFixed`. When SPICE has no definition of such a frame (for example `IAU_CASSINI`), a `Spice` trajectory is fetched in J2000 instead, which is still exact.

A frame nothing can resolve is reported once when the catalog loads, and positions in it are then used unrotated. With SPICE loaded, a name SPICE does not recognize is reported too. Arc frames are checked, and so are `IAU_<BODY>` frames with no body or SPICE frame behind them.

### Declaring frames

A catalog can declare frames that are fixed relative to another frame (the equivalent of a SPICE TK frame). Declared frames are registered before any item loads:

```json
"frames": [
  { "name": "PAD_39A_TOPO", "base": "IAU_EARTH", "quaternion": [0.7071, 0, 0, 0.7071] },
  { "name": "INSTRUMENT_REF", "base": "EME2000", "matrix": [1, 0, 0, 0, 0, -1, 0, 1, 0] }
]
```

`quaternion` (`[w, x, y, z]`) or row-major `matrix` gives the rotation that takes vectors in the new frame into `base`. The frame's kind (inertial or body-fixed) follows its base. Apps can do the same through `universe.frames.defineFixedFrame(...)`, or pass any `FrameDefinition` to `universe.frames.register(...)`.

### State-dependent frames

LVLH, RIC/RSW, RTN, VNC and similar frames are **not** registry frames, and naming one as a `trajectoryFrame` is rejected with a warning. Their orientation is built from a spacecraft's position and velocity relative to a central body, so it depends on another body's state as well as on the epoch. They are therefore a different kind of object from the frames above, which are all "a rotation to ICRF at an epoch". Use `TwoVectorFrame` (`bodyFrame: { "type": "TwoVector", … }`) for orientation defined this way.

## Viewpoints

Named views. Each is an item with `"type": "Viewpoint"`. A viewpoint
describes the camera by what it is relative to and what it looks at, not as a
stored world-space pose, and is resolved again every time it is applied:

```json
{
  "name": "Track LRO",
  "type": "Viewpoint",
  "center": "LRO",
  "distance": 500,
  "latitude": 20,
  "longitude": 0,
  "time": "2025-01-15T00:00:00Z"
}
```

| Field | Meaning |
|-------|---------|
| `center` | Body the camera is placed relative to, and tracks. |
| `distance`, `latitude`, `longitude` | The camera `distance` km from `center`, over that point of the centre body's surface (body-fixed; a body without a rotation model uses its parent's). |
| `eye`, `target` | Explicit positions in km relative to `center`. `eye` overrides every other placement. |
| `lookAt` | A body to look at. Overrides `target`, and the camera keeps facing it as time runs. Needs `center`. |
| `from` | A direction from `center` to the camera, used with `distance`. Overrides `latitude`/`longitude`. Needs `center`. |
| `up` | Up, as an `[x, y, z]` vector or a direction. |
| `frame` | The frame `eye`, `target`, a vector `up`, the lat/lon offset and `axis`/`vector` directions are stated in. |
| `fov` | Vertical field of view, degrees. |
| `time` | The moment the viewpoint depicts (below). |

### Directions

`from` and `up` take a direction, resolved at the viewpoint's epoch:

| Direction | Points |
|-----------|--------|
| `{"kind": "toward", "body": "Sun"}` | From `center` (or `"from": "<body>"`) toward the body. |
| `{"kind": "velocity"}` | Along the velocity of `center` (or `"body"`) relative to its active parent (or `"relativeTo"`). |
| `{"kind": "orbitNormal"}` | Along `r × v` for the same pair: the orbit's pole. |
| `{"kind": "axis", "axis": "+Z", "frame": "IAU_SATURN"}` | Along an axis of a frame. |
| `{"kind": "vector", "vector": [0, 0, 1], "frame": "J2000"}` | Along an explicit vector. |

Add `"negate": true` to the first three to reverse them: `velocity` negated is
"behind", `toward` the Sun negated is "anti-Sun". `axis` and `vector` use the
viewpoint's `frame` when they name none.

Put together, "Saturn beyond Cassini at orbit insertion" is a camera 30 m
behind Cassini on the side away from Saturn, looking at Saturn, with Saturn's
pole up so the rings lie level:

```json
{
  "name": "SOI: Saturn beyond Cassini (2004-07-01)",
  "type": "Viewpoint",
  "center": "Cassini",
  "lookAt": "Saturn",
  "from": { "kind": "toward", "body": "Saturn", "negate": true },
  "distance": 0.03,
  "up": { "kind": "axis", "axis": "+Z", "frame": "IAU_SATURN" },
  "time": "2004-07-01T02:48:00Z"
}
```

The vector-derived presets are ordinary viewpoints too. `presetViewpoint` in
`@cosmolabe/core` builds them:

| Preset | `from` | `up` |
|--------|--------|------|
| `top` | `orbitNormal` | `velocity` |
| `sun` | `toward` the Sun | ecliptic north |
| `velocity` | `velocity`, negated | `orbitNormal` |

### Frames and defaults

Without `frame`, the fields keep their original meaning: the lat/lon offset is
body-fixed, and `eye`, `target` and a vector `up` are in the scene frame
(EclipticJ2000). A `frame` applies to all of them: `BodyFixed` is the
centre's body-fixed frame, and any other name goes through the frame registry,
so inertial, SPICE and catalog-declared frames all work. A frame that cannot
be resolved at the epoch is an error, never silently treated as the scene
frame.

Without `up`, a viewpoint that uses `from` or `lookAt` is upright to ecliptic
north. Others use +Y of the scene frame, as they always have. An `up` parallel
to the line of sight is replaced by the scene axis furthest from it.

### Time

`time` is optional. When it is set, going to the viewpoint **also seeks the
clock to that moment**. That happens from the Viewpoint menu, from
`defaultViewpoint` on load, from the `viewpoint` script verb, and from the
visual-regression capture hook alike. It is read like every other catalog date
(see *Values and units* below), so it is UTC whether or not it carries a `Z`.
Everything the viewpoint refers to is resolved at that same epoch, so a
viewpoint named for a flyby months away from `defaultTime` still looks at the
face it names.

A viewpoint with no `time` leaves the clock exactly where it was, and is
resolved at the **current** time when it is applied. "Over Jezero" stays over
Jezero after the clock has moved, and "Cassini from the Sun side" is on the Sun
side whenever it is chosen. This is the difference between "show me the rings
from the side" and "show me the Huygens landing".

Resolution happens once, when the viewpoint is chosen. Afterwards the camera
travels with `center`, and a `lookAt` body stays in view, but directions are
not re-derived as time plays: "behind Cassini, along its velocity" is where the
camera starts, not a chase camera that keeps following the velocity. Live
relationships like that belong to the camera frames (chase, LVLH, body- or
SC-fixed).

Choosing a viewpoint establishes the whole view, whatever navigation came
before. Any flight or look-at in progress ends, the camera returns to free
orbit, and the scene origin moves to `center`, or to the universe origin for a
viewpoint with none. A viewpoint whose bodies are missing from the scene is
refused, and nothing changes.

An unparseable `time` is reported on the console and then ignored, rather than
being silently rounded to J2000: a viewpoint that quietly jumps to the year 2000
looks like a working scene aimed at empty space. Malformed fields are reported
the same way and left out. A viewpoint that names a body the scene does not
have is reported at load, and refused (the view does not change) when chosen.

Reference one in `defaultViewpoint` to open on it. If that viewpoint declares a
`time`, it wins over the catalog's `defaultTime`, and the scene opens at the
moment the viewpoint names.

### Portable form

A viewpoint is also the camera part of a shareable view. `viewpointToJson`
writes it as a `Viewpoint` item carrying the resolved `epoch` (ET seconds)
instead of `time`, and `validateViewpoint` reads that back strictly from
untrusted input. Neither includes catalog identity, selection, playback or UI
state; those belong to the view state that composes it (see
[view-state.md](view-state.md)).

## Values and units

The loader accepts numeric values with unit suffixes:

| Quantity | Suffixes |
|---|---|
| Distance | `mm`, `cm`, `m`, `km` (default), `au` |
| Duration | `ms`, `s`, `min`, `h`, `d`, `y` |
| Mass | `g`, `kg`, `Mearth` |

Examples: `"1.5h"`, `"42164km"`, `"1au"`.

**Colors** can be `[r, g, b]` floats in `[0, 1]`, hex strings (`"#ffcc00"`), or named CSS colors.

**Dates** can be ISO-8601 (`"2025-01-01T00:00:00Z"`) or Julian-day numbers.

### How epochs are read

Every date in a catalog is **UTC**, whether or not it carries a `Z`. A naive
string like `"2004-07-01T02:48:00"` is read as UTC, not as the viewer's local
time, so a catalog renders the same scene in every timezone.

Two paths convert a date to ephemeris time, and they agree:

- **With a leapseconds kernel furnished** (`naif0012.tls`), SPICE `str2et` reads
  the string. This is authoritative and accepts forms JS does not — day-of-year
  (`"2004-183T02:48:00"`), `JD` prefixes, era suffixes.
- **Without SPICE**, core converts using its own leap-second table. This is
  exact to the millisecond against `str2et` across the table's range
  (1972 onward), so a SPICE-free build is not seconds off the SPICE one.

Two things to know:

- **`J2000` is noon TDB, not noon UTC.** ET `0` is `2000-01-01T11:58:55.816Z`.
  An epoch written as `"2000-01-01T12:00:00Z"` is ET `64.184`, not `0`.
- **The SPICE-free path cannot read day-of-year form.** It warns and falls back
  to J2000 rather than failing silently — but J2000 is almost certainly not what
  the catalog meant, so either furnish an LSK or write the epoch as ISO 8601.

Epochs before 1972 use the SPICE-free table's clamp and are off by about a
second; furnish an LSK if a pre-1972 epoch has to be exact.

## Unknown keys

JSON accepts any key, so a misspelled or misplaced one used to be dropped without a word, and the scene still rendered, just without what the key asked for. The loader now checks every node against the keys the code actually reads for that node type, and prints a console warning for each key that isn't one. The warning names the key, the node that owns it, its JSON path, and the most likely fix:

```
[Cosmolabe] catalog "MoonFall": unknown key "visible" on Builtin trajectory of "Earth" ($.items[4].trajectory) is not read and has no effect. Did you mean "visible" in trajectoryPlot?
```

An unknown trajectory or rotation `type` is reported the same way, unless a custom factory handles it. A geometry type that no renderer here knows may be a renderer plugin's, so its fields are not checked; it is reported only when it is a letter or two from a built-in type (`"Globee"`), and naming a plugin's types in the loader's `geometryTypes` option silences even that. `validateCatalog(json)` returns the same diagnostics without printing them, for an editor or a CI check. The shipped catalogs are tested to produce none.

## More examples

The `apps/viewer/test-catalogs/` directory contains end-to-end catalogs you can copy from. The curated public experiences are listed on the viewer's home screen and catalog browser by `test-catalogs/index.json`; technical examples and regression fixtures have a separate opt-in `dev-index.json` (see [the fixture guide](../apps/viewer/test-catalogs/README.md)); see [catalog-sources.md](catalog-sources.md) for how a deployment chooses which catalogs it offers.

| File | What it shows |
|---|---|
| `iss.json` | Earth from Orbit: NOAA-20 VIIRS daily imagery over Blue Marble plus a TLE-driven ISS — no SPICE kernels needed |
| `lro-moon.json` | LRO at the Moon with high-res Moon textures |
| `cassini-soi.json` | Cassini at Saturn-Orbit-Insertion with rings, sensor frustums, multiple viewpoints |
| `europa-clipper.json` | Europa Clipper from launch to the end of the Jupiter tour, with one arc per navigation solution and kernels loaded by time ([guide](europa-clipper.md)) |
| `iss.json` / `sensor-demo.json` | Sensor / Mesh geometry examples |
| `solar-system.json` | Inner solar system tour (Builtin trajectories) |
| `msl-dingo-gap.json` | Surface-level rover scene (experimental) |

## SPICE kernels

Catalogs **do not** embed kernel paths. SPICE kernels are loaded separately, either via drag-drop in the demo viewer or by calling `Spice.loadKernel(...)` before invoking `CatalogLoader.load(...)`. A catalog that uses `"trajectory": { "type": "Spice", … }` will fail to evaluate at render time if the required kernel hasn't been loaded — but the catalog itself parses fine.

This separation lets the same catalog be reused with different kernel sets (e.g. development predicts vs. reconstructed ephemerides).

The optional catalog-level `displayNote` supplies a visible plain-text scene caption. A scene load resets it; scripts can replace or clear it with `displayNote`. Use it to explain source-solution limits that affect interpretation of the displayed geometry.
