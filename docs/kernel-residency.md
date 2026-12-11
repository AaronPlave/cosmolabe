# Coverage-indexed kernel residency (#440)

Status: **experimental prototype, opt-in per catalog.** Catalogs without a
`kernelStreaming` block are loaded exactly as before (`buildSceneSpice`
furnishes every kernel). One catalog opts in:
`apps/viewer/test-catalogs/cassini-mission.json`, the whole Cassini mission
(1997-10-15 to 2017-09-15) with kernels streamed from NAIF's PDS archive as the
clock moves. See [Full-mission Cassini prototype](#full-mission-cassini-prototype).

The rest of this page records the earlier offline work on the 31-kernel
`cassini-soi.json` catalog (stage 1 and the correctness core of stages 2–3).

## Full-mission Cassini prototype

### Try it

```bash
npm ci
```

```bash
npm run build
```

```bash
git lfs pull --include="apps/viewer/test-catalogs/kernels/de440s.bsp,apps/viewer/test-catalogs/models/*"
```

```bash
npm run dev -w apps/viewer
```

Then open `http://localhost:5173/?catalog=test-catalogs/cassini-mission`.

The dev server proxies `/naif/pub/naif/...` to `https://naif.jpl.nasa.gov`
(the archive sends no CORS headers) and keeps every file it fetches under
`apps/viewer/.naif-cache/`, so each kernel crosses the network once per
machine. The first visit to a period downloads its kernels from NAIF; later
visits are local. The proxy exists only in the dev server: a production build
has no route for these URLs.

Things to try:

- **Viewpoints** (camera menu): launch, the inner cruise, Venus 2, Earth and
  Jupiter flybys, Phoebe, Saturn Orbit Insertion, Titan T-A, Huygens release,
  Enceladus E-2 and E-21, Hyperion, Iapetus, equinox, the first Grand Finale
  ring dive and the final plunge. Each seeks the clock; a badge at the top says
  which kernels are streaming, and the view fills in when they land.
- **Attitude and ISS:** "Phoebe: along the ISS NAC boresight" and "Iapetus:
  along the ISS NAC boresight" put the camera behind Cassini on the NAC's +Z
  axis, which the reconstructed CK orients: the target sits beyond the
  spacecraft only because Cassini was pointed at it. Select **ISS NAC** (or WAC)
  under Cassini and open **Instrument View** for the camera's own field of view.
- **Playback:** play at any rate, forward or reverse. When the clock reaches an
  epoch whose kernels have not arrived, playback pauses itself and resumes when
  they are furnished.

### How it works

| Piece | Where |
| --- | --- |
| Inventory and coverage | `scripts/build-cassini-mission-manifest.mjs` writes `cassini-mission.kernels.json` (1,225 kernels, 352 KB). The order is NAIF's: the union of the archive's latest per-year meta-kernels (`extras/mk/cas_YYYY_vNN.tm`, 1997–2017) in year order. Coverage is read from each file's DAF summary records with HTTP Range requests, a few KiB per file, so building the manifest takes about 25 s and downloads nothing big. CK bounds are converted from SCLK with the archive's own `cas00172.tsc` through CSPICE. |
| Planner and pool | `apps/viewer/src/lib/kernel-residency.ts`, unchanged in principle. One addition: `spkSpan` widens the required window for SPKs only, by the trail the scene draws at that epoch, so trails have their trajectory without pulling years of attitude. |
| Clock driver | `apps/viewer/src/lib/kernel-streaming.ts`: re-plans on time changes (throttled), commits when fetched bytes arrive, pauses playback while the epoch on screen is `pending`, and shows the streaming badge. |
| Viewer hook | `loader.ts`: a catalog with `kernelStreaming` builds an empty SPICE instance, streams the first view's kernels before the scene is built (the catalog loader probes SPICE at `defaultTime`), then attaches the driver to the clock. |
| Dev proxy | `naifProxyPlugin` in `apps/viewer/vite.config.ts`. |

CSPICE stays authoritative: every state, frame and pointing comes from the
archive's own kernels furnished in the scene's CSPICE instance in canonical
order. Trails are rebuilt on the main thread from that pool after each commit
(`rebuildTrajectoryCaches(false)`). The trajectory-cache and geometry workers
are not started for a streamed scene.

### What is left out, deliberately

- **Generic ephemerides:** `180927AP_RE_90165_18018.bsp` (177 MB planets) and
  `sat427.bsp` (242 MB Saturn satellites, 1900–2100) would be always resident.
  The repo's `de440s.bsp` stands in for the planets at the same (lowest)
  precedence. Satellites come from the per-window SCPSE reconstructions and
  `sat359_97288_04003.bsp`. Planet positions are therefore DE440's, not the
  archive's; the difference is far below anything the scene can show.
- **Attitude:** only spacecraft-bus CKs are indexed: `ra`, `rb`, `rc`,
  `ra_hf`, `pd`, `pa_gapfill` (1,041 files, 9.2 GB). The predicted
  `py_as_flown` CKs (4.4 GB) and instrument articulation CKs (CAPS, LEMMS, CDA,
  SKR) are not. Where the reconstruction has a gap the archive would fall back
  to the predict; here the attitude is simply unavailable.
- **Trails:** Cassini has two arcs. During cruise (to 2004-06-01) the trail is
  1 year around the Sun; in the tour it is 10 days around Saturn. A full-mission
  trail is not offered: it would need every SPK.
- **Not checked:** memory on phones (#88), catalog switches mid-download, a
  production host for the archive files (#137), event searches (no worker), and
  the duplicate-entry ordering between years' meta-kernels beyond "first
  appearance wins".

### Measured in the prototype

Headless Chromium (SwiftShader software GL, so the baseline frame is already
~85–100 ms), Vite dev server, NAIF files fetched through the dev proxy.

**First view (SOI, 2004-07-01):** 133 MB fetched into a 34 MB baseline plus
the window's SPKs and CKs. The scene is up in ~29 s from NAIF cold and ~11 s
from the proxy's disk cache. One initial commit of 156–193 ms.

**Viewpoint tour:** all 20 viewpoints, cold, in order: each became ready in
2.7–16.6 s, with 26–30 kernels resident. The tour fetched 954 MB in total.
Cruise epochs are the expensive ones: the Jupiter view alone needs 264 MB,
because cruise CKs are 46–127 MB each.

**Playback** (after the fixes below):

| Scenario | p99 frame | Max frame | Fetched | Playback paused |
| --- | ---: | ---: | ---: | ---: |
| Tour, 1 day/s, 60 days | 250 ms | 400 ms | 135 MB, 19 files | 0 frames |
| Tour, 10 days/s, 592 days | 600 ms | 783 ms | 1,394 MB | 5 frames |
| Tour, reverse, 1 day/s | 233 ms | 500 ms | 127 MB | 0 frames |
| Cruise, 10 days/s, 451 days | 200 ms | 783 ms | 361 MB | 0 frames |

Slowest furnish commit: 590 ms (a large cruise CK). Slowest trail rebuild:
180 ms. These are the stutters the prototype accepts.

**Fixes the measurements forced:**
- `FramesLayer` hashed every furnished kernel's bytes in JavaScript (SHA-256)
  on furnish, and `kernels()` hashed the whole set on each `spkcov` call. That
  made commits take 2.6 s and later 15 s. Both hashes are now lazy and are
  computed only when something reads them.
- Commits wait until every required kernel has arrived. Partial commits had
  displaced kernels that then had to be fetched again.
- Trail caches are clamped to the trail span plus a 5-day margin, and to the
  pool's actual coverage windows. CK-only commits don't rebuild trails at all.
  Before this, each rebuild sampled the whole 20-year arc: about 1 s.

## What exists

| Piece | Where | What it does |
| --- | --- | --- |
| Offline manifest | `scripts/build-kernel-manifest.mjs` | Furnishes each catalog kernel once in Node, with the viewer's CSPICE build, and writes a versioned manifest (`cosmolabe.kernel-manifest/1`). For each kernel it records canonical order, served path, decoded size, transfer size, SHA-256 and kind (taken from the file's ID word). SPKs get merged ET coverage per (body, center, frame). CKs get INTERVAL-level ET coverage per structure, converted through the clock `ckmeta_c` resolves, plus the hashes of the LSK and SCLK the conversion used. Every kernel is classed `baseline`, `temporal` or `unindexed`. |
| Planner and pool | `apps/viewer/src/lib/kernel-residency.ts` | `planResidency` picks the required and prefetch sets for an epoch and playback rate. `reconcileOps` produces order-preserving unloads and furnishes. `KernelResidency` fetches asynchronously, furnishes only at `commit()`, and reports `ready`, `pending` or `failed` per epoch. |
| Unit tests | `apps/viewer/src/lib/kernel-residency.test.ts` | Policy, manifest validation, and reorder logic. Includes a randomized seek and out-of-order-arrival property test against a fake "later wins" pool. |
| Real-CSPICE check | `scripts/kernel-residency-cassini.test.mjs` | Compares the bounded pool bit for bit with the eager instance on the Cassini tour. Skipped when the kernels are absent (CI). |
| Measurement | `scripts/measure-kernel-residency.mjs` → [`docs/benchmarks/kernel-residency-cassini.json`](benchmarks/kernel-residency-cassini.json) | Runs the playback, seek and seam scenarios below. |

Reproduce (needs `npm run build` and `scripts/fetch-cassini-kernels.sh`):

```bash
node scripts/build-kernel-manifest.mjs apps/viewer/test-catalogs/cassini-soi.json --measure
```

```bash
node scripts/measure-kernel-residency.mjs apps/viewer/test-catalogs/cassini-soi.json
```

```bash
npx vitest run scripts/kernel-residency-cassini.test.mjs apps/viewer/src/lib/kernel-residency.test.ts
```

## Why the order rule is correct

Furnish order is precedence: SPICE searches the last-loaded file first. A kernel
whose coverage misses an epoch (padded by a day for light time, GF bracketing
and coverage precision) cannot contribute a segment at that epoch. So the
bounded pool answers exactly as the eager instance does if two things hold:

1. It holds every kernel covering the padded epoch.
2. Those kernels keep the eager instance's relative order.

`unload_c` keeps the relative order of what remains, but `furnsh_c` always
appends at top priority. So inserting a kernel that sorts before a loaded one
means unloading the loaded suffix and furnishing it again. The invariant kept
is: *the loaded list is a subsequence of canonical order*. Selection is by
coverage overlap only, never by target name, so intermediate centers and CK
frame chains cannot be dropped.

`ready` means the whole required set is loaded. Before that, a query might
succeed against a lower-priority source. Cassini's mission SPKs also carry
the Sun, Earth, the Moon and the Earth–Moon, Jupiter and Saturn barycenters, so
de440s would quietly answer for those while the reconstruction downloads. A pending epoch is
therefore never presented as valid, and pending, failed and true source gaps
(`coveringAt` returns nothing) stay separate states.

## Correctness evidence

`kernel-residency-cassini.test.mjs` runs on all 31 kernels of
`cassini-soi.json` plus two synthetic SPKs:

- **Scenario:** 120 seeks, half on coverage endpoints, CK interval gaps and
  seams, half random across 2001-03 to 2005-07. Rates are mixed (paused, ±1 h/s,
  ±1 d/s). Fetches complete in random order with up to 4 in flight. A 48 MiB
  temporal budget forces eviction, and half of all reorders re-furnish from
  bytes read back out of the pool (the other half fetch again).
- **Queries:** six per probe, at the epoch and ±10 min:
  - Cassini→Saturn, geometric;
  - Titan from Cassini, LT+S;
  - Saturn from Earth, LT+S;
  - Phoebe from Cassini in IAU_SATURN, CN+S;
  - the CASSINI_SC_COORD CK frame;
  - the ISS NAC frame against IAU_TITAN.
- **Result:** all 2,160 answers equal the eager instance's exactly, errors
  included ("no data" must match "no data"). More than half are real values, and
  more than 50 are attitude.
- **Synthetic conflicts:** Cassini's own overlapping reconstructions turned out
  to carry identical data where they overlap (0.0 km difference for Cassini,
Titan and Phoebe relative to Saturn, sampled across every seam),
  so on the real files alone a wrong order would go unseen. The test therefore
  splices in two SPKs written by CSPICE from the real trajectory, displaced
  5000 km. One sits just before the reconstruction it overlaps (that
  reconstruction must win), the other after everything (it must win). With
  suffix re-furnishing disabled, the test fails with exactly a 5000 km error.
- **Pending, not a silent answer:** mid-cruise, with the cruise SPK still
  "downloading", the epoch is `pending` and names the missing file. de440s
  alone is never accepted.

Not covered yet: browser memory, binary PCK/DSK residency (both stay
`baseline`), user-dropped kernels (they would be `unindexed` and therefore
eager), and catalog switches mid-fetch in the viewer. Those need the viewer
integration.

## Measurements (Node, CSPICE N0067)

Catalog `cassini-soi.json` has 31 kernels:

- **Baseline (33.3 MB decoded):** LSK, PCK, de440s, FK, SCLK and six IKs.
- **Temporal (154.3 MB):** 14 mission SPKs and 6 CKs.

Each temporal file's span is under half of de440s's, so the rule classes it
temporal. The manifest is 49 KiB.

Eager: 99.2 MB transferred, 187.6 MB staged per SPICE instance, 157 ms to
furnish everything in Node.

Default policy: 1 day of required padding; prefetch of 30 wall-seconds of
playback (at least 2 days); symmetric retention of 2× the look-ahead; a 96 MiB
temporal budget.

| Scenario | Transfer | First ready after | Peak staged | Refetches | Slowest commit | Frames that waited |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Cold open at `defaultTime`, paused | 56.8 MB | 56.8 MB | 86.4 MB | 0 | 34 ms | 1 / 1 |
| Whole tour forward at 1 d/s (48k frames) | 99.2 MB | 47.7 MB | 99.2 MB | 0 | 45 ms | 1 |
| Whole tour forward at 10 d/s | 100.5 MB | 47.7 MB | 133.8 MB | 1 | 53 ms | 1 |
| Whole tour reverse at 1 d/s | 99.2 MB | 39.7 MB | 99.2 MB | 0 | 56 ms | 1 |
| 100 random distant seeks | 441 MB | 47.7 MB | 86.4 MB | 37 | 37 ms | 44 / 100 |
| 40 crossings of one SPK seam (±3 d) | 49.7 MB | 47.7 MB | 76.3 MB | 0 | 33 ms | 2 / 40 |

How to read the table:

- **Cold open:** 43% fewer bytes before the scene can answer, and 54% less
  staged per instance.
- **Continuous playback in either direction:** each file is fetched once. The
  clock never waits after the first frame, and the staged set stays at or
  below half the eager set. Reversals and seam crossings re-furnish displaced
  kernels from bytes read back out of the pool (`bytesOf` → cspice-wasm's
  `readKernelBytes`), never from the network. Before that, and before retention
  was made symmetric, 40 seam crossings cost 361 MB of re-transfer.
- **Distant seeks:** these refetch by design once the working set is bounded.
  With immutable URLs (#137) the repeats are HTTP-cache hits, not network. Each
  repeat still pays a gunzip and a copy.
- **Slowest commit:** 33–56 ms, nearly all of it the 38 MB cruise SPK being
  copied into the staging FS. In a browser that is a visible hitch when it
  lands mid-playback. Splitting the cruise file, or committing it off the
  render path, would remove it.
- **Memory release:** unloading and unlinking releases the staged bytes. Three
  full load/unload cycles over all 20 temporal kernels returned to the same JS
  memory level. (Node `--expose-gc` probe; the WASM heap is a separate,
  fixed reservation and is not what holds kernel bytes.)

## Go / no-go for viewer integration (before the prototype)

**No-go for wiring only the main thread, which is all this PR could have
done.** In the viewer the main instance is not the only copy of the kernels.
The trajectory cache worker (`SpiceCacheWorker`, started by
`startSceneWorkers`) is furnished with the unscoped worker set: every `.bsp`,
`.tls` and `.tpc`, which for Cassini is 144.7 MB decoded and 76.6 MB on the
wire. It fetches those URLs itself, because it builds trail caches over each
body's whole coverage.

With main-thread residency alone, the cold-load download would barely change:
the worker would still pull every SPK. Total memory would drop by roughly the
main thread's saving (about 100 of 188 MB at playback peak) while the worker's
copy stayed whole.

**Go, after stage 4.** The main-thread pool earns its keep once the trajectory
cache stops needing the full SPK set. Two ways to get there:

- precomputed or separately cached full-tour trail samples, with quantified
  error, for the overview; or
- a cache worker scoped to the trail window it is drawing.

Geometry searches already pass a window and narrow their own set
(`geometry-kernels.ts`). They would read the source inventory, meaning the
manifest, rather than the resident set, and would stay pinned for the whole
query.

Suggested order for the integration PR:

1. Serve the manifest next to the catalog, with immutable URLs (#137). A catalog
   without one, or one that fails `parseKernelManifest`, stays eager.
2. Scope or precompute the trajectory cache (stage 4, with #86 for worker
   duplication).
3. Drive `KernelResidency` from the clock. Commit at the start of a frame. Hold
   the clock or show "loading" while the current epoch is `pending`, and report
   `failed` separately, through structured availability (#43).
4. Repeat these measurements in a real browser and on a phone (#88): cold and
   warm load, peak JS and WASM memory in the main thread and the workers,
   commit hitches, and seek latency.

Full-tour Clipper (#410) was not measured: its kernels are not fetched here and
its full-tour sources are not pinned yet. Its reference trajectory is one ~44 MB
SPK spanning 2024–2034. Under the span rule that file is `temporal` next to
de440s, but it covers every epoch of the tour, so it is always required: it
saves nothing. Clipper's payoff would come from time-windowed reconstructed SPKs
and attitude CKs, once #410 pins them.
