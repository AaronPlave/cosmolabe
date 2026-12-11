# Bennu and Ryugu surfaces

The Solar System catalog loads the mission DSK as each asteroid comes into view.
Both asteroids retain their catalog Keplerian trajectories and use mission
kernels for body orientation. In **Surface layers** → **Bennu imagery**,
choose **Original photography** (default), **Normal albedo**, or **Neutral
relief**. The choice is saved in the viewer. Each raster uses its own
coarse cube pages on the streamed surface and fallback DSK. Unmapped pixels
show neutral relief. Ryugu exposes **Normal albedo** (default) and
**Neutral relief** in the same control. Ryugu's registered raster responds
to scene lighting. In Original imagery lighting, Bennu photography
retains its acquisition shading. Simulated photographic lighting is
approximate.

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

The detailed mesh query is asynchronous. It walks the published v21 bounds
without camera input, reads only the necessary finest tiles, and builds
worker BVHs. The worker uses a 32 MiB estimated BVH budget and allows
four concurrent queries. Rendering and queries share pending downloads
and a 12 MiB compressed byte cache keyed by immutable asset URL.
Cancellation abandons the query and leaves shared reads available to other
consumers. Finite nearest-hit and sorted multi-hit queries distinguish a
miss from an asset error, an unachievable mesh tolerance, or a budget limit.
Representation error is about 8.8 mm relative to the source triangles.
A nearly tangent ray can incur a larger intercept-distance change. The
bound says nothing about the scientific uncertainty of OLA or registration.

Point Probe offers the v21 radial-intercept query and the exact pinned
196k-plate mission DSK. The reported intercept is measured from Bennu's
center. Bennu has no altitude datum for the probed mesh. A negative
camera reference height means the camera lies inside the selected
reference figure. Existing synchronous picks, measurements, instrument
intersections, and frame-owned navigation continue to use their existing
native or rendered geometry contracts. In particular, the radial camera
guard is an interactive constraint and the published instrument poses
keep their archived geometry and time semantics.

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
also requests coarse offscreen casters. Depth texels carry ancestor
coverage and simplification error. Only overlapping LODs can receive an
extra tolerance, which fades to zero across the outer half of the error
range. Separate coverage uses the ordinary receiver-plane depth test. Medium spans 600 m with 2,048 texels, for 29 cm map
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
Among 3,720 sampled pixels, the reviewed renderer reduced false shadows
from 321 with v20 casters to 12 with v21. Missed shadows fell from 30
to 14. The Medium global depth and metadata targets use about 32 MiB.

### Solar shadows and pixel interpolation

Terrain shadows default to Medium for both asteroids. An explicit
setting is saved. Off releases the render targets, stops caster-only
tile demand and skips shadow-map receiver sampling. In Natural lighting,
direct rays through the solid interior are still occluded. Flood and
Bennu's acquisition-lit photography keep their existing lighting.

Bennu's close pass adds a texel-aligned light-space window centered
on the surface pivot or the camera ray. Its caster cut includes the
padded volume all the way upstream. While replacement pages arrive,
the previous complete coverage fades from its edges as it loses
validity. The shader blends three local samples spaced four simulated
seconds apart with quadratic weights and uses a single current-time
sample if the required Sun directions are unavailable or too far apart.
The global map always uses the displayed epoch and is reused at fixed
Sun and caster cut. A close 48 m Medium window samples at 4.7 cm.
Broader windows reduce the local map size and can use four comparison taps
where projected pixels fit the raster. The local window retires in orbit.

Ryugu casts and receives shadows on the same 200,000 registered DSK plates
used for physical queries. It uses the shared whole-body pass with a
single depth sampler and no local window. The outer shadow envelope
comes from the loaded mesh's bounding sphere extended to the body
origin (537.47 m). The closest plate to the origin bounds the interior
sphere (379.30 m). All 300,000 indexed edges have exactly two oppositely
oriented incident plates, and the origin is inside the mesh.
The catalog's static shadow opt-in is for a closed mesh enclosing its
frame origin. The existing Solar System include also supplies this
baseline to mission catalogs that reuse the definition and assets.
The ONC-T raster stays at its native grid. Ryugu uses the default
reflectance lighting.

| Quality | Global raster | Global attachments | Bennu maximum including local attachments |
| --- | ---: | ---: | ---: |
| Low | 1024² | 8 MiB | 14 MiB |
| Medium (default) | 2048² | 32 MiB | 56 MiB |
| High | 3072² | 72 MiB | 168 MiB |

Sizes are capped by the device texture limit. The attachment figures
include depth and caster metadata and exclude geometry and imagery.

Smooth and Nearest are selectable for each basemap before the pager
exists. The preference survives source switches, pager recreation and
scene reload, and viewer snapshots replay it. The Chromium stripe test
measured 6,391 interpolated pixels with Smooth and zero with Nearest in
the 80×80 crop for each source. Switching the control issued zero raster
requests.

Bennu's Normal albedo and Neutral relief use the published panchromatic
ROLO coefficients and normalized Lommel–Seeliger disk response in Natural
lighting. The source fit excluded incidence and emission angles above
82° and the 130° phase data. The display bounds the response outside
the fitted ranges. The 8-bit display stretch supports relative angular
photometry. It does not preserve absolute rendered I/F.
Simulated acquisition photography keeps its separate approximate
relighting. [Golish et al., Table 3](https://doi.org/10.1016/j.icarus.2020.113724)
[USGS 8-bit source and stretch](https://astrogeology.usgs.gov/search/map/bennu_osiris_rex_ocams_global_albedo_mosaic_6_25cm)

The Chromium worker matched intersection counts for 96 finite rays
against the original v21 triangles, including misses, grazing rays and
multi-hit rays. In the sampled radial, oblique and grazing classes the
p95 intercept differences were 2.6, 4.3 and 7.1 mm, with a 20.2 mm
maximum in the grazing class.

### Native product and compact texture audit

The PDS archive lists 800 native 5 cm DTMs and 200 native 20 cm DTMs.
The OBJ labels give center-of-mass Cartesian kilometres. Four inspected
FITS products contained finite Cartesian coordinates and over 99.98%
of grid cells recorded contributing shots. On three source OBJs near
the recording site, 8,192 radial samples per tile produced 0.28–0.33 m
p95 difference from the closed global v21 mesh and up to 5.69 m.
One 20 cm/5 cm pair agreed to 5.6 cm p95 in the sampled overlap, with
a 3.16 m maximum. The two 20 cm OBJs disagreed by 13.3 cm p95 and
6.18 m maximum. Radial discrepancies can grow at overhangs when the
first intersection switches facets. A clipped replacement would need
explicit boundary ownership, transition geometry and a watertightness
check before it could safely replace a closed renderer or query branch.
Run `node scripts/audit-bennu-dtm.mjs ORIGINAL_V21.glb LOCAL_DTM.obj …`
with the files in the PDS collection.
[PDS tilesets](https://sbnarchive.psi.edu/pds4/orex/orex.altimetry/data_derived_altimetry_lidar_tileset_models/global_tileset_models/)

A six-site overlap check used 24 m windows resampled to 25 cm. Undoing
the documented PolyCam display stretch for unclipped samples and
searching offsets within two metres per axis found best sample correlations of
0.22–0.72 and shifts that varied by site, from 0.5 to 2.7 m in magnitude.
MapCam was roughly 9.5× the inverse-stretched values in those windows.
This comparison does not identify the gain as a spectral conversion or
validate a common control net. The calibrated Float32 PolyCam product
was listed, but this endpoint returned HTTP 200 to the range probe for
the 1.26 GB object, so the overlap check used the documented quantized
stretch instead. OLA FITS plane 11 is a relative average of facet
returns, and OLA L2A requires pulse range and angle screening before
use as 1064 nm reflectance. Neither substitutes for calibrated
panchromatic polar data. The albedo holes continue to draw neutral
relief. [Calibrated PolyCam archive](https://sbnarchive.psi.edu/pds4/orex/orex.image_processing_v1.0/data_albedo/)
[OLA SIS](https://sbnarchive.psi.edu/pds4/orex/orex.ola/document/ola_sis_7.0.pdf)
[Altimetry SIS](https://sbnarchive.psi.edu/pds4/orex/orex.altimetry/document/altimetry_sis.pdf)

Direct typed-array RG8 uploads avoided the staging framebuffer error
in a detached 48-page trial on Apple M4 Max. The array used 8.5 MiB
versus 17 MiB for RGBA8. Uploading the same pages took 71 ms cold
and 25 ms warm for RG8, compared with 27 ms cold and 26 ms warm for
RGBA8, excluding image decode and canvas readback. The tested source
pages also included 31,374 non-gray valid pixels with up to 18 levels
of channel difference. A luminance-plus-coverage format would discard
those differences, so the renderer keeps RGBA8.

```sh
ASTEROID_INTERACTIVE=1 ASTEROID_DPR=2 ASTEROID_BUDGET_MB=12 ASTEROID_PIVOT=1 ASTEROID_VALIDATE_TRACE=1 ASTEROID_TRACE=/tmp/bennu-interactive.json CL_VIEWER_URL=http://localhost:5174 node scripts/test-asteroid-basemaps.mjs
ASTEROID_REPORTED_VIEW=1 CL_VIEWER_URL=http://localhost:5174 node scripts/test-asteroid-basemaps.mjs
ASTEROID_STATIONARY=1 CL_VIEWER_URL=http://localhost:5174 node scripts/test-asteroid-basemaps.mjs
ASTEROID_SHADOW=1 ASTEROID_V21_QUERY=1 ASTEROID_SHADOW_TEMPORAL=1 CL_VIEWER_URL=http://localhost:5174 node scripts/test-asteroid-basemaps.mjs
ASTEROID_SHADOW=1 ASTEROID_SHADOW_TEMPORAL=orbital ASTEROID_DPR=2 CL_VIEWER_URL=http://localhost:5174 node scripts/test-asteroid-basemaps.mjs
ASTEROID_INTERPOLATION=1 CL_VIEWER_URL=http://localhost:5174 node scripts/test-asteroid-basemaps.mjs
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

### Distant shape proxies

Deferred `Dsk` entries can set `visualProxy` to a self-contained GLB. The
viewer prefetches it with the catalog and keeps it for that scene. The GLB
uses Y-up metres relative to the DSK origin. The viewer restores the
body-fixed axes and uses the same attitude as the mission shape.

The proxy draws while the detailed surface is pending and returns after
eviction. The native DSK still starts at a 12 CSS pixel projected radius and
uses its existing 6-pixel eviction threshold and grace period. Bennu can
also replace its proxy with a ready streamed cut before the native DSK
arrives. The proxy supports entity selection. Surface picks, clearance and
scientific intersections use their existing sources.

| Body | Measured source simplified for the proxy | Triangles | GLB bytes | Gzip bytes | Silhouette overlap |
| --- | --- | ---: | ---: | ---: | ---: |
| Bennu | OLA v20 DSK in `IAU_BENNU` | 1,096 | 21,148 | 18,188 | 98.90% |
| Ryugu | Hayabusa2 SfM 200k DSK in `RYUGU_FIXED` | 1,094 | 21,104 | 18,150 | 98.85% |

Overlap is intersection over union against each pinned DSK in a matched
320 × 320 browser render at the test's representative viewing angle. The
browser check also covers cold approach with an injected HTTP 503, a warm
zoom reversal, eviction, and revisit. It checks that only one representation
draws, only one proxy is fetched per body, and native queries stay unavailable
until the DSK arrives. Set `ASTEROID_CAPTURE_DIR` to save the captures locally.

```sh
node scripts/build-asteroid-proxies.mjs
ASTEROID_PROXY=1 CL_VIEWER_URL=http://localhost:5174 node scripts/test-asteroid-basemaps.mjs
```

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

### Native shadow and Ryugu acceptance

```sh
export CL_VIEWER_URL=http://localhost:5174
ASTEROID_SHADOW=1 ASTEROID_SHADOW_TEMPORAL=native ASTEROID_DPR=2 \
  node scripts/test-asteroid-basemaps.mjs
ASTEROID_SHADOW=1 ASTEROID_SHADOW_TEMPORAL=only ASTEROID_V21_QUERY=1 \
  node scripts/test-asteroid-basemaps.mjs
ASTEROID_RYUGU=1 node scripts/test-asteroid-basemaps.mjs
```

The exact reported Bennu pose at ET 13872.593600014807 is replayed at
1968 × 1080 (984 × 540 CSS, DPR 2), with High shadows, Natural lighting
and Simulated lighting for Original photography. The permalink
provides the pose and epoch. Appearance was reconstructed from the
review. At 328 m from Bennu's center, the 3072² global raster and three
1024² local samples occupy 96 MiB. In a 120-frame GPU run on Apple M4
Max, median/p95/p99 frame time including redraws was 10.1/17.5/18.9 ms.
The p95 remains above 16.7 ms. The matching condition can enforce
median and p95 with `ASTEROID_SHADOW_GPU_BUDGET=16.7,25`.
`ASTEROID_SHADOW_CLIP=1` with `ASTEROID_CAPTURE_DIR` saves the
native color, paused, and Off sequences outside the repo.

Matched 2× and 60× captures at the reported pose, a radial dolly out to
365 m, and the close permalink at ET 667.6587999999015 used the same
settled cuts. The cleanup matched the prior shader frame for frame in
all six cached image sequences. The close and reported 2× captures
had no short color reversals in the sampled crop. The 60× global-only
and close controls retained 1,459 and 246 events respectively. The
compiled Bennu material used 10 of 16 available fragment texture units.

The replay uses the actual rendered cuts and tracks body-fixed samples
against the full v21 mesh and rendered-geometry BVHs at every sampled
epoch. Its references cover the production blend, global-only output,
and the actual local sample times on valid coverage. At the reported
pose, the production mask disagreed with 2.46% of 17,875 source
comparisons. The detached caster fixture checks separated blockers,
coincident parent/child geometry and tapered transitions. For the
reported pixel (132, 493), the LOD overlap correction changed an
erroneously bright global pulse (69, 104, 79 sRGB) to (69, 64, 79).
The corresponding production blend still moved through (42, 59, 74).
The fixed-Sun dolly qualifies receivers against source visibility in
both directions of the global/local transition.

Rasters can gain or lose small casters as the Sun rotates, even when
the geometry is fixed. Temporal blending smooths some of that motion
but can also blend disagreeing local rasters. At (628, 896), nine
source rays saw the Sun while the three local raster samples estimated
62%, 0%, and 88% visibility. Wider global-only views still show
sparkle around rocks near the terminator. Color reversal counts can
include real shadow motion and do not establish its absence.

The Ryugu check verifies the registered Urashima-area hit, appearance
settings across reload, on/off shadow pixels, no redraws during fixed-Sun
camera motion, a redraw on Sun advance, and bounded allocation at
Medium and High. The same saved Off setting is checked on Bennu's
streamed caster cuts. At 1968 × 1080 on M4 Max, 120 timed Ryugu frames
at an oblique 1.2 km range took 1.28/1.61 ms median/p95 with shadows Off,
1.20/2.26 ms on Medium, and 1.64/2.27 ms on High. Both active modes
redrew at every changed epoch. The linked material used three fragment
texture units including the shadow depth sampler. Ryugu retains the
mission DSK and native global albedo baseline. Full high-resolution
mesh and imagery products are separate work.
