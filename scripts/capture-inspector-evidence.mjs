/**
 * Real-viewer evidence for the Selected Body inspector (#349): screenshots of
 * the panel, and its readouts as text, in the scenes the review names.
 *
 *   npm --prefix apps/viewer run dev -- --port 5188
 *   node scripts/capture-inspector-evidence.mjs [VIEWER_URL] [OUT_DIR]
 *
 * Scenes: LRO with both disclosures collapsed and expanded, LRO in playback
 * over the Moon (clearance through consecutive frames), Ingenuity parked
 * between flights and in flight, and the narrow (phone-width) layout. Each
 * picture has the panel's readouts beside it in readouts.json, so values can
 * be checked without reading pixels. Nothing here asserts a value: it records
 * what the viewer shows. It fails only when a scene cannot be shown.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';

const base = process.argv[2] ?? process.env.CL_VIEWER_URL ?? 'http://127.0.0.1:5188/';
const out = process.argv[3] ?? process.env.CL_OUTPUT ?? '/tmp/inspector-evidence';
await mkdir(out, { recursive: true });

const browser = await chromium.launch({ headless: true, ...viewerBrowserOptions() });
const record = { viewer: base, scenes: [], errors: [] };
const save = () => writeFile(`${out}/readouts.json`, JSON.stringify(record, null, 2) + '\n');

async function open(catalog, viewport) {
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1.5 });
  page.setDefaultTimeout(180_000);
  page.on('pageerror', (e) => record.errors.push(`${catalog}: ${e.message}`));
  // The viewer takes the catalog by path without its .json, as the smoke checks do.
  await page.goto(`${base}?catalog=test-catalogs/${catalog.replace(/\.json$/, '')}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!(window.cosmo && window.renderer));
  await page.evaluate(async () => { await window.renderer.waitForInitialAssets?.(); window.cosmo.setPlaying(false); });
  return page;
}

/** Select a body at a time, with the Body info panel open; resolves once its readouts show. */
async function show(page, body, when) {
  await page.evaluate(({ body, when }) => {
    window.cosmo.setPlaying(false);
    window.cosmo.setTime(when);
    window.cosmo.select(body);
    window.cosmo.jumpTo?.(body);
  }, { body, when });
  const info = page.locator('button[aria-label="Body info"]');
  if (await info.count() && await info.first().getAttribute('aria-pressed') !== 'true') await info.first().click();
  await page.waitForSelector('.inspector-status');
  await page.waitForTimeout(1500);
}

const panel = (page) => page.locator('section.instrument:has(.inspector-status)').first();

/** The panel's readouts as text: status, lead values, rows and disclosures. */
function readouts(page) {
  return panel(page).evaluate((root) => {
    const text = (el) => el?.textContent?.replace(/\s+/g, ' ').trim() ?? null;
    return {
      status: text(root.querySelector('.inspector-status')),
      heightReference: text(root.querySelector('[data-height-reference]')),
      readouts: [...root.querySelectorAll('[data-readout]')].map((r) => ({
        id: r.getAttribute('data-readout'), status: r.getAttribute('data-status'),
        label: text(r.querySelector('.ui-label')), value: text(r.querySelector('[data-readout-value]')),
        qualifier: text(r.querySelector('.readout-qualifier, .primary-qualifier')),
      })),
      sources: [...root.querySelectorAll('[data-source]')].map((r) => ({ id: r.getAttribute('data-source'), text: text(r) })),
      disclosures: [...root.querySelectorAll('[data-inspector-details]')].map((d) => ({ id: d.getAttribute('data-inspector-details'), open: d.open })),
    };
  });
}

async function shot(page, name, note) {
  const p = panel(page);
  await p.scrollIntoViewIfNeeded();
  await p.screenshot({ path: `${out}/${name}.png` });
  record.scenes.push({ name, note, ...(await readouts(page)) });
  await save();
  console.log(`${new Date().toISOString()} saved ${name}`);
}

async function setDisclosures(page, open) {
  await panel(page).evaluate((root, open) => {
    for (const d of root.querySelectorAll('[data-inspector-details]')) d.open = open;
  }, open);
  await page.waitForTimeout(300);
}

// Software WebGL on a shared runner is sometimes too slow for a step's
// timeout; a group that fails is tried once more from a fresh page, and its
// partial pictures are replaced. A group that fails twice fails the job.
const failedGroups = [];
async function run(name, fn) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const before = record.scenes.length;
    try { await fn(); return; } catch (e) {
      record.scenes.splice(before);
      // A page left open keeps rendering and slows every later step.
      for (const context of browser.contexts()) await context.close().catch(() => {});
      record.errors.push(`${name} (try ${attempt}): ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`);
      await save();
    }
  }
  failedGroups.push(name);
}

// LRO in lunar orbit, inside the bundled reconstructed SPK.
const LRO_UTC = '2025-01-15T12:00:00Z';
await run('lro', async () => {
  const page = await open('lro-moon.json', { width: 1440, height: 1000 });
  await show(page, 'LRO', { kind: 'text', text: LRO_UTC });
  await setDisclosures(page, false);
  await shot(page, 'lro-collapsed', `LRO at ${LRO_UTC}, disclosures collapsed`);
  await setDisclosures(page, true);
  await shot(page, 'lro-expanded', `LRO at ${LRO_UTC}, Orbital elements and Reference, source & quality expanded`);
  // Playback over the Moon at 1x: consecutive frames. Each picture takes a
  // while under software rendering, so the frames record their own clock.
  await setDisclosures(page, false);
  await page.evaluate(() => { window.cosmo.setTimeRate(1); window.cosmo.setPlaying(true); });
  const start = await page.evaluate(() => window.cosmo.getTime());
  for (let i = 0; i < 6; i++) {
    await page.waitForTimeout(500);
    const et = await page.evaluate(() => window.cosmo.getTime());
    await shot(page, `lro-playback-${i}`, `LRO in 1x playback, frame ${i}, ${(et - start).toFixed(1)} s of simulation after the first`);
  }
  await page.evaluate(() => window.cosmo.setPlaying(false));
  await page.close();
});

// Ingenuity: mid flight 1, and parked between flights 1 and 2.
await run('ingenuity', async () => {
  const page = await open('ingenuity-jezero.json', { width: 1440, height: 1000 });
  const [f1, f2] = await page.evaluate(() => {
    const a = window.cosmo.listActivities?.() ?? [];
    const pick = (id) => a.find((x) => x.id === id);
    return [pick('ingenuity:flight:1'), pick('ingenuity:flight:2')];
  });
  if (!f1 || !f2) throw new Error('Ingenuity flights 1 and 2 are not listed');
  await show(page, 'Ingenuity', { kind: 'et', et: (f1.start + f1.end) / 2 });
  await shot(page, 'ingenuity-flight', 'Ingenuity mid flight 1');
  await show(page, 'Ingenuity', { kind: 'et', et: (f1.end + f2.start) / 2 });
  await shot(page, 'ingenuity-parked', 'Ingenuity parked between flights 1 and 2');
  await page.close();
});

// Narrow layout: a phone-width viewport, where panels take the full width.
await run('narrow', async () => {
  const page = await open('ingenuity-jezero.json', { width: 390, height: 844 });
  const f1 = await page.evaluate(() => (window.cosmo.listActivities?.() ?? []).find((x) => x.id === 'ingenuity:flight:1'));
  await show(page, 'Ingenuity', { kind: 'et', et: f1.end + 600 });
  await shot(page, 'narrow-ingenuity-parked', 'Ingenuity parked, 390 px wide viewport');
  await page.close();
  const lro = await open('lro-moon.json', { width: 390, height: 844 });
  await show(lro, 'LRO', { kind: 'text', text: LRO_UTC });
  await setDisclosures(lro, true);
  await shot(lro, 'narrow-lro-expanded', 'LRO, 390 px wide viewport, disclosures expanded');
  await lro.close();
});

await browser.close();
await save();
console.log(`${record.scenes.length} pictures in ${out}; ${record.errors.length} errors`);
// The readouts in the log too, so they can be read without the artifact.
for (const scene of record.scenes) {
  console.log(`\n== ${scene.name}: ${scene.note}\n   status: ${scene.status}${scene.heightReference ? `\n   ${scene.heightReference}` : ''}`);
  for (const r of scene.readouts) console.log(`   ${r.label}: ${r.value ?? '—'}${r.qualifier ? ` (${r.qualifier})` : ''} [${r.id}, ${r.status}]`);
  for (const r of scene.sources) console.log(`   source ${r.id}: ${r.text}`);
}
for (const e of record.errors) console.log(`error: ${e}`);
if (!record.scenes.length || failedGroups.length) {
  console.log(`incomplete: ${failedGroups.join(', ') || 'no pictures'}`);
  process.exit(1);
}
