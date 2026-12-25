# Prepared kernel assets for the full-mission Cassini catalog

Part of the #440 kernel-streaming prototype (PR #447). The streamed catalog
reads NAIF's archive files as they are. This page covers an offline step that
makes them cheaper to stream without changing any answer CSPICE gives:

- the largest cruise attitude CKs are split into chunks of whole segments;
- every prepared file is gzipped on its own.

Status after the integrated pass: the catalog's local manifest is the prepared
manifest. All 20 cruise CKs over 24 MB are split (the first 10 below, then the
remaining 10 from 2001-2003), and `check-prepared-ck-chunks.ts` passes over all
of them: 11,712 epochs, 0 mismatches.

The default dev server (`DEV_DATA_MODE=auto`) and the hosted viewer do not read
this local output: they play the published `coverage.json` build pinned in
`scripts/data-hosting/datasets.json`, served from the R2 data host (see
[kernel residency](kernel-residency.md#try-it)). The prepared manifest and
`.naif-prepared/` are used when the dev server runs with `DEV_DATA_MODE=local`,
for working on output that is not yet published. In that mode the dev server
makes any prepared file missing from `.naif-prepared/` on first request (see
`vite.config.ts`), so no preparation step is needed; running the script ahead
of time only moves that work earlier.

Numbers below come from Node on this machine (4 cores), not from a browser.
The raw data is in `docs/benchmarks/kernel-prepared-cassini.json`.

## Workflow

```bash
# Prepare everything already in the dev server's NAIF cache (apps/viewer/.naif-cache).
# Add --fetch to download (and prepare) the rest of the archive first: ~11 GB.
node scripts/prepare-cassini-mission-kernels.mjs

# Check chunks against their originals: structure, CSPICE answers, planner working sets.
DE440S=apps/viewer/test-catalogs/kernels/de440s.bsp node_modules/.bin/jiti scripts/check-prepared-ck-chunks.ts

# Same check with one chunk deliberately corrupted: must report mismatches (negative control).
node_modules/.bin/jiti scripts/check-prepared-ck-chunks.ts --corrupt

# Compression ratios and original-vs-prepared working sets.
node node_modules/jiti/lib/jiti-cli.mjs scripts/measure-prepared-kernels.ts --json docs/benchmarks/kernel-prepared-cassini.json
```

The prepare script writes:

- `apps/viewer/.naif-prepared/<dir>/<name>.gz`, one gzip per kernel or chunk (gitignored);
- `apps/viewer/.naif-prepared/index.json`, which caches sizes and hashes so a rerun only prepares new files;
- `apps/viewer/test-catalogs/cassini-mission.prepared.kernels.json`.

The defaults are: split temporal CKs over 24 MB, chunks of at most 16 MB, gzip level 6. Each can be changed with `--split-over-mb`, `--chunk-mb` and `--level`. If the settings change, the next run rebuilds everything.

### Prepared manifest

The prepared manifest uses the same schema (`cosmolabe.kernel-manifest/1`) as `cassini-mission.kernels.json`. The original manifest is not touched.

- Each entry has a `source` field:
  - `"prepared"`: the URL is `../naif-prepared/<dir>/<name>.gz`. `bytes` is the decoded size, `transferBytes` is the gzip size, and `sha256` is the hash of the decoded bytes.
  - `"original"`: the kernel is not in the local cache, so it keeps its archive URL through `/naif/`, along with `de440s.bsp`. This fallback is explicit, never silent.
- A chunk is named `<original>.pNN.bc`. It sits at its original's place in the canonical order, with chunks consecutive and in segment order, and the orders renumbered. It records `preparedFrom` and `segments`, and its `coverage` comes from its own segment descriptors (SCLK→ET through CSPICE, as in the manifest builder). Its `ck` lists each structure's windows and `references`, the base frames a search's frame closure follows (#361), and its `structures` are the ids in that `ck`, never the original file's; other entries keep the facts of the manifest they came from, as that manifest is now. The cache index records the version of these facts, and an entry written under another version is prepared again.

### What the viewer needs to use it

These changes are not made here:

- **Dev server route:** serve `apps/viewer/.naif-prepared/` at `/naif-prepared/`, a sibling of `/naif/`, as raw `.gz` bytes. Use `Content-Type: application/gzip` or `application/octet-stream`, and **no** `Content-Encoding`. The URLs are relative to the manifest at `test-catalogs/`, so they resolve to `<base>naif-prepared/…`. The folder also belongs in Vite's watch-ignore list, next to `.naif-cache`.
- **Fetch path:** when a URL ends in `.gz`, gunzip it with `DecompressionStream('gzip')`. Skip that if the bytes don't start with `1f 8b`, because a server or proxy has already decoded them. Count progress against `transferBytes` (bytes on the wire) and check the decoded length against `bytes`; `sha256` can be checked as well. Furnish under the entry's `name`.
- **Catalog:** point `kernelStreaming.manifest` at `cassini-mission.prepared.kernels.json` to use it. In the default dev mode this is replaced by the pinned hosted `coverage.json`; run with `DEV_DATA_MODE=local` to play it.

## Splitting CKs: segment-granular, word for word

Every cruise reconstructed CK is a run of **type 3 segments for -82000 of at most 6.4 MB each**. This holds for `97288_98002rc`, `99001_99093rc`, `99182_99274rc`, `00001_00092rc`, `00092_00183rc`, `00183_00275rc`, `00275_01001rc`, `01001_01091rc`, `03274_04001rc` and the 227 MB `03236_04002ra`. A chunk is a new DAF holding a run of consecutive whole segments.

- **What is copied unchanged:** descriptor doubles, integer descriptors (except the two data addresses), segment names, and every data word. The file record keeps its ID word, ND/NI, binary format and FTP string.
- **What is not kept:** the comment area. The manifest's `preparedFrom` records where a chunk came from.

Why this is exact:

- **Nothing is resampled or cut inside a segment.** CK readers never interpolate across segments, so a chunk edge cannot add an interpolation boundary.
- **Precedence is unchanged.** SPICE searches the last-loaded file first, and the last segment first within a file. Chunks are furnished in segment order, so every pair of segments keeps its relative priority.
- **The planner can safely leave chunks out.** A chunk whose descriptors miss the padded epoch cannot answer there, which is the same coverage argument `kernel-residency.ts` already relies on.

NAIF's CKSLICER (`ckslicer`, in the PC_Linux_64bit utilities) was considered and not used. It subsets records by time, which makes an edge approximate. Segment-granular splitting makes that unnecessary for these files. A CK whose single segment is larger than the target would still need a time slice, and would have to be validated separately; none of these files has one.

### Validation (`scripts/check-prepared-ck-chunks.ts`)

The check covers all 10 split originals (168 segments → 84 chunks):

1. **Structure.** The chunks, read in order, hold the original's segments in the original order, byte-identical apart from the data addresses. Every decoded sha256 matches the manifest.
2. **CSPICE, original vs chunks.** One WASM instance has the LSK, SCLK and FKs plus the original; another has the same plus the chunks. Each query is `pxform CASSINI_SC_COORD→J2000` plus `ckgp(-82000)` at tolerances 0 and 256 ticks.
   - Sampled epochs: 300 random interior epochs per file, every segment and chunk boundary at 0, ±1 ms, ±1 s and ±60 s, and points outside the file's coverage.
   - **Result: 6,548 epochs, 0 mismatches,** bit-for-bit, and errors match too.
   - Interpolation-interval gaps inside a segment: 20 interior epochs in `03236_04002ra` fell in one, and both sides report no attitude. There were no gaps between segments.
   - Negative control: with `--corrupt`, which scales a few data words of one chunk by 1+1e-6, the check reports mismatches as expected.
3. **Whole manifests through the planner.**
   - Setup: at 8 epochs in cruise and at the 2003/2004 seams, where `rc`, `ra` and `pd` CKs overlap, each manifest's required working set (from `planResidency`, padded epoch) is furnished.
   - Queries: Cassini's state relative to the Sun, bus attitude and NAC attitude, at the epoch and at ±30 min and ±12 h.
   - **Result: 120 answers, 0 differ,** and none of them are errors.
   - Two epochs were skipped because a required file has not been downloaded.

So for these files, splitting is lossless in the sense that matters: identical CSPICE answers, backed by identical segment data. Other CKs were not checked, and the claim doesn't extend to them.

## Compression

Measured on a sample with Node zlib and Node 22's experimental zstd. Ratio is decoded size ÷ encoded size; throughput is single-threaded compression.

| Sample | MB | gzip -6 | gzip -9 | Brotli q9 | zstd 3 | zstd 19 |
|---|---|---|---|---|---|---|
| Cruise CKs (`rc`, 3 files) | 272 | 2.27× (43 MB/s) | 2.28× (7 MB/s) | 2.66× (2 MB/s) | 2.57× (127 MB/s) | 2.66× (3 MB/s) |
| Tour CKs (`ra`, 6 files) | 45 | 1.97× | 1.97× | 2.38× | 2.18× | 2.34× |
| SPKs (6 files) | 56 | 1.75× | 1.77× | 1.88× | 1.77× | 1.85× |

- **Gzip level:** -9 gains nothing over -6 at about 6× the time, so -6 is the default.
- **Brotli and zstd:** they would save another 10–20% on CKs. Brotli needs its own decoder in the browser, and zstd isn't in `DecompressionStream` everywhere, so gzip stays the format for now.
- **Everything prepared so far:** 401 files, **3,288 MB decoded → 1,592 MB gzipped (2.07×)**. That is 327 of the 1,225 kernels; the other 898 (7.66 GB) are not yet in the local cache.
- **Projection, not measured:** if those compress like the sample, the whole mission would move about 5.3 GB instead of 10.9 GB.
- **Decoding cost:** gunzip runs at roughly 0.3–0.5 s per 100 MB decoded in Node (`gunzipMs` in the JSON).

## Original vs prepared working sets

At each epoch, these are the temporal kernels the planner requires: rate 0, padded epoch, no prefetch. Text kernels and de440s are the same on both sides and are left out. Each case ran in a fresh Node process. RSS is the peak growth while gunzipping and furnishing, and it includes the JS copies and CSPICE's in-memory file system.

| Epoch | Files (orig → prep) | Transfer MB | Decoded MB | Worst single furnish | Peak RSS growth |
|---|---|---|---|---|---|
| 1997-11-20 cruise | 3 → 3 | 57.6 → 14.0 | 57.6 → 19.2 | 30 → 9 ms | 107 → 49 MB |
| 1999-08-18 Earth flyby | 3 → 3 | 105.7 → 16.0 | 105.7 → 24.2 | 56 → 11 ms | 201 → 63 MB |
| 2000-03-01 cruise | 3 → 3 | 95.5 → 18.3 | 95.5 → 28.2 | 58 → 11 ms | 178 → 81 MB |
| 2000-12-30 Jupiter | 4 → 4 | 145.8 → 20.5 | 145.8 → 30.4 | 92 → 8 ms | 273 → 66 MB |
| 2003-11-15 approach | 6 → 7 | 399.2 → 41.3 | 399.2 → 93.7 | 189 → 26 ms | 522 → 200 MB |
| 2005-07-14 Enceladus E2 | 4 → 4 | 27.9 → 15.9 | 27.9 → 27.9 | 16 → 10 ms | 43 → 70 MB |
| 2007-09-10 Iapetus | 4 → 4 | 22.1 → 13.2 | 22.1 → 22.1 | 8 → 23 ms | 33 → 57 MB |

What the table shows:

- **Cruise gains the most, mainly from splitting.** A seek needs only the 1–3 chunks around the epoch instead of a whole 80–230 MB file:
  - decoded working set: 3–4× smaller;
  - transfer: 4–10× smaller;
  - worst synchronous furnish: 5–10× shorter.
- **Tour epochs:** nothing is split there. Transfer drops about 1.7× from gzip, decoded size is the same, and peak RSS is a little *higher*. Gunzip briefly holds the compressed and decoded buffers together, and some of the 80–120 ms of gunzip per epoch is not yet garbage-collected when it is measured.
- **Gzip does not reduce resident memory.** It saves wire and disk bytes only; what CSPICE holds is the decoded size.
- **Furnish times are Node WASM** on this machine. The browser will differ.

## Limitations

- **Only what was already in the local NAIF cache is prepared,** plus two cruise CKs fetched for this: `03236_04002ra.bc` and `03274_04001rc.bc`. The other 898 kernels keep `source: "original"`. To prepare the whole mission, run with `--fetch` (about 11 GB of downloads, then roughly 30–40 minutes of gzip at level 6).
- **Only temporal CKs over 24 MB are split.** SPKs are not split. The largest prepared temporal file is now the 38 MB cruise SPK `041014R_SCPSE_01066_04199.bsp`. An SPK could be split by segment the same way, but that hasn't been tried or validated.
- **Equivalence is validated for the split files only:** 6,548 epochs per segment plus 120 planner answers. Gzip is lossless by construction, and the sha256 values let the fetch path check it.
- **Every chunk is gzipped on its own,** so the browser can fetch, decode and cache any chunk separately. The total compressed size is a little larger than compressing a whole file at once.
- **Not measured in a browser:** `DecompressionStream` throughput, and HTTP caching of the `.gz` files.
