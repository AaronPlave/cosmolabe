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

The Iapetus pair 2 rays agree to within 2 px, 17 km above the reference ellipsoid. That is the equatorial ridge. Giese et al. (2008) measured −10 to +13 km on the leading side, and the ridge rises to about 20 km. The 341 px residual is therefore unmodelled relief, not camera or attitude error. The Rhea pairs and Enceladus pair 3 nearly share a viewpoint, so shape cannot move them. Their few-pixel residuals are relative reconstructed attitude. These are the cases where this branch shows no gain, and none is available without refined pointing.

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

The remaining 2009 residual points the same way across the sequence, mostly along the line axis. It is 26–72 NAC px, or 0.15–0.43 mrad. That systematic offset is the signature of reconstructed CK error, which an exposure-specific offset would hide. This branch applies none. The 2008 frame is unchanged at about 10 km, or 0.27 mrad, and is also attitude-limited. The 2015 frames at 35–370 m/px found no reliable match against the map.

**Rhea.** These high-sun frames do not share SIFT features with the low-sun USGS 417 m mosaic, but bright fracture traces appear in both. The table reports the translation that best aligns the traces as a measurement, and it is never applied. At zero offset, the median trace-to-trace distance is 22–41 px in both builds.

| Image | GSD | Main | This branch |
| --- | ---: | ---: | ---: |
| `n1646247204` | 86 m | 3.1 km | 3.0 km |
| `n1646247309` | 91 m | 4.4 km | 4.4 km |
| `n1646247422` | 96 m | 2.8 km | 2.6 km |
| `n1646247520` | 102 m | 1.6 km | 2.6 km |

Rhea absolute placement is unchanged, at a median of about 2.8 km or 0.2–0.3 mrad. It is attitude-limited like the relative pairs. The mosaic is orthorectified on a 764.1 km sphere, which adds up to a few kilometres of relief parallax.

**Iapetus.** No independent control applies at kilometre scale. The USGS Cassini–Voyager 803 m mosaic is orthorectified on a 736 km sphere, so near the ridge its feature longitudes carry tens of kilometres of relief parallax. The Robbins crater catalogue is tied to the same basemaps. No measured Iapetus DEM is public. The USGS foundational products list Schenk's Saturnian satellite topography as unreleased. The PSI SPC catalogue, which archived Rhea, Dione, Tethys and Mimas, has no Iapetus model yet. The ridge is the practical remedy, and it is source-limited.

## Frames

ISIS was run with pck00010 alone, and its Enceladus body axes were 0.87° from the scene's. The scene also loads the archive's `enceladus_ssd_250728_v2.tpc` after pck00010. That kernel is Park's 2025 SSD rotation, and its spin angle differs from IAU 2009 by 0.86° in October 2008, 0.87° in November 2009 and 0.33° in October 2015. Iapetus and Rhea matched ISIS to within 5 × 10⁻⁵°. With the SSD kernel added to ISIS `TargetAttitudeShape`, `campt` centre ground points agreed with ours to within 17 m (1.4 px) on both 2009 frames. With pck00010 alone they differed by 1.0 km. The scene keeps the archive's SSD orientation.

The Schenk DEM and mosaic use IAU 2009 longitudes, so in the SSD frame they would sit about 3 km off. High-pass correlation of the Schenk DEM with the SSD SPC DSK (`cas_enceladus_ssd_spc_0128icq_v2.bds`), which shares the SSD frame, gives a fixed tie. Schenk longitude equals SSD longitude plus 0.72°, with regional estimates of 0.46–0.86° and no latitude offset. The relief texture is rebuilt with that tie. The tie uses shape only, with no imagery or pointing. With the tie, the SSD frame matches or beats pck00010 against the Schenk mosaic on every 2009 frame, for example 26 versus 29 px on `n1637463515`. Rebuild the texture with `scripts/build-cassini-moon-relief.py`. Passing the DSK makes the script re-measure the tie and check it. The Cosmographia `enceladus.dds` basemap has unknown provenance, and its frame was not established. Its correlation with the Schenk mosaic is weak, with a shift under 0.5°.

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

## Accuracy target

Implementation contributions should stay below 10 detector pixels at the median, well under the 0.15–0.43 mrad attitude-limited residual measured above. The camera rays match ISIS, ground points agree within 1.4 px given the same PCK, and rendered relief adds a median 2–3 px on Enceladus and Rhea. Iapetus misses the target only through unmodelled ridge relief. **Compare exposure** renders from the calibrated pose, focal length and principal point, but with a rectilinear image plane. The omitted radial term is at most 0.44 px at a FULL NAC corner and 3.4 px at a FULL WAC corner. No exposure-specific offsets are applied anywhere.

## Availability

The unchanged [200-product sample](cassini-iss-opus-sample.csv) had 103 eligible projections on main. Chrome drew all 193 eligible projections after calibration. Besides the 103 NAC FULL exposures, these include 39 NAC SUM2, 49 WAC FULL and two WAC SUM2. One Titan CK gap and six Enceladus WAC fields without a surface intercept retained photo access. Once admitted, each draw preserved the paused clock and the 32-kernel playback pool.
