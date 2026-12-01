# Imagery streaming on cube terrain

Baseline revision `2d9552927` is the PR #402 head used for comparison. The LRO catalog requires its normal terrain, imagery, and kernel assets. The Mars and Earth controls use the existing coarse cube fixtures. [PR #402](https://github.com/AaronPlave/cosmolabe/pull/402) · [LRO validation setup](lro-cube/README.md) · [Mars and Earth fixture setup](../../scripts/test-virtual-cube-imagery.mjs)

```sh
npm --prefix apps/viewer run dev -- --host 127.0.0.1 --port 5187
IMAGERY_SAMPLE_MS=4500 node scripts/measure-imagery-streaming.mjs http://127.0.0.1:5187 lola /tmp/lola.json
IMAGERY_SAMPLE_MS=2300 node scripts/measure-imagery-streaming.mjs http://127.0.0.1:5187 fixture /tmp/fixture.json
```

Run the measurement from the checkout served by Vite. For the baseline, invoke the same script by absolute path from the baseline checkout.

The benchmark adds LOLA through the imagery dialog in **LRO at the Moon**, using the catalog’s `MOON_ME_DE421` frame with assumed registration recorded in the layer provenance. The service identifies an equidistant lunar grid and leaves its exact frame realization unspecified. The script asserts that the layer uses a virtual cube source and observes the committed shader cover. Other scenarios are `native`, `ctx`, `apollo`, `gibs`, and `legacy`.

A fresh browser context starts each path. The script visits globe, regional, and low-altitude views, pans, moves rapidly between locations, rotates in place, revisits a previous location, toggles visibility, and samples an imagery stack. The deterministic fixture serves 512 px tiles by default and delays one in four tile columns at higher zooms. Set `IMAGERY_TILE_SIZE=1024`, `IMAGERY_LATENCY_MS`, or `IMAGERY_BYTES_PER_SECOND` to vary tile size, latency, or per-response bandwidth. `IMAGERY_GLOBE_MS` and `IMAGERY_SETTLE_MS` extend the holds.

## Hardware Chrome results

Runs used 1440 × 900 Chrome with ANGLE Metal on Apple M4 Max. Viewport timing uses nine reference-sphere probes sampled about every 100 ms. It reports when all target-bearing probes first reach their selected imagery level. Upload timing measures CPU submission and page-table publication. The globe clock starts after layer registration. Counts and bytes cover the named imagery product, including worker fetches. Browser cache hits and cancellations are counted separately from completed transfers.

| Product and view | Center before → after | Sampled viewport before → after | Requests and transferred MB over the path |
| --- | ---: | ---: | ---: |
| LOLA extended globe hold | 6.03 → 4.65 s | 6.03 → 6.07 s | 291 → 306, 36.92 → 36.92 MB during the hold |
| LOLA regional | 1.96 → 1.11 s | 1.96 → 1.22 s | 408 → 308, 45.28 → 34.46 MB |
| LOLA warm revisit | 18 → 17 ms | 18 → 17 ms | 0 → 0 requests on revisit |
| LOLA visibility toggle | 1.02 s → 6 ms | 1.02 s → 6 ms | 33 → 0 requests on toggle |
| Native WAC regional | >2.3 → 0.46 s | >2.3 → 1.58 s | 162 → 134, 2.34 → 1.92 MB |
| CTX low altitude | 1.84 → 0.55 s | 1.84 → 0.96 s | 650 → 260, 57.95 → 24.69 MB |
| Apollo 15 WMTS low altitude | 1.53 → 0.89 s | 1.53 → 1.00 s | 660 → 497, 63.71 → 50.10 MB |
| GIBS VIIRS low altitude | L1 → L2 of L7 within 2.3 s | Target pending in both runs | 334 → 289, 5.06 → 4.60 MB |
| LOLA legacy, first drawn at globe | 121 → 120 ms | — | 603 → 599, 48.09 → 47.76 MB |
| 512 px fixture after rapid relocation | L4 → L5 of L9 within 4.6 s | Target pending in both runs | 152 → 122, 11.26 → 10.43 MB |
| 1024 px fixture after rapid relocation | >8.5 → 8.15 s | Target pending in both runs | 76 → 76, 14.96 → 20.10 MB |

### Why detail waited

- **Unrelated publication dependencies.** Before, all visible replacements at the shallowest incomplete level formed one transaction. LOLA's 95th-percentile wait from upload to publication fell from 2.82 s to 0.58 s, with GPU upload submission at 1.5 ms in both runs. Each sibling group now commits independently and retains its previous disjoint cover while replacement pages load. Coarse roots go first. Subsequent groups are ordered by projected size with some preference toward the center.
- **Imagery followed the wider terrain camera.** LOLA started 108 → 71 observed cube tile builds. 39 → 0 had bounds entirely outside the render camera's side frustum at dispatch, using a conservative radius envelope. Cube imagery now follows the actual rendering camera. Terrain geometry continues to stream for its existing drawing and surface-query workloads.
- **Toggling visibility discarded ready textures.** The baseline rebuilt 11 LOLA cube tiles on re-enable. The candidate reused the ready pages as evictable cache entries. The GPU allocation was 538 MB on both branches. Removal and date changes still release old pages.
- **Source work remains significant.** The baseline LOLA job read a median of 4 source tiles and a 95th percentile of 16. The candidate consumed fewer tiles overall while its per-job median rose to 6 and its 95th percentile to 28. The baseline cache evicted 197 decoded tiles while resident bytes were about 55 MB against a shared allowance of 96 MiB partitioned across three workers. The candidate evicted 111. Chrome recorded 77 → 53 cache-served responses. Reusing an HTTP response still incurs decoding and reprojection when the decoded cache has evicted it. The script reports network timing, decode counters, reprojection timings, GPU submission, and the combined per-job wait for worker dispatch and source work. Those stages overlap, so the combined wait cannot identify individual queue stalls.
- **Navigation churn was secondary for LOLA.** Three → one observed generated jobs were superseded. Two candidate HTTP requests canceled in the regional phase, with zero recorded body bytes. Warm low-altitude revisits sent zero requests. Request concurrency, cache sizing, and the cancellation grace period are the same on both branches.

The legacy path drew coarse LOLA promptly and continued to issue similar requests on both branches. Its overlay cameras are independent of the cube scheduler changes. Cube detail culling still uses the physical horizon and per-block terrain-height bounds. Mandatory base roots remain pinned, and optional source roots are requested for exposed faces. For stacked imagery, the existing opacity and coverage checks suppress a lower block only where the upper layer supplies resident opaque imagery across that block. Tests cover upper-layer no-data, transparency, regional footprint, and removal.

### LOLA native resolution and “Lower res”

The live capabilities identify `default028mm`, east/north origin `(-180°, 90°)`, and advertised CRS `urn:ogc:def:crs:EPSG::104903`. Registration interprets that identifier as a lunar geographic grid and accounts for its Earth-style scale denominators. It advertises global coverage and has no matrix limits. The 256 × 256 matrices have IDs 0–5, doubling from 2 × 1 to 64 × 32 tiles. The normalized angular pixel step ranges from 0.703125° to 0.02197265625°. The finest level is **45.51 pixels per degree, or 666.3 m per pixel** at the equator of a sphere of radius 1,737,400 m. The 128 ppd product identifier would imply about 237 m per pixel if the service exposed that density. [NASA LOLA WMTS capabilities](https://trek.nasa.gov/tiles/Moon/EQ/LRO_LOLA_ClrShade_Global_128ppd_v04/1.0.0/WMTSCapabilities.xml)

The cube inventory stops at L5 for LOLA, where face-center output spacing is about 424 m. The regional L5 tiles sampled source matrix 5. Two measured coarse/polar builds used matrix 2 instead of matrix 3 to fit the source-read budget. The browser saw no LOLA parent fills after upstream failures. The settled regional and low-altitude views reported zero degraded blocks.

“Lower res” counts visible blocks temporarily using an ancestor while their target loads, blocks using a budget-coarsened matrix, upstream failures filled by parent data, and targets unavailable within the read budget. Use displayed and wanted levels together with pending groups, coarsened and degraded resident counts, and cache pressure to distinguish these conditions. Reaching the source's native cap is a normal settled state. Both branches were still at center L1 against L2 wanted at the end of the original 4.5 s globe window. Given a longer hold, both completed the requested globe detail and showed two budget-coarsened blocks. Peak sampled phase p95 frame interval was 19.4 → 19.8 ms. On the 1024 px fixture the candidate transferred more bytes within the fixed measurement window while delivering finer detail. Whole-viewport convergence remained slower than center convergence.

### Remaining work

A planner check using the normalized LOLA grid demonstrates how the footprint changes across the cube. A 256 px L5 output near 25°N, 8°E read one upstream tile. An L5 tile next to the north pole read 10 source tiles with no gutter and 32 with a four-texel gutter at the same matrix. Reducing the box filter to a single sample did not change those two read counts. GPU anisotropy uses the uploaded pages and issues no source reads. These are planned reads. The browser counts measure the effect of source caching and overlap.

The extended globe hold identified worker imbalance directly. The three workers started 0, 252, and 38 source reads at baseline, versus 0, 267, and 38 with local refinement. The busiest worker filled its 32 MiB decoded cache and caused every globe-stage decoded-cache eviction. Each branch transferred 257 unique URLs during the globe hold. Two workers read the same 30 URLs in both runs. Chrome served the duplicate globe reads from its HTTP cache, so those reads add decode work while the transferred bytes remain the same. Start the next investigation there by measuring in-worker queue wait and testing shared source-read admission and deduplication across worker assignments under the same budgets. The current results leave cross-worker decode deduplication and strongly bandwidth-limited full-viewport convergence open.

The focused automated suite passed 159 tests. The full runtime imagery browser smoke passed limits and removal checks. The live Earth cube check rendered two GIBS dates with distinct pixels, transparent Coastlines tiles, and the current date resolved by the provider.

In the deterministic Earth check, rapid date switching, repeated scrubbing, and a missing day passed on both revisions. With persistent HTTP 503 responses, both reported partial imagery and still had source work after a 75-second hold. Full recovery from a sustained outage remains outside this pass.

## Simultaneous cube imagery layers

```sh
node scripts/test-runtime-imagery.mjs http://127.0.0.1:5187 capacity
node scripts/test-runtime-imagery.mjs http://127.0.0.1:5187 lro
```

The capacity check uses the LRO WAC base and overlapping translucent 256 px regional fixtures at the same camera and viewport. It uses a local Vite response substitution to test a 16-slot shader without exposing that limit in the viewer. The regular LRO smoke keeps the real catalog stack and adds three distinct overlays. It checks their compositing order from rendered pixels, then exercises visibility, removal and the properties dialog.

Apple M4 Max, Chrome ANGLE Metal, 960 × 648, 90 steady frames per case. GPU timings come from whole-frame WebGL timer queries. Convergence runs from enabling the staged overlays to all of them drawing at their requested in-view detail. Resident bytes are the cube imagery working set reported by the cache, including retained pages. Link time measures a blocking `linkProgram` and `LINK_STATUS` query, so Chrome's shader cache affects it.

| Maximum slots | Active | GPU median / p95 | CPU median / p95 | Convergence | Resident imagery |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 8 | 1 | 0.91 / 1.65 ms | 11.7 / 12.9 ms | — | 30 MB |
| 8 | 4 | 0.82 / 1.25 ms | 12.3 / 13.7 ms | 5.66 s | 84 MB |
| 8 | 8 | 3.03 / 6.06 ms | 13.2 / 14.6 ms | 9.41 s | 114 MB |
| 16 | 8 | 3.05 / 4.73 ms | 12.7 / 14.3 ms | 10.40 s | 116 MB |
| 16 | 16 | 2.43 / 5.02 ms | 16.7 / 18.4 ms | 19.30 s | 212 MB |

The four-slot program linked in 12–33 ms in the final small-stack runs. First observed links for the wide programs took 281 ms at eight slots and 341 ms at sixteen. The next sixteen-slot link took 7 ms. All linked successfully with 1,024 fragment uniform vectors reported by this GPU. All settled layers reached L3. The cache allocated about 538 MB including its transition reserve and page table across all cases. The eight- and sixteen-layer GPU timings varied between runs. The clearest increases at sixteen were CPU frame time, convergence time and working-set size. The viewer supports eight active slots including the base, using the original small shader up to four active layers and the bounded compositor loop above that. These measurements cover one GPU and driver.
