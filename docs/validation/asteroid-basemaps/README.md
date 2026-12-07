# Bennu and Ryugu surfaces

The Solar System catalog loads the mission DSK as each asteroid comes into view.
Both asteroids retain their catalog Keplerian trajectories and use mission
kernels for body orientation. Bennu streams a denser 3D Tiles mesh and two
registered imagery pyramids as the camera approaches. Under **Surface layers**,
hide **Normal albedo** to see the original PolyCam photography. Hide both to
inspect neutral relief. The normal albedo uses scene illumination. The photo
fills holes in the albedo and preserves its original slope shading in **Original**
imagery lighting. Where both maps have gaps, the viewer draws neutral relief.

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
mesh by 90° substantially worsened the fit. The pilot uses v20 because the
sampled typical deviation was smaller and the source GLB is 60.6 MB,
compared with 321.6 MB for v21. The maximum difference remains site-dependent.
The mesh audit checks matching edges across all 421 tiles and every replacement
boundary. The nearest triangle to the center in the entire hierarchy is over
214 m away. The renderer uses a 210 m interior sphere to skip tile bounds that
are fully behind the body. [NASA SVS products](https://svs.gsfc.nasa.gov/5069)

The PDS OLAv21 5 cm and 20 cm collections provide overlapping local DTMs
intended for global coverage, with FITS and OBJ products. A representative
20 cm OBJ is 36 MB before conversion. The mission's LIDAR cross-calibration
reports global DTM accuracy better than ±20 cm. The sampling intervals do
not establish independent accuracy for any local tile. The pilot uses a
single closed global mesh so its replacement boundaries can be checked directly.
The PDS DTMs would require overlap selection, registration and boundary
validation before they could replace parts of that mesh.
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
Imagery retains pinned photographic roots, keeps previously displayed
ancestors in the GPU budget, and skips photo refinement under ready opaque
albedo. Source alpha and page residency are distinct. An explicit
fully transparent albedo page can replace a coarser mixed page and let
photography show through.

The camera follows the physical DSK's radial floor on Bennu. The three-metre
Nightingale test checks the realized eye position in the DSK frame. The
probe reports Float32 representation error, source uncertainty when known,
and a separate rendered-to-physical offset for that ray. The 3.15M-plate
physical DSK is about 108 MiB uncompressed before building a CPU BVH.
A proximity query path could load validated physical subsets on demand
through `SurfaceQueryLoader`. It would need an independent source-coverage
index and conservative bounds for the nearest hit. The current synchronous
probe and camera use the pinned 196k-plate source, whose empirical
disagreement with the finer DSK reaches metres.

The browser test reads geometry coverage and shader residency separately
over interior silhouette pixels on rapid turns and when all non-root GLBs
fail. It also reads six synthetic fragment colors for longitude sign,
latitude orientation, both sides of 180°, and photographic fallback through
an albedo hole. The cold root outage uses the original DSK. One bounded
visual cache can remain dormant after the physical shape leaves the view.

## Reproduction

```sh
bash scripts/fetch-near-earth-surfaces.sh
bash scripts/fetch-near-earth-surfaces.sh --maps
bash scripts/fetch-near-earth-surfaces.sh --references
bash scripts/fetch-near-earth-surfaces.sh --refinement
python3 scripts/pack-bennu-imagery.py .cache/near-earth-surfaces apps/viewer/test-catalogs/data --cube
node scripts/compare-asteroid-shapes.mjs
node scripts/validate-irregular-mesh.mjs
CL_VIEWER_URL=http://localhost:5174 node scripts/test-asteroid-basemaps.mjs
CL_VIEWER_URL=http://localhost:5174 ASTEROID_PROFILE=1 ASTEROID_TRACE=/tmp/bennu-network.json node scripts/test-asteroid-basemaps.mjs
```

Use `ASTEROID_MODEST=1 ASTEROID_THROTTLE=1 ASTEROID_PRESSURE=1` for the
800 × 600 viewport, 20 Mbit/s down, 80 ms delay and reduced texture budget.
The profile runs both a cold and warm full orbit at two radii, zoom
reversals, oblique flight and site jumps. It records all request attempts
and bytes observed by Chrome DevTools, including worker requests.
Reported draw calls and triangles cover the entire viewer. The full-frame
coverage comparisons use a separate render target outside the timed path.

The two cube products are pinned under `cube-imagery/bennu-cube-photo/`
and `cube-imagery/bennu-cube-albedo/`, both at build `ocams-registered-v1`.
Their combined stored size is about 325 MB. The shipped viewer requests
pages proportional to the view. Geometry continues to use the pinned
`irregular-surface/bennu/ola-v20-ptm-v1/` tileset. Both asteroid DSKs use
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

On 27 sampled GLBs, packing attributes on a shared centimetre lattice
and storing signed-byte normals reduced Meshopt position and normal
streams from 2.18 to 0.79 MB. The largest sampled position displacement
was 8.6 mm and normal change 0.39°. Index data was excluded. This encoding
experiment did not establish bounds, mixed-LOD seam behavior, decode
latency or a production GLB format. The shipped mesh retains its validated
Float32 triangles and compression.

A fixed v20 full-mesh control with the same imagery used 32.6 MB for its
initial GLB and 77 MiB of geometry buffers. It reached the first textured
view at 1.10 s and submitted up to 8.46 million triangles across the view's
passes. The streamed v21 control requested 6.07 MB of mesh data during
orbital arrival and 74.23 MB during its first close revolution. The
corresponding v20 totals were 2.82 and 29.26 MB. The measured registration
differences and orbit cost favor the shipped v20 surface. Both controls
can be packed with `scripts/pack-irregular-mesh.mjs`; pass the result via
`ASTEROID_MESH_CONTROL` to the browser profile.

Nine sampled level-5 directions per source, including both sides of
180°, a normal-albedo gap, Nightingale and Roc Saxum, agreed with the
original raster coverage at those points. Median absolute DN differences
were 6 for albedo and 2 for photography. The check compares nearest
stored pixels and includes resampling and WebP differences.
