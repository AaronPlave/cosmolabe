# Verification and validation evidence

What Cosmolabe's numbers have been checked against, how closely they agree, and
what nobody has checked yet. Every entry points to a test or report in this
repository that you can run or read. This page is an inventory, not a
certificate: it makes no general accuracy claim, and Cosmolabe is not certified
for navigation or operations.

**In short:** given the same SPICE kernels, Cosmolabe reproduces CSPICE and
archived mission geometry closely. Most of that evidence covers the calculations,
not the picture on screen. Evidence from independent observations is thin: one
Cassini image. Nothing here measures how accurate the kernels, maps or
terrain models themselves are.

The layout follows the idea of Mission Widget's public
[V&V page](https://www.missionwidget.com/vv). None of its results are used here.

## How to read an entry

Each comparison is as strong as its reference is independent, so every entry has
a class:

| Class | The reference is | What agreement shows | What it cannot show |
| --- | --- | --- | --- |
| **E** external | An observation, or a published value worked out elsewhere | The result holds outside this code, for the cases measured | Anything beyond those cases |
| **A** analytic | A closed form or proof | The mathematics is implemented correctly | That the model fits the real world |
| **P** pipeline | Other software or products that share some inputs, which the entry names | The processing is right, given those inputs | An error in the shared inputs |
| **I** internal | Cosmolabe itself, or two routines of the same library | Consistency, and no unnoticed change | That either side is right |

The [development workflow](development-workflow.md#the-acceptance-matrix) uses
related names for PR evidence: observational (part of E), analytic (A), reference
implementation (P) and regression (I).

*Result* is a measured value. *Allowed* is the limit the test enforces, which is
usually a little looser. Where only a limit exists, the entry says so.

**Running a check.** Each `npx vitest` command runs from the repository root after
the [development setup](../CONTRIBUTING.md#development-setup), which also fetches
the test kernels.

**Revision.** Results marked † were measured again on 2026-12-31 at `c938333f`
with the [residual recorder](#refresh-this-page), each on its own test line. The
changes made since then for this page touch tests and wording, not the
calculations. CI passed on that revision, including the tests that need lunar, LRO
and Europa Clipper kernels. Other results come from the linked reports, with their date or data build
where the report records one.

## Status by area

| Area | Status | Best class | Main gap |
| --- | --- | --- | --- |
| [SPICE, frames and time](#spice-frames-and-time) | Checked | E for one Earth-fixed position and one matrix, P for the rest | No independent ephemeris reference ([#213](https://github.com/AaronPlave/cosmolabe/issues/213)) |
| [Archived mission geometry](#archived-mission-geometry) | Calculations checked for three days of Cassini | P | The displayed view and instrument readouts ([#438](https://github.com/AaronPlave/cosmolabe/issues/438), [#439](https://github.com/AaronPlave/cosmolabe/issues/439)), other missions and dates |
| [Event searches](#event-searches) | Checked for consistency | A | No published event times: eclipses, rise and set ([#213](https://github.com/AaronPlave/cosmolabe/issues/213)) |
| [Surfaces and maps](#surfaces-and-maps) | Partial | E for distances, P for maps | Absolute placement of Moon and Mars terrain is unknown |
| [Images on surfaces](#images-on-surfaces) | Partial | E, one frame | No held-out image check of the rendered view ([#438](https://github.com/AaronPlave/cosmolabe/issues/438)) |
| [Stars](#stars) | Partial | A | One star's position checked; catalog release not pinned |
| [Light, shadow and atmosphere](#light-shadow-and-atmosphere) | Partial | A | No measured radiance or illumination map ([#208](https://github.com/AaronPlave/cosmolabe/issues/208)) |
| [Camera and render precision](#camera-and-render-precision) | Partial, mostly on the CPU | A | No position is read back from a GPU ([#438](https://github.com/AaronPlave/cosmolabe/issues/438)) |
| [Published mission data](#published-mission-data) | Checked against source archives | P | The live Cassini build, `cassini-v4`, is newer than the one checked ([#513](https://github.com/AaronPlave/cosmolabe/issues/513)) |
| Light time and stellar aberration in the scene | Planned | None | Audit not started ([#439](https://github.com/AaronPlave/cosmolabe/issues/439)) |
| TLE satellites (SGP4) | Barely tested | I | Only plausible altitude and speed are tested, with no reference vectors |
| Photometry, permanent shadow, illumination time | Not validated | None | Display only |

## SPICE, frames and time

### S1. The WebAssembly CSPICE build matches a separate build

- **Class:** P. Shared inputs: the same kernel files and NAIF's CSPICE source.
- **Compared with:** results captured from TimeCraftJS 2.0.0, a separately compiled CSPICE with its own bindings, on 2026-10-15. All ten kernels are [pinned by SHA-256](../packages/frames/src/__fixtures__/reference-kernels.json).
- **Coverage:** 187 recorded calls: states, attitude, time, surface points, orbital elements and event windows. Mostly Cassini around 2004-07-01, plus Curiosity clock and attitude files.
- **Result:** identical, or within a relative 1.5 × 10⁻¹⁶ †. The recorder prints them as *relative difference*.
- **Allowed:** relative 1 × 10⁻¹², which allows only rounding differences. Time strings, UTC conversions and discrete results must be exact.
- **Reproduce:** `npx vitest run reference-regression`
- **Limits:** says nothing about whether the kernels are right. Field-of-view ray tests and shape kernels are outside this set. [Details](spice-retirement.md)

<!-- pin: packages/frames/src/reference-regression.test.ts | const REL = 1e-12; -->
<!-- pin: docs/spice-retirement.md | contains 187 successful -->

### S2. The composed scene matches CSPICE

- **Class:** P. Shared inputs: the kernels and the CSPICE engine. The scene's own frame chain is what is under test.
- **Compared with:** `spkpos` and `pxform`, geometric (`NONE`), ECLIPJ2000.
- **Coverage:** Saturn, six moons and Cassini at one epoch, 2004-07-01. A second test compares nine bodies at five epochs with a scene recorded from the older engine.
- **Result:** positions within 9.6 × 10⁻⁸ km (0.1 mm) and Saturn's pole within 0.00026° †. The five-epoch comparison is identical †.
- **Allowed:** 1 × 10⁻⁶ km and 0.001°. A frame mistake fixed earlier moved moons by about 73 km, far outside these limits.
- **Reproduce:** `npx vitest run spice-oracle pipeline-reference`
- **Limits:** one regression scene. Its Saturn turns at a constant rate about a fixed pole, and 0.00026° is how far the kernel's pole drifts between 2000 and 2004. The shipped Cassini scenes take rotations from SPICE instead. Only the pole is compared here, not the angle about it.

<!-- pin: packages/core/src/__tests__/spice-oracle.test.ts | const POS_TOL_KM = 1e-6; -->
<!-- pin: packages/core/src/__tests__/spice-oracle.test.ts | const POLE_TOL_DEG = 1e-3; -->
<!-- pin: packages/core/src/__tests__/pipeline-reference.test.ts | scene.universe.absolutePositionOf(name, et); -->

### S3. Earth-fixed position and frame bias match published values

- **Class:** E, published values rather than observations.
- **Compared with:** two separate sources. One is the example for 2004-04-06 in Vallado et al., [AIAA 2006-6753, Revision 2](https://celestrak.org/publications/AIAA/2006-6753/AIAA-2006-6753-Rev2.pdf), Appendix C, which prints a TEME position, the Earth-fixed (ITRF) position, UT1−UTC and polar motion. The other is the frame-bias matrix in the IAU SOFA test suite.
- **Coverage:** one position, about 10,200 km from Earth's center, and one matrix.
- **Result:** TEME to Earth-fixed within 0.26 km as Cosmolabe uses it, and 14 mm once the published UT1−UTC is supplied. The published polar motion is taken out of the reference first. The matrix agrees to double precision †.
- **Allowed:** 0.3 km and 5 m, and 1 × 10⁻¹⁴ for the matrix.
- **Reproduce:** `npx vitest run named-frames`
- **Limits:** without an Earth orientation kernel, Cosmolabe takes UT1 as UTC. That is the 0.26 km here, and up to about 0.4 km at the equator on other dates. It also leaves out polar motion, about 10 m. **TEME to J2000 is not externally checked:** the paper prints no J2000 position for this date, and the one in the test has no traced source, so it is listed below as a regression reference. Revision 3 of the paper prints a TEME position 7 cm away from Revision 2's.

<!-- pin: packages/core/src/__tests__/named-frames.test.ts | const rTeme: Vec3 = [5094.1801621, 6127.6446595, 6380.3445327]; -->
<!-- pin: packages/core/src/__tests__/named-frames.test.ts | const rItrf: Vec3 = [-1033.479383, 7901.2952754, 6380.3565958]; -->
<!-- pin: packages/core/src/__tests__/named-frames.test.ts | UT1 ≈ UTC costs 0.44 s of Earth rotation here: ~0.26 km at this radius. -->

### Also recorded: SPICE, frames and time

| Check | Class | Result | Source |
| --- | --- | --- | --- |
| UTC to ephemeris time without SPICE, against the NAIF leap-second kernel, 13 epochs from 1972 to 2031 | P: shared leap-second table | Within 1.5 ms †. Before 1972 it is about 1 s off | [`leap-seconds.test.ts`](../packages/core/src/__tests__/leap-seconds.test.ts) |
| TEME to J2000 against a position with no traced source, 2004-04-06 | I: regression reference, **unverified** | Within 1.0 m †; allowed 5 m | [`named-frames.test.ts`](../packages/core/src/__tests__/named-frames.test.ts) |
| Precession and nutation against CSPICE's own Earth frames, four epochs | P: same IAU 1976 and 1980 models | Within 0.011 arcseconds † | [`named-frames.test.ts`](../packages/core/src/__tests__/named-frames.test.ts) |
| LRO state against JPL Horizons, 2025-01-15 | P: both use the same LRO orbit reconstruction | Passes 1 m and 1 cm/s. An earlier run printed zero, which bounds it at 5 cm | [`lro-validation.test.ts`](../packages/frames/src/__tests__/lro-validation.test.ts) |

<!-- pin: packages/core/src/__tests__/named-frames.test.ts | NOT TRACED: the paper gives no J2000 position for this epoch. -->
<!-- pin: packages/frames/src/__tests__/lro-validation.test.ts | Horizons and this SPK are the same GSFC reconstruction -->
<!-- pin: packages/core/src/__tests__/leap-seconds.test.ts | expect(ours).toBeCloseTo(truth, 2); -->

## Archived mission geometry

### G1. Calculated Cassini geometry matches the PDS archive

- **Class:** P. Shared inputs: SPICE kernels, above all the reconstructed Cassini trajectory. The geometry itself was worked out by other people's software, `oops`, at the PDS Ring-Moon Systems Node.
- **Compared with:** the archive tables behind OPUS for 514 Cassini ISS frames. Tables and trajectory file are [pinned by SHA-256](../packages/core/src/__tests__/__fixtures__/pds-geometry-soi.json) (fixture generated 2026-10-07).
- **Conventions:** `LT+S`, intercept sub-points, planetocentric latitude, IAU west longitude, mid-exposure time.
- **Coverage:** 2004 days 183 to 185: 299 Saturn frames, 197 Titan, 18 across six other moons. Two calculations are compared. The table gives the first, the CSPICE calls behind the analysis calculator. The second takes the scene's position and rotation functions, and **the test adds light time to them itself**: the same ranges, and every angle within 0.0052° †.
- **Result:** the worst of all frames †:

  | Target | Range | Sub-spacecraft longitude / latitude | Sub-solar longitude / latitude | Phase |
  | --- | --- | --- | --- | --- |
  | Saturn | 0.45 km | 0.0096° / 0.0024° | 0.0024° / 0.0009° | 0.0039° |
  | Titan | 6.2 km | 0.0072° / 0.0024° | 0.0006° / 0.0020° | 0.0040° |
  | Other moons | 19.6 km | 0.0027° / 0.0038° | 0.0008° / 0.0036° | 0.0058° |

- **Allowed:** just above each measured worst case, for example 0.5 km and 0.01° for Saturn. The archive rounds to 0.001°. Four deliberately wrong conventions must fail, among them no light time and a predicted trajectory (509 km off).
- **Reproduce:** `npx vitest run pds-geometry-oracle`
- **Limits:** checks calculations, not the displayed view. The viewer draws positions without light time, so this does not validate what is on screen, the Instrument View, or the instrument and observation readouts ([#438](https://github.com/AaronPlave/cosmolabe/issues/438), [#439](https://github.com/AaronPlave/cosmolabe/issues/439)). It is not evidence that the trajectory is true. Saturn's longitude has a constant 0.007° offset and Titan's sub-solar latitude a constant 0.0019° offset, both unexplained. Planetographic latitude is compared for Saturn only: for the moons it differs by up to 0.1°, put down to different body radii. The viewer's default sub-point is the nearest point, which differs from the archive's by up to 4.15° on Saturn by definition.

<!-- pin: packages/core/src/__tests__/pds-geometry-oracle.test.ts | with light time applied by the test — not the -->
<!-- pin: packages/core/src/__tests__/pds-geometry-oracle.test.ts | distanceKm: 0.5, // 0.446 km, at 0.09–1.8 Mkm -->
<!-- pin: packages/core/src/__tests__/pds-geometry-oracle.test.ts | subObserverLonW: 0.01, // 0.0096°: the constant +0.007° offset (see header) -->
<!-- pin: packages/core/src/__tests__/pds-geometry-oracle.test.ts | distanceKm: 20, // 19.6 km (Iapetus, 1.5 Mkm away) -->

## Event searches

### V1. Site horizon and range events match closed forms

- **Class:** A.
- **Compared with:** exact times for a rotating sphere under a distant Sun and for a circular orbit over a fixed point.
- **Coverage:** sunrise, sunset, polar day, upper limb against center, repeated passes, gaps in coverage. Peaks and touches that fall between samples are tested on simple curves.
- **Result:** each quantity on its own †:
  - Sunrise and sunset times: within 0.1 microseconds.
  - Highest elevation of the Sun: within 5.2 × 10⁻⁶°.
  - Both edges of a peak hidden between two samples: within 0.3 ms.
  - Start and end of a range window: within 2 microseconds.
- **Allowed:** 5 ms for rise, set and peak edges, 0.005° for the elevation, 36 ms for closest passes, 50 ms for range windows and 0.5 s for the upper limb.
- **Reproduce:** `npx vitest run site-events.test`
- **Limits:** the horizon is the tangent plane, not terrain, and no refraction or light time is applied. With real Moon and LRO kernels, dense separate sampling confirms closest passes within 0.5 s, and range windows, sunrise and sunset within 0.05 s (P, shared kernels; `npx vitest run site-events-spice`). Those are limits, not residuals. [Search rules](analysis-context.md)

<!-- pin: packages/core/src/__tests__/site-events.test.ts | expect(windows[0].start).toBeCloseTo(-h, 2); -->
<!-- pin: packages/core/src/__tests__/site-events.test.ts | expect(metrics.maxElevation).toBeCloseTo(90, 2); -->
<!-- pin: packages/core/src/__tests__/site-events.test.ts | expect(crossings[1].et).toBeCloseTo(1000 + Math.sqrt(0.5e6), 2); -->
<!-- pin: packages/core/src/__tests__/site-events-spice.test.ts | expect(found.map(e => e.et)).toEqual(independent.map(t => expect.closeTo(t, 0))); -->

### Also recorded: event searches

| Check | Class | Result | Source |
| --- | --- | --- | --- |
| Angular-separation and phase-angle window edges, evaluated again at each edge: Moon, Mars, and Cassini at Saturn | I: search and check both use CSPICE | Within 6.3 × 10⁻⁹° of the threshold †; allowed 1 × 10⁻⁵° | [`angle-event-kinds.test.ts`](../packages/core/src/__tests__/angle-event-kinds.test.ts) |
| Saturn eclipsing the Sun for Cassini, 6 hours on 2004-07-01 | I: two CSPICE routines | Two partial intervals and one full interval agree at their midpoints. No annular interval occurs, so that state is untested | [`occultation.test.ts`](../packages/cspice-wasm/src/occultation.test.ts) |
| Streamed kernels against the full set, Europa Clipper | I | Identical answers, refusals included | [`europa-clipper-streaming.test.mjs`](../scripts/europa-clipper-streaming.test.mjs) |

<!-- pin: packages/core/src/__tests__/angle-event-kinds.test.ts | BOUNDARY_TOLERANCE_DEG = 1e-5 -->
<!-- pin: packages/cspice-wasm/src/occultation.test.ts | const expectedCode = { PARTIAL: -1, FULL: -3, ANNULAR: -2 } as const; -->
<!-- pin: scripts/europa-clipper-streaming.test.mjs | expect(r.differences, name).toEqual([]); -->

## Surfaces and maps

### T1. Distances on an ellipsoid match a published geodesic

- **Class:** E, a published worked example, and A for the closed forms.
- **Compared with:** the Flinders Peak to Buninyong line, 54,972.271 m, in Australia's [GDA2020 technical manual](https://icsm.gov.au/sites/default/files/GDA2020TechnicalManualV1.1.1.pdf). Also exact lengths and areas on a sphere, and the area of a whole ellipsoid.
- **Coverage:** one published line; boxes and polar caps; 18 out-and-back pairs on Mars between two different methods (I).
- **Result:** 0.14 mm on the published line, which is below its rounding. The largest closed-form length difference is 0.8 m, along a 1,365 km parallel drawn in short steps †.
- **Allowed:** 5 mm on the published line and 5 m along the parallel.
- **Reproduce:** `npx vitest run geographic-geodesy`
- **Limits:** a distance on the reference shape, not along terrain. The test uses WGS84, which differs from the manual's GRS80 shape by far less than the rounding.

<!-- pin: packages/core/src/__tests__/geographic-geodesy.test.ts | expect(d).toBeCloseTo(54.972271, 5); -->

### T2. Named craters against the drawn moons

- **Class:** P. Shared inputs: probably the same Cassini and Voyager images. The reference is the USGS/IAU Gazetteer, and USGS gives its control network for these moons as unknown.
- **Compared with:** Gazetteer coordinates retrieved 2026-12-24 ([hashes](../apps/viewer/test-catalogs/places/sources.json)). Craters were located from the drawn maps and terrain, and accepted by eye.
- **Coverage:** 21 craters on Enceladus and 12 on Rhea.
- **Result:** Enceladus 2.5 km rms, 6.5 km at most (2.1 and 3.4 km without the outlier Jansha). Rhea 17 km rms, 31 km at most.
- **Allowed:** no limit. The offset is reported in the viewer and nothing is moved.
- **Reproduce:** by hand from the [method](planetary-nomenclature.md#enceladus-gazetteer-points-on-the-drawn-map) and [per-crater table](validation/issue-290-moon-places/README.md). There is no script. The table holds 20 of the 21 Enceladus craters, and the Rhea measurements were not recorded one by one.
- **Limits:** measures how two maps disagree, not which one is right.

<!-- pin: docs/planetary-nomenclature.md | the 21 craters are off by 2.5 km rms, 6.5 km at most -->
<!-- pin: docs/planetary-nomenclature.md | 17 km rms, 31 km at Nishanu -->

### Also recorded: surfaces and maps

| Check | Class | Result | Source |
| --- | --- | --- | --- |
| LRO in the lunar surface frame (`MOON_ME_DE421`) against CSPICE, three epochs | P: same kernels and engine | Within 7 × 10⁻¹⁰ m, recorded 2026-10-28 | [Lunar frames](validation/lunar-frames/README.md) |
| Picked points on Moon terrain against the drawn triangles, 120 rays | I | Under 1 mm, recorded 2026-10-13 | [Cube-sphere report](design/cube-sphere-experiment.md) |
| Jezero: HiRISE against CTX elevation, 4,634 points | P: shared map control | 3.7 m rms, 18.3 m at most | [`terrain-registration.json`](validation/ingenuity-jezero/terrain-registration.json) |

These do **not** establish where the terrain sits on the real body. The lunar
report states that its end-to-end placement bound is unknown, and so does the
Jezero one. The 73 Ingenuity and 36 MoonFall control points in
[terrain validation](terrain-validation.md) come from the same elevation models
as the terrain, so they check processing (P), not placement.

<!-- pin: docs/validation/lunar-frames/README.md | That bound is **unknown here**, not zero. -->
<!-- pin: docs/validation/lunar-frames/README.md | positions within `7e-10 m` in this run -->
<!-- pin: docs/validation/ingenuity-jezero/terrain-registration.json | "rmsM": 3.7390052604268837 -->
<!-- pin: docs/design/cube-sphere-experiment.md | Picking and clearance: 120 rays around Shackleton -->
<!-- pin: docs/terrain-validation.md | validate:terrain -->

## Images on surfaces

### R1. Titan's edge lands where Cassini photographed it

- **Class:** E. The reference is a real calibrated image, N1467453843 (2004-07-02, narrow-angle camera).
- **Compared with:** the edge of the disk in the image, at half brightness, line by line.
- **Conventions:** reconstructed attitude and trajectory, mid-exposure time, `LT+S`, the instrument kernel's focal length without distortion.
- **Coverage:** one image, 62 detector lines.
- **Result:** the photographed edge lies 191 km above the reference surface, put down to Titan's haze, with a spread of 8.1 km (4.0 pixels) along the arc, from the 10th to the 90th percentile †.
- **Allowed:** an offset of 0 to 600 km and a spread under 5 pixels. A turned detector or a 10-minute time error must fail.
- **Reproduce:** `npx vitest run image-projection-cassini-pixels`
- **Limits:** the haze height was not checked separately, and it can hide a pointing error toward or away from the edge: a deliberate 8-pixel error moves the offset from 191 to 208 km and passes both limits. The spread catches errors that turn or bend the edge. So this is weak evidence of absolute pointing. It is camera mathematics, not the rendered view.

<!-- pin: packages/core/src/__tests__/image-projection-cassini-pixels.test.ts | expect(r.median).toBeLessThan(600); -->
<!-- pin: packages/core/src/__tests__/image-projection-cassini-pixels.test.ts | expect(r.spread / kmPerPx).toBeLessThan(5); -->
<!-- pin: docs/observation-image-projection.md | lies 191 km above the IAU ellipsoid (Titan's haze), with a spread of 8.1 km (4.0 px). -->

### R2. The image camera agrees with CSPICE and ISIS

- **Class:** P. Shared inputs: trajectory, attitude, frame and instrument kernels, and CSPICE itself.
- **Compared with:** CSPICE `sincpt` for each pixel.
- **Coverage:** one Titan frame, N1467426187, 47 pixels.
- **Result:** at most 0.050 pixels with `LT+S` †.
- **Allowed:** 0.1 pixels, because one rigid pose per image stands in for a correction per ray. The wrong convention must fail.
- **Reproduce:** `npx vitest run image-projection.test`
- **Limits:** 0.05 pixels near the edge of the disk is about 460 m on the ground. For three other Cassini frames, one corner ray each is held to USGS ISIS 4.3.0 values within 5 × 10⁻¹³ (`npx vitest run cassini-iss.test`; the ISIS run itself has no script here). Ground points on two Enceladus frames agree with ISIS within 17 m once both use the same rotation kernel, and differ by 1.0 km with ISIS's default. [Report](validation/cassini-close-flyby-registration.md)

<!-- pin: packages/core/src/__tests__/image-projection.test.ts | expect(lts.maxPx).toBeLessThan(0.1); -->
<!-- pin: docs/observation-image-projection.md | over about 460 m -->
<!-- pin: docs/validation/cassini-close-flyby-registration.md | agreed with ours to within 17 m (1.4 px) on both 2009 frames -->
<!-- pin: apps/viewer/src/lib/observation-archives/cassini-iss.test.ts | expect(ray[0]).toBeCloseTo(-corner / z, 12); -->

### Also recorded: images on surfaces

| Check | Class | Result | Source |
| --- | --- | --- | --- |
| Cassini images of Enceladus against a controlled mosaic, original pointing, four closest 2009 frames | P: the mosaic is also made from Cassini images | Median 26 to 72 pixels (0.5 to 1.8 km), put down to pointing error. A 2008 frame is 10.9 km off, or 0.4 km with the refined USGS pointing that the viewer uses where it exists | [Close-flyby report](validation/cassini-close-flyby-registration.md) |
| Four Cassini images of Rhea against the USGS mosaic | P: the mosaic is also made from Cassini images | 2.6 to 4.4 km, with no refined pointing published | [Close-flyby report](validation/cassini-close-flyby-registration.md) |
| Three Bennu PolyCam frames against the PolyCam mosaic | P: same camera and related shape models | 0.82 to 0.91 m. Not corrected, cause open | [Image projection](observation-image-projection.md) |
| Shader placement against the same camera on the CPU | I | Median 0.42 pixels, 95% within 0.79 | [Image projection](observation-image-projection.md) |

Two overlapping Iapetus images disagree by a median of 341 pixels (3.75 km) at the
equatorial ridge. No measured terrain of the ridge is public, so the model lacks
it. Another pair disagrees by 34 pixels.

<!-- pin: docs/observation-image-projection.md | With the aperture as optical origin the offset is 0.82–0.91 m: -->
<!-- pin: docs/observation-image-projection.md | Registration median 0.42 px, p95 0.79 px. -->
<!-- pin: docs/validation/cassini-close-flyby-registration.md | The 341 px residual is therefore unmodelled relief -->
<!-- pin: docs/validation/cassini-close-flyby-registration.md | It is 26–72 NAC px, or 0.15–0.43 mrad. -->

## Stars

### C1. Sirius is in the right place

- **Class:** P. Shared inputs: probably the Hipparcos measurements behind both the reference and the HYG catalog.
- **Compared with:** Sirius's J2000 position and magnitude, as quoted in the test without a source.
- **Coverage:** one of 8,826 stars. The shipped file's SHA-256 starts `31ee08041e1a`.
- **Result:** 0.0007° (2.5 arcseconds) and 0.02 magnitudes †.
- **Allowed:** 0.005° and 0.04 magnitudes, for rounding in the packed file.
- **Reproduce:** `npx vitest run StarField.test`
- **Limits:** J2000 positions are held fixed, with no proper motion, parallax or aberration. The HYG release used is not recorded. Checking the sky across directions is planned in [#438](https://github.com/AaronPlave/cosmolabe/issues/438).

<!-- pin: packages/three/src/__tests__/StarField.test.ts | expect(direction.angleTo(expected) * 180 / Math.PI).toBeLessThan(0.005); -->
<!-- pin: packages/three/STARFIELD.md | pin or embed a HYG source revision -->

### Also recorded: stars

| Check | Class | Result | Source |
| --- | --- | --- | --- |
| Drawn brightness and position of a star against the exact point-spread formula, 96 readbacks, software rendering | A | Brightness within 0.00093%, center within 0.013 pixels, recorded 2026-10-21 | [Star field](../packages/three/STARFIELD.md) |

This checks the display rule. It is not calibrated photometry.

<!-- pin: packages/three/STARFIELD.md | Maximum relative pre-tone flux error was 0.00093%; maximum centroid error was -->

## Light, shadow and atmosphere

### L1. The Sun and Earth stand in the right place in the lunar sky

- **Class:** P. Shared inputs: DE440s, the DE421 lunar orientation and CSPICE.
- **Compared with:** `spkpos` with `LT+S` in `MOON_ME_DE421`. The scene is geometric, so the difference includes that convention.
- **Coverage:** Sun and Earth at the lunar south pole, 74 epochs over a year from 2028-12-15.
- **Result:** passes. The residual is not recorded.
- **Allowed:** 0.01° in elevation and 0.1° in azimuth.
- **Reproduce:** `npx vitest run moonfall-sun`, with the lunar kernels that `scripts/fetch-lro-kernels.sh` downloads.
- **Limits:** the direction only, not light levels or terrain shadow.

<!-- pin: apps/viewer/src/lib/moonfall-sun.integration.test.ts | elTol = 0.01, azTol = 0.1; -->

### Also recorded: light, shadow and atmosphere

| Check | Class | Result | Source |
| --- | --- | --- | --- |
| Light on tilted planes against the cosine law, 4 slopes × 3 Sun heights | A | Within about 0.004 of full light, software rendering | [Surface illumination](surface-illumination.md) |
| Terrain shadow against an analytic ray over one synthetic ridge, 8 Sun heights | A | Lit or shadowed agrees in all 8 | [`TerrainSunVisibility.test.ts`](../packages/three/src/__tests__/TerrainSunVisibility.test.ts) |
| Shadow shader against that CPU reference, 1,930 points each on the Moon and Mars | I | Mean difference 0.005 to 0.006 of the Sun's disk. Shadow edges move by up to 0.4 km | [Terrain shadows](terrain-solar-visibility.md) |
| Clear-air transmission straight up against its closed form | A | Within 1.2 × 10⁻⁶ † | [`AtmosphereModel.test.ts`](../packages/three/src/__tests__/AtmosphereModel.test.ts) |

The lighting is a display model. Most surfaces, the Moon included, scatter light
evenly, with no opposition effect. The atmosphere presets scatter too little light
compared with [typical real conditions](validation/209-sky-irradiance.md#1-the-atmosphere-presets-are-optically-thin-134--208).
Eclipse shading is approximate: on the axis of an annular eclipse it removes all
sunlight, although part of the Sun stays visible there ([#512](https://github.com/AaronPlave/cosmolabe/issues/512)). Use none of this for
permanent-shadow, power or thermal studies.

<!-- pin: docs/surface-illumination.md | `cos(incidence)` within 0.004 -->
<!-- pin: packages/three/src/__tests__/TerrainSunVisibility.test.ts | for (const el of [0.5, 1, 2, 2.4, 2.6, 3, 5, 8]) { -->
<!-- pin: docs/terrain-solar-visibility.md | | `medium` / `low` | 0.006 / 0.006 | 0.006 / 0.006 | -->
<!-- pin: packages/three/src/__tests__/AtmosphereModel.test.ts | toBeCloseTo(Math.exp(-depth[i]), 3) -->
<!-- pin: docs/validation/209-sky-irradiance.md | These shares are all low against reality -->
<!-- pin: packages/three/src/EclipseShadow.ts | float innerR = max(0.0, uShadowOccluderRadius[i] - penumbra); -->

## Camera and render precision

### D1. CPU replay of the 32-bit rounding before drawing

- **Class:** P. Shared inputs: the kernels and CSPICE.
- **Compared with:** `spkpos`, after repeating on the CPU the scaling and 32-bit rounding that the GPU receives.
- **Coverage:** Saturn, six moons and the Sun, seen from Cassini on 2004-07-01.
- **Result:** the rounding error grows with distance from the tracked body: 2 to 33 m for Saturn and its moons, and 18 km for the Sun, about 9 AU away †.
- **Allowed:** 1.03 × 10⁻⁷ of the distance, plus 1 mm. That is the rounding limit of 32-bit numbers.
- **Reproduce:** `npx vitest run spice-oracle`
- **Limits:** a calculation on the CPU, not a measured position on screen. It reads nothing back from a GPU. Checking real rendered instrument geometry is [#438](https://github.com/AaronPlave/cosmolabe/issues/438).

<!-- pin: packages/core/src/__tests__/spice-oracle.test.ts | const FLOAT32_REL = Math.sqrt(3) * 2 ** -24; -->

### Also recorded: camera and render precision

| Check | Class | Result | Source |
| --- | --- | --- | --- |
| Depth ordering, computed on the CPU for a 24-bit buffer | A | Separates 1 m at 1 km, and 10 km at the Moon's distance. No GPU depth is read | [`LogDepth.test.ts`](../packages/three/src/LogDepth.test.ts) |
| Hidden terrain edges showing through, 11 Moon views on an Apple M4 Max | I | From 2,474–22,178 wrong pixels to 0–3, recorded 2026-10-14 | [Cube-sphere report](design/cube-sphere-experiment.md) |

<!-- pin: packages/three/src/LogDepth.test.ts | // 1 m apart at 1 km, and 10 km apart at the Moon's distance from Earth. -->
<!-- pin: docs/design/cube-sphere-experiment.md | | Pole, 1 km up (reported) | 22,178 | 2 | 53 | -->

## Published mission data

These compare what the viewer loads with the archive files it was made from. They
show that preparing the data lost little or nothing. They do not show that the
archive trajectory or attitude is true, and none of the datasets carries a
navigation uncertainty.

### M1. Prepared Cassini trajectories match the NAIF archive in native CSPICE

- **Class:** P. Shared inputs: the original NAIF trajectory files.
- **Compared with:** all 21 annual NAIF meta-kernels loaded in native CSPICE N0067. The checked manifest's SHA-256 is `39c6acb2…a091a`.
- **Coverage:** build `cassini-v2`: 1,187 epochs over the mission, including encounters, year boundaries and gaps.
- **Result:** every comparable state identical, with the same gaps. Date not recorded.
- **Allowed:** 10 micrometers and 10 nanometers per second.
- **Reproduce:** the [two Python commands](validation/cassini-archive-spks.md#build-and-check). They download the full archive and do not run in CI.
- **Limits:** a historical result for `cassini-v2`. The hosted catalog now uses `cassini-v4`, for which no such run is recorded ([#513](https://github.com/AaronPlave/cosmolabe/issues/513)). Attitude is not covered, apart from one image pose. This is a comparison of files in native CSPICE. The viewer's own loading is M2.

<!-- pin: docs/validation/cassini-archive-spks.md | The corrected native pool matched all comparable states exactly across -->
<!-- build: streamed-kernels/cassini-mission | live cassini-v4 | measured cassini-v2 -->

### M2. The viewer and its worker answer like native CSPICE over streamed Cassini data

- **Class:** P. Shared inputs: the same NAIF trajectory files and CSPICE's source, compiled for the browser on one side and native on the other.
- **Compared with:** native CSPICE with the full archive loaded.
- **Coverage:** build `cassini-v2` in Chromium, at eight samples run forward and then in reverse: both sides of the 2008 file seam, Daphnis, and a real gap for Jupiter's center at Saturn orbit insertion. Two runtime paths, each loading only the kernels that it needs:
  - **Playback**, which moves the scene: geometric and `CN+S` states.
  - **The geometry worker**, which analysis uses: geometric states and the `CN+S` range. It offers no apparent vector to compare.
- **Result:** both paths passed at all eight samples in both directions, the worker kept the gap and the playhead did not move. This held for prepared files and for the published build over public HTTPS. All 1,431 published kernel files matched the manifest, and public HTTP checks passed for the custom domain, GitHub Pages and localhost. Residuals and date not recorded.
- **Allowed:** 10 micrometers and 10 nanometers per second, in the [check's script](../scripts/check-cassini-archive-runtime.mjs).
- **Reproduce:** by hand, with the [Chromium check](validation/cassini-archive-spks.md#build-and-check) and the reference file from M1. It does not run in CI.
- **Limits:** a historical result for `cassini-v2`, not validation of the deployed `cassini-v4` ([#513](https://github.com/AaronPlave/cosmolabe/issues/513)). Eight samples, not the whole mission. It compares numbers inside the viewer, not rendered pixels. A separate check drew the narrow-angle camera pointing at Iapetus, without comparing it with an image.

<!-- pin: scripts/check-cassini-archive-runtime.mjs | assert.ok(Math.hypot(...errors.slice(0, 3)) <= 1e-8, label + ' position'); -->
<!-- pin: docs/validation/cassini-archive-spks.md | Playback agreed with native CSPICE for geometric and CN+S states. -->
<!-- pin: docs/validation/cassini-archive-spks.md | The eight native samples passed in both directions through playback and the independent worker using the published v2 product. -->
<!-- pin: docs/validation/cassini-archive-spks.md | The publisher verified all 1,431 encoded kernel objects against the manifest. -->

### Also recorded: published mission data

| Check | Class | Result | Source |
| --- | --- | --- | --- |
| LRO attitude, build `lro-v1`, 1,366 thinned spacecraft and solar array files | P: made from the archive files | At most 9.0″ for the spacecraft (allowed 10″) and 54″ for the array (allowed 60″). Date not recorded | [LRO report](validation/lro-mission.md) |
| Europa Clipper attitude, build `2026-12-22`, 165,636 probes | P: made from the archive files | At most 0.005° for the spacecraft and 0.049° for the arrays (allowed 0.005° and 0.05°). This is the error of thinning only: NAIF's clock updates move some records by up to 2.3 s, in which the spacecraft turned by up to 1.7° | [`attitude.json`](validation/europa-clipper/attitude.json) |
| Cassini kernels loaded a few at a time against all at once, 2,160 answers | I: same kernels and engine | Identical, errors included. This tests which kernels are in memory, not the archive or the browser | [Kernel residency](kernel-residency.md) |
| Europa Clipper flybys against the published tour, 70 flybys | P: same mission design, different versions | 68 within 1 s. G01 is 12 s late and G00 is 691 s early, see [below](#the-europa-clipper-g00-difference) | [`navigation.json`](validation/europa-clipper/navigation.json) |
| OSIRIS-REx compact trajectory, 5,809 states | P: made from the archive files | At most 4.8 m and 0.04 m/s. Date not recorded | [OSIRIS-REx report](validation/osiris-rex/README.md) |
| A CCSDS OEM file read back against its source trajectory | P: the file was written from it | 14 mm at the file's epochs, 27 m between them † | [`oem-demo-fidelity.test.ts`](../packages/core/src/__tests__/oem-demo-fidelity.test.ts) |

<!-- pin: packages/core/src/__tests__/oem-demo-fidelity.test.ts | Measured 2026-09-02: 14.2 mm at nodes, 27.1 m between. -->
<!-- pin: docs/kernel-residency.md | all 2,160 answers equal the eager instance's exactly -->
<!-- pin: docs/validation/lro-mission.md | 8.9969″ / 8.9999″ -->
<!-- pin: docs/validation/lro-mission.md | 53.9960″ / 53.9981″ -->
<!-- build: streamed-kernels/lro-mission | live lro-v1 | measured lro-v1 -->
<!-- build: streamed-kernels/europa-clipper | live 2026-12-22 | measured 2026-12-22 -->
<!-- pin: docs/validation/europa-clipper/attitude.json | "arraysDegrees": 0.049003 -->
<!-- pin: docs/validation/europa-clipper/navigation.json | "publishedOffsetSeconds": -691.2 -->
<!-- pin: docs/validation/europa-clipper/navigation.json | ref_trj_241014_340903_21F31_MEGA_L241014_A300411_LP05_V7_scpse.bsp -->
<!-- pin: docs/validation/osiris-rex/README.md | The largest measured position and speed differences were 4.820 m and 0.0399 m/s. -->

#### The Europa Clipper G00 difference

G00 is the Ganymede flyby just before the arrival at Jupiter. Cosmolabe finds it
at 2030-04-10 17:11:12.7 UTC, 202.8 km above the surface. The published table has
it 691 s later. The two describe different versions of the tour:

- **The table:** version 6 of the tour named 21F31, in Table 1 of [Campagnola et al. 2024](https://issfd.org/ISSFD_2024/ISSFD2024_19-3.pdf). A [companion paper](https://link.springer.com/article/10.1007/s11214-025-01140-2) says that version 6 describes a launch on the first day of the launch period, 2024-10-10, and that version 7 is the official baseline and almost identical.
- **The kernel:** NAIF's version 7, for the actual launch on 2024-10-14.

Both use the same time scale and the same event, closest approach. The differences
shrink from 691 s at G00 to 12 s at G01, and are under 1 s from G02 on. That is what a different path to Jupiter that rejoins the same tour would
look like, and a time or frame mistake here would not fade this way. So the likely
cause is the version and launch day, **not confirmed**: it would take the version 6
kernel, or a version 7 table, to settle it ([#514](https://github.com/AaronPlave/cosmolabe/issues/514)).

## Known limits

- **Pointing can be illustrative.** Where no attitude data exists, some scenes point a spacecraft at its target. Europa Clipper after April 2030 is one. The viewer labels this. It is not measured attitude.
- **Sources set the accuracy.** Reconstructed, predicted and planned trajectories can differ by kilometers, and by thousands of kilometers where a plan takes over. Body Info names the source in use where the catalog declares it.
- **Terrain depends on detail level.** The drawn surface changes with zoom and with what has loaded. Where tiles of different detail meet, away from the landing sites, it can be hundreds of meters from the finest data: 280 m at worst in the [Jezero](validation/ingenuity-jezero/README.md) product and 827 m in the [Gale](validation/curiosity-gale/README.md) one. Do not read clearance off the screen.
- **The scene is geometric.** Objects are drawn where they are at the scene time, not where light would show them to an observer. Some analysis tools and image poses do apply light time and aberration, and say so. The audit is [#439](https://github.com/AaronPlave/cosmolabe/issues/439).
- **Display is not measurement.** Brightness, color, haze, star size and shadow softness are tuned for viewing.
- **Rendering was checked on few machines.** Most GPU checks used software rendering or one Apple M4 Max.

<!-- pin: docs/validation/ingenuity-jezero/README.md | 280.094 m maximum -->
<!-- pin: docs/validation/curiosity-gale/README.md | 827 m drawn-versus-CPU disagreement -->

## Refresh this page

`scripts/__tests__/vv-evidence.test.mjs` runs with the normal tests. It is a
**documentation consistency check**: it shows that this page still matches the
files it cites, not that a result is still scientifically valid. It fails when

- a link here breaks, or an entry or table row lacks a part,
- a pinned source line changes. Pins are hidden comments beside the claims, `<!-- pin: path | exact text in that file -->`. Every cited test and report has at least one, but not every number does, and code can change a result without touching a pinned line,
- a live data build differs from the one named here for that same dataset: `<!-- build: dataset | live build | measured build -->`.

A failing pin means the claim needs another look, so read the source again before
updating it.

**After a code change** that touches a cited test or its limits:

1. Run that test with the residual recorder:
   `npx vitest run --config scripts/vv/residuals.config.mjs pds-geometry-oracle`.
   It prints the largest value for each test and each `expect` line, with the line itself, so that one number belongs to one quantity. Take the unit from the test. The recorder covers the `packages` tests and upper limits only. A test with its own comparison can report through `recordResidual`, as `reference-regression` does.
2. Update *Result*, *Allowed* and the pins together. Never loosen a limit only to make the page agree.
3. Move the revision under [How to read an entry](#how-to-read-an-entry) only after running every entry marked †. Otherwise give the new revision in that entry.

**After a data release**, meaning a new build of Cassini, LRO or Europa Clipper in
`scripts/data-hosting/datasets.json`, the check fails until the page is updated:

1. Change the *live* build in the hidden comment to the new one.
2. If the dataset's own comparison was run on the new build, record the new result and change the *measured* build as well.
3. If it was not, leave the *measured* build and its results as they are, and say under *Limits* that they are historical and that the live build is newer. The check requires both names to appear in the entry.

For other datasets, look for the entries here that cite their reports.

**For a new entry**, choose the class by what the reference shares with
Cosmolabe, not by how well it agrees, and name the shared inputs. Keep detailed
results in their own report and link to it.
