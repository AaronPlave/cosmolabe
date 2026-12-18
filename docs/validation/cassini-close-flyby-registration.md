# Cassini ISS close-flyby registration

The full-mission scene uses the pinned [cassini-v2 archive](https://data.aaronplave.com/streamed-kernels/cassini-mission/cassini-v2/coverage.json). This note separates the camera, timing, shape and attitude contributions to drape registration. The comparisons use the same matched features, and the baseline is what main actually renders. Image credit NASA/JPL/SSI.

## What main renders

On main, Iapetus and Rhea have a scalar catalog `radius`. `CatalogLoader.extractRadii` prefers the PCK `RADII` over a scalar radius, so main already drew both moons on the pck00010 figures: 745.7 × 745.7 × 712.1 km and 765.0 × 763.1 × 762.4 km. The 718 km and 764 km spheres were never rendered. Chrome captures of Iapetus from both checkouts have identical bare-globe pixels. This branch states those radii explicitly, which does not change rendering. Enceladus on main used explicit legacy radii of 256.3 × 247.3 × 244.6 km. The previous revision of this note compared against the spheres and overstated the Iapetus improvement about tenfold. The `--baseline` capture emulation that produced that comparison has been removed.

## Rendered overlap

![Main and this branch, same pairs and viewer pose](../images/cassini-registration/close-flyby-pairs.jpg)

Red and cyan show two acquisitions draped in Chrome, viewed from the first image's pose. The left column is a checkout of main, and the right column is this branch. Enceladus visibly converges. Iapetus and Rhea are unchanged, for the reasons below. To capture, run `scripts/test-cassini-iss-registration.mjs` against each checkout's Vite server, with `CL_VIEWER_URL` and `CL_CAPTURE_LABEL`. Pass `--nac-full` for main, which cannot draw the WAC and SUM2 frames. `CL_CASSINI_KERNEL_DIR` serves a local copy of the published kernels. Images are discovered by OPUS product ID.

## Contributions on identical matches

The matches are SIFT ties screened by a homography. Nothing is fitted to them. Pixel Δ is image A's intercept projected into image B, compared with the matched B pixel. Surface Δ is the distance between the two intercepts. Each column adds one change to the previous one. The rendered relief samples the shipped 1024 × 512 8-bit texture at the 512 × 384 globe vertices.

| Pair (OPUS `co-iss-…`) | Main | + ISIS optics | + shutter midpoint | + figure | + source relief | + rendered relief |
| --- | --- | --- | --- | --- | --- | --- |
| Iapetus `n1568126415` / `n1568126318` | 33.7 px · 1.64 km | 33.6 · 1.63 | 33.6 · 1.63 | (unchanged) | n/a | n/a |
| Iapetus `n1568127025` / `n1568126885` | 340 · 3.75 | 341 · 3.75 | 341 · 3.75 | (unchanged) | n/a | n/a |
| Enceladus `n1637463028` / `n1637462964` | 57.1 · 1.76 | 57.0 · 1.76 | 57.0 · 1.76 | 14.9 · 0.41 | 8.0 · 0.16 | 8.0 · 0.16 |
| Enceladus `n1637462964` / `n1637462909` | 40.6 · 1.84 | 40.7 · 1.84 | 40.7 · 1.84 | 11.3 · 0.47 | 5.3 · 0.19 | 5.3 · 0.19 |
| Enceladus `n1637463944` / `n1637464050` | 9.8 · 0.53 | 9.6 · 0.50 | 9.6 · 0.50 | 12.5 · 0.93 | 12.1 · 0.85 | 12.1 · 0.86 |
| Rhea `n1646247309` / `n1646247422` | 4.87 · 0.50 | 4.48 · 0.47 | 4.48 · 0.47 | (unchanged) | 4.43 · 0.46 | 4.43 · 0.46 |
| Rhea `n1646247204` / `n1646247309` | 3.11 · 0.56 | 3.64 · 0.65 | 3.64 · 0.65 | (unchanged) | 3.63 · 0.61 | 3.64 · 0.62 |

Values are medians. The 90th percentiles are within 1.25× of the medians. The shutter midpoint moves epochs by at most 0.5 ms, and its effect does not show at three decimals. The filter focal lengths and radial term move matches near the centre by less than 0.6 px. They matter at detector edges and for the WAC, where the ISIS ray tests below apply. On Enceladus, the gain comes from the shape: first the Thomas et al. figure, then the Schenk relief.

## Stereo diagnosis

Triangulating each pair's matched rays separates shape from pointing. The miss distance between rays cannot be explained by any surface. The triangulated height tests the surface model.

| Pair | Convergence | Ray miss in B | Triangulated height |
| --- | ---: | ---: | --- |
| Iapetus 1 | 3.5° | 6.0 px | +3.1 km above the figure |
| Iapetus 2 | 11.4° | 1.8 px | +17.1 km above the figure (5–95%: 15.6–19.9) |
| Enceladus 1 | 9.2° | 6.3 px | 0.27 km below the Schenk DEM |
| Enceladus 2 | 6.0° | 2.5 px | 0.35 km below the Schenk DEM |
| Enceladus 3 | 1.8° | 9.5 px | (no stereo constraint) |
| Rhea 1, 2 | 0.16° | 2.4, 3.5 px | (no stereo constraint) |

The Iapetus pair 2 rays agree to within 2 px, 17 km above the reference ellipsoid. That is the equatorial ridge. Giese et al. (2008) measured −10 to +13 km on the leading side, and the ridge rises to about 20 km. The 341 px residual is therefore unmodelled relief, not camera or attitude error. The Rhea pairs and Enceladus pair 3 nearly share a viewpoint, so shape cannot move them. Their few-pixel residuals are relative reconstructed attitude. These are the cases where shape shows no gain. Enceladus pair 3 is covered by the USGS bundle adjustment below.

## Absolute landmarks

Overlap agreement cannot show a common displacement of both images. Each image is therefore compared with an independently controlled map. The map is resampled into the detector through the same pose and surface, and features are matched against the observed image. No pose or offset is applied.

**Enceladus** uses the Schenk and McKinnon (2024) 100 m controlled mosaic, which shares the relief's control and datum. Its longitudes are converted to the scene frame with the tie described under Frames.

| Image | GSD | Landmarks | Main median / max | This branch median / max |
| --- | ---: | ---: | --- | --- |
| `n1637463028` | 12.3 m | 68 | 147 / 164 px · 2.96 km | 72 / 91 px · 1.46 km |
| `n1637462964` | 14.4 m | 81 | 156 / 166 px · 4.66 km | 57 / 70 px · 1.63 km |
| `n1637462909` | 16.4 m | 54 | 148 / 159 px · 5.89 km | 47 / 62 px · 1.78 km |
| `n1637463515` | 17.5 m | 524 | 78 / 90 px · 1.61 km | 26 / 33 px · 0.51 km |
| `n1602274900` | 228 m | 59 | 41 / 50 px · 9.7 km | 45 / 46 px · 10.9 km |

The remaining 2009 residual points the same way across the sequence, mostly along the line axis. It is 26–72 NAC px, or 0.15–0.43 mrad. That systematic offset is the signature of reconstructed CK error. None of these four frames is in the USGS bundle adjustment, and no offset is fitted to them. With reconstructed pointing the 2008 frame is unchanged at about 10 km, or 0.27 mrad. The USGS solution below brings it to 0.4 km. The 2015 frames at 35–370 m/px found no reliable match against the map.

**Rhea.** These high-sun frames do not share SIFT features with the low-sun USGS 417 m mosaic, but bright fracture traces appear in both. The table reports the translation that best aligns the traces as a measurement, and it is never applied. At zero offset, the median trace-to-trace distance is 22–41 px in both builds.

| Image | GSD | Main | This branch |
| --- | ---: | ---: | ---: |
| `n1646247204` | 86 m | 3.1 km | 3.0 km |
| `n1646247309` | 91 m | 4.4 km | 4.4 km |
| `n1646247422` | 96 m | 2.8 km | 2.6 km |
| `n1646247520` | 102 m | 1.6 km | 2.6 km |

Rhea absolute placement is unchanged, at a median of about 2.8 km or 0.2–0.3 mrad. It is attitude-limited like the relative pairs. The mosaic is orthorectified on a 764.1 km sphere, which adds up to a few kilometres of relief parallax.

**Iapetus.** No independent control applies at kilometre scale. The USGS Cassini–Voyager 803 m mosaic is orthorectified on a 736 km sphere, so near the ridge its feature longitudes carry tens of kilometres of relief parallax. The Robbins crater catalogue is tied to the same basemaps. No measured Iapetus DEM is public. The USGS foundational products list Schenk's Saturnian satellite topography as unreleased. The PSI SPC catalogue, which archived Rhea, Dione, Tethys and Mimas, has no Iapetus model yet. The ridge is the practical remedy, and it is source-limited.

## Refined Enceladus pointing

![Reconstructed and USGS bundle-adjusted pointing, as drawn in Chrome](../images/cassini-registration/enceladus-refined-pointing.jpg)

USGS Astrogeology publishes [`Enceladus_CISS_2019Shape_camera.bc`](https://asc-isisdata.s3.us-west-2.amazonaws.com/usgs_data/cassini/kernels/ck/Enceladus_CISS_2019Shape_camera.bc), the bundle adjustment behind its 2019 Enceladus control network. Its comment block records the provenance: ISIS `jigsaw`, 625 NAC and WAC images, 892,457 points, camera angles and twist solved with a 0.5° prior, points with a 1 km prior, and sigma0 0.216 px. Sigma0 is a fit residual and is not used here as accuracy. Each image has one segment of three records spanning ±3 ms, holding `CASSINI_SC_COORD` attitude in J2000. The bundle used these kernels:

- the 180628RU spacecraft SPKs (the scene uses 200128RU)
- `cas_v40.tf`, whose ISS alignments are identical to the scene's `cas_v44.tf`
- `IssNAAddendum004.ti`, with the same values as the 005 addendum used here
- the scene's SCLK, `cas00172.tsc`
- [`cpck15Dec2017_2019Shape.tpc`](https://asc-isisdata.s3.us-west-2.amazonaws.com/usgs_data/cassini/kernels/pck/cpck15Dec2017_2019Shape.tpc)

That PCK sets W0 to 7.063° so that Salih falls at 5° W, and it has no libration. Its frame is 0.07–0.13° from the SSD frame at the 2008–2009 flybys and 0.41° in October 2015. USGS publishes no comparable kernel for Rhea or Iapetus; the only other one is Titan's.

**Coverage.** The kernel covers 625 exposures from 2005 to 2016: 166 in 2005, 107 in 2008, 36 in 2009, 125 in 2010, 127 in 2011, 35 in 2016, and a few in other years. Of the frames above, it covers `n1637463944`, `n1637464050`, `n1602274900`, `n1602275039` and `n1824733820`. It does not cover the closest 2009 sequence (`n1637463028`, `…2964`, `…2909`, `…3515`) or most 2015 frames. Those keep reconstructed pointing.

**Compatibility.** The bundle's inertial attitude is consistent only with its own SPKs and rotation, so loading the CK into the scene would mix models. The viewer keeps them apart. `scripts/fetch-usgs-enceladus-kernels.sh` mirrors the CK, PCK and 22 SPKs unmodified, each checked against a pinned SHA-256, as the `kernels/usgs-enceladus` hosted dataset. `scripts/build-usgs-enceladus-pointing.py` writes their sizes, hashes, upstream URLs and coverage to `enceladus-2019-pointing.json`, which the full-mission catalog names for Enceladus. For a covered exposure, the acquisition worker builds a separate scope: the scene's baseline kernels without its PCKs, then the USGS PCK, the SPK covering the epoch and the CK. None of the scene's temporal kernels is loaded, so an exposure outside the bundle has no attitude there rather than falling back to the scene's. The CK must supply the attitude at the label's mid-exposure epoch; its 625 segments each span 6 ms and are at least 16.5 s apart, so the epoch picks one image. The viewer intersects the boresight with the reference ellipsoid in that scope, takes that body-fixed point as the same point in the SSD frame, and turns the bundle attitude about its own position so that the boresight reaches the point from the scene's spacecraft position. The twist is the bundle's, and the position difference leaves under 0.1 px of parallax across the frame. Coverage, Locate and the drawn image all use that geometry. If the source cannot be loaded, or does not cover the exposure, the product keeps reconstructed pointing and its details say so. The four frames below agree with the earlier precomputed rotations within 0.005 NAC px. Nothing in the pose is fitted to an image or a map.

| Measure | Reconstructed | CK loaded into scene (mixed) | Shipped |
| --- | --- | --- | --- |
| Landmarks `n1637463944` (36 m) | 10.1 px · 0.56 km | 19.0 · 1.32 | 12.8 · 0.84 |
| Landmarks `n1637464050` (41 m) | 17.3 · 1.21 | 15.7 · 0.89 | 7.9 · 0.43 |
| Landmarks `n1602274900` (228 m) | 44.6 · 10.9 | 3.5 · 0.83 | 1.6 · 0.42 |
| Pair `n1637463944` / `n1637464050` | 12.1 · 0.85 | 0.68 · 0.05 | 2.65 · 0.12 |
| Pair `n1602274900` / `n1602275039` | 4.3 · 1.33 | 0.21 · 0.06 | 0.27 · 0.08 |

Landmarks are measured against the Schenk mosaic as above. Pairs use the same matches as the contributions table. In Chrome, the 2009 pair's drawn overlap fell from 8.4 to 1.9 screen px (about 14 to 3 detector px), and the 2008 pair's from 2.7 to 0.2. The `n1637464050` drape against the Schenk basemap moved from 9.5 to 6.6 screen px, and `n1637463944` from 6.0 to 7.7.

The bundle brings overlapping images to within 1–3 px of each other, which removes the reconstructed-attitude error. Against the Schenk mosaic, 0.4–0.8 km remains. That is the same size as the regional spread of the 0.72° shape tie (0.46–0.86°, about ±0.9 km at the equator), so the remaining offset is consistent with the tie's uncertainty. These measurements cannot separate datum and map registration from residual pointing at that level. One frame, `n1637463944`, sits slightly further from the map even though its overlap improves. Instrument View replay uses the scene's live pointing. **Compare exposure** uses the product pose and so includes the correction.

## Frames

ISIS was run with pck00010 alone, and its Enceladus body axes were 0.87° from the scene's. The scene also loads the archive's `enceladus_ssd_250728_v2.tpc` after pck00010. That kernel is Park's 2025 SSD rotation, and its spin angle differs from IAU 2009 by 0.86° in October 2008, 0.87° in November 2009 and 0.33° in October 2015. Iapetus and Rhea matched ISIS to within 5 × 10⁻⁵°. With the SSD kernel added to ISIS `TargetAttitudeShape`, `campt` centre ground points agreed with ours to within 17 m (1.4 px) on both 2009 frames. With pck00010 alone they differed by 1.0 km. The scene keeps the archive's SSD orientation.

The Schenk DEM and mosaic use IAU 2009 longitudes, so in the SSD frame they would sit about 3 km off. High-pass correlation of the Schenk DEM with the SSD SPC DSK (`cas_enceladus_ssd_spc_0128icq_v2.bds`), which shares the SSD frame, gives a fixed tie. Schenk longitude equals SSD longitude plus 0.72°, with regional estimates of 0.46–0.86° and no latitude offset. The relief texture is rebuilt with that tie. The tie uses shape only, with no imagery or pointing. With the tie, the SSD frame matches or beats pck00010 against the Schenk mosaic on every 2009 frame, for example 26 versus 29 px on `n1637463515`. Rebuild the textures with `scripts/fetch-saturn-moon-surfaces.sh --textures`, which runs `scripts/build-saturn-moon-textures.py` with the DSK so it re-measures the tie and checks it. The tie is provisional: it comes from shape alone, varies regionally, and is not tuned against images.

The full-mission catalog now uses the Schenk and McKinnon [100 m controlled mosaic](https://astrogeology.usgs.gov/search/map/enceladus-cassini-global-mosaic-100m-schenk) as its Enceladus basemap. It is area-averaged to 4096 × 2048 (about 390 m per equatorial texel) with the same tie, by the same script, and hosted like the other catalog textures. It replaced Cosmographia's `enceladus.dds`, whose provenance is unknown and whose frame correlates only weakly with the Schenk mosaic, with a shift under 0.5°. Since #456 the base and SOI catalogs use the same mosaic in IAU longitudes, and the DDS is gone. The lower row of the figure above shows a drape on the new basemap.

## Camera reference

USGS ISIS 4.3.0 ingested the original OPUS EDRs with `ciss2isis`. `campt` produced rays at the centre, corners and off-axis samples, using the [NAC](https://asc-isisdata.s3.us-west-2.amazonaws.com/usgs_data/cassini/kernels/iak/IssNAAddendum005.ti) and [WAC](https://asc-isisdata.s3.us-west-2.amazonaws.com/usgs_data/cassini/kernels/iak/IssWAAddendum005.ti) addenda and the original NAIF kernel order. The `campt` epochs agreed within 5 µs, and the camera rays agreed to numerical precision. The fixtures cover FULL WAC `w1568127025`, SUM2 WAC `w1568126041` and SUM2 NAC `n1646247248`. ISIS evaluates the stellar-aberration state with the target as observer. Cosmolabe uses the spacecraft as observer with one centre-based correction. Against per-ray CSPICE `sincpt`, the browser rigid pose placed intercepts within 1.28 px, including at the Iapetus limb.

## Rendered surface

The drape lands on the displaced mesh, not on the source grid. A dense 16 × 16 detector grid measured the horizontal offset between the rendered-mesh intercept and the source-grid intercept.

| Images | GSD | Median | 90% | Max |
| --- | ---: | ---: | ---: | ---: |
| Enceladus 2009 (`n1637463028`, `…2964`, `…2909`) | 12–16 m | 25–41 m (2.0–2.5 px) | 69–121 m | 228–266 m |
| Rhea 2010 (`n1646247204`, `…7309`, `…7422`) | 86–96 m | 122–293 m (1.3–3.4 px) | 342–812 m | 0.8–2.6 km |
| Rhea 2011 `n1673415704`, grazing | 2.8 m | 714 m | 1.85 km | 2.2 km |

On Enceladus, the 1024 × 512 8-bit texture is the larger term. A dense mesh with the same texture still gives a 17–23 m median. On Rhea, the 9 km vertex spacing dominates, and the texture alone gives 51–85 m. Neither term changes the relative pair statistics by more than 0.2 px. The 2.15 km Rhea source grid cannot support the 2.8 m near-approach frame, so that case is shape-limited.

### Shape models (#456)

Every Saturn catalog (ordinary Solar System, built-in, SOI and full mission) draws Enceladus and Rhea from one definition: the SPICE shape model, loaded up close, streamed refinement, and one base map. The drape lands on the plates the source published.

- **Enceladus.** The annual meta-kernels' SSD SPC DSK, `cas_enceladus_ssd_spc_0128icq_v2.bds` (about 500 m), carries SPICE queries. The same model's 1024 ICQ (`…_1024icq_v2.bds`) is streamed as refinement tiles quantized to 8 m, and the Schenk mosaic is streamed on them at 100 m. Both are in `IAU_ENCELADUS` as `enceladus_ssd_250728_v2.tpc` orients it. Every catalog loads that PCK after its generic PCK; it differs from pck00011 by 0.56° (2005-03), 0.83° (2008-10), 0.77° (2010-11), 0.51° (2015-10) and 0.14° (2026-12), so the base catalogs no longer orient Enceladus differently from the mission.
- **Rhea.** A DSK written from the Weirich and Gaskell (2025) `rhea_128` plates (8.6 km) carries SPICE queries, with `rhea_512` (2.15 km) streamed as refinement tiles quantized to 25 m, in `IAU_RHEA`. No vertex is moved.

Radial differences along 40,000 random directions (`dskx02`, outermost plate):

| Comparison | Median | 50% within | 90% within | 99% within | Max |
| --- | --: | --: | --: | --: | --: |
| Enceladus SPICE DSK (0128) − drawn (1024) | −3 m | 19 m | 61 m | 143 m | 316 m |
| Rhea SPICE DSK (128) − drawn (512) | −25 m | 214 m | 545 m | 900 m | 1.55 km |
| Rhea drawn (512) − PDS radius grid | −5 m | 232 m | 768 m | 1.62 km | 3.39 km |

The streamed pages add at most √3 × (half a lattice step + Float32 rounding): 7 m on Enceladus and 22 m on Rhea. That is the bound canonical queries report, and the one coordinate navigation and the probe use. SPICE footprints and limb tests use the coarser kernel; they agree with what is drawn only to the first two rows, never at the finer scale.

**Footprints.** The `cassini-v3` streamed archive carries both DSKs as baseline kernels (7 MB gzip), and Cassini ISS archive footprints and catalog observations use `DSK/UNPRIORITIZED` on them. No catalog overrides it to `ELLIPSOID` any more. The Enceladus and Rhea frames above all draw with DSK footprints. The two grazing Rhea 2011 frames still draw only a diagonal band: most of the field of view misses or is hidden by the shape.

**Rhea `n1646247309`.** A thin dark wedge, about 0.5% of the drape, appears inside the image near the fracture. It is not in the image or the bare render. It comes from the occlusion test against the resident streamed cut and does not move the registration, so it stays a bounded limitation.

**Lazy loading.** Measured in Chrome, ordinary Solar System: at start the only Saturn-moon request is the 8 KB SSD PCK. A distant Saturn view adds none (60 fps). Flying to Enceladus fetches the DSK (3.1 MB), the base map (2.1 MB), the tileset (0.6 MB) and then the tiles and mosaic in view (10 MB and 2.3 MB at 7 km). Rhea fetches 3.7 MB, 0.45 MB and 17 MB. Hyperion fetches 0.6 MB and 0.2 MB. Frame rate stayed at 60 fps close and distant. A cold coordinate target landed on the drawn product within its bound: Enceladus (−80°, 150°) at 248.1054 km against 248.1063 km for the source, and Rhea (10°, 20°) at 764.624 km against 764.629 km. The full-mission catalog also loads the two DSKs as baseline SPICE kernels, so drawing them fetches the same bytes a second time from the shape-kernel prefix.

**Cold approach.** Measured in Chrome with rAF frame times, long-task entries and a CPU profile, starting from a distant Saturn view. The packer's simplification cap now scales with the lattice. A fixed 4 m cap had left Enceladus's root tile at 7 M of 12.6 M triangles (24 MB); it is now 146 KB, and every leaf tile is byte-identical, so physical queries are unchanged. Collision and navigation BVHs are built in a worker, tile meshes are decoded by meshopt workers, the base map is decoded with `createImageBitmap`, and the tile program compiles with `compileAsync` before the tiles replace the static shape.

| Step | Worst frame or long task, before | After |
| --- | --: | --: |
| Fly to Enceladus | 624 ms | 133 ms (one frame) |
| Enceladus (−80°, 150°) oblique | 2,105 ms (navigation BVH on the root) | 17 ms |
| Rhea (10°, 20°) oblique | 544 ms | 17 ms |
| Bennu approach and close-up | — | 33 ms |

One known stall remains. Flying to Rhea or Saturn straight after an Enceladus close-up costs one 250–430 ms frame, which the GPU process spends waiting in `SwapBuffers`. It was present before (283 ms), it does not occur when the camera skips Enceladus, and no main-thread task accounts for it.

**Static map under streamed imagery.** The static map was hidden whenever the mosaic reported coverage, so the surface went black wherever the mosaic was not drawing. It now always sits under the streamed layers, which mix over it per fragment, and keeps the user's visibility and opacity. Mosaic levels up to 5 were seen at close range. When mosaic tile requests failed, or were delayed by 8 s, the 390 m static map stayed visible.


## Accuracy target

Implementation contributions should stay below 10 detector pixels at the median, well under the 0.15–0.43 mrad attitude-limited residual measured above. The camera rays match ISIS, ground points agree within 1.4 px given the same PCK, and rendered relief adds a median 2–3 px on Enceladus and Rhea. Iapetus misses the target only through unmodelled ridge relief. **Compare exposure** renders from the calibrated pose, focal length and principal point, but with a rectilinear image plane. The omitted radial term is at most 0.44 px at a FULL NAC corner and 3.4 px at a FULL WAC corner. No offset is fitted to any image. The only per-exposure corrections are the published USGS bundle solutions.

## Availability

The unchanged [200-product sample](cassini-iss-opus-sample.csv) had 103 eligible projections on main. Chrome drew all 193 eligible projections after calibration. Besides the 103 NAC FULL exposures, these include 39 NAC SUM2, 49 WAC FULL and two WAC SUM2. One Titan CK gap and six Enceladus WAC fields without a surface intercept retained photo access. Once admitted, each draw preserved the paused clock and the 32-kernel playback pool.

## Status

- **Enceladus.** Overlapping images covered by the USGS bundle adjustment now register within a few pixels in the viewer. The closest 2009 sequence is not covered. It keeps reconstructed pointing and a 26–72 px absolute residual.
- **Rhea.** No measurable improvement in residuals. Both relative and absolute residuals are reconstructed-attitude error, and no refined Rhea pointing is published. Since #456 the drape lands on the SPC shape model.
- **Iapetus.** Unchanged. The ridge relief is missing, and no measured Iapetus topography is public.

The original three-moon acceptance in #453 is therefore not met. Remaining work moves to #456 and a registration follow-up: Rhea and Iapetus pointing and shape, finer terrain and level of detail, and requests for Iapetus terrain to its authors.
