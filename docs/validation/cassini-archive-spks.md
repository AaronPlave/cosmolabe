# Cassini archive SPK validation

The `cassini-v2` build uses the complete SPK inventory of all 21 pinned annual Cassini
meta-kernels. It keeps original files for all but two sources, preserves their
furnish precedence, and extracts the two large SPKs with native CSPICE N0067.
Every result here was measured on [cassini-v2](https://data.aaronplave.com/streamed-kernels/cassini-mission/cassini-v2/coverage.json).
The catalog registry, `scripts/data-hosting/datasets.json`, has since moved to a
newer build, for which this comparison has not been recorded.
To roll back, restore an earlier build there and redeploy the viewer. Published
builds are immutable and remain on the data host.

## Build and check

Run from the repository root with Python 3.11 or later and SpiceyPy 8.0.2 in an
isolated Python environment. Store the downloads and generated binary kernels
outside version control.

```sh
work_dir="$PWD/apps/viewer/.naif-cache/cassini-archive"
python scripts/build-cassini-archive-spks.py \
  --meta-kernels "$work_dir/mk" --data "$work_dir/data" \
  --objects "$work_dir/subsets" --out "$work_dir/coverage.json" --fetch --measure
python scripts/check-cassini-archive-spks.py \
  --meta-kernels "$work_dir/mk" --data "$work_dir/data" \
  --candidate "$work_dir/coverage.json" \
  --runtime-reference "$work_dir/reference.json"
```

The builder pins the meta-kernel filenames and SHA-256, indexes archive SPK
coverage directly with CSPICE, and records original identities, DAF segment
types and annual load lists in the coverage manifest. Every SPK entry, original
or subset, also records its `(body, center, frame)` chains (`spk`, #361), which
a search's frame closure walks; its CK entries come from the v1 manifest
(`--v1`), so rebuild that first for their structures and base frames. Source paths and ET
bounds on each subset describe the inputs to SPKSUB. The candidate uses the
existing CK inventory from the v1 source manifest.

Pass the same coverage manifest to the existing preparer with `--manifest`,
`--fetch` and `--publication-dir`. The preparation step needs space for the
full staged static product. Archive URLs use the normal NAIF cache, so populate
its archive `/data` directory from the geometry files already downloaded by
the builder when both caches are on the same machine. Use the existing
[immutable publisher](../data-hosting.md) and verify the new prefix before
promoting a catalog pin.

After preparing both the baseline and candidate, pass their directories to
the Chromium check. Each must contain `coverage.json` and `objects/`.

```sh
npm run build
node scripts/check-cassini-archive-runtime.mjs "$work_dir/reference.json" \
  apps/viewer/.naif-publication/cassini-mission "$work_dir/publication"
```

For public HTTP delivery, pass the two HTTPS `coverage.json` URLs instead of
directories. The instrumented viewer uses the data host's allowed loopback
origin at `http://127.0.0.1:5173`.

## Extraction and working set

`180927AP_RE_90165_18018.bsp` contains Saturnian satellites (14 type-3 segments
and three type-17 Daphnis segments). `sat427.bsp` includes four type-2 Earth,
Sun and barycenter segments and 15 type-3 Saturnian satellite segments. The
builder clips types 2 and 3 with SPKSUB, retaining coefficient records and
the source descriptors' target, center and frame. It copies each type-17
segment over its original coverage in original order into one 4 KiB resident
file. Unsupported types fail extraction. All other sources retain their
original bytes.

| Source | Original | Single mission-span extraction | Yearly extractions combined |
| --- | ---: | ---: | ---: |
| `180927AP_RE_90165_18018.bsp` | 185.18 MB | 147.69 MB | 149.48 MB |
| `sat427.bsp` | 254.22 MB | 55.97 MB | 56.85 MB |

Calendar-year files add two days on each side for light time and overlap. The
first includes the preceding year to support prelaunch trail queries. The
yearly files hold approximately 6.8 MB and 2.6 MB respectively in a typical
year. They carry exact extraction coverage and remain temporal. At an annual
seam, the overlapping subsets at the original source's position carry the
same coefficients. Cassini's annual playback range is the supported validation
interval. Clipped generic subsets can lack states outside the extracted span.

Measured gzip payload and decoded bytes in the actual planner's *required*
position working set, using existing v1 assets for the unchanged objects.
These figures exclude CK and browser overhead. A geometry worker with the
same single-epoch scope selects the same position set.

| Epoch | Gzip v1 → candidate | Decoded v1 → candidate |
| --- | ---: | ---: |
| Saturn orbit insertion | 67.35 → 44.80 MB | 117.23 → 93.92 MB |
| Iapetus encounter | 40.12 → 17.54 MB | 47.18 → 23.83 MB |
| Final plunge | 43.45 → 20.87 MB | 56.70 → 33.35 MB |

The complete staged product contains 1,431 kernel objects and 5.470 GB of
compressed kernel payloads. V1 contains 1,389 objects and 5.315 GB. Retaining
both therefore adds about 5.470 GB and 1,431 kernel object writes, plus the
small publication metadata, while the new product transfers less at the
three measured playback epochs.

## Prepared viewer and worker

Chromium loaded the actual gzip objects and complete coverage manifests
through the viewer's playback and geometry-worker paths. Eight samples ran
in ascending and descending order, including both sides of the 2008 seam,
Daphnis, and a genuine gap for Jupiter's center at Saturn orbit insertion.
Playback agreed with native CSPICE for geometric and CN+S states. The
worker agreed for geometric states and CN+S range, preserved the gap, and
left the playhead fixed. The worker API exposes geometric state vectors
and apparent range for these calls. Playback additionally checks the
apparent vector against the native reference.

With both products served over loopback and the same Chromium viewer build,
cold orbit-insertion kernel transfers were **77.08 MB for v1** and
**54.51 MB for the candidate**, including CK requests and HTTP overhead.
A warm revisit transferred zero kernel bytes for either product. Across three
Metal runs, Chromium sampled total renderer RSS before the first matched
Iapetus worker query at 0.98–1.32 GB for v1 and 1.05–1.56 GB for the candidate.
With the worker active it sampled 1.18–1.35 GB and 1.08–1.31 GB, respectively.
These are process snapshots that include worker memory and reclamation,
so the differences cannot isolate the worker allocation.

For the orbit-insertion-to-Iapetus seek, timing is measured to a rendered
position-ready epoch. Fetch timings are elapsed from the request. Furnish,
trail rebuild and render timings are cumulative across the sampled work
and can overlap other stages. Render time includes WebGL submission.

| Example Iapetus seek, Chromium with Metal | v1 | Candidate |
| --- | ---: | ---: |
| Position ready and drawn | 349 ms | 388 ms |
| Last observed HTTP response complete | 183 ms | 195 ms |
| Last fetched kernel decoded and checked | 337 ms | 291 ms |
| CSPICE furnish | 4 ms | 3 ms |
| Trail rebuild | 20 ms | 25 ms |
| Render callbacks | 79 ms | 88 ms |

The second Metal run reached Iapetus in 0.37 s and 0.46 s, and the final
plunge in 0.31 s and 0.48 s, for v1 and the candidate respectively.
With SwiftShader, the same Iapetus seek took 0.89 s for v1 and 1.36 s for the
candidate. Render callbacks accounted for 0.74 s and 1.17 s of cumulative
work, respectively. Furnish and trail rebuild were each under 21 ms in
both runs. The same software run reached the final plunge in 1.54 s and
1.62 s, respectively. The earlier 54.8 s Iapetus observation did not recur
in either renderer. Its original bottleneck remains undetermined.

## Published product

The immutable v2 manifest SHA-256 is
`39c6acb27e6a2425b4198b6e42e7d70ac583d6beea599098a295e85aa39a091a`.
The publisher verified all 1,431 encoded kernel objects against the manifest.
Public HTTP checks passed for the custom domain, GitHub Pages and localhost.

The instrumented Chromium build fetched the public v1 and v2 products over
HTTPS. CDP measured **77.17 MB → 54.57 MB** of cold kernel transfers, with
zero kernel transfer bytes on a warm revisit (30 and 32 cached requests).
The eight native samples passed in both directions through playback and the
independent worker using the published v2 product.

| Public data, Chrome with Metal | v1 | v2 |
| --- | ---: | ---: |
| Cold startup | 3.57 s | 3.69 s |
| Warm startup | 2.06 s | 2.08 s |
| Iapetus position ready and drawn | 465 ms | 598 ms |
| Iapetus last observed HTTP response complete | 297 ms | 432 ms |
| Iapetus last fetched kernel decoded and checked | 358 ms | 518 ms |
| Iapetus CSPICE furnish / trail rebuild / render callbacks | 1 / 21 / 108 ms | 2 / 26 / 137 ms |
| Final plunge position ready and drawn | 502 ms | 561 ms |
| Renderer RSS before / with the worker | 1.01 / 0.98 GB | 1.30 / 1.01 GB |

These are single-run timings and renderer process snapshots. The deployed
viewer also passed a separate candidate check using a browser-only catalog
override. It rendered reconstructed NAC pointing at Iapetus, completed
the cruise, Titan T3 and finale seeks, and returned 14 Event Finder minima
without moving the playhead. The override test exercised the production
origin before promotion of the catalog pin.

## Native reference

The reference furnishes every original SPK, LSK, PCK, FK and SCLK in the
pinned annual meta-kernel's order. CK, IK and DSK objects are irrelevant to
the J2000/IAU Saturn point-state queries. Position and velocity comparisons
cover planet and satellite centers, barycenters, Earth, Moon, Sun and Cassini,
including aberration-corrected directions and ranges at acquisition epochs.
The verifier includes random epochs, encounters, calendar boundaries and SPK
descriptor edges. It also runs forward and reverse residency sequences and
tests the full candidate pool for effects from additional resident SPKs. A
descriptor audit across 25,278 target/epoch samples confirmed the same winning
original source, segment identifier, center and frame at each boundary and
within each interval for every target in the pinned annual inventory. The
declared tolerances are 10 micrometers in position and 10 nanometers per
second in velocity. The comparison does not establish CK equivalence.

The corrected native pool matched all comparable states exactly across
1,187 epochs and reproduced the original reference coverage failures. The v1
prototype differed by up to 123.42996 km and 0.00416005771 km/s on states it
could compute, with 8,443 differing coverage outcomes across the query set.
The 38 comparable close-range, aberration-corrected rays matched exactly.
At the Iapetus encounter, the `CASSINI_ISS_NAC` rotation and apparent Iapetus
vector also matched exactly with the same reconstructed `07252_07257ra.bc`
furnished in both native pools.

### Where v1 differs

The largest sampled displacement was **123.42996 km** for Enceladus relative
to the Solar System barycenter, at `1997-10-14T23:58:56.817633Z`, in J2000
with no aberration correction. The largest velocity difference was
**4.16006 m/s** for Iapetus relative to Cassini at
`1997-11-27T06:03:14.572254Z`, in IAU Saturn with `LT+S` correction. These
are different queries, near launch and in early cruise, respectively.

| Target, relative to the Solar System barycenter | Comparable epochs | Median / max position difference (km) |
| --- | ---: | ---: |
| Sun | 1,187 | 0 / 118.530 |
| Earth | 1,187 | 0 / 118.533 |
| Moon | 1,165 | 0 / 0 |
| Mars | 1,035 | 0 / 0 |
| Jupiter | 112 | 0 / 0 |
| Saturn | 1,167 | 0 / 118.872 |
| Mimas | 1,167 | 0 / 115.038 |
| Enceladus | 1,167 | 0 / 123.430 |
| Tethys | 1,167 | 0 / 117.312 |
| Dione | 1,167 | 0 / 117.558 |
| Rhea | 1,167 | 0 / 118.677 |
| Titan | 1,167 | 0 / 119.085 |
| Iapetus | 1,167 | 0 / 103.857 |
| Cassini | 1,165 | 0 / 0 |

The native archive returned **7,185** states where v1 returned
`SPICE(SPKINSUFFDATA)`, and **1,258** v1 states were unavailable in the
archive. No comparisons flipped between two error codes. Daphnis accounts
for 1,187 of the recovered states relative to the barycenter. At the 2007
Iapetus flyby the archive also yields a Cassini-relative Daphnis ray with a
range of 3,465,862.823 km, which v1 could not compute.

| Cassini-relative sample (J2000, CN+S) | UTC | Archive range (km) | v1 range / direction difference |
| --- | --- | ---: | ---: |
| Iapetus flyby | 2007-09-10 14:15:48 | 2,368.608 | 0 km / 0 rad |
| Titan T3 | 2005-02-15 06:57:53 | 4,153.971 | 0 km / 0 rad |
| Enceladus E21 | 2015-10-28 15:22:42 | 297.429 | 0 km / 0 rad |
| Titan, ISS exposure `N1467454230` | 2004-07-02 09:45:24.608 | 341,776.173 | 0 km / 0 rad |

## Mission metadata

Regenerating the overview with `scripts/build-cassini-overview.ts --manifest`
produced identical state rows for both cruise and tour. Re-running
`scripts/cassini-flyby-times.mts --manifest` reproduced the 11 catalog flyby
timestamps at one-second precision for the mission timeline in #448. The
scene computes SPICE acquisition poses with the current renderer's geometry
service. For #454, include the resolved immutable coverage-manifest URL
or its content digest in the cache identity for persisted poses, footprints,
and illumination. Re-resolve geometry when that identity changes, including
when switching to the rollback build. Keep the acquisition epoch, resolved
observer, target, instrument frame and selected attitude solution in the
geometry identity. Archive product metadata and image bytes can retain
their existing identifiers.
