# Bennu and Ryugu baseline surfaces

The Solar System catalog uses the mission DSK plates for drawing, picking and
occlusion. Both asteroids retain their catalog Keplerian trajectories. The
mission kernels determine body orientation, and the reflectance maps supply
the lit material's base color. In **Body info**, clear **Surface basemap** to
inspect neutral relief. That view also appears wherever a map has no data or
fails to load.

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
maxima are empirical and can miss local extremes. The production shader uses
the same indexed triangles as the CPU BVH, with Float32 positions at the
native kilometre scale.

| Body | Finer DSK | Radial median / p95 / max | Nearest surface median / p95 / max |
| --- | --- | --- | --- |
| Bennu | OLA v020 0.88 m, 3,145,728 plates | 0.15 / 0.85 / 4.76 m | 0.14 / 0.71 / 2.25 m |
| Ryugu | SfM v20200815 800k, 799,998 plates | 0.06 / 0.22 / 1.44 m | 0.06 / 0.20 / 0.62 m |

Browser acceptance centers [Roc Saxum](https://planetarynames.wr.usgs.gov/Feature/15881)
at 25.36°E, 23.46°S and [Urashima crater](https://pmc.ncbi.nlm.nih.gov/articles/PMC7370239/)
at 92.5°E, 8.3°S, then checks that the DSK probe returns those body-fixed
coordinates and that the neutral view still hits the body. The captures show
the boulder and crater morphology at the corresponding sites. This verifies
recognizable feature placement at the baseline scale. The viewer probes give
Cartesian and planetocentric coordinates. There is no defined vertical datum.

![Orbital views centered on Roc Saxum on Bennu and Urashima crater on Ryugu](orbital-views.webp)

## Reproduction and cost

```sh
bash scripts/fetch-near-earth-surfaces.sh
bash scripts/fetch-near-earth-surfaces.sh --maps       # GDAL 3.13 with WebP
bash scripts/fetch-near-earth-surfaces.sh --references
npm run build
node scripts/compare-asteroid-shapes.mjs
CL_VIEWER_URL=http://localhost:5173 node scripts/test-asteroid-basemaps.mjs
```

The five orientation and shape kernels total 6.36 MB on the wire. The map
files add 900,056 bytes for Bennu and 346,020 bytes for Ryugu. At RGBA8 with
mipmaps the estimated resident texture sizes are 24.0 and 33.0 MiB respectively.
The positions, normals and indices account for a further 4.54 and 4.58 MiB
respectively, excluding the CPU BVH, temporary decode buffers and shared scene
resources. The browser script reports initial asset load time and synchronous
render-plus-canvas-readback across overview, orbital and close views. It also
exercises the UI toggle, source-qualified picking and failed-map fallback.

With Chrome and ANGLE Metal on an Apple M4 Max at 1280 × 800, the local Solar
System initial asset stage completed in 2.14 s. Median render-plus-readback
times over five warm frames were 4.7 / 6.8 / 16.1 ms for Bennu and
4.9 / 6.3 / 8.6 ms for Ryugu at overview / orbital / close distances.
These timings include synchronous canvas readback and other scene drawing.

Shared asset paths and frame kernels are declared in
[`base/near-earth-asteroids.json`](../../../apps/viewer/test-catalogs/base/near-earth-asteroids.json).
A mission catalog can reference the same paths with its own SPK trajectory.
The pinned kernel set is served by the existing #137 data host under
`kernels/near-earth-surfaces-423-baseline-v1/`.
