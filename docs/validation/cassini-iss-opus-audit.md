# Cassini ISS archive availability and replay

The 200-product audit used live OPUS metadata, browse links, calibrated CISSCAL VICAR labels and the Cassini full-mission scene pinned to the published `cassini-v2` manifest. All 200 inspections preserved the paused playhead and the live SPICE instance. The sample covers five moons and six encounter windows. [Issue #454](https://github.com/AaronPlave/cosmolabe/issues/454) · [Manifest](https://data.aaronplave.com/streamed-kernels/cassini-mission/cassini-v2/coverage.json) · [Per-product results](cassini-iss-opus-sample.csv)

## Sample

For each UTC window I queried the Cassini ISS image catalog by intended target and camera, with overlapping time bounds. For NAC I selected up to 12 results with the finest published center resolution and up to 14 distinct results evenly spaced by rank from the first 100 acquisition-time results. For WAC the corresponding limits were seven and seven. I kept the first 32 distinct selections for the 2008 Enceladus encounter to reach the 200-product total. The sample includes 143 NAC and 57 WAC products. Published center resolutions range from 14.2 m to 56 km per pixel, with seven unspecified. [OPUS API](https://rms-opus.readthedocs.io/en/latest/api_guide.html)

| Encounter | UTC query window | Sampled | Surface image | Footprint only | Photo only | Images with clipped footprints |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Titan | 2004-07-02 to 2004-07-03 | 40 | 19 | 20 | 1 | 12 |
| Iapetus | 2007-09-10 to 2007-09-11 | 40 | 19 | 21 | 0 | 6 |
| Enceladus | 2008-10-08 to 2008-10-11 | 32 | 16 | 10 | 6 | 13 |
| Rhea | 2010-03-01 to 2010-03-05 | 34 | 10 | 24 | 0 | 0 |
| Dione | 2015-08-16 to 2015-08-20 | 23 | 13 | 10 | 0 | 12 |
| Enceladus | 2015-10-27 to 2015-10-30 | 31 | 26 | 5 | 0 | 26 |
| **Total** | | **200** | **103** | **90** | **7** | **69** |

## Projection availability

- **96 implementation limitations.** 57 WAC products lack supported surface calibration in the viewer, including four `SUM2` products. Another 39 products are `SUM2` NAC exposures outside the supported full-detector calibration. All 96 had calibrated files.
- **One archive attitude gap.** For Titan `co-iss-n1467426249`, the full-detector label passed validation and the original NAIF kernels resolved position. Native CSPICE and the viewer both failed the Cassini NAC frame transform at the acquisition epoch. The viewer offers the browse photo and reports missing pointing.
- **Six images with no surface intercept.** All six are among the 57 WAC products, so they do not add to the primary limitation count. The computed field of view missed the target and provided no footprint to show.
- **122 intersecting clipped footprints.** 69 of these supported image projection. Every intersecting geometry in this sample provided a usable footprint polygon.
- **Zero missing calibrated products, predicted-only poses or missing SPK positions.** Every sampled product returned a browse link and a shutter-enabled `REAL` VICAR label. No supported NAC product was rejected for label, encoding, size or transport failure.

## Original NAIF comparison

Native CSPICE N0067 loaded original SPKs in their pinned annual order and original CKs in the published bus-attitude precedence. I compared the actual acquisition midpoints of `co-iss-n1467453628` (Titan), `co-iss-n1568127025` (Iapetus), `co-iss-n1646247204` (Rhea) and `co-iss-n1824733853` (Enceladus). At each midpoint, both published builds matched the original apparent state and instrument rotation with zero observed difference. The browser's frozen target-fixed camera position agreed within `2.1e-11 km`, its rotation matrix elements within `3.9e-16`, and the target epoch matched. Image registration is tracked separately. [Cassini SPK validation](cassini-archive-spks.md) · [Issue #453](https://github.com/AaronPlave/cosmolabe/issues/453)

## Browser projection

Chromium discovered the following acquisitions through mission-wide replay coverage searches and loaded them through Discover. Each product reached the globe's drawn state with its calibrated image resident and depth-map occlusion active. The clock stayed paused at the catalog's initial epoch (`2004-07-01T02:48:00Z`). All six draws retained the same live SPICE instance and a 32-kernel furnished count.

| Encounter | OPUS product | Center resolution (m/px) | Instrument footprint |
| --- | --- | ---: | --- |
| Iapetus | `co-iss-n1568127025` | 14.20 | Complete |
| Iapetus | `co-iss-n1568126188` | 18.68 | Clipped, 22 of 32 boundary rays hit |
| Enceladus | `co-iss-n1824733853` | 365.06 | Clipped, 15 of 32 boundary rays hit |
| Enceladus | `co-iss-n1824733820` | 366.89 | Clipped, 13 of 32 boundary rays hit |
| Rhea | `co-iss-n1646247204` | 88.13 | Complete |
| Rhea | `co-iss-n1646247309` | 93.51 | Complete |

## Projector limb check

The existing globe WebGL acceptance test sampled 35,909 pixels and reported zero false image pixels beyond the acquisition limb and zero missing pixels within the expected drape. This was a controlled renderer check. Actual archive products and replay use the full-mission browser scene. [WebGL test](../../scripts/test-image-projection-webgl.mjs)

## Live replay

In the same Chromium scene, the genuine Titan pointing gap left **View photo** enabled and **Replay** disabled. For Iapetus `co-iss-n1568127025`, the test delayed live temporal kernel fetches at the start of replay. The playhead stayed at the initial epoch and the instrument stayed closed. Clicking **Cancel** cleared the held seek. On retry, the test allowed SPKs to load while delaying CKs. The clock reached the acquisition epoch and the instrument stayed closed until CK readiness. After the CKs were released, the live ISS NAC feed opened with fresh SPICE pointing at `2007-09-10T14:15:24.267Z`, with Iapetus at image center.
