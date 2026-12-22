# Europa Clipper, launch to Jupiter

Open **Browse examples → Europa Clipper**. One catalog follows the spacecraft from its first published position after launch in October 2024 to the end of the planned mission, an impact on Ganymede in September 2034. The scene opens at the first planned Europa flyby, E01, in March 2031. Use **Viewpoints** or **Activities** to go to the Mars and Earth gravity assists, the cruise, the arrival at Jupiter and each flyby.

The faint line is the whole mission path: about the Sun in cruise, about Jupiter in the tour. It breaks at the April 2027 step described below. The bright trail is the last year in cruise. In the tour it is the last 45 days and the next 15, so one encounter can be read at a time.

NAIF's first position is about an hour after liftoff. The launch is on the timeline, and there is no spacecraft to show at that moment.

## Where the position comes from

NAIF publishes several overlapping trajectories. The catalog loads the smallest set that gives every epoch its best available solution, in this order of preference:

1. **Reconstructed:** delivered after the fact, fitted to tracking data over the whole span.
2. **Navigation solution:** fitted to tracking data up to a cutoff, and a prediction after it. The two parts are labeled separately, and the newest cutoff wins.
3. **Reference trajectory:** the mission design. It is planned, not flown, and it supplies the whole Jupiter tour.

The choice rests on the time span recorded inside each candidate file, not on its name. **Body Info** names the solution in force, and the **Trajectory source** lane on the timeline shows where each one applies.

Positions step where one solution hands over to the next. The steps are under 200 km between navigation solutions, and about 8,500 km in April 2027, where the last one ends and the reference trajectory takes over. The timeline marks that step. Trails and the whole-mission line are split there and are not joined.

Every trajectory file also carries the planets and Galilean moons, and SPICE uses the copy in the file loaded last. The build compares each file's copies, one file at a time, with DE440s and with the reference trajectory. The differences, steps, coverage and encounters are in [navigation.json](validation/europa-clipper/navigation.json).

## Flybys

Flyby names such as E01 are the mission's own, from Table 1 of the [published tour design](https://issfd.org/ISSFD_2024/ISSFD2024_19-3.pdf): 53 at Europa, 8 at Ganymede and 9 at Callisto. The first 49 Europa flybys are the prime mission.

Times, altitudes and speeds are computed here, as the smallest distance in the loaded trajectory, without light time. Altitudes are above the reference spheroid in `pck00011.tpc`. A computed flyby takes a published name only if it is the single approach to that moon within half an hour of the published time. Each activity gives the difference. The kernels carry no navigation uncertainty, so none is stated.

## Pointing

| Span | Spacecraft and solar arrays | EIS WAC, E-THEMIS | EIS NAC, MISE |
| --- | --- | --- | --- |
| Launch to the last flown pointing file | Flown | Follow the spacecraft | Off |
| From there to April 26, 2030, past the planned arrival at Jupiter and the G00 flyby | Planned | Follow the spacecraft | Off |
| The rest of the Jupiter tour, with every flyby from G01 on | Illustrative: the instrument side faces Europa | Off | Off |

- NAIF has published no pointing after April 26, 2030. The illustrative attitude uses NAIF's animation frame `EUROPAM_CG_E_POLE_NADIR`. Instruments are pointed only by SPICE, so their cones and views stay off, and **Instrument View** says that pointing is unavailable.
- EIS NAC sits on two gimbals and MISE looks through a moving mirror. NAIF does not publish those angles, so their views are off at all times.
- EIS WAC and E-THEMIS look out from the front of their housings. The sideways place of EIS WAC is NAIF's (`clipper_struct_v03.bsp`). NAIF gives none for E-THEMIS, so it is read from the model.
- Planned pointing starts where flown pointing ends. It never fills a gap in flown pointing.
- In a gap in the spacecraft's pointing, the spacecraft is a position marker. In a gap in an array's pointing, that array sits in the frame kernel's zero position, and **Body Info** for the array says **Rest pose**. The two arrays have their own gaps. Both are measured from the spacecraft, so in a gap in its pointing the arrays have none either.
- The **Pointing source** lane on the timeline shows which kind applies. It draws across gaps shorter than ten minutes and says how much is missing. What the scene shows, and what each flyby says about pointing, comes from the exact windows.

NAIF's flown files add up to gigabytes, so the catalog loads two reduced files instead. `build-europa-clipper-attitude.mjs` keeps only the records needed to reproduce the originals within 0.005° for the spacecraft and 0.05° for the arrays. It then compares the result with every source file in CSPICE, and its coverage, boundary by boundary, with that of every file NAIF lists. Exact windows, sizes and measured differences are in [attitude.json](validation/europa-clipper/attitude.json).

Those angles are the error of the reduction. How well NAIF's files describe the real spacecraft is a separate question, and the files do not state it. One part can be measured: pointing is stored against the spacecraft clock, and NAIF's newest clock kernel places some records up to 2.3 seconds from where the kernel of their day did. The catalog uses the newest one, the best estimate for flown records. A plan made with an older clock moves by the same amount. `spacecraftTurnInClockShift` in the report is how far the spacecraft turns in that time.

The model is NASA's, at true size, split into a bus and two arrays by `build-europa-clipper-model.mjs`. NASA's model has the REASON antennas on the opposite array edge from the frame kernel; the split follows the frame kernel.

## Loading by time

The kernels add up to about 130 MB, and one moment needs only a few of them. The catalog has a `kernelStreaming` block, so the viewer loads what the clock and the trail need and fetches the rest as you move. It is the loader that Cassini Full Mission uses, described in [Kernel residency](kernel-residency.md). Nothing in it is specific to Clipper.

`build-europa-clipper-streaming.mjs` prepares the set:

- **Always loaded:** the text kernels, both reduced pointing files, Jupiter's own center from the reference trajectory, and DE440s cut to the years the scene draws. These are small, and long trails need them.
- **Loaded by time:** the navigation trajectories as NAIF publishes them, and the reference trajectory in pieces of at most 4 MB.

The cuts are made by CSPICE's `spksub_c`, which copies the original records and refits nothing. The pieces keep the place of the whole file in the load order, so the same solution wins at every moment. [The manifest](../apps/viewer/test-catalogs/europa-clipper.kernels.json) lists every file with its hash, its coverage per body and pointing structure, and the NAIF file it was cut from.

The build then loads the full stack into one CSPICE and gives another only what the viewer would hold. It compares positions, frames, pointing gaps, flybys and trails at every edge of every file, forward, backward and after long jumps. The answers have to match to the last bit, refusals included. CI repeats this on NAIF's files.

Event searches and profiles pick their own kernels from the manifest in a worker, so they find a flyby that is not loaded for the scene.

## Refreshing the kernels

NAIF adds a navigation solution every few weeks. The steps need access to `naif.jpl.nasa.gov`. Behind a proxy, set `NODE_USE_ENV_PROXY=1`.

```bash
npm run build
node scripts/build-europa-clipper-mission.mjs select
bash scripts/fetch-europa-clipper-kernels.sh
node scripts/build-europa-clipper-attitude.mjs select
node scripts/build-europa-clipper-attitude.mjs build --pin
node scripts/build-europa-clipper-mission.mjs build --pin
node scripts/build-europa-clipper-streaming.mjs build
npx vitest run --project scripts scripts/europa-clipper
```

- `fetch-europa-clipper-kernels.sh` gets the trajectories from NAIF and the two reduced pointing files from the hosted build pinned in `scripts/data-hosting/datasets.json`. Only the build and the tests need them: `npm run dev -w apps/viewer` plays the hosted build. During a refresh, the hosted pointing files are the old ones, and the pointing `build` replaces them.
- Each `select` reads NAIF's directory and the coverage inside every candidate file, skips trial deliveries, and rewrites a selection file. Review that diff before you go on. The first one also updates the clock, frame and instrument kernels.
- The pointing `build` downloads the selected source files, a few gigabytes, into `.cache/europa-clipper-ck`.
- `--pin` records the size and SHA-256 of new files. It never replaces a recorded hash. Files keep NAIF's names, so a new release cannot be confused with a cached older one.
- The mission `build` measures the set with CSPICE and rewrites the arcs, activities, viewpoints and overview path.
- The streaming `build` writes the pieces to `kernels/europa-clipper/streamed` and the manifest, and runs the comparison above. `check` does the same without writing the manifest.

### Publishing

The hosted viewer, the default dev server and CI all read the published build, so publish before merging. It needs the credentials in [data hosting](data-hosting.md#publishing). Builds are immutable: use a new name each time.

```bash
node scripts/prepare-streamed-kernels.mjs \
  --manifest apps/viewer/test-catalogs/europa-clipper.kernels.json \
  --publication-dir apps/viewer/.naif-publication/europa-clipper
node scripts/publish-data.mjs streamed-kernels/europa-clipper --build "$(date +%F)"
```

The second command uploads, checks every object over HTTP, and pins the build in `scripts/data-hosting/datasets.json`. Commit that change with the manifest and the reports.

## Testing in a browser

`DEV_DATA_MODE=local` plays the kernels on this computer instead of the published ones.

```bash
DEV_DATA_MODE=local npm run dev -w apps/viewer
```

```bash
node scripts/test-streamed-clipper.mjs --screenshots /tmp
```

The script compares the scene with CSPICE holding the full stack. It covers seeks both ways, playback over changes of trajectory, slow, abandoned and missing downloads, pointing gaps, searches, and leaving in the middle of a download.

## Measuring load and memory

Build the viewer with the example catalogs and their menu entries (`--switch-to` picks from that menu) and serve it, then measure it from another terminal:

```bash
npm run build
BUNDLE_TEST_CATALOGS=1 \
VITE_CATALOG_SOURCES='[{"id":"examples","name":"Examples","indexUrl":"test-catalogs/index.json"}]' \
  npm run build -w apps/viewer
npm run preview -w apps/viewer
```

```bash
node scripts/measure-catalog-load.mjs test-catalogs/europa-clipper --switch-to 'Solar System' --search 'Europa Clipper,Europa' --json desktop.json
node scripts/measure-catalog-load.mjs test-catalogs/europa-clipper --mobile --json mobile.json
```

To compare with loading everything at once, write that version of the catalog before the viewer build above, and measure `test-catalogs/europa-clipper-eager` on the same computer. It is ignored by git and is not in the menu.

```bash
node scripts/build-europa-clipper-streaming.mjs eager apps/viewer/test-catalogs/europa-clipper-eager.json
```

The last results for both are the `load-*.json` files in [validation/europa-clipper](validation/europa-clipper/). Loading by time opens the scene in about half the time, and each seek takes about three times as long.

The mobile run is a phone-sized window on a slowed desktop. It cannot show a phone's memory limit, so check a real phone too. With the kernels published, a computer on the same Wi-Fi can serve the viewer:

```bash
npm run dev -w apps/viewer -- --host
```

1. On the phone, close other tabs and open the **Network** address that the command prints, with `/?catalog=test-catalogs/europa-clipper` after it. Time it until the flyby shows.
2. Drag the timeline from launch to the end and back, then pick **First Europa flyby** and **Mars gravity assist** from **Viewpoints**. A message at the top says when kernels are loading.
3. Open **Solar System**, then Europa Clipper again, three times.
4. Note the phone, the load time, and whether the page reloaded itself or went blank at any step. A reload means that the browser ran out of memory.
