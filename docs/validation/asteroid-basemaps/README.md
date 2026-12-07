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

Both imagery pyramids preserve the published planetocentric projection and
NoData masks. At the finest level, the map grid has 4.79 cm spacing on the
250 m reference sphere. The input samples are 6.25 cm normal albedo and 5 cm
photography. Their masks cover 79.4% and 99.81% of center directions weighted
by solid angle, respectively. These are display samples. USGS describes a
mean photo spatial accuracy near 30 cm and a source orthorectification mesh
with roughly 80 cm mean facet spacing. The rendered appearance can therefore
be more detailed than the physical terrain model supports.
[USGS photographic mosaic](https://astrogeology.usgs.gov/search/map/bennu_osiris_rex_ocams_global_pan_mosaic_5cm)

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

## Reproduction and cost

```sh
bash scripts/fetch-near-earth-surfaces.sh
bash scripts/fetch-near-earth-surfaces.sh --maps       # GDAL 3.13 with WebP
bash scripts/fetch-near-earth-surfaces.sh --references
bash scripts/fetch-near-earth-surfaces.sh --refinement
npm run build
node scripts/compare-asteroid-shapes.mjs
node scripts/validate-irregular-mesh.mjs
CL_VIEWER_URL=http://localhost:5173 node scripts/test-asteroid-basemaps.mjs
```

The five orientation and shape kernels total 6.36 MB on the wire. The fallback
maps add 900,056 bytes for Bennu and 346,020 bytes for Ryugu. The two decoded
RGBA8 textures with mipmaps account for about 24 and 33 MiB, respectively.
Baseline positions, normals and indices add 4.54 and 4.58 MiB. These estimates
exclude the CPU BVH, temporary decode buffers and shared scene resources.

With Chrome and ANGLE Metal on an Apple M4 Max at 1280 × 800, the Solar System
assets were ready after about 2.1 s with zero asteroid shapes, maps or
tilesets requested. The first settled Bennu orbital view had 47 visible
tiles, about 33 MiB in the tile cache and 6.8 ms median synchronous render
and readback. Nightingale at 3 m radial clearance drew level 5 at the center
(9.6 cm nominal map grid), with a 6 cm visual-to-DSK ray offset, roughly
62–80 MiB in the tile cache and about 20 ms render and readback. A zoom from
orbit toward 59.017°E, 29.405°S replaced level 3 with level 6 at the center.
In the 1408 × 1050 capture of that direction, the selected level-6 patch
composed to about 8 cm per texel at the 250 m map reference radius.
The complete path, including fast moves across Bennu and a visit to Ryugu,
transferred 46–49 MB of asteroid assets in two runs. After returning to the
distant view, the asteroid tiles and DSK were released. The 128 MiB tile
cache target excludes source image caches and temporary decode memory.

Tilting at a fixed position uses the same screen-space error target as a
stationary view. The browser check tracks a rendered patch through the tilt
and verifies that it keeps the same mesh. A separate cache keeps up to
40 MiB of encoded imagery and GLBs while refinement is active. In a local
Chrome close-orbit check, revisiting the first side of Bennu after viewing
the opposite side issued 32 browser requests, down from 469. Both runs drew
131 tiles once the revisited view settled.

The browser check also reads six synthetic color samples through the fragment
shader, covering longitude sign, latitude orientation, both sides of ±180°
and photographic fallback through an albedo hole.

Shared asset paths and frame kernels are declared in
[`base/near-earth-asteroids.json`](../../../apps/viewer/test-catalogs/base/near-earth-asteroids.json).
A mission catalog can reference the same paths with its own SPK trajectory.
The pinned kernel set is served by the existing #137 data host under
`kernels/near-earth-surfaces-423-baseline-v1/`. The Bennu refinement is pinned
under `irregular-surface/bennu/ola-v20-ptm-v1/`. Product URLs and digests are in
[`bennu-surface.json`](../../../scripts/data-hosting/sources/bennu-surface.json).
