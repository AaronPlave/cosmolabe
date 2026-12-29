#!/usr/bin/env node
/**
 * Layer 4 — headless visual regression for the cosmolabe viewer.
 *
 * Drives the live viewer in headless Chromium (real shaders, software WebGL via
 * SwiftShader = deterministic across machines), seeks to a fixed epoch, applies
 * named catalog viewpoints, captures one synchronous frame each via the
 * `window.__cosmolabe` test hook (loader.ts, gated behind `?test=1`), and
 * pixel-diffs against committed golden PNGs. Catches render-only regressions the
 * numeric layers can't see — ring-plane tilt, triaxial-ellipsoid (oblateness)
 * scaling, texture/material orientation.
 *
 * Nightly CI runs a curated VR_SCENES subset with committed goldens, a
 * full package + viewer build, and sparse LFS-backed SPICE test kernels.
 * Broader scenes can still be run manually; CI never rewrites goldens.
 *
 * Usage:
 *   npx playwright install chromium              # once, fetches the browser
 *   node scripts/visual-regression.mjs           # builds, then compares (fails on drift)
 *
 * The build is part of the run. A production viewer build resolves
 * `@cosmolabe/*` to each package's `dist/` (the `exports` map only points at
 * `src` under the `development` condition), so a stale `packages/<pkg>/dist` makes
 * this gate quietly photograph library code that is not the code under test —
 * which is how the two cassini-soi goldens came to encode a frame no version of
 * this codebase produces. `vitest` does not share the hazard; it resolves `src`.
 *
 * Env:
 *   CL_VIEWER_URL             use an already-running server instead of building + spawning `vite preview`
 *   VR_SKIP_BUILD=1           trust the existing build (fast iteration only — see above)
 *   VR_SCENES                comma-separated catalog names to select a curated subset
 *   UPDATE_VISUAL_GOLDENS=1   rewrite goldens that already exist
 *   CREATE_VISUAL_GOLDENS=1   write goldens that do not exist yet (separate flag on purpose:
 *                             a renamed scene or viewpoint must not self-baseline)
 *   VR_THRESHOLD              pixelmatch per-pixel threshold (default 0.1)
 *   VR_MAX_DIFF               max fraction of differing pixels before failing (default 0.005 = 0.5%)
 *   VR_STREAM_SETTLE_MS       extra wait after the initial assets have settled, for content that
 *                             streams in later (terrain tiles) — NOT a stand-in for asset loading,
 *                             which is now awaited explicitly (default 500)
 *   VR_ASSET_TIMEOUT_MS       how long to wait for the initial models + textures (default 180000)
 *   VR_SOLAR_EXPOSURE=fixed|paired  opt-in reference suite, namespaced goldens; the default suite is unchanged
 *   VR_CAPTURE_ONLY=1        save checked PNG/JSON smoke evidence without comparing/creating goldens
 *   VR_OUTPUT_DIR            capture evidence directory
 *   VR_HARDWARE=1            use native GPU instead of SwiftShader (recorded in metadata)
 *   CL_CHROMIUM              optional browser executable path
 *   VR_INK_LEVEL              luminance above which a pixel counts as drawn, 0-255 (default 24)
 */
import { checkExposureMetadata } from './lib/exposure-capture.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = join(__dirname, '..');
const VIEWER = join(REPO, 'apps/viewer');
const EXPOSURE = process.env.VR_SOLAR_EXPOSURE;
if (EXPOSURE && !['fixed', 'paired'].includes(EXPOSURE)) throw new Error('VR_SOLAR_EXPOSURE must be fixed or paired');
const CAPTURE_ONLY = process.env.VR_CAPTURE_ONLY === '1';
const GOLDEN_DIR = join(VIEWER, 'test-screenshots/__goldens__');
const OUT_DIR = process.env.VR_OUTPUT_DIR ?? join(VIEWER, 'test-screenshots');
const DIST_HTML = join(VIEWER, 'dist/index.html');

const UPDATE = process.env.UPDATE_VISUAL_GOLDENS === '1';
const CREATE = process.env.CREATE_VISUAL_GOLDENS === '1';
const THRESHOLD = Number(process.env.VR_THRESHOLD ?? 0.1);
const MAX_DIFF_FRAC = Number(process.env.VR_MAX_DIFF ?? 0.005);
// Capture used to sleep a flat six seconds after scene-ready and hope the
// models and textures had arrived. They are now awaited through the viewer's
// initial-asset gate (`__cosmolabe.assetsReady`), so this is only the
// streaming-only tail: content that keeps arriving after that gate, i.e. 3D
// Tiles terrain. None of the scenes below use terrain, so it is small.
const STREAM_SETTLE_MS = Number(process.env.VR_STREAM_SETTLE_MS ?? 500);
const ASSET_TIMEOUT_MS = Number(process.env.VR_ASSET_TIMEOUT_MS ?? 180000);
const INK_LEVEL = Number(process.env.VR_INK_LEVEL ?? 24);
const PROFILE = process.env.VR_PROFILE === '1';
const VIEWPORT = { width: 1024, height: 768 };
const PORT = 4173;

/**
 * Scenes to capture. `catalog` is the viewer demo name (test-catalogs/<name>.json),
 * `viewpoints` are catalog-defined viewpoint names chosen to expose fragile
 * geometry. Ring Plane View is the marquee ring-tilt guard; the oblate Saturn
 * disk in SOI guards triaxial-ellipsoid scaling.
 *
 * A scene may also carry:
 *   script  a cosmolabe script (docs/scripting.md) run after the settle, to
 *           compose a view the catalog does not define. `wait` is rejected —
 *           see runSceneScript below.
 *   label   the golden's filename stem, when the catalog name is not
 *           descriptive enough. Defaults to the catalog name, so every golden
 *           committed before this option existed keeps its name.
 *
 * Adding one is a hand procedure, not a code change: see the "Scripted
 * visual-regression scenes" section of docs/scripting.md. A scene added without
 * walking through it either self-baselines whatever the code happened to do, or
 * draws too little ink for any change to fail it.
 */
const SCENES = [
  { catalog: 'atmosphere-saturn-shadow', viewpoints: ['Clouds and shadows'] },
  { catalog: 'atmosphere-earth-eclipse', viewpoints: ['Whole disc'] },
  { catalog: 'atmosphere-earth-textured', viewpoints: ['Whole disc', 'Orbit 400 km'] },
  { catalog: 'atmosphere-mars-textured', viewpoints: ['Whole disc', 'Orbit 400 km'] },
  { catalog: 'atmosphere-earth', viewpoints: ['Surface zenith', 'Surface horizon', 'Ascent 50 km', 'Orbit 400 km', 'Whole disc'] },
  { catalog: 'atmosphere-earth-twilight', viewpoints: ['Sunward horizon', 'Terminator disc'] },
  { catalog: 'atmosphere-earth-dusk', viewpoints: ['Sunward horizon'] },
  { catalog: 'atmosphere-mars', viewpoints: ['Surface zenith', 'Surface horizon', 'Orbit 400 km', 'Whole disc'] },
  { catalog: 'cassini-soi', viewpoints: ['SOI (2004-07-01)', 'Ring Plane View'] },
  // Earth + Moon is the SPICE-free scene: both bodies are Keplerian and no
  // kernel is furnished, so it is the visual counterpart to core's
  // `analytical-no-spice` fingerprint. Its `defaultTime` is deliberately far
  // from the elements' own J2000 epoch, because at epoch == J2000 the
  // propagation is the identity and the scene could not see an epoch bug at
  // all; 24 years out, the lit hemisphere and the terminator both depend on
  // where the epoch math puts Earth.
  //
  // Only the close view is captured. The catalog's wide 'Lunar Orbit'
  // viewpoint gets both bodies in frame, which is what the scene's name
  // promises, but measured it draws 0.34% ink against a 0.50% budget — less
  // than the budget, so no change to it could ever fail. That is the same
  // defect the scene's original golden had (0.14% ink, 99.86% black), and
  // adding a second powerless capture would not fix it.
  { catalog: 'earth-moon', viewpoints: ['Earth Close'] },
  // The OEM ingest demo. Worth a scene of its own for a reason the numeric
  // layers can't cover: the OEM body's file is fetched by the *viewer's*
  // pre-fetch pass (collectDataRefs) because CatalogLoader's resolveFile is
  // synchronous, and that pass only runs in the browser. If it ever stops
  // recognizing the OEM trajectory type, the body silently degrades to a fixed
  // point at Saturn's centre — a scene that still loads and looks nearly right.
  // Here that shows up as the cyan arc vanishing.
  { catalog: 'oem-ingest', viewpoints: [] },
];
// Deliberately separate from the established legacy regression suite.
const referenceScenes = [
  { catalog: 'atmosphere-earth', viewpoints: ['Surface horizon', 'Orbit 400 km'] },
  { catalog: 'atmosphere-mars-twilight', viewpoints: ['Sunward horizon'] },
  { catalog: 'atmosphere-titan', viewpoints: ['Whole disc', 'Surface horizon'] },
];
const availableScenes = EXPOSURE ? referenceScenes : SCENES;
const requestedScenes = process.env.VR_SCENES?.split(',').map((name) => name.trim());
const selectedScenes = requestedScenes
  ? availableScenes.filter((scene) => requestedScenes.includes(scene.catalog))
  : availableScenes;
const unknownScenes = requestedScenes?.filter((name) => !availableScenes.some((scene) => scene.catalog === name)) ?? [];
if (unknownScenes.length || selectedScenes.length === 0) {
  console.error(`[visual-regression] Invalid VR_SCENES: ${unknownScenes.join(', ') || '(empty selection)'}.`);
  console.error(`[visual-regression] Available scenes: ${availableScenes.map((scene) => scene.catalog).join(', ')}`);
  process.exit(2);
}

async function loadPlaywright() {
  try {
    return (await import('playwright')).chromium;
  } catch {
    console.error(
      '\n[visual-regression] Playwright not installed. Run:\n' +
        '  npm --prefix apps/viewer i -D playwright pixelmatch pngjs\n' +
        '  npx playwright install chromium\n',
    );
    process.exit(2);
  }
}

async function loadDiffers() {
  const pixelmatch = (await import('pixelmatch')).default;
  const { PNG } = await import('pngjs');
  return { pixelmatch, PNG };
}

/** Run a command to completion, failing the whole gate if it does. */
function run(label, cmd, args, env) {
  console.log(`[visual-regression] ${label}: ${cmd} ${args.join(' ')}`);
  const res = spawnSync(cmd, args, { cwd: REPO, stdio: 'inherit', env: { ...process.env, ...env } });
  if (res.status !== 0) {
    console.error(`\n[visual-regression] ${label} failed (exit ${res.status}). Nothing was compared.`);
    process.exit(2);
  }
}

/**
 * Build the packages and then the viewer.
 *
 * Both halves matter. `apps/viewer`'s `build` is only `vite build`, and a
 * production build reads `@cosmolabe/*` from each package's `dist/` — so
 * skipping the `tsc --build` leaves the bundle carrying whatever those `dist`
 * directories last happened to hold. The viewer is built with `VITE_BASE`
 * cleared so the emitted asset paths are root-relative and match the
 * `vite preview` this script spawns; a Pages build (`VITE_BASE=/cosmolabe/`)
 * hard-codes `/cosmolabe/assets/...`, which preview answers with the SPA
 * fallback `index.html` — a 200 with `Content-Type: text/html` where the
 * browser wanted a module script, so the app never boots at all.
 */
function buildEverything() {
  run('build packages', 'npm', ['run', 'build'], {});
  run('build viewer', 'npm', ['--prefix', 'apps/viewer', 'run', 'build'], {
    VITE_BASE: '',
    BUNDLE_TEST_CATALOGS: '1',
  });
}

/**
 * The base path `dist/index.html` was built for, read back off its own asset
 * URLs. `vite preview` computes its base from `VITE_BASE` independently of
 * whatever the committed build used, so the two can disagree silently; passing
 * this back in as `VITE_BASE` keeps them consistent no matter who built `dist`.
 */
function distBase() {
  if (!existsSync(DIST_HTML)) {
    console.error(
      `\n[visual-regression] No build at ${DIST_HTML}.\n` +
        '  Run without VR_SKIP_BUILD, or build by hand:\n' +
        '    npm run build && npm --prefix apps/viewer run build\n',
    );
    process.exit(2);
  }
  const html = readFileSync(DIST_HTML, 'utf8');
  const m = html.match(/(?:src|href)="([^"]*?)assets\//);
  const prefix = m?.[1] ?? '/';
  // A relative prefix ('./assets/…') is served fine from any base; treat it as root.
  return prefix.startsWith('/') ? prefix : '/';
}

function startPreview(base) {
  const child = spawn(
    'npm',
    ['--prefix', 'apps/viewer', 'run', 'preview', '--', '--port', String(PORT), '--strictPort'],
    // `vite preview` reads `base` from vite.config.ts, which reads VITE_BASE.
    // Hand it the base the build actually used.
    // Its own process group: `npm run preview` leaves `vite preview` as a
    // grandchild, which killing npm alone does not stop. A surviving server
    // kept this script alive after a passing run (a failure exits explicitly).
    { cwd: REPO, stdio: 'pipe', env: { ...process.env, VITE_BASE: base }, detached: true },
  );
  return { child, url: `http://localhost:${PORT}` };
}

async function waitForServer(url, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`viewer server did not come up at ${url}`);
}

function dataUrlToPng(PNG, dataUrl) {
  const b64 = dataUrl.replace(/^data:image\/png;base64,/, '');
  return PNG.sync.read(Buffer.from(b64, 'base64'));
}

/**
 * Fraction of the frame that is drawn on at all.
 *
 * These scenes are mostly empty space, and a fraction-of-frame diff budget says
 * nothing without knowing how much there was to differ. `earth-moon`'s original
 * golden was 99.86% black: 0.14% ink against a 0.5% budget, so no change to it
 * could ever have exceeded the budget and the scene had been passing since it
 * was added without testing anything. It is also the number that catches an
 * under-populated capture — a frame photographed before its trajectory caches
 * filled has a fraction of the ink of the same scene rendered whole, which is
 * the defect the cassini-soi goldens turned out to encode.
 */
function inkFrac(png) {
  let n = 0;
  for (let i = 0; i < png.width * png.height; i++) {
    const o = i * 4;
    if (png.data[o] > INK_LEVEL || png.data[o + 1] > INK_LEVEL || png.data[o + 2] > INK_LEVEL) n++;
  }
  return n / (png.width * png.height);
}

/**
 * Run a scene script in the page, refusing anything that depends on wall-clock.
 *
 * `forbidWait` is not a convenience. `wait` is a wall-clock settle, and a
 * golden composed with one is a coin flip: at Saturn orbit insertion Cassini
 * covers 29.8 km/s, so the 6 s settle this harness already takes drifted the
 * scene ~180 km — which is why `loader.ts` freezes the clock in TEST_MODE at
 * all. The rejection happens in the page, through the same parser the language
 * uses, so the error names the line rather than guessing at one.
 *
 * The hook throws on the first failing statement. That matters more here than
 * anywhere: a half-applied scene still renders, still looks plausible, and this
 * script's whole job is deciding whether a picture is right.
 */
async function runSceneScript(page, source) {
  return page.evaluate(
    ([src]) => window.__cosmolabe.runScript(src, { forbidWait: true }),
    [source],
  );
}

async function main() {
  const chromium = await loadPlaywright();
  const { pixelmatch, PNG } = await loadDiffers();

  mkdirSync(GOLDEN_DIR, { recursive: true });
  mkdirSync(OUT_DIR, { recursive: true });

  let server = null;
  let baseUrl = process.env.CL_VIEWER_URL;
  let basePath = '/';
  if (!baseUrl) {
    if (process.env.VR_SKIP_BUILD !== '1') buildEverything();
    basePath = distBase();
    if (basePath !== '/') {
      console.log(`[visual-regression] dist was built for base "${basePath}"; serving preview there to match.`);
    }
    server = startPreview(basePath);
    baseUrl = server.url;
    await waitForServer(baseUrl + basePath.slice(1));
  }

  const browser = await chromium.launch({ executablePath: process.env.CL_CHROMIUM,
    args: process.env.VR_HARDWARE === '1' ? [] : ['--use-gl=swiftshader', '--ignore-gpu-blocklist'] });
  const failures = [];
  const warnings = [];
  try {
    const ctx = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    // Required kernels: the viewer only warns when one fails to furnish and then
    // builds the scene without it, and `vite preview` answers a missing file with
    // a 200 index.html. Either way the capture would be of an incomplete scene.
    let kernelFailures = [];
    const KERNEL_FILE = /\.(bsp|bc|bpc|tpc|pck|tf|tls|tsc|ti|tm|bds)(\.gz)?$/i;
    page.on('console', (m) => {
      if (m.type() === 'error') console.error('[page]', m.text());
      // loader.ts: `[Cosmolabe] Failed to load <kernel name>: <error>`. Other
      // "Failed to load" warnings (models, maps) are covered by assetSummary.
      const furnish = m.type() === 'warning' && /^\[Cosmolabe\] Failed to load (\S+):/.exec(m.text());
      if (furnish && KERNEL_FILE.test(furnish[1])) kernelFailures.push(m.text().split('\n')[0].replace('[Cosmolabe] ', ''));
    });

    // A build problem and a scene regression used to be indistinguishable: both
    // showed up as a 120 s `waitForFunction` timeout. Fail on the HTTP response
    // instead, naming the URL, the moment it arrives.
    let httpFailures = [];
    let onFatalHttp = null;
    page.on('response', (res) => {
      const type = res.request().resourceType();
      const status = res.status();
      const ctype = (res.headers()['content-type'] ?? '').split(';')[0];
      const path = new URL(res.url()).pathname;
      if (KERNEL_FILE.test(path) && (status >= 400 || ctype === 'text/html')) {
        kernelFailures.push(`${status} ${ctype || 'no content-type'} for kernel ${path}`);
      }
      // A base-path mismatch does NOT show up as a 404. `vite preview` answers
      // an unknown path with the SPA fallback, so a request for
      // `/cosmolabe/assets/index-*.js` comes back 200 `text/html` — 680 bytes of
      // index.html where the browser wanted a module script. That is the exact
      // signature, and diagnosing it is worth more than the status code alone:
      // it is what cost an entire debugging session before this check existed.
      const servedHtmlForCode =
        status < 400 && (type === 'script' || type === 'stylesheet') && ctype === 'text/html';
      if (status < 400 && !servedHtmlForCode) return;
      const fatal = servedHtmlForCode || type === 'document' || type === 'script' || type === 'stylesheet';
      const rec = { status, url: res.url(), type, ctype, fatal, servedHtmlForCode };
      httpFailures.push(rec);
      if (fatal && onFatalHttp) onFatalHttp(rec);
    });
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(String(err)));

    for (const { scene, mode } of selectedScenes.flatMap(scene =>
      (EXPOSURE === 'paired' ? ['legacy', 'fixed'] : [EXPOSURE ?? 'legacy']).map(mode => ({ scene, mode })))) {
      console.log(`\n[scene] ${scene.catalog}`);
      // Every scene shares one page. Unload the previous scene before clearing
      // its errors: a scene that failed early (and was skipped with `continue`)
      // keeps rendering until the next navigation commits, so its render-loop
      // errors used to be charged to whichever scene came next.
      await page.goto('about:blank').catch(() => {});
      httpFailures = [];
      kernelFailures = [];
      pageErrors.length = 0;
      // Early exits below keep this scene's own page errors with its failure.
      const withPageErrors = (message) =>
        pageErrors.length ? `${message}\n    page errors: ${pageErrors.slice(0, 3).join(' | ')}` : message;

      const sceneUrl = `${baseUrl}${basePath}?catalog=${encodeURIComponent(`test-catalogs/${scene.catalog}`)}&test=1${mode === 'fixed' ? '&solarExposure=fixed' : ''}`;

      // Armed BEFORE `goto`, not after. The failure this exists to catch — the
      // entry script answered with 404 or with the SPA fallback — happens during
      // the navigation itself, so a handler installed afterwards sees nothing
      // and the run still pays the full ready timeout to learn nothing.
      const fatalHttp = new Promise((_, reject) => {
        onFatalHttp = (rec) =>
          reject(
            new Error(
              rec.servedHtmlForCode
                ? `the server answered the ${rec.type} request ${rec.url} with ${rec.status} ${rec.ctype} — ` +
                  `that is the SPA fallback, so dist and the preview server disagree about the base path. ` +
                  `dist/index.html asks for "${distBase()}"; this run served "${basePath}". ` +
                  `Rebuild with VITE_BASE cleared (this script does that unless VR_SKIP_BUILD=1 or CL_VIEWER_URL is set).`
                : `${rec.status} on ${rec.type} ${rec.url} — the app cannot boot`,
            ),
          );
      });
      // Nothing awaits `fatalHttp` until the race below, and a rejection with no
      // handler is a process-level warning (a fatal error on some Node configs).
      fatalHttp.catch(() => {});
      try {
        await Promise.race([
          page
            .goto(sceneUrl, { waitUntil: 'load' })
            .then(() => page.waitForFunction(() => window.__cosmolabe?.ready === true, null, { timeout: 120000 })),
          fatalHttp,
        ]);
      } catch (err) {
        onFatalHttp = null;
        // Say which of the two it was. "Never loaded" and "never became ready"
        // want completely different fixes.
        const diag = await page
          .evaluate(() => ({
            hook: typeof window.__cosmolabe,
            canvas: !!document.querySelector('canvas'),
            readyState: document.readyState,
          }))
          .catch(() => ({ hook: 'unknown', canvas: false, readyState: 'unknown' }));
        const fatal = httpFailures.filter((f) => f.fatal);
        const lines = [`${scene.catalog}: scene never became ready — ${err.message}`];
        if (fatal.length) {
          lines.push(
            `    the app never loaded: ${fatal.map((f) => `${f.status} ${f.url}`).join(', ')}`,
            `    if those URLs carry a base prefix the server does not serve, dist and preview disagree —` +
              ` rebuild with VITE_BASE cleared (this script does that for you unless VR_SKIP_BUILD=1)`,
          );
        } else if (diag.hook === 'undefined' && !diag.canvas) {
          lines.push(`    the app never loaded: no canvas and no test hook (document.readyState=${diag.readyState})`);
        } else {
          lines.push(`    the app loaded (canvas=${diag.canvas}, hook=${diag.hook}) but the scene did not initialize`);
        }
        if (pageErrors.length) lines.push(`    page errors: ${pageErrors.slice(0, 3).join(' | ')}`);
        failures.push(lines.join('\n'));
        continue;
      }
      onFatalHttp = null;

      // Wait for the catalog's initial models and textures — the viewer flips
      // this once every one of them has loaded or failed, so a capture is of the
      // dressed scene, not of placeholder spheres that a settle delay happened
      // to outlast.
      let assetSummary = null;
      try {
        await page.waitForFunction(() => window.__cosmolabe?.assetsReady === true, null, {
          timeout: ASSET_TIMEOUT_MS,
        });
        assetSummary = await page.evaluate(() => window.__cosmolabe.assetSummary);
      } catch (err) {
        const progress = await page
          .evaluate(() => window.renderer?.assets?.progress ?? null)
          .catch(() => null);
        failures.push(withPageErrors(
          `${scene.catalog}: initial assets never settled — ${err.message}` +
            (progress ? `\n    ${progress.settled}/${progress.total} assets settled` : ''),
        ));
        continue;
      }
      // A nightly golden is not valid if the scene rendered without all its
      // initial models/textures. Preserve the old warning for local exploration,
      // but fail closed when GitHub Actions uses the harness as a correctness gate.
      const strictAssets = process.env.CI === 'true';
      if (strictAssets && !assetSummary) {
        failures.push(`${scene.catalog}: missing initial asset summary in CI`);
        continue;
      }
      if (assetSummary && (assetSummary.failed > 0 || assetSummary.timedOut)) {
        const message =
          `${scene.catalog}: ${assetSummary.failed} initial asset(s) failed` +
          (assetSummary.timedOut ? ` and ${assetSummary.stillPending.length} timed out` : '') +
          `: ${assetSummary.failures.slice(0, 5).map((f) => `${f.owner}/${f.role}`).join(', ')}`;
        if (strictAssets) {
          failures.push(withPageErrors(message));
          continue;
        }
        warnings.push(message);
      }
      if (kernelFailures.length) {
        failures.push(withPageErrors(
          `${scene.catalog}: ${kernelFailures.length} required kernel(s) missing — the scene would draw without them:` +
            kernelFailures.slice(0, 5).map((k) => `\n    ${k}`).join('') +
            '\n    in CI, node scripts/ci/fetch-scene-kernels.mjs provides them from the pinned hosted builds',
        ));
        continue;
      }
      await page.waitForTimeout(STREAM_SETTLE_MS);

      if (scene.script) {
        try {
          await runSceneScript(page, scene.script);
        } catch (err) {
          failures.push(withPageErrors(`${scene.catalog}: scene script failed — ${String(err).split('\n')[0]}`));
          continue;
        }
        // Settle again. The script may have moved the clock and the camera, and
        // terrain and textures for wherever it went need the same budget the
        // initial load got — the first settle says nothing about the second view.
        await page.waitForTimeout(STREAM_SETTLE_MS);
      }

      const nonFatal = httpFailures.filter((f) => !f.fatal);
      if (nonFatal.length) {
        warnings.push(
          `${scene.catalog}: ${nonFatal.length} non-fatal HTTP failure(s), which can silently thin the scene: ` +
            nonFatal.slice(0, 5).map((f) => `${f.status} ${f.url}`).join(', '),
        );
      }

      const viewpoints = scene.viewpoints.length ? scene.viewpoints : [null];
      for (const vp of viewpoints) {
        const label = `${EXPOSURE ? `${mode}--` : ''}${scene.label ?? scene.catalog}${vp ? `--${vp}` : ''}`.replace(/[^\w.-]+/g, '_');
        let dataUrl;
        try {
          const result = await page.evaluate(([name, profile]) => {
            const times = [];
            let png = '';
            for (let i = 0; i < (profile ? 7 : 1); i++) {
              const start = performance.now();
              png = window.__cosmolabe.capture(name ?? undefined);
              times.push(performance.now() - start);
            }
            const gl = window.renderer.renderer.getContext();
            const debug = gl.getExtension('WEBGL_debug_renderer_info');
            return { png, times, metadata: window.__cosmolabe.getExposureMetadata(),
              gpu: debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER) };
          }, [vp, PROFILE]);
          checkExposureMetadata(result.metadata, mode === 'fixed' ? 'fixed' : 'automatic');
          if (EXPOSURE && (assetSummary?.failed > 0 || assetSummary?.timedOut)) {
            throw new Error('Reference capture requires all initial assets');
          }
          if (EXPOSURE || CAPTURE_ONLY) {
            writeFileSync(join(OUT_DIR, `${label}.json`), JSON.stringify({
              catalog: scene.catalog, viewpoint: vp, viewport: VIEWPORT, deviceScaleFactor: 1,
              exposure: result.metadata, gpu: result.gpu, captureReadbackMs: result.times,
              assets: assetSummary,
            }, null, 2) + '\n');
          }
          dataUrl = result.png;
          if (PROFILE) {
            const samples = result.times.slice(1).sort((a, b) => a - b);
            const median = (samples[2] + samples[3]) / 2;
            console.log(`  ${label}: capture + GPU readback median ${median.toFixed(1)} ms (6 warm frames)`);
          }
        } catch (err) {
          // The capture hook throws on a viewpoint it cannot resolve. It used to
          // ignore the failure and photograph whatever the camera was already
          // looking at, which combined with self-baselining turned a typo into a
          // confidently-committed wrong picture.
          failures.push(`${label}: capture failed — ${String(err).split('\n')[0]}`);
          continue;
        }
        const actual = dataUrlToPng(PNG, dataUrl);
        const actualInk = inkFrac(actual);
        if (CAPTURE_ONLY) {
          // Smoke evidence is explicitly not a newly accepted golden.
          if (actualInk <= MAX_DIFF_FRAC) {
            failures.push(`${label}: empty/powerless smoke capture (${actualInk})`);
          } else {
            writeFileSync(join(OUT_DIR, `${label}.png`), PNG.sync.write(actual));
            console.log(`  captured ${label} (${(actualInk * 100).toFixed(2)}% ink)`);
          }
          continue;
        }
        const goldenPath = join(GOLDEN_DIR, `${label}.png`);
        const exists = existsSync(goldenPath);

        if (actualInk <= MAX_DIFF_FRAC) {
          failures.push(
            `${label}: capture draws only ${(actualInk * 100).toFixed(2)}% ink, below the ` +
              `${(MAX_DIFF_FRAC * 100).toFixed(2)}% diff budget. Refusing to compare or write a powerless image.`,
          );
          continue;
        }

        if (!exists && !CREATE) {
          // Writing this file and exiting 0 is how a renamed scene or viewpoint
          // used to promote its new picture to the truth, with no diff and no
          // warning. Creating a golden is now its own decision.
          failures.push(
            `${label}: no golden at ${goldenPath} (drew ${(actualInk * 100).toFixed(2)}% ink).\n` +
              '    If this scene is new, create it deliberately: CREATE_VISUAL_GOLDENS=1\n' +
              '    If it is not, a scene or viewpoint has been renamed and the old golden is now orphaned.',
          );
          continue;
        }
        if (UPDATE || !exists) {
          if (UPDATE && exists) {
            const previousInk = inkFrac(PNG.sync.read(readFileSync(goldenPath)));
            if (actualInk < previousInk * 0.25) {
              failures.push(`${label}: capture ink fell from ${(previousInk * 100).toFixed(2)}% to ` +
                `${(actualInk * 100).toFixed(2)}%; refusing to replace a likely unloaded scene.`);
              continue;
            }
          }
          writeFileSync(goldenPath, PNG.sync.write(actual));
          console.log(`  ${exists ? 'wrote' : 'created'} golden ${label}.png (${(actualInk * 100).toFixed(2)}% ink)`);
          continue;
        }

        const golden = PNG.sync.read(readFileSync(goldenPath));
        if (golden.width !== actual.width || golden.height !== actual.height) {
          failures.push(`${label}: size ${actual.width}x${actual.height} != golden ${golden.width}x${golden.height}`);
          continue;
        }
        const goldenInk = inkFrac(golden);

        // A golden with less ink than the diff budget cannot fail, whatever
        // happens to the render. That is not a drift failure, it is a scene that
        // does not test anything, and it should be as loud as a real one.
        if (goldenInk <= MAX_DIFF_FRAC) {
          failures.push(
            `${label}: golden draws only ${(goldenInk * 100).toFixed(2)}% ink, which is less than the ` +
              `${(MAX_DIFF_FRAC * 100).toFixed(2)}% diff budget — no change to this scene could ever fail it.\n` +
              '    Point the scene at something (a viewpoint that fills the frame) or drop it.',
          );
          continue;
        }

        const diff = new PNG({ width: golden.width, height: golden.height });
        const nDiff = pixelmatch(golden.data, actual.data, diff.data, golden.width, golden.height, { threshold: THRESHOLD });
        const frac = nDiff / (golden.width * golden.height);
        // What share of everything the golden draws must move before this fails.
        // Above ~25% the scene is only catching gross changes; say so rather
        // than letting a green run imply more than it means.
        const share = MAX_DIFF_FRAC / goldenInk;
        const inkNote = `ink golden ${(goldenInk * 100).toFixed(2)}% / actual ${(actualInk * 100).toFixed(2)}%`;
        if (share > 0.25) {
          warnings.push(
            `${label}: low power — the ${(MAX_DIFF_FRAC * 100).toFixed(2)}% budget is ${(share * 100).toFixed(0)}% of ` +
              `all the ink in this golden (${(goldenInk * 100).toFixed(2)}%), so only gross changes can fail it.`,
          );
        }
        if (frac > MAX_DIFF_FRAC) {
          writeFileSync(join(OUT_DIR, `${label}-actual.png`), PNG.sync.write(actual));
          writeFileSync(join(OUT_DIR, `${label}-diff.png`), PNG.sync.write(diff));
          let msg =
            `${label}: ${(frac * 100).toFixed(3)}% pixels differ (> ${(MAX_DIFF_FRAC * 100).toFixed(2)}%) — ` +
            `see ${label}-diff.png [${inkNote}]`;
          // A big ink gap says the two frames do not contain the same amount of
          // scene, which points at the capture (caches still filling, a failed
          // fetch, a stale library build) rather than at moved geometry.
          if (goldenInk > 0 && Math.abs(actualInk - goldenInk) / goldenInk > 0.25) {
            msg +=
              `\n    the frames differ in how much they draw, not just where: ` +
              `${(actualInk / goldenInk).toFixed(2)}x the golden's ink. That is a capture difference ` +
              `(unfilled trajectory caches, a failed fetch, or a stale packages/*/dist), not moved geometry.`;
          }
          failures.push(msg);
        } else {
          console.log(`  ok ${label} (${(frac * 100).toFixed(3)}% diff, ${inkNote})`);
        }
      }
      if (pageErrors.length) failures.push(`${scene.catalog}: browser errors: ${pageErrors.join(' | ')}`);
    }
  } finally {
    await browser.close();
    if (server) {
      try { process.kill(-server.child.pid, 'SIGTERM'); } catch { server.child.kill(); }
    }
  }

  if (warnings.length) {
    console.warn('\n[visual-regression] warnings:\n' + warnings.map((w) => '  - ' + w).join('\n'));
  }
  if (failures.length) {
    console.error('\n[visual-regression] FAILED:\n' + failures.map((f) => '  - ' + f).join('\n'));
    process.exit(1);
  }
  console.log(`\n[visual-regression] ${CAPTURE_ONLY ? 'smoke captures passed (no golden comparison)' : UPDATE || CREATE ? 'goldens written' : 'all scenes match'}.`);
}

main().then(() => process.exit(0), (err) => {
  console.error(err);
  process.exit(1);
});
