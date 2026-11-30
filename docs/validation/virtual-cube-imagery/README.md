# Virtual cube imagery over coarse cube terrain (#136)

Ordinary XYZ / TMS / WMTS imagery (geographic or Web Mercator), including
time-indexed NASA GIBS, can be resampled on demand into registered cube tiles.
Virtual and preprocessed cube products share the #272 renderer, texture budget,
request limit and layer controls. Imagery detail follows the source and the
view, independently of terrain LOD. No extra service, preprocessing or tile
inventory is needed for virtual imagery.

## Decision gate

Both prototypes used Murray Lab CTX (EPSG:4326 XYZ, z5–12, 512 px,
planetocentric) at Gale: 1.5 km altitude, 40° FOV, 1400×900 viewport.
Reproduce with the comparison script below; raw output belongs in the work directory.

| Metric | A: browser virtual | B: offline cube build |
|---|---|---|
| Work before first view | None | 71 s wall, 38 s CPU (1 worker), levels 0–13 |
| Upstream reads | 174 requests, 11.3 MiB including Viking base; 105 cache hits | 83 responses, 8.0 MiB (CTX only) |
| Stored output | None | 107 tiles, 2.8 MiB |
| Arbitrary location | Any valid upstream coverage | Built regions only |
| Daily imagery | Day-specific request URLs | Rebuild per day and source |
| Identity | Configuration and day | Immutable content-hashed product |

At the region's measured mean tile size, building all six faces at L13
would require about 403 M tiles and 11 TB, excluding coarser levels (+33%).

**Decision:** A for arbitrary locations and live/time-indexed sources;
B for locked, reproducible mission footprints and published global overviews
(#251/#137, #246/#247). Both can coexist in one stack, without a GIS backend.

## Implementation

- **Registration:** each cube texel direction, including gutters, maps to
  the declared source latitude convention (planetocentric or ellipsoidal
  geodetic), then to projected source pixels. Sub-samples interpolate the
  exact texel-corner lattice with antimeridian unwrapping; near a pole they
  are computed exactly. Tests hold error to 0.05 source pixel at face centres,
  corners, antimeridian and pole. Bilinear sampling uses premultiplied alpha
  and anisotropic box filtering (up to 4×4 sub-samples).
- **Detail:** screen-space error chooses cube depth independently of terrain.
  The deepest useful level follows the source pixel size; Mercator's
  latitude-dependent resolution allows deeper tiles toward the poles.
  Inventory is computed from level range, data bounds and projection limits.
- **Read budget:** the default is 9 × 512² source pixels. The actual planned
  bilinear tile list is checked before requests. If needed, choose a coarser
  matrix and show *Lower res*; deterministic coarsening does not itself
  schedule a refresh. If no matrix fits, retain the cube ancestor and report
  a non-retryable `SourceBudgetError`. Geographic polar caps may be unavailable;
  Mercator is transparent beyond 85.05°.
- **Failure handling:** 404/204 is a transparent declared gap. Corrupt or
  failed tiles may use a containing source tile up to three matrices coarser,
  with explicit parent addressing; non-nested WMTS matrices that straddle
  a tile boundary are skipped. Transient degraded tiles refresh on backoff
  or `retryFailed()`; otherwise retain the resident cube ancestor. Failed
  mandatory base coverage keeps the static map. Source retries back off
  exponentially from 30 s to 8 min; remembered failures are bounded
  (1024 per cache by default). Rejected capabilities requests are evicted,
  and failed setup is recreated on retry/re-enable with its date preserved.
  Invalid configurations fail with a descriptive setup error.
- **Bounded work:** source tiles are deduplicated by complete request URL
  (including day). The default 96 MiB decoded cache and eight concurrent
  source requests are divided across workers. Shared fetches abort only
  when all consumers abandon them. Transparent tiles are kept as gaps.
  The viewer registers the worker factory in `loader.ts`; other hosts may
  use the in-thread fallback. Worker routing uses source and spatial
  ancestor; the resampler yields between row chunks and transfers buffers.
- **Selection:** the per-mesh 16×16 local radius grid limits imagery block
  culling over coarse relief. Geodetic regional bounds are converted to
  geocentric for selection, clipping, suppression and sampling, while the
  UI preserves declared values. Terrain geometry is never changed.
- **Mixed stacks:** both orders are supported; native and virtual sources
  must share body, registration, tile size and gutter (virtual default
  256 + 4). Mismatches produce descriptive setup errors.
- **Time (#214):** fixed, follow-simulation and capabilities-based latest
  retain existing temporal semantics. On a day switch, abort old work,
  retire old pages/results and display lower layers until new tiles load.
  Undatable URLs fail closed; no substitute day is shown.

Native upstream resolution (`virtualSources[].coverage`), computed
fetchable coverage, and resident/displayed resolution (`cubeImageryStats`,
`sampleAt()`, degraded/coarsened resident counts) are distinct. Desired
GSD is not evidence of native detail.

### Compatibility

All imagery over cube terrain now uses the cube renderer. No existing
catalog combined cube terrain with non-cube imagery before this change.

| Option | Behaviour over cube terrain |
|---|---|
| Types | cube, xyz, tms, wmts, wmts-capabilities; WMS refused |
| Projection | EPSG:4326 (default) or EPSG:3857 |
| WMTS CRS | EPSG:4326/CRS84 or EPSG:3857; others refused |
| Tint | Per-source color applied in linear light |
| Opacity, visibility, bounds, attribution, name, illumination | Existing semantics |
| Time/temporal | Atomic day switching |
| End caps | Transparent Mercator caps (equivalent to endCaps: false) |
| WMS-only options | transparent, format, styles, version, crs |
| Layer count | One to four, shared texture budget |

## Acceptance evidence

Both software GL and Apple Silicon Metal runs passed after review fixes.
The 2026-11-29 hardware runs reported no page or GL errors.

### Mars

![Gale: terrain-capped versus native CTX](mars-gale.jpg)
![Jezero: HiRISE L16 over L5 terrain](mars-jezero-hirise.jpg)

Seven CTX sites span both hemispheres, three cube faces, the 135°E face
edge and antimeridian; Jezero adds regional HiRISE. The script compares
capped and uncapped imagery at identical camera poses, checking terrain
tile IDs, vertex buffers and CPU hits. All sites resolve the source
pixel (displayed texel ≤ 1.1× source pixel).

| Source | Terrain | Displayed imagery | Source pixel |
|---|---|---|---|
| CTX | L5 | L13, 1.85–3.23 m | 5.09 m |
| Jezero HiRISE | L5 | L16, 0.37 m | 0.64 m |

The Viking base covered a simulated CTX outage at Syrtis Major;
`retryFailed()` restored L13. Two region passes showed flat residency
near the configured 256 MiB texture and 96 MiB source budgets.

### Earth

![Two live VIIRS days at the same camera](earth-gibs-two-days.jpg)

ETOPO L3 terrain with cube-native Blue Marble, live VIIRS NOAA-20
daily EPSG:3857 imagery, EPSG:4326 Coastlines and a capabilities-based
VIIRS latest layer. All sites reached native source detail without
changing terrain. VIIRS reached L7 at Himalaya, the 45°E seam and Fiji,
and L8 at 66°N (176 m texels over a 249 m source pixel). The equatorial
source pixel is 611 m on the actual Level9 grid, not the nominal 250 m.

On Metal, two live days (2026-11-03/04) changed 95.6% of sampled pixels;
each requested only its own day (196 requests each). Latest resolved to
2026-11-28 via the geographic matrices. Coastlines aligned in the
software run; transparent source tiles were cached as gaps.

The deterministic delayed-color provider verified:
- Rapid switching draws only the final day.
- Missing day (404) requests no substitute; Blue Marble shows through.
- Partial outage (503) shows *Lower res* from true parents (66 tiles).
- Repeated day switches keep cache residency flat.
- Follow-simulation changes the date; terrain IDs, buffers and CPU hits
  remain identical across live day changes.

### Performance

| Metric | Mars Metal | Earth Metal |
|---|---|---|
| Main-thread frame median | 1.7–3.3 ms | 1.3–1.9 ms |
| Main-thread frame p95 | 1.9–3.8 ms | 1.5–2.6 ms |
| Worker wall time average/max | CTX 37/60 ms | VIIRS 41/80 ms |

Mars produced 868 virtual tiles. The isolated CTX kernel takes 7–20 ms
planning and 8–19 ms resampling per tile on an idle core. The software
run averaged 620 ms worker wall time under contention on four shared
cores (after yielding was introduced); this includes other interleaved
work and is not kernel or GPU time. Earlier pre-yield measurements
are not comparable.

## Limits

- Upstream availability, CORS and source changes matter; immutable
  mission/science products should remain preprocessed cube products.
- Finer cube texels do not invent source detail; JPEG compression and
  black pixels are source data. Computed availability is not proof of
  complete upstream coverage.
- Geographic polar read budgets and Mercator latitude limits can leave
  gaps. WMS and unsupported projections are outside scope.
- Local coarse fixtures are not published products: Mars uses MEGDR
  16 px/deg with #245 areoid-radial geometry; Earth uses ETOPO 2022
  averaged to 4′, treating geoid heights as ellipsoid heights (≤ ±110 m).
- Catalog migrations and production product publication are separate.

## Reproduce

Public inputs: MOLA MEGDR MEGT90N000EB and MEGA90N000EB from
`pds-geosciences.wustl.edu`; ETOPO 2022 60″ surface from `www.ngdc.noaa.gov`.
Generated products and raw outputs are local and gitignored.

```sh
/usr/bin/python3.12 scripts/terrain/coarse_cube_fixture.py mars --source <mola dir> --work <scratch>
/usr/bin/python3.12 scripts/terrain/coarse_cube_fixture.py earth --source <etopo dir> --work <scratch>
/usr/bin/python3.12 scripts/terrain/cube_imagery.py xyz --source <bluemarble-3857.json> \
  --out apps/viewer/test-catalogs/data/earth-bluemarble-cube --body Earth --frame IAU_EARTH --radius-km 6378.137 --global-level 3
DEV_DATA_MODE=local npm --prefix apps/viewer run dev -- --host 127.0.0.1 --port 5196
# In another terminal:
node scripts/test-virtual-cube-imagery.mjs all work/virtual-cube-imagery
VIRTUAL_IMAGERY_GPU=metal node scripts/test-virtual-cube-imagery.mjs all work/virtual-cube-imagery-metal
/usr/bin/python3.12 scripts/compare-cube-imagery-delivery.py --browser work/virtual-cube-imagery/result.json --work work/gate --out work/gate/gate.json --workers 1
npx vitest run packages/three/src/__tests__/ProjectedImagery.test.ts packages/three/src/__tests__/VirtualCubeImagery.test.ts
/usr/bin/python3.12 scripts/terrain/test_cube_xyz.py
```

The Blue Marble input uses GIBS `BlueMarble_ShadedRelief_Bathymetry`
`GoogleMapsCompatible_Level8`, projection EPSG:3857, geodetic latitude,
ellipsoid radii [6378.137, 6356.752314245] km and a local cache directory.
The browser harness also accepts `VIRTUAL_IMAGERY_SITES`,
`VIRTUAL_IMAGERY_EARTH` and `VIRTUAL_IMAGERY_GPU=hardware`.
