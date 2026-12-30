# Coverage-indexed kernel residency (#440)

Status: **supported, configured per catalog**, used by Cassini Full Mission,
[LRO Full Mission](lro-mission.md) and [Europa Clipper](europa-clipper.md#loading-by-time). Catalogs without a
`kernelStreaming` block are loaded exactly as before (`buildSceneSpice`
furnishes every kernel). Cassini Full Mission covers 1997-10-15 to 2017-09-15
and streams an immutable, prepared dataset derived from NAIF's PDS archive.
See [Full-mission Cassini prototype](#full-mission-cassini-prototype).

The rest of this page records the earlier offline work on the 31-kernel
`cassini-soi.json` catalog (stage 1 and the correctness core of stages 2–3).

## Full-mission Cassini prototype

### Try it

Open [Cassini Full Mission](https://aaronplave.com/cosmolabe/?catalog=test-catalogs/cassini-mission)
in the hosted or local viewer under **Missions** in the catalog picker.
Transient kernel download failures get up to three attempts. If a download still
fails, use **Retry** in the status banner to resume loading the requested epoch.

For local development:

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

By default (`DEV_DATA_MODE=auto`) the dev server serves the catalog with
`kernelStreaming.manifest` pointing at the immutable `coverage.json` of the
Cassini build pinned in `scripts/data-hosting/datasets.json`, the same dataset
the hosted viewer plays. The manifest and every kernel object it lists are
fetched from the R2 data host through the dev server's same-origin
`test-catalogs/__hosted/` proxy, so a fresh checkout needs no NAIF downloads or
local preparation. Set `DATA_BASE_URL` to use another data host; see
[data hosting](data-hosting.md#local-development).

To work on unpublished kernel output, start the dev server with
`DEV_DATA_MODE=local`. The catalog then plays its local *prepared* manifest
(`cassini-mission.prepared.kernels.json`, see
[kernel-prepared-assets.md](kernel-prepared-assets.md)): every file gzipped on
its own and the big cruise CKs split into whole-segment chunks. The dev server
serves those from `apps/viewer/.naif-prepared/` at `/naif-prepared/`, and
builds any that are missing on first request from the archive original (the
chunk boundaries are recorded in the manifest, and the result is checked
against its length and sha256). Files the manifest has not prepared are
fetched as they are through `/naif/`.

In local mode the dev server proxies `/naif/pub/naif/...` to
`https://naif.jpl.nasa.gov` (the archive sends no CORS headers) and keeps every
file it fetches under `apps/viewer/.naif-cache/`, so each kernel crosses the
network once per machine. The first visit to a period downloads its kernels
from NAIF; later visits are local. The `/naif/` and `/naif-prepared/` routes
exist only in the dev server: a production build has no route for these URLs.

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
  epoch whose kernels have not arrived, the scene stays at the last epoch it
  can show completely (playback stalls in place) and moves on when they are
  furnished. The badge names both times: the one on screen and the one
  loading. A pause while it waits stays a pause.
- **Overview:** the faint blue line is the whole 1997–2017 path, precomputed
  (see below). It belongs to Cassini (not a body of its own), steps aside where
  the live trail draws, and fades out as the camera closes on Saturn. Cassini
  itself, its white trail and every pointing are live CSPICE.
- **Mission navigation:** the timeline's **Activities** lane lists Cassini's
  phases and 15 encounters (previous/next, a picker, Fit). Selecting one shows
  its time and provenance; **View** applies the catalog viewpoint it names.
- **Trajectory panel:** select Cassini and open Body Info. **Trajectory** sets
  past and future durations over the catalog's (Reset returns to them) and
  toggles the line and the mission overview.
- **Timeline buffer:** a thin strip under the track shows which spans can be
  shown now (solid), are loading (striped) or failed (red); amber ticks are
  spans the archive has no reconstructed attitude for; a dashed playhead marks
  a requested time the clock is holding for.
- **Event Finder and profiles** search the whole manifest, not what playback
  holds: a Titan closest-approach search over 2005 works with the clock at
  Jupiter.

### How it works

| Piece | Where |
| --- | --- |
| Inventory and coverage | `scripts/build-cassini-mission-manifest.mjs` writes `cassini-mission.kernels.json` (1,225 kernels, 352 KB). The order is NAIF's: the union of the archive's latest per-year meta-kernels (`extras/mk/cas_YYYY_vNN.tm`, 1997–2017), merged so that every year's relative order holds wherever it can change an answer (see [Precedence check](#precedence-against-naifs-per-year-meta-kernels)). Coverage is read from each file's DAF summary records with HTTP Range requests, a few KiB per file, so building the manifest takes about 25 s and downloads nothing big. CK bounds are converted from SCLK with the archive's own `cas00172.tsc` through CSPICE. |
| Planner and pool | `apps/viewer/src/lib/kernel-residency.ts`, unchanged in principle. One addition: `spkSpan` widens the required window for SPKs only, by the trail the scene draws at that epoch, so trails have their trajectory without pulling years of attitude. |
| Clock driver | `apps/viewer/src/lib/kernel-streaming.ts`: gates the clock (`TimeController.setGate`) so the displayed epoch never moves to one whose required kernels are not all loaded; re-plans on every requested time (throttled, but never skipping a request that needs a kernel nobody asked for); commits only revisions that make the requested epoch ready; rebakes trails when the displayed epoch leaves the window they were baked for; shows the badge. |
| Clock gate | `TimeController` (`packages/three`): `requestedEt` vs `et`. A refused request is remembered (the latest replaces any earlier one) and told to `onRequest` listeners, but `et` does not move and `onTimeChange` does not fire, so nothing is drawn from an incomplete pool. |
| Viewer hook | `loader.ts`: a catalog with `kernelStreaming` builds an empty SPICE instance, streams the first view's kernels before the scene is built (the catalog loader probes SPICE at `defaultTime`), then attaches the driver to the clock. A named viewpoint whose epoch is not ready requests that epoch and applies when the clock arrives there; any other navigation in the meantime supersedes it. |
| Overview line | `scripts/build-cassini-overview.ts` samples CASSINI from CSPICE with the manifest's SPKs (same planner, a window at a time), adaptively, so Hermite interpolation is within 200 km (cruise, Sun-relative) or 20 km (tour, Saturn-relative) of CSPICE, and writes `test-catalogs/data/cassini-overview/*.xyzv` (2,455 + 14,494 samples, 1.4 MB). Cassini's `trajectoryOverview` draws them (`TrajectoryOverviewPath`): never pickable and never a body; hidden over the span the live trail and lead draw; faded within `fadeNear` km of the camera; and, per segment, faded out as the camera closes within `showBeyond` km of the segment's center (4 million km for the tour). Display only. |
| Analysis | `streamed-analysis.ts` and `streamed-profiles.ts`: Event Finder and profiles plan their own working sets from the manifest and run in a separate worker, chunked by a byte budget, so results never depend on what playback holds. Each working set holds the position kernels that reach its padded window plus the attitude kernels the search's frame closure needs there (#361, `search-frame-closure.ts`); the budget counts both, and is a limit: a working set that does not fit even split into hour-long chunks is refused (`AnalysisBudgetError`) before anything is fetched: a whole search up front, and for lookups and profiles the stretch that cannot fit, while the rest is read. So is one with a temporal kernel whose decoded size the manifest doesn't give as a whole number of bytes: an unknown size is never counted as zero. Each profile vector's chunks are planned for the attitude kernels its own closure needs, with a site frame's added. A chunked search pads each chunk, clips at the seams and merges; lookups after it reuse the chunk's scope. |
| Mission activities | The catalog's `activities` (phases, flybys): the existing activity lane and inspector. Flyby times come from the reconstructed SPKs (`scripts/cassini-flyby-times.mts`); phase bounds are rounded from public mission summaries, and say so in their provenance. |
| Dev proxy | `naifProxyPlugin` in `apps/viewer/vite.config.ts`. |

CSPICE stays authoritative: every state, frame and pointing comes from the
archive's own kernels furnished in the scene's CSPICE instance in canonical
order. Trails are rebuilt on the main thread from that pool after each commit
that changes SPKs, and when the clock leaves the window they were baked for
(per line: `refreshTrajectoryCaches`, which skips lines whose baked window
still holds the trail and lines that draw nothing near the clock). The
trajectory-cache worker is not started for a streamed scene; the analysis
worker is.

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
  to the predict; here the attitude is unavailable, and says so: a CK gap is a
  `StateUnavailableError` (reason `gap`) from `SpiceRotation`, so the model is
  replaced by its marker at the known position instead of being held at its
  last attitude, and sensors report their SPICE attitude as unavailable. None
  of the epochs checked below falls in such a gap.
- **Faults read the archive (#43):** the stream attaches the manifest to its
  SPICE instance as core's `KernelArchiveProvider` (`kernel-archive.ts`), by
  each file's `structures` and `bodies`, with the residency controller's
  state. An epoch the manifest covers but whose files are not resident is
  `pending` (or `load-failed` after a failed fetch or furnish), never a gap.
  An object's index proves a source gap only when it is complete: every
  kernel of its kind says which objects it carries (Cassini's `de440s.bsp`
  names no bodies, so no SPK index is complete) and every kernel carrying it
  has coverage. A partial index names candidates and leaves an uncovered epoch
  to SPICE. Indexes are built once per object; a query on the rendering path
  looks only at the windows around the epoch. Asking fetches nothing.
- **Trails:** Cassini has two arcs. During cruise (to 2004-06-01) the trail is
  1 year around the Sun; in the tour it is 10 days around Saturn. The
  full-mission path is the precomputed overview line, not a live trail.
- **Prototype benchmarks:** the measurements below used software GL in a
  container. Phone memory remains unmeasured (#88).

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

### Second round (PR #447 review)

Same setup as above: headless Chromium with SwiftShader software GL, through
the dev proxy's warm cache. The script drives the viewer's own `renderer` and
`kernelStreaming` from Playwright.

| Check | Result |
| --- | --- |
| Far seek (SOI to Jupiter) | Displayed epoch and `universe.time` stay at 2004-07-01 while held. The badge reads "Showing 2004-07-01 02:48:06 UTC · loading SPICE kernels for 2000-12-30 10:05:00 UTC: 3 files, 0 / 134 MB", and the clock moves when they land. |
| Three far seeks in a row | The last one wins and stays put. |
| Viewpoint, then a scrub before its kernels land | The scrub wins; the viewpoint never applies later. |
| Viewpoint alone | Lands on its own epoch once ready. |
| Pause while held | Stays paused when the kernels land. |
| Seek while playing | Held at the seek, then plays on from there (it used to be replaced by the next tick: found here, unit-tested now). |
| ISS NAC at Phoebe and at Iapetus | `pointing: spice`, no render error. |
| Catalog switch mid-download (to `cassini-soi`) | The old streaming is disposed, its fetches aborted, no badge left, no page errors. |

Playback, with trails rebaked as the clock moves:

| Scenario | p99 frame | Max frame | Fetched | Held frames | Trail rebakes |
| --- | ---: | ---: | ---: | ---: | ---: |
| Tour, 1 day/s, 40 days | 350 ms | 467 ms | 99 MB | 0 | 16 |
| Tour, reverse 1 day/s, 30 days | 383 ms | 750 ms | 98 MB | 0 | 12 |
| Cruise, 10 days/s, 301 days | 317 ms | 483 ms | 356 MB | 0 | 97 |

Slowest commit 205 ms; slowest trail rebuild 468 ms, with most rebuilds at
100–190 ms. In cruise at 10 days/s the 1-year trail is rebaked about 3 times a
second. A wider margin for long trails would cut that.

**Memory** (renderer process RSS, polled every 250 ms; SwiftShader's software
GL adds to it, so a GPU-backed browser will be lower):

| Point | RSS now | Peak | JS heap | Temporal kernels resident |
| --- | ---: | ---: | ---: | ---: |
| First view | 691 MB | 909 MB | 278 MB | 101 MB |
| After 30 s of tour at 1 day/s | 876 MB | 1,049 MB | 349 MB | 139 MB |
| After 40 s of cruise at 10 days/s | 1,161 MB | 1,757 MB | 676 MB | 372 MB |

The 384 MiB budget bounds the furnished kernels, not the process. Each kernel
also exists as fetched bytes in JavaScript while staged and in flight, and the
WASM heap grows to its high-water mark and does not shrink. Cruise CKs
(46–127 MB each) make that peak. Splitting them, or streaming CK bytes straight
into WASM, is where a memory fix would start. Not attempted here.

### Third round: one integrated pass

The owner's local testing asked for one cohesive prototype: buffering and
compression, a trajectory UI, streamed analysis, and a first slice of mission
navigation (#448). Same setup as before (headless Chromium, SwiftShader,
the dev server's warm caches), plus Node checks against the real kernels.

**Failure paths.** A furnish that throws marks that kernel failed and stops
the commit there; an unload that throws resets the pool (`kclear`, staged files
discarded) and furnishes the target again from nothing. If the epoch on screen
is no longer served, the scene is hidden behind the status panel (Retry, or
Reload when the pool cannot even be cleared) rather than drawn from a pool that
cannot answer for it. Unit-tested for furnish, unload and clear failures.

**Commit freshness.** A commit only applies a plan that covers the latest
requested time (an older one is re-planned first), eviction-only and
staged-only changes commit too, and a drag across unloaded time plans where it
rests (150 ms) instead of starting downloads for every position it passes.

**Prepared kernels** (details and per-epoch numbers in
[kernel-prepared-assets.md](kernel-prepared-assets.md)). gzip -6, one file at a
time: 2.07× over the 435 files prepared so far (5.5 GB decoded, 2.6 GB on the
wire). The 20 cruise CKs over 24 MB are split into 12.8 MB-or-smaller chunks of
whole segments (`scripts/check-prepared-ck-chunks.ts`): every chunk is
structurally identical to its segments of the original, and CSPICE answers
bit-for-bit alike at 11,712 epochs, including both sides of every seam; the
planner's working sets at 9 epochs across cruise give 135 identical answers. In the browser: first view 133 MB decoded, 75 MB
transferred; the viewer checks every prepared file's decoded length and sha256.

**Positions first.** An epoch is shown once its position kernels are resident;
CKs queue behind SPKs and are furnished as they land. Until then the badge says
"attitude loading" and the spacecraft is its marker. Viewpoints wait for every
kernel (a boresight view needs the CK). At 20 Mbit/s, cache off, the Phoebe
NAC viewpoint: positions on screen after 1.9 s, attitude and the boresight view
after 6.2 s. Over a fast link both arrive together.

**Event Finder, chunked vs eager** (`scripts/check-chunked-events.mts`, Node,
real kernels, a fresh CSPICE instance per chunk):

| Search | Chunks | Eager minima | Chunked minima | Worst time difference |
| --- | ---: | ---: | ---: | ---: |
| Titan, 2005-01 to 2005-07, 1-day chunks | 182 | 14 | 14 | 0 s |
| Same, 60 MB budget | 2 | 14 | 14 | 2.4e-7 s |
| Same, 400 MB budget | 1 | 14 | 14 | 0 s |
| Enceladus, 2005-06 to 2005-09, 1-day chunks | 92 | 66 | 66 | 0 s |

Titan T3 (2005-02-15, 4,154 km from center) sits 0.29 d from a seam; Enceladus
E2 (2005-07-14, 421 km from center, 168 km altitude) 0.17 d. In the browser the
same Titan search took 18 s with the clock held at Jupiter, and returned the
same 14 minima and ranges. Only `gfdist` combines exactly across seams for
absolute extrema (with `adjust` 0); other searches over a window that needs
more than one chunk say they are unavailable rather than return a seam-cut
answer.

**Profiles.** Sampled in the analysis worker on a power-of-two grid reused
across zooms, refined around distance extrema (a short flyby next to a broad
minimum is found, unit-tested), pending vs unavailable kept apart, and hover
readouts marked "≈" where the value is interpolated. A whole-mission
Cassini-Titan range profile took 116 s cold (it reads every SPK of the
mission).

**Mission activities.** Closest approaches from the reconstructed SPKs,
against the published times:

| Encounter | Closest approach (UTC, SPK) | Range from center |
| --- | --- | ---: |
| Venus 1 | 1998-04-26 13:44:41 | 6,336 km |
| Venus 2 | 1999-06-24 20:29:55 | 6,654 km |
| Earth | 1999-08-18 03:28:26 | 7,550 km |
| Jupiter | 2000-12-30 10:04:22 | 9,794,457 km |
| Phoebe | 2004-06-11 19:33:37 | 2,208 km |
| Titan Ta | 2004-10-26 15:30:05 | 3,749 km |
| Enceladus E2 | 2005-07-14 19:55:21 | 421 km |
| Hyperion | 2005-09-26 02:24:49 | 617 km |
| Iapetus | 2007-09-10 14:15:48 | 2,369 km |
| Enceladus E21 | 2015-10-28 15:22:42 | 297 km |
| Titan T126 | 2017-04-22 06:08:07 | 3,555 km |

All are within a minute of the published times, and their altitudes match the
published ones.

**Playback** (after the per-line refresh):

| Scenario | p50 / p95 / p99 frame | Trail rebuilds | Commits | Fetched (decoded / wire) | JS heap peak |
| --- | --- | ---: | ---: | --- | ---: |
| Cruise from 1999-09, 10 days/s, 25 s | 134 / 250 / 467 ms | 16 | 58 | 501 / 212 MB | 684 MB |
| Tour from 2005-03, 1 day/s, 25 s | 117 / 167 / 217 ms | 11 | 12 | 82 / 57 MB | 409 MB |

The cruise rebuild rate fell from about 4 a second to 0.6: Cassini's tour arc
had been rebaked on nearly every frame during cruise although it draws nothing
before 2004. The slowest commit was 538 ms (several CK chunks at once) and
the slowest trail rebuild 102 ms. Software GL holds the frame rate near 8 fps, so
frame times here measure stutters, not smoothness. Not measured: a real GPU,
phones (#88).

### Archive-faithful Cassini SPK candidate

The [archive SPK validation](validation/cassini-archive-spks.md) describes the
pinned annual reference, native extraction and working-set measurements for
the candidate build.

### Prototype v1 precedence check

`scripts/check-cassini-mission-precedence.ts` asks whether the full-mission
manifest answers like the archive's own `cas_YYYY_vNN.tm`.

```bash
node_modules/.bin/jiti scripts/check-cassini-mission-precedence.ts
```

**Static, all 21 years.** The first version of the manifest (the union at
first appearance) broke precedence in 2004 and in every year from 2005 to 2017.
Each year's meta-kernel loads its year-long `pa_gapfill` CK *first*, under that
year's reconstructed `ra` CKs. The union put the gap-filler above the January
`ra` files that the previous year's meta-kernel had already listed. In 2004,
`03274_04001rc.bc` likewise sat under two files its year loads it after. The
manifest is now a merge (`precedenceOrder` in the build script): for any two
SPKs, or two CKs, that a year lists in some order and whose coverage overlaps
within that year, the later-listed one is furnished later. Everything else keeps
first appearance. Every year now passes. The pairs still reversed (2 to 30 a
year) never share coverage inside that year, so they cannot change an answer.

**Live, 10 epochs** (Earth and Jupiter flybys, SOI, Enceladus E-2 and E-21, the
Iapetus NAC view, the final plunge, and the three year boundaries where the old
order conflicted). For each epoch the check loads two CSPICE instances. One gets
the year's own list, with the prototype's exclusions applied, `de440s` in the
excluded planet file's place, and temporal files limited to those whose
descriptors reach the padded epoch. The other gets exactly what the streaming
planner requires there. Cassini relative to the Sun and to Saturn, Saturn
relative to the Sun, `CASSINI_SC_COORD` attitude and the `CASSINI_ISS_NAC` frame
agree bit for bit at all 10. The old order also answered identically at
the three boundary epochs, so the conflict did not show at the times sampled.
It is fixed rather than argued away.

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
is: *among kernels of one kind, the loaded ones are in canonical order*. SPKs,
CKs and the text pool are searched apart, so a new SPK does not displace the CKs
furnished after it. Selection is by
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
- **Distant seeks:** these refetch by design once the working set is bounded. The
  viewer keeps the last 32 MB of unpacked files, so going back is not a refetch.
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

The full Europa Clipper mission (#410) needed one more step. Its reference
trajectory is a single 46 MB SPK from 2024 to 2034, so it is required at every
epoch and streaming it whole saves nothing. `scripts/lib/spk-split.mjs` cuts such a
file by time with CSPICE's `spksub_c`, which copies the original records, and the
pieces take the file's place in the furnish order. See
[Europa Clipper](europa-clipper.md#loading-by-time).

## Fourth review: trajectory extents and streamed analysis

The current epoch's position plan is independent of the trail duration.
Historical and future SPKs compete for the existing optional temporal budget.
Cassini's composite trail samples only the intersection of its arc coverage and
the intervals served by the complete positional kernel set. If a cache covers
only part of a lead, the line ends at a sampled vertex. The line resumes when
further validated samples are available. The budget can still truncate a long
request, and the Trajectory section reports the drawn envelope, which can contain
gaps.

Catalogs declare their attitude frame names, prefixes and body associations
in `kernelStreaming.attitude`. Those transforms wait for the complete padded
epoch working set, including overlapping kernels. Catalog authors must cover
aliases and derived frames that use mission attitude. The Buffer strip reports
position-kernel residency, with a separate attitude-gap strip. Its title shows the actual
interval even where the display uses a minimum-width mark.

Streamed profiles use exact endpoints and a nested time grid. Distance
refinement is a display aid, and previous fine samples contribute extrema to
the coarser display. Known state and illumination gaps break the line
after zooming out. Unused source pairs are evicted under a scene-level cache
budget. Profiles are sampled evidence at specific instants. Profile batches
share one scope per chunk and can reuse its furnished worker. The workers
verify the same prepared lengths and hashes as playback. Scope changes still
recreate a worker and re-furnish its baseline, even if the HTTP cache has the
bytes. Direct script profile sampling returns unavailable on streamed catalogs
until it can use the asynchronous sampler. Distance Event Finder searches use
the full SPK manifest, with the attitude kernels their frame closure needs.
Searches requiring other unsupported frame dependencies (occultations, non-inertial
`gfposc`) report unavailable.

### Frame-closure facts in the manifest (#361)

A search whose SPK chain passes through a CK frame needs that frame's attitude.
To choose it without fetching anything, the manifest can record, per kernel:

- `spk`: each `(body, center, frame)` chain with its merged ET `windows`. This is
  a set, not an order: descriptors of one chain are merged, so it does not say
  which of two overlapping segments in the file SPICE prefers, and the closure
  assumes either may be used.
- `ck`: each structure `id` with its INTERVAL-level ET `windows` and the
  `references` (base frames) of its segments.

Text kernels are baseline and always resident, so their frame and clock
definitions, and the kind each file's id word shows, are read when they are
furnished. Both fields are optional and validated when present. A manifest
without them still loads, and any fact it lacks selects every attitude, binary
PCK and text kernel that can reach the window (`everything` in the closure,
with the reason in `incomplete`). The answer stays right; only the working set
is larger, and the budget may then refuse a long window.

`scripts/build-kernel-manifest.mjs`, `scripts/build-cassini-mission-manifest.mjs`
and the preparer write both fields. The builders identify a legacy `NAIF/DAF`
file through CSPICE; the Cassini builder records chains for the `de440s.bsp`
stand-in too, since an SPK without them makes every search select everything.
The preparer's cache carries a facts version (`PIECE_FACTS_VERSION`): an entry
written under another version is prepared again, and a whole file's facts are
always the input manifest's as it is now. The committed Cassini manifests
(`apps/viewer/test-catalogs/cassini-mission*.kernels.json`) predate these
fields and have to be rebuilt from the NAIF archive; until then a Cassini
distance search over 90 days plans about 190 MB instead of 60 MB.

To exercise the review cases, start the viewer using the commands above, with
`-- --force` on the Vite command when switching revisions. If Node is behind an
HTTP proxy, use `NODE_USE_ENV_PROXY=1` with Node 24. The server reuses its original
and prepared caches. Visiting specific epochs is enough for these checks.

1. Pause at Saturn Orbit Insertion. Select Cassini, open Body Info and turn off
   Mission overview. Set Past to 200 d and Future to 190 d and choose two
   distinct colors. Each row has a color swatch and unit selector. Changing a
   unit converts the display while keeping the requested duration. Seek across
   the cruise/tour boundary, play in both
   directions and deselect/reselect Cassini. The requested values stay with
   Cassini until Reset or scene reload. Compare them with **Drawn extent** as
   SPKs arrive. Gaps or unavailable kernels can shorten or split the path.
   Select Saturn to check its controls. Reset Cassini in the tour and cruise
   arcs to see their respective catalog defaults.
2. Reload after that first visit and hover the timeline's position buffer.
   Jump to a distant encounter and watch the position indicator and the
   requested playhead. Drag quickly across the track, then release while a
   distant request is loading. The scrub preview follows the pointer, the
   requested marker stays at the released target and the solid playhead marks
   the displayed epoch. Expand the timeline to open the mission-phase lanes.
   Use the Phoebe or Iapetus ISS NAC viewpoint to check attitude-dependent
   navigation.
3. Add a Cassini–Titan range profile and zoom through 2005-02-15 06:57:53 UTC.
   Use a 12-second window and check that the line reaches both endpoints.
   Pan away, return and widen the window to exercise sample reuse. Run a
   range-minima search over January through June 2005 at a different playback
   epoch to exercise the separate search pool.
4. Open `?catalog=test-catalogs/inner-planets-keplerian` for an ordinary
   catalog without streaming.

To repeat the trajectory and timeline checks in headless Chromium, provide the
running Vite viewer URL and, optionally, an existing screenshot directory.

```sh
CHROMIUM_EXECUTABLE=/usr/bin/chromium \
  node scripts/test-cassini-trail-controls.mjs http://localhost:5173/ /tmp
```

### Earlier browser and numerical verification

In Cloud Chromium with SwiftShader and the local Vite proxy, the review head
produced a 20-day tour cache and one 195-day future edge at SOI despite the
200 d / 200 d override. Using the Trajectory controls after the fix, both
drawn extents reached 200 days and the longest forward segment spanned one
hour at that epoch. Saturn's configured extent and 501 drawn trail vertices
matched the baseline.

In one patched session with populated server caches and a fresh browser
context, dev navigation to the fully loaded view took 89 s. Through the
extended trail the playback fetcher consumed 108.7 MB of response bodies
and validated 195.6 MB decoded. It fetched 34 files, furnished 51 and unloaded
17. The worst commit and trail rebuild took 1.65 s and 2.01 s respectively.
These are software-rendered, single-run numbers. The fetcher counts response
bodies including HTTP cache hits. The 51 furnishes demonstrate repeated
canonical suffix work even when only 34 files are fetched.

With playback still at SOI, the 12-second Titan profile completed its
14 exact grid/endpoints without pending or missing values in 3.5 s. The
main page reported 446 MB of JS heap at that point. This excludes analysis
worker heaps, WASM and GPU memory. The ordinary analytic inner-planets
catalog also rendered in Chromium with the streaming controller absent.

The Node chunked-search check matched all 14 Titan and 66 Enceladus
minima against eager CSPICE. The largest timing difference was 0.24 µs.
The annual-meta-kernel check passed at SOI and Titan T3 for Cassini's state
relative to the Sun and Saturn, Saturn's state and both bus and NAC attitudes.
The one-hour trail segment measurement is a time-span check. It gives no
general physical or screen-space error bound for the sampled path.

A same-context Chromium reload with the server caches warm still requested 30
playback kernels, including de440s. The page's CDP network session recorded
78.8 MB encoded including headers and zero reported cache hits, both on the
first visit and the reload. This measures browser/server traffic for playback,
and excludes worker traffic and upstream NAIF downloads. The full-mission
position buffer was 6 px tall and its ready interval remained visible on
reload. A Titan search finished in 7.0 s with 14 results while the 12-second
profile was open and the viewer sought to T3. Playback pool revision advanced
from 5 to 8 during that search. Streamed Event Finder results now follow the
scene's pinned manifest identity, so playback pool revisions no longer
invalidate them.

In a separate browser seek to Titan T3, three CK responses were deliberately
held. Positions committed after about 3.0 s and the NAC transform reported
pending while those responses were held. After release the transform resolved.
The viewer's exact geometric Cassini–Titan range at the requested epoch was
4154.04135 km.

The dev kernel routes now serve ETags. A conditional HTTP check returned
304 without a body for de440s and a prepared kernel. After this change, a
persistent Chromium profile received 78.8 MB of playback kernel traffic on
the first visit and 208 encoded bytes on reload. CDP marked 29 of 30 requests
as cached or revalidated. An ephemeral Playwright context still transferred
78.8 MB on reload. The timings for controller availability in the persistent
profile were 36.5 s and 31.3 s respectively, including local viewer startup and
software rendering contention. HTTP cache behavior depends on the browser
profile. These measurements do not account for worker traffic.

### Portability and repeatable browser checks

The streamed catalog block configures the coverage manifest relative to its
catalog, trajectory residency windows and attitude consumers. The coverage
manifest resolves kernel objects relative to itself. A body can keep a
mission-long SPK resident while high-volume attitude files stream.

```json
{
  "manifest": "coverage.json",
  "attitude": {
    "frames": ["MISSION_CAMERA"],
    "framePrefixes": ["MISSION_BUS_"],
    "bodies": ["Spacecraft"]
  },
  "trajectoryWindows": [{ "before": "4h", "after": "1h" }]
}
```

Use `frames` for exact names, `framePrefixes` for explicitly selected
families, and `bodies` for body-fixed viewpoint placement. List all aliases
used in catalog viewpoints and identify any parent-frame dependencies before
publishing. The guard covers transforms, state queries with an explicit frame
and frame-bearing surface queries on the playback adapter. A scope for a
specific acquisition epoch can include attitude independently of the playhead.
The viewer has an internal `acquireStreamedStateTransform` helper for an exact
CSPICE 6×6 transform from that scope. It uses the Event Finder worker's
cancellation lifecycle. The observation archive UI is tracked separately.

A source supported by the position analysis worker must be the object's actual
SPICE trajectory. Streamed GF supports distance and point separation, plus
coordinate searches in J2000 or ECLIPJ2000. Ellipsoidal occultation and other
arbitrary-frame GF operations, direct synchronous profile reads and profiling
mixed SPICE/analytic or host states remain outside this prototype.

To reproduce the local static LRO acceptance, fetch the generic and LRO
kernel sets as needed, build the viewer, and run the fixture. It downloads two
pinned LROC orientation kernels, about 29 MB total, on the first run and
retains all input/output files in the supplied scratch directory.

```sh
bash scripts/fetch-kernels.sh
bash scripts/fetch-lro-kernels.sh
npm run build
npm run build -w apps/viewer
node scripts/test-streamed-lro.mjs /tmp/cosmolabe-lro-stream /usr/bin/chromium
```

This uses two ordinary static origins for the app and published data. It
checks a delayed overlapping CK, three CSPICE reference epochs, a
closest-approach search, the drawn trail settings and a real HTTP 404 from
the data host. The LROC subset measures the NAC-to-bus transform. It needs
a separate spacecraft CK for inertial pointing, so the fixture uses a nadir
rotation for its display.

On Cloud Chromium the static fixture used eight kernel objects totaling about
59 MB gzip and 72 MB decoded. The cold view took 8.3 seconds and the warm
reload took 5.0 seconds. The overlapping February seek moved positions in
22 ms with the new CK held. State vectors and the NAC-to-bus matrix matched
eager CSPICE within 1e-9 at all three dates. Both closest-approach epochs
matched exactly in that run. The viewer drew three hours of past trajectory
and one hour of lead, and reported unavailable position outside the pinned
SPK. The missing CK produced a failed attitude state while position stayed
ready.

Run the Cassini workload against the Vite viewer and reuse the same browser
executable, viewport and server caches when comparing revisions.

```sh
CHROMIUM_EXECUTABLE=/usr/bin/chromium \
  node scripts/benchmark-cassini-trails.mjs http://localhost:5173/ /tmp/cassini-trails.png
```

The output includes actual scene-time movement, furnish/unload, commit,
trajectory rebuild, exact sample reuse and CPU render-frame timings.
Render-frame timing includes WebGL submission and may overlap with rebake
time. It excludes asynchronous GPU execution and worker memory. Startup
can include cold browser bytes even with a warm server cache. Separate
those measurements when comparing runs.

[Static publication and new-mission setup](data-hosting.md#streamed-spice-datasets)
