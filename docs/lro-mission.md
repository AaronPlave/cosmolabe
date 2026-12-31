# LRO Full Mission

The standard LRO mission catalog streams NASA's reconstructed Lunar Reconnaissance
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
| `lrolc` | Native LROC camera orientation relative to the bus. The camera's inertial pointing also depends on the `lrosc` derivative. |
| `lrodv` | Diviner pointing with identical adjacent type-2 records merged losslessly |
| `lrosa`, `lrohg` | Reconstructed array and antenna articulation, lossy derivatives with 60″ angular tolerances |
| Supporting kernels | Archive LSK, FK, IK, PCK, DE421 and the superseding 2026 SCLK |

The angular tolerances compare interpolation with the corresponding native
CK. They do not describe the accuracy of the orbit, sensor calibration or
surface location. Each lossy entry records its archive URI, source SHA-256,
tolerance and segment index. The reducer validates its output against CSPICE,
including between original knots. Publication may repackage whole CK segments
into smaller gzip objects. Segments retain their source order and coverage.

## Live instrument view

**Instrument View** draws the Moon from the selected instrument, independently
of the main camera: its own terrain and imagery detail, terminator and terrain
shadows. Orbiting, zooming or turning the main camera away does not change it,
and opening it does not change the main view.

- **NAC is a line sensor.** It images one line 0.0006° wide, far thinner than a
  pixel at true aspect. The view shows the 3° square around it and outlines the
  line. The FOV readout gives the sensor's own coverage.
- **A black image can be correct.** LRO spends about half of each orbit over the
  night side. The panel then reads **Night side** with the Sun's depression at
  the image center, for example 40° at 2012-09-16 00:00 UTC.
- **After a jump**, the view shows **No pointing** until that time's camera
  kernels load, then **Loading surface detail…** while coarser terrain or imagery
  is replaced. While terrain shadows are being computed it reads **Building
  terrain shadows…**.
- **Terrain shadows need fine terrain.** The scene's elevation model has samples
  6.8 km apart, except near the south pole (13–50 m) and in two small test areas.
  Elsewhere, only relief larger than about 14 km casts a shadow. The narrow NAC
  image then reads **Terrain too coarse for shadows here**, and the shadows you
  see are the ones photographed in the mosaic.

## Inspect and replay an LROC acquisition

Open **Observations → Discover**, enter `nac.m110636472lc`, and select the
result. **Product details** shows the start and end of the exposure.
**Replay** needs only the mid-exposure pose from the scene's published
kernels, and is available as soon as that pose resolves. It seeks to the
acquisition and opens the live instrument view. NAC
strip projection is tracked in
[#469](https://github.com/AaronPlave/cosmolabe/issues/469).

The search opens with **Replay coverage** selected. It lists only products for
which the scene has LRO's position and the camera's attitude. Choose **Entire archive**
to see the rest. A product entered by ID is always found.

WAC products work the same way: choose **WAC** under **Instrument**, or enter an
ID such as `wac.m1188536835cc`. A WAC product is a sequence of framelets that
can run for 15 minutes and span 45° of latitude. Replay uses the pose at the
middle of the sequence, or the nearest of the five sampled epochs with
coverage, and the details name the epoch when it is not the middle. The live
view shows the visible camera's full field of view (`LRO_LROCWAC_VIS`) at that
instant. It does not recreate the strip. Ultraviolet products use the same
view, because the scene does not model the ultraviolet camera, which is mounted
about 0.1° away.

The remaining checks then run beside replay and fill in the acquisition
details when they finish. Inspection reports what it established separately:

- the replay pose at mid-exposure and the CK it came from;
- poses at five sampled epochs across the exposure. A short gap can fall
  between samples, so sampling does not show continuity;
- indexed coverage of LRO's position and of the camera's own frame chain over
  the whole exposure, from each structure's recorded interpolation intervals,
  with any gaps and their offsets;
- when a native archive route is configured, the original bus CK segments
  used and the largest difference from published pointing at the sampled
  epochs. This is a sampled difference, not a bound across the exposure.

When the archive records no exposure end time, inspection checks the start
time only and says so. A native comparison that is unavailable or fails is
reported in the details and does not disable replay.

Native inspection reads the record and overlapping segments over HTTP Range
and verifies the segment bytes against the manifest's index. The whole working
set is checked against the historical geometry memory limit before any segment
is downloaded. Results are held in memory, in a per-scene cache bounded by
count and size, and dropped with the catalog. A download is cancelled once no
inspection is waiting for it. It solves in a separate acquisition worker scope
and leaves the playback time and pool intact.

Vite supplies the local NAIF route. The default hosted catalog has no native
archive mirror, so it cannot recover the native precision of the bus attitude
for an exposure. Its details state that pointing is the published display
attitude. The 10″ display tolerance corresponds to about 2.4 m at the surface
from 50 km altitude for nadir pointing, around 5 NAC pixels at 0.5 m. This is
negligible for navigation but matters for accurate strip projection (#469). A
hosted deployment can set `nativeArchiveMirror` on the streamed dataset to an
HTTPS mirror for the catalog's archive prefix. The route needs CORS and Range
access with `Content-Range` exposed.

## Build and rollback

From the repository root with Node and a Python environment containing
SpiceyPy and NumPy, run the following. The reducer resumes completed files
from its ledger and removes raw CKs after reduction. A ledger entry is reused
only while its source URL, size and any recorded hash, its publication mode,
tolerance and reducer version, and its output file still match; anything stale
is rebuilt and reported. Publication refuses ledger entries that no longer
match the inventory. Keep the source and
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
pinning. **LRO at the Moon** (`lro-moon.json`) remains available via its
direct catalog URL as an eager regression and rollback fixture.

[Performance and validation](validation/lro-mission.md) records the measured
reduction and browser results, along with the orbit activity provenance.
