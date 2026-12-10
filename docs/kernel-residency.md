# Coverage-indexed kernel residency: Cassini measurements (#440)

Status: **experiment, not wired into the viewer.** The viewer still furnishes
every catalog kernel eagerly (`buildSceneSpice` in `apps/viewer/src/lib/loader.ts`).
This page covers stage 1 of #440 (offline index and measurement) and the
correctness core of stages 2–3 (a bounded mutable pool that keeps precedence),
measured on the real Cassini catalog. It ends with a go/no-go for wiring the
viewer.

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

## Go / no-go for viewer integration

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
