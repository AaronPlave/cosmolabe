/**
 * Real-viewer evidence for the Selected Body inspector (#349): screenshots of
 * the panel, and its readouts as text, in the scenes the review names.
 *
 *   npm --prefix apps/viewer run dev -- --port 5188
 *   node scripts/capture-inspector-evidence.mjs [VIEWER_URL] [OUT_DIR]
 *
 * Scenes: LRO with both disclosures collapsed and expanded, LRO in playback
 * over the Moon (clearance through consecutive frames), Ingenuity parked
 * between flights and in flight, Ingenuity's clearance read through playback
 * while the camera zooms in and out, OSIRIS-REx at TAG and the Kingfisher
 * site on Bennu, the MoonFall hoppers, Saturn's Trajectory section, and the
 * narrow (phone-width) layout. Each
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
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1 });
  page.setDefaultTimeout(180_000);
  // Each distinct page error once, with where it was thrown.
  page.on('pageerror', (e) => {
    const line = `${catalog}: ${e.message}${e.stack ? ` @ ${e.stack.split('\n').slice(1, 3).map((l) => l.trim()).join(' < ')}` : ''}`;
    if (!record.errors.includes(line)) record.errors.push(line);
  });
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
  await page.waitForSelector('[data-inspector] [data-readout], [data-panel-subtitle]');
  await page.waitForTimeout(1500);
}

const panel = (page) => page.locator('section.instrument:has([data-inspector])').first();

/** The panel's readouts as text: status, lead values, rows and disclosures. */
function readouts(page) {
  return panel(page).evaluate((root) => {
    const text = (el) => el?.textContent?.replace(/\s+/g, ' ').trim() ?? null;
    return {
      status: text(root.querySelector('[data-panel-subtitle]')),
      heightReference: text(root.querySelector('[data-height-reference]')),
      apsisNote: text(root.querySelector('[data-apsis-note]')),
      panelHeight: Math.round(root.getBoundingClientRect().height),
      readouts: [...root.querySelectorAll('[data-readout]')].map((r) => ({
        id: r.getAttribute('data-readout'), status: r.getAttribute('data-status'),
        label: text(r.querySelector('.ui-label')), value: text(r.querySelector('[data-readout-value]')),
        qualifier: text(r.querySelector('.readout-qualifier, .primary-qualifier')),
      })),
      sources: [...root.querySelectorAll('[data-source]')].map((r) => ({ id: r.getAttribute('data-source'), text: text(r) })),
      disclosures: [...root.querySelectorAll('[data-inspector-details]')].map((d) => ({ id: d.getAttribute('data-inspector-details'), open: d.open })),
      trajectory: (() => {
        const t = root.querySelector('[data-trajectory-section]');
        return t ? { open: t.open, text: text(t) } : null;
      })(),
    };
  });
}

async function shot(page, name, note, opts = {}) {
  const p = panel(page);
  await p.scrollIntoViewIfNeeded();
  await p.evaluate((root) => { const b = root.querySelector('.instrument-body'); if (b) b.scrollTop = 0; });
  await p.screenshot({ path: `${out}/${name}.png` });
  // The rest of the working panel (Trajectory, Imagery and the rest), scrolled to its end.
  if (opts.end) {
    await p.evaluate((root) => { const b = root.querySelector('.instrument-body'); if (b) b.scrollTop = b.scrollHeight; });
    await page.waitForTimeout(200);
    await p.screenshot({ path: `${out}/${name}-end.png` });
    await p.evaluate((root) => { const b = root.querySelector('.instrument-body'); if (b) b.scrollTop = 0; });
  }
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
  await shot(page, 'lro-expanded', `LRO at ${LRO_UTC}, Orbital elements and Reference, source & quality expanded`, { end: true });
  // Playback over the Moon at 1x: consecutive frames. Each picture takes a
  // while under software rendering, so the frames record their own clock.
  await setDisclosures(page, false);
  await page.evaluate(() => { window.cosmo.setTimeRate(1); window.cosmo.setPlaying(true); });
  const start = await page.evaluate(() => window.cosmo.getTime());
  for (let i = 0; i < 4; i++) {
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

// Ingenuity's clearance while playing and zooming between close and far views:
// read every quarter second, with the camera moved in and out between reads,
// so a reading dropped by terrain refining shows as a frame with no value.
await run('ingenuity-zoom', async () => {
  const page = await open('ingenuity-jezero.json', { width: 1440, height: 1000 });
  const f1 = await page.evaluate(() => (window.cosmo.listActivities?.() ?? []).find((x) => x.id === 'ingenuity:flight:1'));
  if (!f1) throw new Error('Ingenuity flight 1 is not listed');
  await show(page, 'Ingenuity', { kind: 'et', et: f1.start + 5 });
  // Start from a settled reading, so the series measures playback and zoom,
  // not the first load of the terrain.
  await page.waitForFunction(() => {
    const v = document.querySelector('[data-readout="clearance"] [data-readout-value]')?.textContent?.trim();
    return v && v !== '—';
  }, null, { timeout: 120_000 });
  await page.evaluate(() => { window.cosmo.setTimeRate(1); window.cosmo.setPlaying(true); });
  const t0 = await page.evaluate(() => window.cosmo.getTime());
  await page.waitForFunction((t) => window.cosmo.getTime() > t, t0, { timeout: 60_000 });
  const series = [];
  for (let i = 0; i < 40; i++) {
    if (i % 5 === 0) await page.evaluate((out) => window.cosmo.dolly?.(out ? 20 : -20, { seconds: 0 }), i % 10 === 0);
    await page.waitForTimeout(250);
    series.push(await panel(page).evaluate((root) => {
      const row = root.querySelector('[data-readout="clearance"]');
      const t = (el) => el?.textContent?.replace(/\s+/g, ' ').trim() ?? null;
      return { et: window.cosmo.getTime(), value: t(row?.querySelector('[data-readout-value]')), status: row?.getAttribute('data-status'),
        qualifier: t(row?.querySelector('.readout-qualifier, .primary-qualifier')), vertical: t(root.querySelector('[data-readout="vertical-speed"] [data-readout-value]')) };
    }));
  }
  await page.evaluate(() => window.cosmo.setPlaying(false));
  const dropped = series.filter((s) => !s.value || s.value === '—').length;
  record.series = { name: 'ingenuity-zoom', note: 'Flight 1 at 1x, camera moved 20 km out and in every 5 reads', dropped, samples: series };
  await shot(page, 'ingenuity-zoom-end', `Ingenuity after playing and zooming: ${dropped} of ${series.length} reads had no clearance value`);
  await page.close();
});

// OSIRIS-REx at TAG over Bennu's shape model, and a named sampling site.
await run('osiris-rex', async () => {
  const page = await open('osiris-rex.json', { width: 1440, height: 1000 });
  await show(page, 'OSIRIS-REx', { kind: 'text', text: '2020-10-20T21:49:49Z' });
  await setDisclosures(page, true);
  await shot(page, 'osiris-rex-tag', 'OSIRIS-REx at TAG contact, disclosures expanded');
  await show(page, 'Kingfisher', { kind: 'text', text: '2020-10-20T21:49:49Z' });
  await setDisclosures(page, true);
  await shot(page, 'kingfisher-site', 'Kingfisher, a sampling-site marker on Bennu', { end: true });
  await page.close();
});

// MoonFall at Shackleton: the hoppers at the catalog's own time.
await run('moonfall', async () => {
  const page = await open('moonfall-shackleton.json', { width: 1440, height: 1000 });
  for (const name of ['Polaris-A', 'Polaris-B']) {
    await show(page, name, { kind: 'text', text: '2028-12-15T10:04:00Z' });
    await shot(page, `moonfall-${name.toLowerCase()}`, `${name} at 2028-12-15 10:04 UTC`, { end: name === 'Polaris-A' });
  }
  // Polaris-A landed: a minute after its first motion interval ends.
  const landed = await page.evaluate(() => {
    const a = (window.cosmo.listActivities?.() ?? []).filter((x) => x.vehicle === 'Polaris-A' && ['hop', 'flight', 'descent'].includes(x.kind) && x.end != null)
      .sort((p, q) => p.end - q.end)[0];
    return a ? a.end + 60 : null;
  });
  if (landed != null) {
    await show(page, 'Polaris-A', { kind: 'et', et: landed });
    await shot(page, 'moonfall-polaris-a-after-hop', 'Polaris-A a minute after its first hop ends');
  }
  await page.close();
});

// Saturn from an eager ephemeris: its Trajectory section, opened.
await run('saturn', async () => {
  const page = await open('cassini-soi.json', { width: 1440, height: 1000 });
  await show(page, 'Cassini', { kind: 'text', text: '2004-07-01T02:48:00Z' });
  await setDisclosures(page, true);
  await shot(page, 'cassini-soi', 'Cassini at Saturn orbit insertion, disclosures expanded');
  await show(page, 'Saturn', { kind: 'text', text: '2004-07-01T02:48:00Z' });
  await page.evaluate(() => { const t = document.querySelector('[data-trajectory-section]'); if (t) t.open = true; });
  await page.waitForTimeout(300);
  await shot(page, 'saturn-trajectory', 'Saturn, a natural body, with its Trajectory section open', { end: true });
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
  console.log(`\n== ${scene.name}: ${scene.note}\n   status: ${scene.status}${scene.heightReference ? `\n   ${scene.heightReference}` : ''}${scene.apsisNote ? `\n   ${scene.apsisNote}` : ''}\n   panel height: ${scene.panelHeight} px`);
  for (const r of scene.readouts) console.log(`   ${r.label}: ${r.value ?? '—'}${r.qualifier ? ` (${r.qualifier})` : ''} [${r.id}, ${r.status}]`);
  for (const r of scene.sources) console.log(`   source ${r.id}: ${r.text}`);
}
if (record.series) {
  console.log(`\n== ${record.series.name}: ${record.series.note}; ${record.series.dropped} of ${record.series.samples.length} reads without a value`);
  for (const r of record.series.samples) console.log(`   et ${r.et.toFixed(1)}: ${r.value ?? '—'} (${r.qualifier ?? ''}) [${r.status}] vertical ${r.vertical ?? '—'}`);
}
for (const scene of record.scenes) if (scene.trajectory) console.log(`\n== ${scene.name} trajectory (${scene.trajectory.open ? 'open' : 'closed'}): ${scene.trajectory.text}`);
for (const e of record.errors) console.log(`error: ${e}`);
if (!record.scenes.length || failedGroups.length) {
  console.log(`incomplete: ${failedGroups.join(', ') || 'no pictures'}`);
  process.exit(1);
}
