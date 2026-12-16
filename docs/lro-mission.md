# LRO Full Mission

The experimental catalog streams NASA's reconstructed Lunar Reconnaissance
Orbiter trajectory and attitude from the pinned 2009–2026
[NAIF PDS archive](https://naif.jpl.nasa.gov/pub/naif/pds/data/lro-l-spice-6-v1.0/lrosp_1000/).
It uses the Moon terrain and imagery of **LRO at the Moon**, aligned to
`MOON_ME_DE421`. Use the mission activities or viewpoints to seek, and
**LRO close-up** to see the independently articulated solar array and high-gain
antenna. Diviner's live frustum follows its gimbals. Where attitude is missing,
the bus appears as a position marker and the articulated parts are hidden.
The scene displays positions as soon as their kernels are ready.

## Kernel policy

| Kernel family | Published data |
| --- | --- |
| `lrorg` | Native reconstructed LRO ephemeris |
| `lrosc` | Reconstructed bus attitude, lossy derivative with a 10″ angular tolerance |
| `lrolc` | Native camera pointing data for LROC |
| `lrodv` | Diviner pointing with identical adjacent type-2 records merged losslessly |
| `lrosa`, `lrohg` | Reconstructed array and antenna articulation, lossy derivatives with 60″ angular tolerances |
| Supporting kernels | Archive LSK, FK, IK, PCK, DE421 and the superseding 2026 SCLK |

The angular tolerances compare interpolation with the corresponding native
CK. They do not describe the accuracy of the orbit, sensor calibration or
surface location. Each lossy entry records its archive URI, source SHA-256,
tolerance and segment index. The reducer validates its output against CSPICE,
including between original knots. Publication may repackage whole CK segments
into smaller gzip objects. Segments retain their source order and coverage.

## Inspect and replay a NAC acquisition

Open **Observations → Discover**, enter `nac.m110636472lc`, and select the
result. **Product details** shows the start and end of the exposure. Inspection
samples the pose across the exposure and, when a native archive route is
configured, reports the original bus CK used and the difference from
published pointing. **Replay** seeks to the acquisition and opens the live
instrument view using the scene's published kernels. NAC strip projection is
tracked in [#469](https://github.com/AaronPlave/cosmolabe/issues/469).

Native inspection reads the record and overlapping segments over HTTP Range
and verifies the segment bytes against the manifest's index. It solves in a
separate acquisition worker scope and leaves the playback time and pool
intact. Vite supplies the local NAIF route. A hosted deployment can set
`nativeArchiveMirror` on the streamed dataset to an HTTPS mirror for the
catalog's archive prefix. The route needs CORS and Range access with
`Content-Range` exposed. Without it, inspection reports that native attitude
is unavailable and still offers replay when the published attitude covers the
exposure.

## Build and rollback

From the repository root with Node and a Python environment containing
SpiceyPy and NumPy, run the following. The reducer resumes completed files
from its ledger and removes raw CKs after reduction. Keep the source and
publication directories outside version control.

```sh
sources=apps/viewer/.naif-sources/lro-mission
product=apps/viewer/.naif-publication/lro-mission
npm run build
node scripts/build-archive-inventory.mjs --config scripts/lro-mission-sources.json \
  --out "$sources/inventory.json"
python scripts/build-archive-kernels.py --inventory "$sources/inventory.json" \
  --out-dir "$sources" --workers 10
node scripts/build-streamed-archive.mjs --inventory "$sources/inventory.json" \
  --sources "$sources" --catalog lro-mission.json --publication-dir "$product"
node scripts/report-streamed-archive.mjs "$sources/inventory.json" \
  "$sources/ledger.jsonl" "$product"
```

Run Vite from `apps/viewer` on port 5240 and open
`http://localhost:5240/?catalog=test-catalogs/lro-mission`. With the complete
product, run `node scripts/test-lro-mission.mjs` from the repository root.
See [data hosting](data-hosting.md#streamed-spice-datasets) for publishing and
pinning. **LRO at the Moon** (`lro-moon.json`) remains available as the
rollback catalog.

[Performance and validation](validation/lro-mission.md) records the measured
reduction and browser results, along with the orbit activity provenance.
