# Hosting large data products

The viewer's GitHub Pages site is limited to 1 GB, and the data the demos need
has outgrown it: the fused Mars terrain is ~5.9 GB in ~711 k files, and the
SPICE kernels are ~1.1 GB. These live in an object store instead — Cloudflare R2
behind a custom domain — and the deployed catalogs point there. Mission-specific
viewer binary kernels are not tracked in Git/LFS; shared
`de440s.bsp` stays as an explicit LFS exception. Local demos use the
fetch scripts and deployed demos keep their versioned R2 pins; removing redundant
repository copies does not delete historical LFS objects or change published
builds. Small deterministic test fixtures are Git blobs; shared DE440s and the
two large scientific oracles listed in [kernel documentation](../kernels/README.md) stay in
LFS. Nothing large goes in the Pages artifact.

Local development serves repository examples under `/test-catalogs/` from
`apps/viewer/test-catalogs/`; relative catalog asset paths (for example
`kernels/…` and `data/…`) resolve from that catalog root, and the Vite
middleware still gunzips `.terrain` files on the fly. Viewer-owned assets are
separate in `apps/viewer/public/`.

## Local development

`npm run dev --workspace apps/viewer` automatically prefers complete local
managed products and falls back to the immutable `build` pinned in
`scripts/data-hosting/datasets.json` when a product is missing or incomplete.
The default development host is `https://data.aaronplave.com`; set
`DATA_BASE_URL=https://your-host.example` to override it. Hosted selections use a same-origin pinned proxy, so arbitrary dev ports need
no CDN CORS changes. The catalog URL stays the same, including `?catalog=test-catalogs/moonfall-shackleton`.

Selection happens for the whole product: cube terrain's tileset, GLBs, CPU
manifest and height grids stay together, as do imagery manifests and tiles.
Local validation and product revisions use the publisher's validators;
kernel references in each catalog are checked together. Vite logs each source
choice and the reason for fallback. If local output is unavailable and no hosted
build is pinned, local URLs are retained and Vite warns with instructions to
generate, fetch or publish the dataset. The catalog remains usable; missing
assets return their normal 404s. External services and unmanaged assets retain
their original URLs. Production deployment rewriting is unchanged.

Streamed-kernel catalogs use their pinned `coverage.json` build through the
same-origin R2 proxy in `DEV_DATA_MODE=auto`; local `.naif-prepared` files are
not required for those catalogs. `DEV_DATA_MODE=local` keeps the development
manifest and local prepared-kernel route for working on unpublished output.

To inspect new or incomplete local output without any hosted substitution:

```sh
DEV_DATA_MODE=local npm run dev --workspace apps/viewer
```

This keeps local paths, skips completeness scans entirely, and lets missing
files return their normal 404s. `DEV_DATA_MODE=auto` is the default. Checks are
cached for the dev-server session; **restart Vite after generating, deleting or replacing a
product**, changing the pinned manifest, or changing these environment variables.
For quantized-mesh terrain above 4,096 tiles, prepare an immutable local build
before using automatic selection:

```sh
node scripts/validate-dev-data.mjs terrain/mars-terrain-fused
node scripts/benchmark-dev-catalogs.mjs terrain/mars-terrain-fused
```

Validation checks every tile's gzip/raw encoding and completeness with the
publisher's validator, then saves a receipt under ignored `.data-hosting/`.
No uploads or registry changes occur. A fresh catalog request checks that receipt
against all directory signatures, both manifests, and decoded-header samples;
it does not open every tile. Missing, stale or invalid receipts select the pinned
hosted product immediately, with an instruction to validate. Small pyramids keep
exhaustive inline checks, bounded to 4,096 tiles. Publishing always retains its
exhaustive validation.

Receipts apply to **immutable generated builds**. Directory additions, deletions
or replacements, manifest edits and sampled tile edits invalidate them. Arbitrary
in-place edits to other tiles cannot be detected cheaply: use local-only mode
while editing, and rerun validation after **any** tile edit before returning to
auto mode. Stop generation before validation; restart Vite after revalidating.
The benchmark reports first resolver selection separately from in-session cache
hits and local-only mode; filesystem caches may already be warm.

Direct missing-asset requests also retain Vite's existing pinned proxy fallback,
including HEAD, ranges, encoding and upstream status handling. Catalog selection
uses whole products; direct asset URLs may mix local output with the pinned build.
Use local-only mode when developing incompatible output.

## How the pieces fit

```
scripts/data-hosting/datasets.json   what is managed, and which build is pinned
scripts/publish-data.mjs             upload one build, verify it, pin it
scripts/build-hosted-catalogs.mjs    deploy time: rewrite dist/ catalogs, prune hosted data
scripts/verify-hosted-data.mjs       deploy time: smoke-test everything dist/ depends on
```

- **`datasets.json`** lists each managed product (`terrain/mars-terrain-fused`,
  `kernels/cassini`, …) with its local directory, the catalog-relative prefix it
  occupies, and a `build` id. `build: null` means unpublished.
- **Remote layout** is immutable and versioned:
  `terrain/<name>/<build>/{layer.json,<z>/<x>/<y>.terrain,manifest.json,inventory.jsonl.gz,…}`
  and `kernels/<name>-<build>/{manifest.json,<kernel files>}`.
- **Hosted catalogs** are generated at deploy time, not checked in.
  `build-hosted-catalogs.mjs` resolves every string in a built catalog against the
  catalog's own location, the way the viewer does, and rewrites only those that land
  inside a published dataset's prefix to `<DATA_BASE_URL>/<remote prefix>…`. NASA
  imagery URLs, textures and models are untouched. Hosted data is then removed from
  `dist/`, and `dist/hosted-data.json` records what the deployment depends on.
  It fails if a catalog references a dataset with no published build
  (`--allow-unpublished` overrides).
- **Deploy gate.** `.github/workflows/deploy-pages.yml` switches on the repository
  variable `DATA_BASE_URL`. Unset, the workflow behaves as before (fetch kernels
  from NAIF, ship them in the artifact). Set, it skips the NAIF fetch, rewrites the
  catalogs, and runs `verify-hosted-data.mjs` — a missing object, a size mismatch or
  a missing CORS header fails the build before anything is deployed.

## One-time setup (Cloudflare)

1. **Bucket.** Create an R2 bucket (Standard storage), e.g. `cosmolabe-data`.
2. **Custom domain.** Bucket → Settings → Custom Domains → connect e.g.
   `data.example.org` (the zone must be on Cloudflare). This puts Cloudflare's CDN
   in front of the bucket. Use the `r2.dev` URL only for smoke tests.
3. **CORS** (Bucket → Settings → CORS policy). Read-only; list your Pages origin
   and local dev, or `*` if the datasets are intentionally reusable:
   ```json
   [
     {
       "AllowedOrigins": ["https://<owner>.github.io", "http://localhost:5173"],
       "AllowedMethods": ["GET", "HEAD"],
       "AllowedHeaders": ["*"],
       "MaxAgeSeconds": 86400
     }
   ]
   ```
   The browser only needs the origin of the page (`https://<owner>.github.io`, no path).
4. **Cache rule.** Cloudflare's default cache skips extensions it doesn't know,
   and `.terrain` is one. Add a Cache Rule for the data hostname:
   *Cache eligibility: Eligible for cache*, *Edge TTL: Use cache-control header
   if present*. The objects carry `Cache-Control: public, max-age=31536000, immutable`,
   so tiles then come from the edge and don't count as R2 reads.
5. **API token.** R2 → Manage API tokens → Create: *Object Read & Write*, scoped
   to this one bucket. Note the access key id, secret and your account id.
6. **GitHub.** Repository variable `DATA_BASE_URL` = `https://data.example.org`
   — set it only after the first publish below, since the workflow then requires
   every dataset the catalogs reference to be published.

## Publishing

Credentials come from the environment (never from files in the repo):

```sh
export R2_ACCOUNT_ID=…  R2_ACCESS_KEY_ID=…  R2_SECRET_ACCESS_KEY=…  R2_BUCKET=cosmolabe-data
export DATA_BASE_URL=https://data.example.org     # used to verify the upload
```

```sh
npm run publish:data -- list
npm run publish:data -- terrain/mars-terrain-fused --build mola-hrsc-jezero-v1
npm run publish:data -- kernels/cassini --build 2026-10-02
# or, straight after rebuilding the pyramid:
scripts/build-mars-terrain/fused.sh --publish mola-hrsc-jezero-v1
```

What a publish does, in order:

1. Inventories the source directory (size, SHA-256, gzip flag per file) and
   validates it — terrain: `layer.json` format and relative `tiles` template, uniform
   tile encoding, `tileCount` in `terrain-product.json` matches the files on disk,
   sample tiles are at least a quantized-mesh header; kernels: DAF/`KPL/` headers
   match the file type (this catches an HTML error page or an LFS pointer saved
   under a kernel name). Nothing is uploaded if this fails.
2. Refuses if `<prefix>manifest.json` already exists — a completed build is
   never overwritten. Pick a new `--build` id.
3. Uploads with bounded concurrency (`--concurrency`, default 16) and retries,
   setting `Content-Type`, `Cache-Control: public, max-age=31536000, immutable`, and
   `Content-Encoding: gzip` on gzip `.terrain` tiles (not on `*.gz` kernels, which the
   viewer gunzips itself). Keys already present with the right size are skipped, so
   re-running the same command resumes an interrupted upload.
4. Uploads `inventory.jsonl.gz`, then `layer.json`, then `manifest.json` last.
   A build without `manifest.json` is incomplete and unreferenced.
5. Verifies through `DATA_BASE_URL`: manifest, `layer.json`, shallow / mid-level /
   deepest sample tiles (status, CORS for the Pages origin and localhost,
   `Content-Encoding: gzip`, immutable cache header, body is raw quantized-mesh once
   the client has inflated it), a plain non-HTML 404 for a missing object, and for
   kernels the size of every file.
6. Only then writes the build id into `datasets.json`. Commit that change; it is
   what catalogs pin. Roll back by pointing `build` at the previous id.

`--dry-run` stops after step 1. `--no-verify` / `--no-pin` upload without pinning.
Old builds are not deleted automatically; remove superseded prefixes from the
Cloudflare dashboard (or any S3 client) once nothing pins them.

`--local-dir <dir>` publishes into a directory instead of R2; the tests use it.

### Kernel manifests

`kernels/<name>-<build>/manifest.json` records, per file: filename, kernel type,
size, SHA-256, whether it is gzipped, the upstream NAIF URL (resolved from the
`scripts/fetch-*.sh` script that downloads it), the repository path for small
kernels that are committed instead of fetched, and the file's modification time
as `retrievedAt`. At manifest level it records the fetch scripts' SHA-256s and the
git commit. Coverage intervals are not computed yet (that needs CSPICE at publish
time).

Kernel sets are published as they are on disk: `kernels/generic` is the
top-level files in `apps/viewer/test-catalogs/kernels/` (leap seconds, `pck00011`,
`de440s`, asteroid, `jup348`/`sat459`), and each mission set is its own subdirectory.
Catalogs pin the dated directory, so replacing a kernel is a new build, and a
demo can't change behaviour underneath its users.

### Cube-sphere terrain and imagery (#149)

Two more directory kinds, each its own dataset and immutable prefix:

- `cube-terrain/<name>/<build>/`: `tileset.json`, the `.glb` tiles it references
  (`model/gltf-binary`), `cpu-grids.json` and its `heights/…/*.f32` grids, and
  `terrain-product.json`. Validation refuses a build whose tileset
  `asset.tilesetVersion`, grid `source.version` and product `source.version`
  differ, a content URI that is absolute or missing, a grid that is missing or
  the wrong size, or a geometry/grid tile count mismatch. `tileset.json` and
  `cpu-grids.json` upload last, before `manifest.json`. Use the product revision
  as the build id. The viewer also refuses grids whose revision differs from the
  tileset's (`TerrainManager`), so geometry and CPU queries cannot mix builds.
- `cube-imagery/<name>/<build>/`: `imagery.json` and every tile it lists, in its
  declared encoding (`image/png`, `image/jpeg` or `image/webp`).

Verification fetches both entry points and checks that they name the manifest's
revision. It then checks a shallow, a middle and the deepest `.glb` with its CPU
grid, or imagery tiles, for status, CORS, immutable caching, content type and
magic bytes or size. It also checks for a plain 404.

```sh
V=$(node -p "require('./apps/viewer/test-catalogs/data/moon-terrain-cube/cpu-grids.json').source.version")
npm run publish:data -- cube-terrain/moon-terrain-cube --build "$V" --origin https://aaronplave.com --origin http://localhost:5173
npm run publish:data -- cube-imagery/moon-imagery-cube-nac --build cube-imagery-nac-6db766f8beebcace --origin https://aaronplave.com --origin http://localhost:5173
# end to end through the hosted URLs, the deploy-time catalog rewrite and fault injection:
node scripts/capture-cube-imagery.mjs --experiments adoption --gpu --throttle 40,200 --hosted-url "$DATA_BASE_URL"
```

Without credentials, `--local-dir DIR` with `--no-verify` publishes into a
directory. `capture-cube-imagery.mjs --hosted-store DIR` then serves that
directory from another origin with the stored headers.

### Adding a dataset

Add an entry to `datasets.json` (`kind`, `name`, `localDir`, `catalogPrefix`,
`build: null`; kernel sets also list their `fetchScripts`). For a new terrain
product such as MoonFall (#48), the directory only needs to be a
`quantized-mesh-1.0` pyramid with a relative `layer.json` `tiles` template. A test
checks that every kernel/terrain path in the example catalogs belongs to a managed
dataset, so a new mission directory can't be forgotten.

## Checking a deployment

Repository examples are not included in ordinary builds. Set
`BUNDLE_TEST_CATALOGS=1` to copy them under `dist/test-catalogs/` (the Pages
build does this because it offers the Examples source). Locally, the directory
may hold gigabytes of terrain and kernels; combine the opt-in with
`HOSTED_DATA=1` to skip every dataset pinned in `datasets.json` during the copy.
`HOSTED_DATA_SKIP=<dataset-id>,…` also skips datasets that aren't pinned yet,
e.g. one that is still uploading:

```sh
(cd apps/viewer && BUNDLE_TEST_CATALOGS=1 HOSTED_DATA=1 HOSTED_DATA_SKIP=terrain/mars-terrain-fused VITE_BASE=/ npx vite build)
```

```sh
node scripts/build-hosted-catalogs.mjs --dist apps/viewer/dist --base-url "$DATA_BASE_URL"
node scripts/verify-hosted-data.mjs   --dist apps/viewer/dist --origin https://<owner>.github.io [--deep]
```

`--deep` downloads and hashes every kernel instead of comparing sizes.

The tests (`npm test`, project `scripts`) cover the HTTP behaviour against a local
server that serves stored headers the way R2 should: gzip tiles decode through
ordinary `fetch` and the real quantized-mesh decoder, and a host that drops
`Content-Encoding`, omits CORS, or answers 404 with HTML is flagged. They can't
exercise Cloudflare itself — the first real publish does, via step 5 above.

## Cost estimate

Assumptions: R2 Standard, using the rates Cloudflare publishes for R2 (storage
$0.015/GB-month after 10 GB free; Class A operations — writes and lists —
$4.50 per million after 1 M free per month; Class B — reads — $0.36 per million
after 10 M free; **no egress charge**). Check the current pricing page before
relying on these numbers.

| Item | Size / count | Monthly cost |
|---|---|---|
| Mars fused terrain (one build) | ~5.9 GB, ~711 k objects | within the free 10 GB |
| Pinned kernel sets | ~1.1 GB, tens of objects | within the free 10 GB |
| Moon terrain (#48, today) | ~0.6 GB | within the free 10 GB |
| **Storage today** | **~7.6 GB** | **$0** |
| First publish of the terrain | ~711 k Class A | $0 (inside 1 M free) |
| A second terrain build in the same month | +~711 k Class A, +5.9 GB stored | ≈ $2 one-off (Class A overage) + ≈ $0.05/month while both builds are kept |
| Reads | a session near Jezero fetches hundreds to a few thousand tiles; CDN-cached hits don't reach R2 | $0 until >10 M uncached reads/month, then $0.36 per extra million |
| Egress | — | $0 |

So the steady-state bill is effectively zero; the things that move it are keeping
many superseded 6 GB terrain builds (delete old prefixes) and republishing the
pyramid several times a month. A custom domain on Cloudflare adds no charge on
the free plan.

## Not in this change / follow-ups

- **Packed archives** (PMTiles-style, per-zoom bundles) are deliberately not part
  of the first implementation: they need a range-request loader and change the
  quantized-mesh path. Measure first — full upload duration, request count and
  bytes for orbit-to-ground views, CDN hit rate, refinement latency — and only then
  consider several spatial/versioned archives.
- **Imagery** (`imagery/<dataset>/<build>/…`) has a reserved place in the layout but
  no managed dataset yet; the catalogs still use NASA's tile services.
- **Catalog assets via LFS** (textures, models; tens of MB) stay in the Pages
  artifact.
- **Kernel coverage intervals** in the kernel manifests.
- **Moving the whole Examples catalog/index to the host** can use the existing
  catalog-source mechanism ([catalog-sources.md](catalog-sources.md)) later.

### Local-only experiments

A dataset with `localOnly: true` remains available to the Vite development
server, but its `catalogPrefix` and explicitly listed `catalogs` (paths relative
to the test-catalog root) are excluded from deployment bundles in both local-data
and hosted-data modes. The hosted rewriter also removes these files when run on
a previously copied catalog tree. Keep `build: null` until publication is
explicitly intended. References from other catalogs still fail strict hosted
validation while the dataset is unpublished; this is not a global unpublished
dataset exemption. The bounded Jezero cube product uses this scope.

## Streamed SPICE datasets

The viewer and catalog are static Pages files. The R2/CDN build contains one
coverage manifest and independently compressed objects. Kernel evaluation
remains in the browser. Keep developer manifest paths and Vite's NAIF
middleware out of hosted catalogs.

For a new mission, select versioned compatible SPKs, CKs, LSK, FK, SCLK, PCK
and instrument files and record their upstream provenance. Put them in the
mission's eager catalog or a small separate ordered inventory catalog.
Furnish order controls both state and attitude precedence. Index that order
offline and prepare a product directory.

```sh
npm run build
node scripts/build-kernel-manifest.mjs path/to/eager.json \
  --baseline mission-long.bsp --out /tmp/mission-indexed.json
node scripts/prepare-streamed-kernels.mjs --manifest /tmp/mission-indexed.json \
  --publication-dir /tmp/mission-product
```

The index records decoded size, hash and native coverage. Keep unsupported
kernel types intact and baseline, and omit meta-kernels after expanding them
into their ordered contents. Enable splitting only for validated CK products
using whole type-3 segments. Optional render-only overview geometry can use
`scripts/build-cassini-overview.ts --manifest … --target … --frame …
--phases … --out-dir …`. Each phase supplies its output `file`, `center`,
UTC `start` and `end`, and midpoint `toleranceKm`. Choose overlap and seam epochs to compare against
the original eager pool, and include positions, a configured pointing frame
and a supported search. Packaging records exact decoded and transfer identities
and original CK provenance. The Cassini original index pins archival paths and
sizes for historical objects. Preparation records the decoded hash on first
ingestion where an upstream hash was unavailable.

Register the dataset as `streamed-kernels`, with a separate local product
directory, catalog association and `build: null`. Configure the catalog
with its attitude dependencies as described in [Kernel residency](kernel-residency.md).
Use an immutable version for each complete product. The publisher validates
the local coverage inventory, kernel headers and decoded hashes, resumes
bounded uploads and uploads the coverage manifest after its objects. Before
pinning, it verifies the encoded identity of every uploaded object over HTTP
and leaves a compact receipt in `.data-hosting/`. Ordinary deploys check the
coverage manifest and selected objects. Preserve the prior build and revert
its registry pin if you need to roll back.

For Cassini, generate the source manifest from the pinned annual NAIF
meta-kernels as described in [Cassini archive SPK validation](validation/cassini-archive-spks.md).
Reuse the NAIF and prepared caches. Allow space for the original archive
and the complete staged compressed product. The prepared product stays
outside the Pages artifact and git.
Set `cassini_build` to a new immutable build ID before publishing. The shape step adds the Enceladus and Rhea DSKs (from
`kernels/saturn-moon-shapes`, byte for byte) as baseline kernels after the
frame kernels, in the development manifests too; `cassini-v3` is the first
build with them.

```sh
node scripts/prepare-cassini-mission-kernels.mjs --fetch \
  --manifest "$work_dir/coverage.json" \
  --publication-dir apps/viewer/.naif-publication/cassini-mission
node_modules/.bin/jiti scripts/check-prepared-ck-chunks.ts \
  --manifest apps/viewer/.naif-publication/cassini-mission/coverage.json
node scripts/add-cassini-shape-kernels.mjs \
  --publication-dir apps/viewer/.naif-publication/cassini-mission
node scripts/check-kernel-manifest-facts.mjs \
  apps/viewer/.naif-publication/cassini-mission/coverage.json
node scripts/publish-data.mjs streamed-kernels/cassini-mission \
  --build "$cassini_build" --concurrency 4 --no-pin
```

`check-kernel-manifest-facts.mjs` fails if any SPK lacks its `spk` chains or any
CK its `ck` structures and base frames (#361): without them a search's frame
closure selects every attitude kernel that can reach its window. Run it on the
published `coverage.json` URL too before pinning. Rebuild the v1 source
manifest (`scripts/build-cassini-mission-manifest.mjs`) before the archive SPK
build: the archive build takes its CK entries, and their facts, from it.

Run the existing annual-meta-kernel precedence check for representative
cruise, tour and finale dates before promotion. Provide the normal R2 publisher
credentials and `DATA_BASE_URL` in the publishing environment. Serve explicit
`.gz` objects as `application/octet-stream` or `application/gzip` without
`Content-Encoding`, with ETags, immutable cache headers, GET/HEAD CORS and
Timing-Allow-Origin for the app origin. The hosted build rewrites the catalog
to the pinned `coverage.json`. It leaves Cassini out of public discovery
until the registry has a verified build. Check the candidate in the viewer
from its Pages origin, then record the new build in the registry. Retain
the previous immutable build for rollback.

For [LRO Full Mission](lro-mission.md), finish the incremental reduction and
build a complete publication under `apps/viewer/.naif-publication/lro-mission`.
The publisher refuses partial products. Use a new immutable build ID, run the
dry run, then upload and verify the product to pin it in the registry.

```sh
lro_build=lro-v1
node scripts/publish-data.mjs streamed-kernels/lro-mission --build "$lro_build" --dry-run
node scripts/publish-data.mjs streamed-kernels/lro-mission --build "$lro_build"
npm --prefix apps/viewer run build
node scripts/build-hosted-catalogs.mjs
```

Hosted LRO discovery is enabled by the verified build pin. Hosted catalogs drop
the local Vite native-attitude route. A dataset may declare
`nativeArchiveMirror`, an HTTPS prefix backed by the existing archive. Serve
206 responses with `Content-Range` exposed to the app origin for those
requests. Only the prepared kernels and native segment indexes belong in the
streamed publication. Roll back to **LRO at the Moon** (`lro-moon.json`) or
remove the full-mission build pin before generating hosted catalogs.
