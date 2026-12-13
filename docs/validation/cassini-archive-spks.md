# Cassini archive SPK validation

The candidate uses the complete SPK inventory of all 21 pinned annual Cassini
meta-kernels. It keeps original files for all but two sources, preserves their
furnish precedence, and extracts the two large SPKs with native CSPICE N0067.
The published catalog currently references `cassini-v1`.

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
  --candidate "$work_dir/coverage.json"
```

The builder pins the meta-kernel filenames and SHA-256, indexes archive SPK
coverage directly with CSPICE, and records original identities, DAF segment
types and annual load lists in the coverage manifest. Source paths and ET
bounds on each subset describe the inputs to SPKSUB. The candidate uses the
existing CK inventory from the v1 source manifest.

Pass the same coverage manifest to the existing preparer with `--manifest`,
`--fetch` and `--publication-dir`. The preparation step needs space for the
full staged static product. Archive URLs use the normal NAIF cache, so populate
its archive `/data` directory from the geometry files already downloaded by
the builder when both caches are on the same machine. Use the existing
[immutable publisher](../data-hosting.md) and verify the new prefix before
promoting a catalog pin.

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

Local Chromium opened the viewer at orbit insertion with v1 and with the
candidate. The viewer recorded 67.35 MB of compressed kernel payloads for v1
and 44.81 MB for the candidate by the first position-ready sample. The
candidate used locally served subsets and the same public v1 objects for
unchanged kernels. Reloading the same tab recorded 67.36 MB for v1 and 44.81 MB
for the candidate in the viewer's kernel fetch counters. With the required
objects served locally, Chromium completed position seeks to Iapetus and the
final plunge in 54.8 s and 3.6 s respectively. Its reported JavaScript heap
was 199 MB and 389 MB at those samples. These single runs include viewer and
software-rendering work. Hosted cache reuse, comparative seek timing and
worker process memory require release acceptance on the deployed viewer.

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

## Mission metadata

Regenerating the overview with `scripts/build-cassini-overview.ts --manifest`
produced identical state rows for both cruise and tour. Re-running
`scripts/cassini-flyby-times.mts --manifest` reproduced the 11 catalog flyby
timestamps at one-second precision for the mission timeline in #448. The
scene computes SPICE acquisition poses with the current renderer's geometry
service. For #454, any persisted
pose, footprint or illumination result derived from v1 needs the ephemeris
revision in its cache identity and must be recomputed when that revision
changes. Archive product metadata and image bytes are independent of the
ephemeris revision.
