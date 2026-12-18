# Terrain readouts and place labels — issue #374

One paired comparison on 2026-11-28: main 347c0c982008f3db3c42cc7fabd559f35c0a1468 against implementation 05049b6. The raw JSON reports and main/head screenshots from that run are kept with the PR, at [7b667677](https://github.com/AaronPlave/cosmolabe/tree/7b667677822c7354ae95b3861795755b98fe1dd2/docs/benchmarks/terrain-readouts-374), rather than in the repository.

## Method

Both checkouts ran one after the other in the same Cloud environment with separate npm installs: browser 156.0.8078.79, Node v24.22.3, SwiftShader, 1280×900 CSS pixels, DPR 1. Both froze ET at 678747677.5888 and used the pinned Ingenuity/Jezero catalog. Camera poses, targets, visible tile counts and admitted name sets match across all 12 cases. Each capture is 120 renderer frames, taken after 20 stable terrain-coverage frames with no queued, downloading or parsing work.

The three scenes are Ingenuity at 3.5 km range, Sakarya Vallis horizon (3.5 km radial, 50 km lateral offset) and Gale (3.5 km radial, 10 km lateral). Body Info selects Ingenuity in the first scene and Mars in the others. Names are enabled and disabled independently.

This is a CPU-isolation comparison: WebGL draw calls are disabled, while scene updates, geometry, LOD selection, texture and program setup and annotation queries still run.

## Results

## All controlled cases

Each cell is main → head. Task counts are traced renderer-main-thread RunTask spans, not summed inclusive profiler stacks. Frame callbacks time renderFrame; Svelte work can also run in the surrounding task. p95 uses the sorted sample at floor(0.95 × N).

| Scene | Info | Names | p95 frame callback ms | p95 main task ms | Tasks >16.7 ms | Tasks >50 ms | Analytical terrain reads/frame | Rendered rays/frame |
|---|---|---|---:|---:|---:|---:|---:|---:|
| ingenuity | closed | off | 45.0 → 41.4 | 11.9 → 12.8 | 37 → 24 | 5 → 3 | 0.00 → 0.00 | 0.00 → 0.00 |
| ingenuity | closed | on | 51.7 → 42.7 | 18.8 → 1.0 | 84 → 27 | 11 → 1 | 1.03 → 0.00 | 2.07 → 1.14 |
| ingenuity | open | off | 41.9 → 43.5 | 17.6 → 14.6 | 53 → 33 | 9 → 5 | 1.00 → 0.00 | 0.00 → 0.00 |
| ingenuity | open | on | 52.9 → 46.3 | 22.1 → 16.3 | 119 → 45 | 25 → 6 | 2.04 → 0.00 | 2.08 → 1.31 |
| horizon | closed | off | 41.8 → 40.2 | 12.2 → 11.3 | 21 → 19 | 2 → 1 | 0.00 → 0.00 | 0.00 → 0.00 |
| horizon | closed | on | 45.0 → 44.0 | 16.0 → 14.8 | 39 → 32 | 4 → 2 | 1.18 → 0.00 | 2.37 → 1.58 |
| horizon | open | off | 36.8 → 39.3 | 11.3 → 0.2 | 22 → 20 | 2 → 3 | 0.00 → 0.00 | 0.00 → 0.00 |
| horizon | open | on | 45.7 → 44.9 | 13.3 → 15.2 | 43 → 38 | 7 → 8 | 1.13 → 0.00 | 2.27 → 1.67 |
| gale | closed | off | 39.6 → 9.8 | 9.9 → 9.7 | 17 → 14 | 1 → 1 | 0.00 → 0.00 | 0.00 → 0.00 |
| gale | closed | on | 46.6 → 38.1 | 16.3 → 12.2 | 39 → 26 | 2 → 3 | 1.10 → 0.00 | 2.20 → 1.57 |
| gale | open | off | 34.7 → 11.5 | 10.2 → 10.2 | 13 → 18 | 2 → 1 | 0.00 → 0.00 | 0.00 → 0.00 |
| gale | open | on | 47.6 → 42.6 | 1.0 → 13.4 | 54 → 24 | 9 → 3 | 1.10 → 0.00 | 2.20 → 1.62 |

For Ingenuity with both features enabled, inclusive profiler samples in PlaceNames.update fall from about 811 ms to 382 ms, and analytical terrain sampling from about 563 ms to no captured samples. Head makes no analytical terrain reads in any case.

A separate four-frame run with real WebGL draws (DPR 0.25) agreed with the synchronous rendered-surface line-of-sight query for every accepted visible label, and attached each label to the visible triangles within 1 m. Common visible anchors differ by at most 0.00155 m between revisions.

## Limitations

- One paired run, not a claim that every frame becomes faster. Some cases show noise or regressions.
- SwiftShader CPU timings support main-thread work claims only. They do not measure physical-GPU frame rate or the user's hardware.
- Task populations differ (Gale with both features: 2,899 traced tasks on main, 981 on head), so the all-task p95 can rise despite fewer long tasks. Read it alongside frame callbacks and the threshold counts.
- Static, warmed captures of 05049b6. They predate the later cooperative line-of-sight and view-jump changes on this branch, and say nothing about motion, seeking or streaming LOD. Those need an interactive check.

## Reproduce

Use the standard setup in CONTRIBUTING.md, and fetch the Mars DDS and Ingenuity GLB with Git LFS (pointer files invalidate the scene). Start each checkout's Vite server separately. Cloud Node processes may need NODE_USE_ENV_PROXY=1 to reach the pinned hosted datasets. Then run, one at a time:

    CHROME=/usr/bin/chromium CL_CPU_ONLY=1 node scripts/test-terrain-readout-performance.mjs http://localhost:3000/ /tmp/374-head
    CHROME=/usr/bin/chromium CL_CPU_ONLY=1 node scripts/test-terrain-readout-performance.mjs http://localhost:3001/ /tmp/374-main
    CHROME=/usr/bin/chromium CL_VISUAL=1 CL_FRAMES=4 CL_DPR=.25 node scripts/test-terrain-readout-performance.mjs http://localhost:3000/ /tmp/374-visual

For physical-GPU profiling, omit CL_CPU_ONLY and use CL_GPU=hardware with the default DPR 1 and 120 frames. The harness writes CPU profiles, task and callback statistics, query and ray counts, exact poses, visible anchors and screenshots to the output folder.
