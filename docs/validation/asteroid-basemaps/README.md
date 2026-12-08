# Bennu and Ryugu surfaces

The Solar System catalog loads the mission DSK as each asteroid comes into view.
Both asteroids retain their catalog Keplerian trajectories and use mission
kernels for body orientation. In **Surface layers** → **Bennu imagery**,
choose **Original photography** (default), **Normal albedo**, or **Neutral
relief**. The choice is saved in the viewer. Each raster uses its own
coarse cube pages on the streamed surface and fallback DSK. Unmapped pixels
show neutral relief. Geographic overlays remain independent. In Original
imagery lighting, photographs retain their acquisition shading. Simulated
photographic lighting is approximate.

## Sources and registration

| Body | Physical shape and frame | Basemap and coverage |
| --- | --- | --- |
| Bennu | OSIRIS-REx Altimetry Working Group OLA ALT v020, 196,608 plates at nominal 3.25 m spacing. NAIF 2101955, surface 303250020, `IAU_BENNU`, `bennu_v16.tpc`. [PDS label](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/dsk/bennu_g_03250mm_alt_obj_0000n00000_v020.xml) | OCAMS PolyCam normal albedo v6, orthorectified with OLA v20 and normalized with ROLO phase and Lommel-Seeliger disk functions. Source grid spacing 6.25 cm. The 3072 × 1536 display grid is about 0.51 m/texel at a 250 m reference radius. Valid alpha covers 60.1% of the image, or 80.8% of directions from the center weighted by solid angle. Coverage drops sharply near both poles. [USGS product](https://astrogeology.usgs.gov/search/map/bennu_osiris_rex_ocams_global_albedo_mosaic_6_25cm), [map paper](https://doi.org/10.1016/j.icarus.2020.114133) |
| Ryugu | Hayabusa2 Shape Model Team SfM `v20200815`, aligned to the mission's SPC `v20200323` shape, 200,000 plates. NAIF 2162173, surface 300200045, `RYUGU_FIXED`, `hyb2_ryugu_v01.tf` plus `ryugu_v10.tpc`. [PDS label](https://naif.jpl.nasa.gov/pub/naif/pds/pds4/hyb2/hyb2_spice/spice_kernels/dsk/ryugu_shape_sfm_200k_v20200815.xml), [mission frame description](https://sbnarchive.psi.edu/pds4/hayabusa2/hyb2/document/Ryugu_Coordinate_System_Description.pdf) | Hayabusa2 ONC-T v-band normal albedo at 550 nm, distributed by ISAS/JAXA through JLPEDA and DARTS. The display retains the 3600 × 1800 grid at 0.1°/texel, about 0.78 m at the GeoTIFF's 448 m reference radius. Valid alpha covers 97.9% of the image and 99.4% of directions. Zero-reflectance fill is masked. The NoData sentinel does not occur in this raster. [JLPEDA product, section 3](https://jlpeda.jaxa.jp/en/product/archive/detail_02/), [map paper](https://doi.org/10.3847/PSJ/ac14ba) |

The source TIFF transforms place 0°E at the left edge and 90°N at the top.
The renderer uses `atan2(y, x)` and `atan2(z, hypot(x, y))` on each visible
point of the original plate. The DSK geometry therefore preserves concavities,
and the texture wraps horizontally with continuous mip gradients at the
longitude discontinuity. The map is photometrically normalized in both cases.
It uses the viewer's normal scene lighting. The Ryugu display values are
contrast-scaled from 0.025–0.055 and both maps are WebP display derivatives.
Texel spacing describes sampling. The shape comparison below measures only
differences between published meshes and does not establish absolute accuracy.

NAIF permits redistribution of its unmodified kernels. The compressed DSK
files inflate to the original bytes. The Bennu map is listed by USGS as public
domain. Under the ISAS open data policy, the Ryugu display derivative credits
ISAS/JAXA and discloses the alpha mask, display scaling and compression. The
checked source SHA-256 hashes are in the fetch script. [NAIF rules](https://naif.jpl.nasa.gov/naif/rules.html), [ISAS data policy](https://www.isas.jaxa.jp/en/researchers/data-policy/)

## Geometry comparison

For 16,384 equal-area Fibonacci directions, the verifier compares the first
outward intersection on the baseline and a finer DSK in the same frame. It
also checks the nearest point on the other mesh from each hit. These sample
maxima are empirical and can miss local extremes. Measurements use the pinned
DSK's original indexed triangles, with Float32 positions in kilometres and a
separate coordinate-rounding error bound. On Bennu, the visual offset reported
by the probe compares the camera-ray intercept of the displayed mesh with the
DSK intercept. A ray with a finite range also gives clearance along that ray.

| Body | Finer DSK | Radial median / p95 / max | Nearest surface median / p95 / max |
| --- | --- | --- | --- |
| Bennu | OLA v020 0.88 m, 3,145,728 plates | 0.15 / 0.85 / 4.76 m | 0.14 / 0.71 / 2.25 m |
| Ryugu | SfM v20200815 800k, 799,998 plates | 0.06 / 0.22 / 1.44 m | 0.06 / 0.20 / 0.62 m |

The raw NASA SVS Cartesian meshes use body-fixed kilometres. Against the finer
Bennu DSK, 16,384 sampled vertices gave nearest-surface deviations of
0.065 / 0.280 / 4.294 m for the OLA v20 PTM (3,366,134 triangles) and
0.081 / 0.301 / 3.265 m for the v21 PTM (17,866,836 triangles). Rotating either
mesh by 90° substantially worsened the fit. This test establishes approximate registration to the same body-fixed
frame. It compares both sources with the v20 reference and does not
rank their absolute accuracy. The mesh audit checks matching edges
across all tiles and every replacement boundary. The nearest triangle to the center in the entire hierarchy is over
214 m away. The renderer uses a 210 m interior sphere to skip tile bounds that
are fully behind the body. [NASA SVS products](https://svs.gsfc.nasa.gov/5069)

The PDS OLAv21 5 cm and 20 cm collections provide overlapping local DTMs
intended for global coverage, with FITS and OBJ products. A representative
20 cm OBJ is 36 MB before conversion. The mission's LIDAR cross-calibration
reports global DTM accuracy better than ±20 cm. The sampling intervals do
not establish independent accuracy for any local tile. The pilot uses a
single closed global mesh so its replacement boundaries can be checked directly.
The 20 cm tiles are suitable as a first regional integration. Read each
tile's center-of-mass Cartesian registration and validity from its product
label and FITS metadata, then audit overlap residuals against neighboring
tiles and the global v21 mesh at boulder and terminator sites. Assign shared
boundaries in the overlap to the better-supported reconstruction, preserve
overhangs in the OBJ geometry, and stitch identical boundary edges before
adding a 5 cm child. Keep the closed v21 surface across gaps. Include
registration residuals, simplification displacement and quantization in
geometric and visibility bounds. A regional pilot must validate watertight
mixed cuts and measured coverage before selecting a global replacement.
[PDS product directories](https://sbnarchive.psi.edu/pds4/orex/orex.altimetry/data_derived_altimetry_lidar_tileset_models/global_tileset_models/)
[Mission LIDAR cross-calibration](https://ntrs.nasa.gov/api/citations/20220000390/downloads/20220000390%20OSIRIS_REx_GNC_OLA_LiDAR_Cross_Calibration_final.pdf)

Bennu's streamed imagery uses guttered 256-pixel cube pages baked from the
two source rasters, with a WebP pyramid through level 5. The largest level-5
texels are about 6.1 cm across at the face center on the 250 m reference
sphere. The input samples are 6.25 cm normal albedo and 5 cm photography.
Their masks cover 79.4% and 99.81% of center directions weighted by solid
angle, respectively, on the registered geographic reference grid. These
are display samples. USGS describes a mean photo spatial accuracy near
30 cm and a source orthorectification mesh with roughly 80 cm mean facet
spacing. [USGS photographic mosaic](https://astrogeology.usgs.gov/search/map/bennu_osiris_rex_ocams_global_pan_mosaic_5cm)

Both mosaics use the same planetocentric axes. A local gradient cross-correlation
near Roc Saxum and Nightingale peaked within a few pixels on a 19 cm comparison
grid, but the peaks were weak (0.08 and 0.22). The difference in illumination
limits that check. The captures and shader fixtures verify recognizable feature
placement and coordinate handling at their respective scales.

Browser acceptance centers [Roc Saxum](https://planetarynames.wr.usgs.gov/Feature/15881)
at 25.36°E, 23.46°S and [Urashima crater](https://pmc.ncbi.nlm.nih.gov/articles/PMC7370239/)
at 92.5°E, 8.3°S, then checks that the DSK probe returns those body-fixed
coordinates and that the neutral view still hits the body. The captures show
the boulder and crater morphology at the corresponding sites. This verifies
recognizable feature placement at the baseline scale. The viewer probes give
Cartesian and planetocentric coordinates. There is no defined vertical datum.

![Orbital views centered on Roc Saxum on Bennu and Urashima crater on Ryugu](orbital-views.webp)

Both panels below show the same terrain at about 25 m radial clearance from the
DSK. Normal albedo is on the left. The right panel shows PolyCam photography
with its original shading.

![Same close view with normal albedo on the left and PolyCam photography on the right](bennu-close.webp)

## Streaming and coverage

The shared cube page scheduler uses the actual body-fixed position of each
drawn triangle fragment to address imagery. A page upload can sharpen
unchanged geometry. Mesh replacement can reuse the same pages. The loaded
root mesh gives the imagery selector a static distance estimate. The
conservative 210–300 m shell still controls culling, so the estimate can
only affect detail and priority. Radial mapping uses one direction per
fragment. Deeply concave surfaces with overlapping directions may need a
different chart.

Geometry streaming establishes the closed root before requesting children.
When the upstream 3D Tiles traversal proposes a replacement, the viewer
checks every relevant branch and draws the nearest available ancestor if a
branch would leave a gap. It commits parent or child surfaces as a cut,
with the same boundary vertices on either side. The root remains resident.
Imagery retains the selected basemap's roots and protects displayed
ancestors. A sibling replacement reserves its complete group before
evicting anything. Image selection coarsens until the visible working set,
fallback ancestors and replacement pages fit the available slots. Source
alpha and page residency are distinct. A resident transparent albedo page
can replace a coarser mixed page and expose neutral relief.

Interactive orbit uses the greater of the pinned DSK and currently drawn
mesh radial surfaces as an eye-height floor. The renderer rechecks the
camera after a cut changes. The guard leaves frame-owned instrument poses
and mission state alone. It limits visual penetration during navigation.
The physical probe continues to report rounding, source uncertainty when
known, and the actual rendered-to-physical intercept difference on the
query ray. It reports unavailable while the pinned DSK is loading or
retrying. The visual root and page requests can start independently. Both
meshes share the selected basemap's registered pages during refinement.
When every page for that source is unavailable the two meshes draw relief.

The 3.15M-plate physical DSK is about 108 MiB uncompressed before building
a CPU BVH. A future proximity query could load validated physical subsets
with `SurfaceQueryLoader` and would need an independent coverage index and
a conservative bound for the nearest hit. The synchronous probe uses the
pinned 196k-plate source.

The browser test reads geometry coverage and shader residency separately
over interior silhouette pixels on rapid turns and when all non-root GLBs
fail. It also reads six synthetic fragment colors for longitude sign,
latitude orientation, both sides of 180°, and photographic fallback through
an albedo hole. The cold root outage uses the original DSK. One bounded
visual cache can remain dormant after the physical shape leaves the view.

## Basemap and solar visibility review

The USGS 25 cm MapCam science archive provides four separate Float32 I/F
products with unit scale and zero offset. The ISIS3 label for the measured
550 nm band gives a 250 m reference sphere, planetocentric latitude,
east-positive longitude, and a 180° central meridian, matching the
equirectangular convention of the PolyCam albedo grid. It has a 0.25 m
sample step and an explicit Float32 NoData sentinel. Its valid data spans
only ±64.945° latitude and covers 90.54% of directions by solid angle.
Resampling v6 onto the same grid found 10.07 percentage points of additional
coverage, all short of the poles. The shared projection establishes the
sampling convention. It does not verify point-by-point control between the
two reconstructions. MapCam's narrow 550 nm band measures a different
spectral response from PolyCam panchromatic (approximately 300 nm wide,
centered at 646 nm). Matching over an overlap would require the calibrated
PolyCam data and a color correction. The Clark et al. 1064 nm OLA result
is an infrared reflectance product scaled using MapCam x-band and an OVIRS
spectral correction. Its nominal grid is 16 pixels/degree with 60 cm
smoothing. The paper offers data on request, so we did not verify its
raster coverage or registration. These products are not mixed into the
viewer. [USGS MapCam archive](https://astrogeology.usgs.gov/search/map/bennu-osiris-rex-ocams-photometric-mosaics-25cm)
[USGS Float32 source](https://planetarymaps.usgs.gov/mosaic/Bennu/Bennu_OSIRIS-REx_OCAMS_Photometric_Mosaics_25cm_v2.zip)
[Clark et al., including PolyCam spectral response](https://doi.org/10.1016/j.icarus.2023.115563)

### Interactive paging and solar visibility

The December 8 recording showed cached WebP requests increasing during a
visually steady hold. Chromium reproduced the cycle after lowering the
texture target on a warm view and scrolling and dragging at DPR 2. During
a ten-second body-fixed playback hold, the reviewed build requested two
URLs 597 times and evicted 598 pages. The body-fixed eye remained fixed to
floating-point precision. The complete imagery target also remained
identical. Each frame loaded one missing sibling and evicted the ready
sibling from the other group. The evictor ranked both pages oldest because
neither was directly sampled in the drawn cut. Ready siblings now stay
resident while an active replacement depends on them. The radial pager
selects for a reduced budget immediately and retires its larger GPU
allocation when the active cover fits.

On the fixed DPR 2 run, the GPU pool returned to its 12 MiB target plus
the existing transition headroom. The oblique drag requested 33 photo
pages across 31 URLs and displayed level 5 on every sampled terrain pixel.
The reviewed build requested 337 across 32 URLs and displayed level 3
at its equivalent checkpoint. The body-fixed playback and surface-pivot
holds recorded zero requests, evictions, decode or upload changes. The
zoom reversal returned to level 5 with seven photo requests, each for a
different URL. The default-budget DPR 1 run also reached level 5 and
settled without additional imagery work on the same holds.

The targeted browser harness records full URLs and cache status, per-page
requests and releases, geometry loads and releases, GPU residency,
reservations, wanted and displayed levels, and the camera in body-fixed
coordinates. It drives real wheel events and drags, including slow
movement, a zoom reversal and an optional surface pivot. The painted
detail readback classifies screen pixels by displayed and desired level.
The exact original December 7 permalink has a separate browser replay.
The later recording supplies a range and visual landmarks but no exact
shareable pose.

Bennu uses a whole-body Sun-aligned orthographic shadow map with a coherent
cut from the registered OLA v21 hierarchy. The root covers missing
branches until every sibling in a replacement is resident. The traversal
also requests coarse Sun-facing off-screen casters and reuses off-screen
siblings near refined receivers. The depth map stores the caster tile
and its simplification estimate so a different LOD has to clear that
uncertainty before it can shadow a receiver. Same-tile samples use the
receiver-plane bias. Medium spans 600 m with 2,048 texels, for 29 cm map
sampling. With terrain shadows Off or a map unavailable, Natural still
blocks direct rays intersecting the verified 210 m solid interior.
Ambient and Flood retain their existing meanings.

Original photography follows the shared acquisition imagery display
rules. It keeps acquisition shading on the day side, with the existing
night-side gate. Simulated (approximate) applies current lighting over
that baked shading and can darken already shaded regions. Albedo and
neutral relief show the simulated shadows directly. The catalog's
surface basemap choices share the viewer's normal imagery source
details and are selectable before lazy geometry or imagery requests.

The browser test casts body-fixed rays against all 17,866,836 triangles
of the digest-verified v21 source at day, grazing, terminator and night
poses, at 950 m and 300 m from the center. It compares rendered v21
receivers with the v21 caster, the earlier v20 caster, and terrain
shadows Off. At night, the interior sphere covered every deep-night
sample, including all 784 sampled pixels in the close view. The synthetic
detached caster still agreed on all 14,400 samples. Close relief below
the map resolution and near the limb can still differ from source rays.
Among 3,721 sampled pixels, the v21 caster reduced false shadows from
328 to 14 and missed shadows from 28 to 16. The Medium pass used between
56 and 140 caster tiles. On Apple M4 Max, per-pose median warmed GPU
times ranged from 0.26 to 1.24 ms and median CPU submission ranged
from 0.1 to 0.2 ms. The Medium depth and metadata targets use about 32 MiB.

The physical query qualification uses the same packed hierarchy without
a camera. An offline prototype traverses candidate bounds front to back
and builds CPU BVHs only for intersected source leaves. The 128 sampled
radial rays needed a maximum of three new leaves (185 kB compressed)
and differed from the full original v21 mesh by 1.1 mm median, 3.5 mm
p95, and 6.7 mm maximum in intercept distance. These are sampled
quantization effects. Qualification still needs grazing and arbitrary
finite-interval rays, source uncertainty, and a bounded, shared async
cache before this can supply scientific queries. The native mission DSK
continues to own those queries, including the archived Rosetta
workflows. Rendering and solar visibility already use the v21 product.

```sh
ASTEROID_INTERACTIVE=1 ASTEROID_DPR=2 ASTEROID_BUDGET_MB=12 ASTEROID_PIVOT=1 ASTEROID_VALIDATE_TRACE=1 ASTEROID_TRACE=/tmp/bennu-interactive.json CL_VIEWER_URL=http://localhost:5174 node scripts/test-asteroid-basemaps.mjs
ASTEROID_REPORTED_VIEW=1 CL_VIEWER_URL=http://localhost:5174 node scripts/test-asteroid-basemaps.mjs
ASTEROID_STATIONARY=1 CL_VIEWER_URL=http://localhost:5174 node scripts/test-asteroid-basemaps.mjs
ASTEROID_SHADOW=1 ASTEROID_V21_QUERY=1 CL_VIEWER_URL=http://localhost:5174 node scripts/test-asteroid-basemaps.mjs
```

## Reproduction

```sh
bash scripts/fetch-near-earth-surfaces.sh
bash scripts/fetch-near-earth-surfaces.sh --maps
bash scripts/fetch-near-earth-surfaces.sh --references
bash scripts/fetch-near-earth-surfaces.sh --refinement
node scripts/compare-asteroid-shapes.mjs
node scripts/validate-irregular-mesh.mjs
CL_VIEWER_URL=http://localhost:5174 node scripts/test-asteroid-basemaps.mjs
CL_VIEWER_URL=http://localhost:5174 ASTEROID_PROFILE=1 ASTEROID_TRACE=/tmp/bennu-network.json node scripts/test-asteroid-basemaps.mjs
CL_VIEWER_URL=http://localhost:5174 ASTEROID_REPORTED_VIEW=1 node scripts/test-asteroid-basemaps.mjs
```

Use `ASTEROID_MODEST=1 ASTEROID_THROTTLE=1 ASTEROID_PRESSURE=1` for the
800 × 600 viewport, 20 Mbit/s down, 80 ms delay and reduced texture budget.
The profile runs both a cold and warm full orbit at two radii, zoom
reversals, oblique flight and site jumps. It records all request attempts
and bytes observed by Chrome DevTools, including worker requests.
Reported draw calls and triangles cover the entire viewer. Add
`ASTEROID_QUALITY=1` for 320 × 200 readbacks at 250 ms intervals. The
shader reports the displayed level, a desired level derived from the
least sampled direction at the actual viewport size, and page residency.
The target is 1.5 pixels per texel, limited by the source pyramid. The
trace reports 50% and 90% of the reference silhouette reaching target
and a center-weighted fraction. Geometry differences, missing pages,
the coarse map and transparent resident texels are reported separately.
The readback run omits frame-time statistics. `ASTEROID_REPORTED_VIEW=1`
opens the supplied Bennu permalink and applies two rounds of scroll and
drag input.

The two cube products are pinned under `cube-imagery/bennu-cube-photo/`
and `cube-imagery/bennu-cube-albedo/`, both at build `ocams-registered-v1`.
Their combined stored size is about 325 MB. The shipped viewer requests
pages proportional to the view. Geometry uses the pinned
`irregular-surface/bennu/ola-v21-ptm-cm-dense-v1/` tileset. Both asteroid DSKs use
the `kernels/near-earth-surfaces-423-baseline-v1/` products. The shared
catalog and source inventory preserve the paths and frames for mission
catalogs with separate trajectories.
[Shared asteroid catalog](../../../apps/viewer/test-catalogs/base/near-earth-asteroids.json),
[Source URLs and digests](../../../scripts/data-hosting/sources/bennu-surface.json)

## Performance measurements

Chromium with ANGLE Metal on Apple M4 Max, 1280 × 800 at DPR 1.
A fresh browser context ran the same camera path against the reviewed
renderer and the shared pager. Asteroid assets are broken out from the
rest of the Solar System startup. Wire totals include response overhead
where Chrome reports it. Browser cache hits and duplicate paths are
still counted as requests.

| Phase | Reviewed requests | Shared pager requests | Reviewed wire | Shared pager wire |
| --- | ---: | ---: | ---: | ---: |
| First orbital arrival | 335 | 119 | 13.70 MB | 8.94 MB |
| Second orbital revolution | 0 | 0 | 0 MB | 0 MB |
| First close revolution | 1,023 | 981 | 46.86 MB | 46.65 MB |
| Second close revolution | 1,026 | 532 | 3.73 MB | 0.17 MB |
| Full route | 4,015 | 2,856 | 101.10 MB | 63.79 MB |

The shared pager started 364 fewer mesh requests over the route and made
no further GLB requests after the first close revolution. The warm close run still started 532
page requests. Chrome served 527 from disk, so rebuilding evicted GPU
pages still costs decode and uploads. The first orbital photo cover
appeared at about 0.30 s and the first finer page at 0.38 s. The moving
close orbit reached level 4 after 2.76 s. The 800 × 600 test at 80 ms latency
and 20 Mbit/s reached the orbital cover after 2.07 s, and the six-second
cold close revolution did not reach level 4. This misses the proposed
one-to-two-second target in those conditions.

Frame times on the desktop were about 16.7 ms at p50 and 16.8 ms at p95
and p99 on most legs. The reviewed cold arrival reached 100 ms at p99.
The shared path still registered occasional long tasks on cold loads.
It peaked at 167 draws and 2.72 million submitted triangles for the
whole scene. The texture pool allocated about 97.1 MiB including the page
table, with about 72.9 MiB of decoded retained pixels. Mesh buffers in
the geometry cache peaked at 55.6 MiB. These counters exclude browser
process overhead, CPU BVHs and transient decoder or driver allocations.
The full path summed about 5.6 s of asynchronous image-decode elapsed
time and 2.4 s of upload calls over all pages. These are cumulative work,
including concurrent decode waits, so they cannot be added to frame time.

The coverage check found zero streaming holes across 1,182,624 interior
silhouette samples from the two rapid turns and forced child outage. At
Nightingale the measured 3 m radial camera clearance reached level 5,
with a 6 cm physical-to-rendered ray offset at the sampled location. The
25 m reference direction drew level 4 after level 1 in orbit.

An offline 512-pixel stack (global level 2) and 256-pixel stack (global
level 3) have the same maximum angular resolution. Sample builds of the
two rasters occupied 30.3 and 32.3 MB respectively. At the same GPU
budget the 512 layout holds roughly one quarter as many independently
evictable pages. The pilot uses 256. A compact RG8 experiment passed one
rendered run but intermittently failed staging framebuffer completeness
in the same browser, so the shipped array uses RGBA8. KTX2 would require
an array-compatible compressed upload path and per-device fallback.

### Quantized mesh and source bounds

The packer uses a common 1 cm lattice, signed-byte normals, glTF
`KHR_mesh_quantization` and the existing Meshopt compression. Mesh tiles
include quantization error in their geometric error and widen their
bounds. The validator decodes every tile, checks its bounds and every
mixed-LOD boundary, and optionally compares positions and normals to
the corresponding Float32 pack.

| Product | Tiles | GLB bytes | Decoded attribute and index bytes | Max position / normal change |
| --- | ---: | ---: | ---: | ---: |
| v20 Float32 | 421 | 37.2 MB | 67.2 MB | Reference |
| v20 quantized | 421 | 16.7 MB | 44.4 MB | 8.62 mm / 0.388° |
| v21 quantized control | 3,072 | 92.0 MB | 243.3 MB | 8.41 mm / 0.390° |

The original quantized v21 control requested
33.8 MB of GLBs on the first close revolution and 30.1 MB on the second.
Playwright's route override disables the browser HTTP cache for that
control. Quantized v20 requested 13.1 MB and reused the meshes on the
second revolution. The registration comparison above covers the two
authored mesh sources.

The tuned v21 hierarchy targets 32,000 triangles in the root,
16,000 through level two, and 8,000 at deeper parent levels. The root's
declared geometric error fell from 8.81 to 3.60 m, so it opens fewer
branches at orbital arrival. Quantization and mixed-seam validation
cover all 3,072 GLBs and 5,164,004 sampled points in the radial bounds.
The selected v21 product has 17,866,836 source triangles and
102.36 MB of GLBs. Both candidates below used native Chromium HTTP cache,
identical immutable response headers, photo only, a 1280 × 800 viewport
and the same camera route. Geometry wire transfer is shown in MB.

| Geometry phase | Quantized v20 | Tuned v21 |
| --- | ---: | ---: |
| Orbital arrival | 1.28 MB | 0.88 MB |
| First orbital revolution | 0.14 MB | 1.59 MB |
| Second orbital revolution | 0 | 0 |
| First close revolution | 13.06 MB | 14.34 MB |
| Second close revolution | 0 | 0.21 MB |
| Oblique leg | 0 | 2.79 MB |

Close-orbit p95 frame intervals were 16.7–16.8 ms for both, while the
geometry cache reached 33.6 MB with v20 and 44.2 MB with v21. Coarse orbital
imagery appeared in 194 ms and 205 ms. A separate run with GPU readbacks
measured displayed imagery against the 1.5-pixel target. On the final
frame of the 3 m hold, v21 met the target on 92.8% of pixels, compared
with 79.8% for v20, with no absent pages in either sample. At the end of
the warm moving close orbit, v21 reached 77.2% and v20 reached 82.9%.
The lowest held-view declared geometry errors represent quantization
and mesh simplification estimates, not absolute accuracy. V21 lowers
the largest error in the 3 m cut from 3.74 m to 2.03 m. The v20 DSK
continues to own scientific geometry queries and spacecraft trajectories
are independent of which mesh is displayed.

Cube-page radial bounds union the contributions of every triangle across
the source leaves and all simplification cuts. A conservative face
projection includes page crossings and all radial intersections. The
result includes quantization and rounding margins. Page-distance and
visibility tests use the resulting Cartesian box independently of the
resident geometry. The validator checked 851,208 decoded v20 points
and 4,634,676 v21 points against the page hierarchies.

Using the local bounds with the full stationary detail target throughout
motion pulled more high-resolution imagery into view. The final pager
temporarily requests broader cover during fast turns and resumes the
stationary target after the camera settles. An exact WebP alpha audit of
the earlier run found five fully empty albedo pages totaling 2.2 kB on
the wire. Every other requested albedo page had some partial coverage.
Offline page-level opacity would therefore save little for this route.
The pager retains exact alpha checks and a 96 MiB texture target.

| Desktop phase | Shared pager before tuning | Quantized mesh and motion-aware paging |
| --- | ---: | ---: |
| First orbital arrival | 8.94 MB | 7.51 MB |
| First close revolution | 46.65 MB | 25.60 MB |
| Second close revolution | 0.17 MB | 0.13 MB |
| Full route | 63.79 MB | 44.58 MB |

The warm orbital revolution still made zero asteroid requests. The warm
close run started 534 page requests and evicted 534 entries. Cumulative
decode and upload elapsed time in that leg was 1.09 s and 0.49 s.
The texture pool still allocated 97.1 MiB and retained up to about
72.9 MiB of decoded imagery. The geometry cache peaked at 32.1 MiB.
Close-orbit frames measured 16.7 ms at p50 and 16.8 ms at p95/p99,
with pager updates at about 3.4 ms p50 and 4.4 ms p95 during the cold
close revolution. Cold-start long tasks remain. The initial coarse
orbital view appeared at 0.62 s in this desktop run.

The 20 Mbit/s, 80 ms run reached the 1.5-pixel target on 50% of visible
pixels at 1.06 s into the cold close revolution. It did not reach 90%
within six seconds. The warm close revolution reached 90% at 5.14 s.
No sampled pixels lacked a resident virtual page after orbital arrival.
The root-silhouette test recorded 176 depth-coverage disagreements
across the close, zoom and oblique phases out of about 4.51 million
interior samples in those phases. A coarse root silhouette can differ
from a mixed-LOD surface, so those samples do not certify continuous
hole-free coverage. The supplied permalink and two rounds of mouse
input produced five root-silhouette differences on the cold run and
zero on the warm run, with resident imagery at every rendered sample.
At three sites selected by a 16,384-ray source comparison, the browser
test approached the coarse DSK from outside and checked the air gap
against the actual committed triangles. The largest observed
rendered-to-physical difference was 7.90 m. All approaches cleared the
drawn surface by at least 2 m.

Nine sampled level-5 directions per source, including both sides of
180°, a normal-albedo gap, Nightingale and Roc Saxum, agreed with the
original raster coverage at those points. Median absolute DN differences
were 6 for albedo and 2 for photography. The check compares nearest
stored pixels and includes resampling and WebP differences.
