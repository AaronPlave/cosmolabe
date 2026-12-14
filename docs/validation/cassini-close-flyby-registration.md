# Cassini ISS close-flyby registration

The full-mission scene uses the pinned [cassini-v2 archive](https://data.aaronplave.com/streamed-kernels/cassini-mission/cassini-v2/coverage.json). Iapetus uses the PCK reference figure in place of the 718 km sphere. Enceladus and Rhea use measured relief derived from the products and datums in the [texture inventory](../../apps/viewer/test-catalogs/textures/README.md). The Iapetus reference figure leaves the equatorial ridge unresolved.

## Rendered overlap

![Chrome drapes of the same pairs on the original and updated surfaces](../images/cassini-registration/close-flyby-pairs.jpg)

Red and cyan show separate acquisitions from the same viewer pose. The figure composites the actual Chrome captures against their hidden-image state. Use `scripts/test-cassini-iss-registration.mjs` with Vite and `CL_VIEWER_URL`. Repeat with `--baseline` to restore the original radii and nominal NAC focal length for the comparison. A locally verified published kernel directory can be supplied with `CL_CASSINI_KERNEL_DIR`. Images are discovered by OPUS ID and drawn at the paused mission start. Image credit NASA/JPL/SSI.

The detector matches below use SIFT matches screened for consistent image correspondence. The fit screens matches and supplies no pose corrections. Pixel residual is the first image's predicted intercept projected into the second image. Surface residual is the distance between the two predicted intercepts. The calculation used the source relief grids for the revised Enceladus and Rhea results. The viewer's coarser sampled meshes can produce different residuals.

| Moon and OPUS product pair | Matches | Median / max Δ detector px | Median / max Δ surface km |
| --- | ---: | --- | --- |
| Iapetus `n1568126415` / `n1568126318` | 639 | 372 / 398 → 32.6 / 42.3 | 35.41 / 50.26 → 1.65 / 2.02 |
| Iapetus `n1568127025` / `n1568126885` | 183 | 877 / 937 → 341 / 401 | 9.87 / 10.53 → 3.76 / 4.41 |
| Enceladus `n1637463028` / `n1637462964` | 969 | 57.1 / 61.0 → 8.0 / 12.3 | 1.76 / 2.01 → 0.16 / 0.33 |
| Enceladus `n1637462964` / `n1637462909` | 1,311 | 40.7 / 46.9 → 5.3 / 10.9 | 1.84 / 2.55 → 0.19 / 0.49 |
| Enceladus `n1637463944` / `n1637464050` | 301 | 9.6 / 10.9 → 12.0 / 13.4 | 0.53 / 0.60 → 0.86 / 1.47 |
| Rhea `n1646247309` / `n1646247422` | 333 | 4.9 / 7.4 → 4.4 / 7.0 | 0.50 / 0.74 → 0.46 / 0.69 |
| Rhea `n1646247204` / `n1646247309` | 184 | 3.0 / 3.9 → 3.6 / 4.6 | 0.55 / 0.73 → 0.61 / 0.83 |

The strongest measured improvements are on Iapetus and Enceladus. Results on Rhea are mixed and the change in the shown overlap is small. Chrome also discovered and drew Rhea `n1673415704` (5.69 m/px) and its contemporaneous WAC `w1673415704` after selecting Rhea in Discover. OPUS archives their intended target as Saturn. Surface geometry and selected target determine drape eligibility. The Rhea near-approach images do not establish absolute landmark registration.

## Camera reference and remaining source limits

USGS ISIS 4.3.0 ingested the original OPUS EDRs with `ciss2isis`. Tests use `campt` camera rays from the center, corners and off-axis samples, using the [USGS NAC addendum](https://asc-isisdata.s3.us-west-2.amazonaws.com/usgs_data/cassini/kernels/iak/IssNAAddendum005.ti) and [WAC addendum](https://asc-isisdata.s3.us-west-2.amazonaws.com/usgs_data/cassini/kernels/iak/IssWAAddendum005.ti), the original NAIF kernel order and the reference ellipsoid. The code uses native VICAR row order, the existing 180° mounting, filter-specific focal lengths, radial distortion, and the start epoch plus half the shutter duration. The `campt` epoch output agreed within 5 µs and the shared camera rays agreed within numerical precision. The fixtures include physical pixel 1,1 for FULL WAC `w1568127025` (CL1/CL2, 50 ms), SUM2 WAC `w1568126041` (CL1/VIO, 2,000 ms) and SUM2 NAC `n1646247248` (CL1/UV3, 1,200 ms).

ISIS computes the spacecraft state with the target as the observer in the stellar-aberration query. In J2000, this reproduced the reported ISIS position with native CSPICE. Cosmolabe instead uses the spacecraft as observer, a light-time-corrected position and one center-based stellar-aberration rotation. Against per-ray CSPICE `sincpt`, the sampled browser poses placed the reference intercepts within 1.28 detector pixels, including the Iapetus limb case. This is the measured rigid-pose approximation. ISIS also evaluated the Enceladus body axes about 0.87° away from direct native `IAU_ENCELADUS` at the target epoch in the two close 2009 frames. The resulting ground points differed by up to 1.23 km. Agreement of camera rays does not establish agreement of these ground conventions.

The relative comparisons use reconstructed attitude throughout. Independently geolocated landmark residuals on all three moons remain unverified. The published Enceladus bundle-adjusted pointing and the Iapetus ridge remain separate sources of potential improvement. No exposure-specific offsets are applied.

## Availability

The unchanged [200-product sample](cassini-iss-opus-sample.csv) had 103 eligible projections on main. Chrome drew all 193 eligible projections after calibration, including 39 NAC SUM2, 49 WAC FULL and two WAC SUM2 exposures in addition to 103 NAC FULL. One Titan CK gap and six Enceladus WAC fields without a surface intercept retained photo access. Once admitted, each draw preserved the paused clock and 32-kernel playback pool.
