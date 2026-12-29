#!/usr/bin/env node
/**
 * Acceptance test for the embeddable workspace, driven through the reference
 * host (examples/embed-host): a plain Vite + TypeScript page that mounts the
 * complete workspace from the built package and supplies two spacecraft,
 * mission activities, time and selection.
 *
 * Every check compares the viewer against the host's closed-form fixtures —
 * positions, frames, quaternions, coverage reasons — or against the page
 * itself (host styles, globals, listeners, workers, WebGL contexts). Run
 * after `npm run build:embed`:
 *
 *   node scripts/test-embed-host.mjs
 */
import { deepEqual } from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOST = path.join(ROOT, 'examples/embed-host');
const PORT = Number(process.env.EMBED_HOST_PORT ?? 5297);
const vite = path.join(ROOT, 'node_modules/.bin/vite');

function run(cmd, args, opts) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: 'inherit', ...opts });
    p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} ${args.join(' ')} exited ${code}`))));
  });
}

// The host as a consumer ships it: a production build, served statically.
await run(vite, ['build', '--logLevel', 'warn'], { cwd: HOST });
const server = spawn(vite, ['preview', '--port', String(PORT), '--strictPort'], { cwd: HOST, stdio: 'pipe' });
await new Promise((resolve, reject) => {
  server.stdout.on('data', (d) => String(d).includes(String(PORT)) && resolve());
  server.on('exit', (code) => reject(new Error(`vite preview exited ${code}`)));
});

const browser = await chromium.launch({ executablePath: process.env.CL_CHROMIUM || undefined, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
const problems = [];
// A request the test aborts on purpose is logged by the browser; that one is expected.
let expectedAborts = 0;
page.on('console', (m) => {
  if (m.type() !== 'error') return;
  if (expectedAborts > 0 && /net::ERR_FAILED/.test(m.text())) { expectedAborts--; return; }
  problems.push(`console.error: ${m.text()} (${m.location().url})`);
});
page.on('pageerror', (e) => problems.push(`page error: ${e.message}`));

// Count what the page attaches to window/document, the workers it starts and
// the WebGL contexts it makes — before any Cosmolabe code runs.
await page.addInitScript(() => {
  const listeners = new Map();
  const key = (t, type, fn, opts) => `${t === window ? 'window' : 'document'}|${type}|${typeof opts === 'boolean' ? opts : !!opts?.capture}`;
  const ids = new WeakMap(); let next = 0;
  const id = (fn) => { if (!ids.has(fn)) ids.set(fn, ++next); return ids.get(fn); };
  const add = EventTarget.prototype.addEventListener, remove = EventTarget.prototype.removeEventListener;
  EventTarget.prototype.addEventListener = function (type, fn, opts) {
    if ((this === window || this === document) && fn) listeners.set(`${key(this, type, fn, opts)}|${id(fn)}`, type);
    return add.call(this, type, fn, opts);
  };
  EventTarget.prototype.removeEventListener = function (type, fn, opts) {
    if ((this === window || this === document) && fn) listeners.delete(`${key(this, type, fn, opts)}|${id(fn)}`);
    return remove.call(this, type, fn, opts);
  };
  const workers = [];
  const NativeWorker = window.Worker;
  window.Worker = class extends NativeWorker {
    constructor(...a) { super(...a); this.__live = true; workers.push(this); }
    terminate() { this.__live = false; return super.terminate(); }
  };
  const contexts = [];
  const getContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (kind, ...a) {
    const ctx = getContext.call(this, kind, ...a);
    if (ctx && /webgl/.test(kind) && !contexts.includes(ctx)) contexts.push(ctx);
    return ctx;
  };
  window.__probe = {
    listeners: () => [...listeners.values()].sort(),
    liveWorkers: () => workers.filter((w) => w.__live).length,
    workers: () => workers.length,
    liveContexts: () => contexts.filter((c) => !c.isContextLost()).length,
  };
});

let passed = 0;
let disposedListeners = [];
const failures = [];
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err.message}`);
    console.log(`  ✗ ${name}\n      ${err.message}`);
  }
}
const assert = (ok, message) => { if (!ok) throw new Error(message); };

/** Evaluate in the page with the host and its viewer in scope. */
const inPage = (fn, arg) => page.evaluate(fn, arg);

/** Seek through the host's control, then wait until both spacecraft states have settled (loaded or known absent). */
async function seek(offset) {
  await inPage(async (s) => {
    const { viewer, T0 } = window.host;
    viewer.control.setPlaying(false);
    viewer.control.setTime({ kind: 'et', et: T0 + s });
    const settled = () => ['SC-1', 'SC-2'].filter((n) => viewer.control.listObjects().includes(n)).every((n) => {
      const st = viewer.control.getObjectState(n);
      return st.positionAvailability.reason !== 'pending' && st.attitudeAvailability?.reason !== 'pending';
    });
    for (let i = 0; i < 200 && !settled(); i++) await new Promise((r) => setTimeout(r, 25));
  }, offset);
}

try {
  await page.goto(`http://localhost:${PORT}/?manual`);
  await page.waitForFunction(() => window.host);

  const hostStyle = () => inPage(() => {
    const cs = (sel, props) => { const s = getComputedStyle(document.querySelector(sel)); return props.map((p) => s.getPropertyValue(p)); };
    return JSON.stringify({
      body: cs('body', ['font-family', 'font-size', 'line-height', 'background-color', 'margin']),
      h1: cs('h1', ['font-family', 'font-size', 'letter-spacing']),
      button: cs('header button', ['font-family', 'background-color', 'border-radius', 'box-sizing', 'padding']),
      footer: cs('.host-footer', ['font-family', 'color']),
      title: document.title, href: location.href, history: history.length,
    });
  });
  const before = await hostStyle();
  const bareListeners = await inPage(() => window.__probe.listeners());

  console.log('Mount and lifecycle');
  await check('a mount that fails on a later source releases the earlier one, and a retry mounts clean', async () => {
    const r = await inPage(async () => {
      const { mountCosmolabe } = window.host;
      let unsubscribed = 0;
      const valid = {
        id: 'probe', position: { timeScale: 'TDB', frame: 'J2000', center: 'Earth', positionUnits: 'km', velocityUnits: 'km/s', maxSampleSpacing: 60 },
        subscribe: () => () => { unsubscribed++; },
      };
      const invalid = { id: 'bad', position: { ...valid.position, maxSampleSpacing: -1 } };
      let error = null;
      try { await mountCosmolabe(document.getElementById('viewer'), { missionState: [valid, invalid] }); } catch (e) { error = e.message; }
      const leftovers = { shadow: document.getElementById('viewer').shadowRoot?.childElementCount ?? 0, style: !!document.querySelector('style[data-cosmolabe]') };
      const retry = await mountCosmolabe(document.getElementById('viewer'), { missionState: [valid] });
      await retry.dispose();
      return { error, unsubscribed, leftovers };
    });
    assert(/maxSampleSpacing/.test(r.error ?? ''), `mount did not reject: ${r.error}`);
    // Once for the failed mount, once for the retry's dispose.
    assert(r.unsubscribed === 2, `unsubscribe ran ${r.unsubscribed} times`);
    assert(r.leftovers.shadow === 0 && !r.leftovers.style, JSON.stringify(r.leftovers));
  });
  await check('mounts the complete workspace and reports ready', async () => {
    await inPage(() => window.host.mount());
    const ready = await inPage(() => window.host.seen.ready?.[0]?.objects ?? []);
    assert(['Sun', 'Earth', 'SC-1', 'SC-2'].every((n) => ready.includes(n)), `ready objects: ${ready}`);
    const ui = await inPage(() => {
      const root = document.getElementById('viewer').shadowRoot;
      return { canvas: !!root.querySelector('canvas'), rail: !!root.querySelector('[aria-label="Search commands"]'), timeline: !!root.querySelector('[aria-label="Choose activity"]') };
    });
    assert(ui.canvas && ui.rail && ui.timeline, `workspace pieces present: ${JSON.stringify(ui)}`);
  });
  await check('discovers shared capabilities and reconciles an embedded surface read', async () => {
    const r = await inPage(async () => {
      const { viewer } = window.host;
      const tools = viewer.capabilities;
      const initial = tools.list().map(tool => tool.name);
      const descriptors = tools.describeCapabilities(['camera.flyTo', 'activities.listActivities', 'surface.getSurfaceData', 'capture.screenshot']);
      const task = tools.begin();
      await task.call('describeCapabilities', { ids: ['surface.getSurfaceData'] });
      const surface = await task.call('getSurfaceData', { object: 'Earth' });
      const state = await task.call('describeScene', {});
      task.finish();
      return { initial, descriptors, surface, state };
    });
    assert(r.initial.join() === 'describeScene,listCapabilities,describeCapabilities,getOperationResult,invokeCapability', JSON.stringify(r.initial));
    assert(r.descriptors.slice(0, 3).every(d => d.available), 'shared viewer operations unavailable');
    assert(!r.descriptors[3].available, 'export permission must be explicit');
    assert(r.surface.ok && r.surface.receipt.status === 'completed', JSON.stringify(r.surface));
    assert(r.state.ok && r.state.data.scene.ready, 'embedded state read');
  });
  await check('refuses a second concurrent mount', async () => {
    const message = await inPage(async () => {
      try { await window.host.mountCosmolabe(document.querySelector('.host-footer')); return 'mounted'; } catch (e) { return e.message; }
    });
    assert(/already mounted/.test(message), message);
  });

  console.log('Host-page isolation');
  await check('host typography, controls, title, URL and history are untouched', async () => {
    const after = await hostStyle();
    assert(after === before, `before ${before}\nafter  ${after}`);
  });
  await check('host styles do not reach the workspace', async () => {
    const s = await inPage(() => {
      const b = document.getElementById('viewer').shadowRoot.querySelector('button[aria-label="Search commands"]');
      const cs = getComputedStyle(b);
      return { bg: cs.backgroundColor, font: cs.fontFamily, sizing: cs.boxSizing };
    });
    assert(s.bg !== 'rgb(255, 105, 180)' && !/Georgia/.test(s.font) && s.sizing === 'border-box', JSON.stringify(s));
  });
  await check('component styles reach the shadow root, a profile row\'s included', async () => {
    const viewer = page.locator('#viewer');
    const btn = (label) => viewer.locator(`button[aria-label="${label}"]`);
    const collapsed = await btn('Expand timeline').count();
    if (collapsed) await btn('Expand timeline').click();
    let r;
    try {
      await btn('Add profile').click();
      await page.waitForTimeout(300);
      await page.locator('label.cfg-field', { has: page.locator('span', { hasText: /^To$/ }) }).locator('select').selectOption({ label: 'SC-1' });
      await page.getByRole('button', { name: 'Add', exact: true }).click();
      await page.waitForTimeout(800);
      r = await inPage(() => {
        const shadow = document.getElementById('viewer').shadowRoot;
        const hashes = new Set();
        shadow.querySelectorAll('[class*="svelte-"]').forEach((el) => {
          for (const c of el.classList) if (/^svelte-[a-z0-9]+$/.test(c)) hashes.add(c);
        });
        const missing = [...hashes].filter((h) => !shadow.getElementById(h));
        const trace = shadow.querySelector('path.trace');
        const cs = trace && getComputedStyle(trace);
        return { missing, trace: cs ? { fill: cs.fill, stroke: cs.stroke } : null };
      });
    } finally {
      // Leave the workspace as the later checks expect it.
      if (await btn('Remove profile').count()) await btn('Remove profile').click();
      if (collapsed && await btn('Collapse timeline').count()) await btn('Collapse timeline').click();
    }
    assert(r.missing.length === 0, `component styles outside the shadow root: ${r.missing.join(', ')}`);
    assert(r.trace && r.trace.fill === 'none' && r.trace.stroke !== 'none', `profile trace ${JSON.stringify(r.trace)}`);
  });
  await check('no globals written into the host window', async () => {
    const g = await inPage(() => ({ cosmo: 'cosmo' in window, renderer: 'renderer' in window }));
    assert(!g.cosmo && !g.renderer, JSON.stringify(g));
  });
  await check('host keystrokes stay the host\'s', async () => {
    await inPage(() => window.host.viewer.control.setPlaying(false));
    const t0 = await inPage(() => window.host.viewer.control.getTime());
    await page.click('h1');
    for (const key of ['ArrowRight', 'Space', 'KeyW', 'KeyT']) await page.keyboard.press(key);
    await page.waitForTimeout(200);
    const after = await inPage(() => ({ t: window.host.viewer.control.getTime(), playing: window.host.viewer.control.isPlaying() }));
    assert(after.t === t0 && !after.playing, `a host keystroke reached the viewer: ${JSON.stringify(after)} (from ${t0})`);
  });

  console.log('Scientific correctness (against closed-form fixtures)');
  await check('scenario epoch: UTC → ET through the leap-second pathway', async () => {
    const T0 = await inPage(() => window.host.T0);
    // Independently: seconds from the J2000 UTC instant, plus (37 − 32) leap seconds.
    const expected = (Date.parse('2026-03-20T12:00:00Z') - Date.UTC(2000, 0, 1, 11, 58, 55, 816)) / 1000 + 5;
    assert(Math.abs(T0 - expected) < 1e-6, `${T0} vs ${expected}`);
  });
  for (const offset of [1000.5, 2463.25, 5000, 7200, 7230.7, 300]) {
    await check(`positions in their own and in converted frames at T0+${offset}s`, async () => {
      await seek(offset);
      const r = await inPage((s) => {
        const { viewer, T0, fixtures } = window.host;
        const et = T0 + s;
        // ECLIPJ2000 as SPICE defines it: the IAU 1976 obliquity, 84381.448″.
        const eps = (84381.448 / 3600) * Math.PI / 180;
        const toEcl = (v) => [v[0], Math.cos(eps) * v[1] + Math.sin(eps) * v[2], -Math.sin(eps) * v[1] + Math.cos(eps) * v[2]];
        const toEq = (v) => [v[0], Math.cos(eps) * v[1] - Math.sin(eps) * v[2], Math.sin(eps) * v[1] + Math.cos(eps) * v[2]];
        const err = (a, b) => (a ? Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) : Infinity);
        const sc1 = fixtures.sc1State(et).position, sc2 = fixtures.sc2State(et).position;
        const get = (n, frame) => viewer.control.getObjectState(n, { frame, center: 'Earth' }).position;
        return {
          sc1J2000: err(get('SC-1', 'J2000'), sc1), sc1Ecl: err(get('SC-1', 'ECLIPJ2000'), toEcl(sc1)),
          sc2Ecl: err(get('SC-2', 'ECLIPJ2000'), sc2), sc2J2000: err(get('SC-2', 'J2000'), toEq(sc2)),
          frameMistake: err(toEcl(sc1), sc1),
        };
      }, offset);
      assert(r.sc1J2000 < 1e-3 && r.sc1Ecl < 1e-3, `SC-1 errors (km): ${JSON.stringify(r)}`);
      assert(r.sc2Ecl < 5e-3 && r.sc2J2000 < 5e-3, `SC-2 errors (km): ${JSON.stringify(r)}`);
      assert(r.frameMistake > 100, 'fixture would not expose a frame mistake here');
    });
  }
  await check('attitudes: SC-1 LVLH (scalar-first, ref→body) and SC-2 spin (scalar-last, body→ref)', async () => {
    for (const offset of [1000.5, 3333.3]) {
      await seek(offset);
      const r = await inPage((s) => {
        const { viewer, T0, fixtures } = window.host;
        const et = T0 + s;
        const angle = (a, b) => Math.acos(Math.min(1, Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / Math.hypot(...a) / Math.hypot(...b)));
        const sc1 = viewer.control.getObjectState('SC-1', { frame: 'J2000' });
        const sc2 = viewer.control.getObjectState('SC-2', { frame: 'ECLIPJ2000' });
        const st1 = fixtures.sc1State(et);
        const nadir = st1.position.map((x) => -x);
        const sc2x = fixtures.bodyAxisInReference(fixtures.sc2BodyToReference(et).map((x, k) => (k ? -x : x)), [1, 0, 0]);
        return {
          sc1Z: angle(fixtures.bodyAxisInReference(sc1.attitude, [0, 0, 1]), nadir),
          sc1X: angle(fixtures.bodyAxisInReference(sc1.attitude, [1, 0, 0]), st1.velocity),
          sc2Z: angle(fixtures.bodyAxisInReference(sc2.attitude, [0, 0, 1]), fixtures.SC2_SPIN_AXIS),
          sc2X: angle(fixtures.bodyAxisInReference(sc2.attitude, [1, 0, 0]), sc2x),
          // The same SC-1 axis read in the wrong frame is far off: frames matter for attitude too.
          sc1ZinEcl: angle(fixtures.bodyAxisInReference(viewer.control.getObjectState('SC-1', { frame: 'ECLIPJ2000' }).attitude, [0, 0, 1]), nadir),
        };
      }, offset);
      assert(r.sc1Z < 1e-6 && r.sc1X < 1e-6, `SC-1 axis errors (rad): ${JSON.stringify(r)}`);
      assert(r.sc2Z < 1e-6 && r.sc2X < 1e-6, `SC-2 axis errors (rad): ${JSON.stringify(r)}`);
      assert(r.sc1ZinEcl > 0.01, 'fixture would not expose an attitude frame mistake');
    }
  });

  console.log('Coverage, gaps and availability');
  await check('independent position and attitude gaps, before/after coverage', async () => {
    const at = async (s) => { await seek(s); return inPage(() => ['SC-1', 'SC-2'].map((n) => {
      const st = window.host.viewer.control.getObjectState(n);
      return [n, st.position ? 'P' : st.positionAvailability.reason, st.attitude ? 'A' : st.attitudeAvailability?.reason];
    })); };
    const expect = (got, want, label) => assert(JSON.stringify(got) === JSON.stringify(want), `${label}: ${JSON.stringify(got)}`);
    expect(await at(3750), [['SC-1', 'gap', 'A'], ['SC-2', 'P', 'A']], 'SC-1 position gap');
    expect(await at(5550), [['SC-1', 'P', 'gap'], ['SC-2', 'P', 'A']], 'SC-1 attitude gap');
    expect(await at(8000), [['SC-1', 'P', 'A'], ['SC-2', 'P', 'after-coverage']], 'SC-2 attitude ended, position continues');
    expect(await at(-600), [['SC-1', 'before-coverage', 'before-coverage'], ['SC-2', 'before-coverage', 'before-coverage']], 'before coverage');
  });
  await check('the inspector says why, and draws no stale range', async () => {
    await seek(3750);
    await inPage(() => window.host.viewer.control.select('SC-1'));
    const info = page.locator('#viewer button[aria-label="Body info"]');
    if (await info.getAttribute('aria-pressed') !== 'true') await info.click();
    // One compact line by default; the reason sits behind its disclosure.
    const status = page.locator('#viewer [data-state-status]');
    const text = await status.innerText();
    assert(/Coverage gap/.test(text) && /Reconstructed/.test(text), text);
    assert(!/No samples within 30 s/.test(text), `reason shown before the notice is opened: ${text}`);
    await status.locator('[data-state-notice="position"] summary').click();
    const opened = await status.innerText();
    assert(/No samples within 30 s/.test(opened), opened);
    await status.locator('[data-state-notice="position"] summary').click();
    // The mesh keeps its last drawn position through a gap; no height may be measured from it.
    const heights = async (s) => { await seek(s); await page.waitForTimeout(100); return (await page.locator('#viewer .ui-label').allInnerTexts()).filter((t) => /^Above \S+ (ref|terrain)$/.test(t.trim())); };
    assert((await heights(3600)).length > 0, 'no height readout while SC-1 is available');
    const inGap = await heights(3750);
    assert(inGap.length === 0, `height readout during SC-1's position gap: ${inGap}`);
  });

  await check('paused inspector follows a backfill and source replacement at the same ET', async () => {
    const offset = 3750;
    await seek(offset);
    await inPage(() => window.host.viewer.control.select('SC-1'));
    const info = page.locator('#viewer button[aria-label="Body info"]');
    if (await info.getAttribute('aria-pressed') !== 'true') await info.click();
    const expectReadout = (available) => page.waitForFunction((available) => {
      const root = document.getElementById('viewer').shadowRoot;
      // A missing position is one notice; an available one has none.
      const notice = root.querySelector('[data-state-notice="position"]');
      const rows = new Map([...root.querySelectorAll('.ui-data-row')].map(row =>
        [row.querySelector('.ui-label')?.textContent.trim(), row.querySelector('.ui-readout')?.textContent.trim()]));
      const orbitLabels = ['Earth distance', 'Speed', 'SPE angle', 'Eccentricity'];
      return (available ? notice === null : notice?.dataset.availability === 'gap')
        && orbitLabels.every(label => available ? /^\d/.test(rows.get(label) ?? '') : !rows.has(label));
    }, available, { timeout: 10000 });

    await expectReadout(false);
    try {
      await inPage((offset) => {
        const { viewer, archive, archiveSource, T0 } = window.host;
        const backfill = {
          fetch: (stream, ...args) => stream === 'sc1/position'
            ? Promise.resolve([archive.record(stream, T0 + offset)])
            : archive.fetch(stream, ...args),
        };
        viewer.missionState.replaceSource(archiveSource(backfill, 'sc1', { version: 'backfill' }));
      }, offset);
      await expectReadout(true);
    } finally {
      await inPage(() => {
        const { viewer, archive, archiveSource, live } = window.host;
        viewer.missionState.replaceSource(archiveSource(archive, 'sc1', { live }));
      });
    }
    await expectReadout(false);
    assert(await inPage((offset) => {
      const { viewer, T0 } = window.host;
      return viewer.control.getTime() === T0 + offset && !viewer.control.isPlaying();
    }, offset), 'the playhead must stay paused at the same ET');
  });

  console.log('Activities');
  await check('host activities appear in the existing lanes beside catalog-owned ones', async () => {
    const ids = await inPage(() => window.host.viewer.control.listActivities().map((a) => a.id));
    for (const id of ['catalog-campaign', 'sc1-downlink-1', 'sc1-trim-1', 'sc2-perigee-1', 'sc2-imaging-1']) assert(ids.includes(id), `missing ${id}: ${ids}`);
    await page.locator('#viewer button[aria-label="Expand timeline"]').first().click();
    const marks = await page.locator('#viewer .activity-mark').count();
    await page.locator('#viewer button[aria-label="Collapse timeline"]').first().click();
    assert(marks >= 5, `activity marks: ${marks}`);
  });
  await check('selection, inspector, seeking and navigation through the shared operations', async () => {
    await inPage(() => window.host.viewer.control.selectActivity('sc2-perigee-1'));
    await page.locator('#viewer .inspector').waitFor();
    const inspector = await page.locator('#viewer .inspector').innerText();
    assert(/Perigee pass/.test(inspector), inspector);
    const r = await inPage(() => {
      const c = window.host.viewer.control;
      c.seekActivity('sc1-trim-1');
      const t = c.getTime() - window.host.T0;
      c.navigateActivity('previous');
      return { t, selected: c.getSelectedActivity()?.id, events: window.host.seen.activitySelect.map((e) => e.id) };
    });
    assert(r.t === 4500, `seekActivity landed at T0+${r.t}`);
    assert(r.selected === 'sc1-trim-1' && r.events.includes('sc2-perigee-1'), JSON.stringify(r));
  });
  await check('viewer-driven activity navigation notifies the host', async () => {
    const n = await inPage(() => window.host.seen.activitySelect.length);
    await page.locator('#viewer button[aria-label="Previous activity"]').first().click();
    const r = await inPage(() => ({ events: window.host.seen.activitySelect.slice(-1), time: window.host.seen.time.at(-1) }));
    assert(r.events.length && r.events[0].id && (await inPage(() => window.host.seen.activitySelect.length)) > n, JSON.stringify(r));
    assert(r.time.cause === 'viewer', `seek cause: ${JSON.stringify(r.time)}`);
  });
  await check('host activity targets and contextual references survive parsing and selection', async () => {
    const result = await inPage(() => {
      const { viewer, missionPlan } = window.host;
      const [activity] = missionPlan();
      const references = { objects: ['Relay', 'Ground station', 'Instrument'] };
      const withTarget = { ...activity, id: 'with-target', references, target: 'Ground station' };
      const withoutTarget = { ...activity, id: 'without-target', references };
      try {
        viewer.activities.replace('target-test', [withTarget, withoutTarget]);
        const selected = [withTarget, withoutTarget].map(({ id }) => {
          viewer.control.selectActivity(id);
          const record = viewer.control.getSelectedActivity();
          return { id: record.id, target: record.target ?? null, objects: record.references.objects };
        });
        return { selected, objects: references.objects };
      } finally {
        viewer.activities.replace('target-test', []);
      }
    });
    const objects = ['Relay', 'Ground station', 'Instrument'];
    deepEqual(result, {
      objects,
      selected: [
        { id: 'with-target', target: 'Ground station', objects },
        { id: 'without-target', target: null, objects },
      ],
    });
  });
  await check('replacing a host source never touches catalog records nor reselects a removed ID', async () => {
    const r = await inPage(() => {
      const { viewer, missionPlan } = window.host;
      const c = viewer.control;
      c.selectActivity('sc2-imaging-1');
      viewer.activities.replace('mission-plan', missionPlan().filter((a) => a.id !== 'sc2-imaging-1'));
      const cleared = c.getSelectedActivity()?.id ?? null;
      viewer.activities.replace('mission-plan', missionPlan());
      return { cleared, after: c.getSelectedActivity()?.id ?? null, ids: c.listActivities().map((a) => a.id), last: window.host.seen.activitySelect.at(-1) };
    });
    assert(r.cleared === null && r.after === null && r.last.id === null, JSON.stringify(r));
    assert(r.ids.includes('catalog-campaign') && r.ids.includes('sc2-imaging-1'), JSON.stringify(r.ids));
    const clash = await inPage(() => { try { window.host.viewer.activities.replace('other-tool', [{ ...window.host.missionPlan()[0] }]); return 'accepted'; } catch (e) { return e.message; } });
    assert(/duplicate activity id/.test(clash), `ID clash across owners: ${clash}`);
  });

  console.log('Clock and selection synchronization');
  await check('host seeks are labelled as the host\'s; repeats are not re-processed', async () => {
    const r = await inPage(() => {
      const { viewer, T0, seen } = window.host;
      const n = seen.time.length;
      viewer.control.setTime({ kind: 'et', et: T0 + 1234 });
      viewer.control.setTime({ kind: 'et', et: T0 + 1234 });
      return seen.time.slice(n);
    });
    assert(r.length === 1 && r[0].cause === 'host' && r[0].et === (await inPage(() => window.host.T0 + 1234)), JSON.stringify(r));
  });
  await check('viewer-driven time (keyboard in the focused workspace) is labelled viewer', async () => {
    await page.locator('#viewer canvas').click({ position: { x: 300, y: 40 } });
    const n = await inPage(() => window.host.seen.time.length);
    await page.keyboard.press('ArrowRight');
    const r = await inPage((k) => window.host.seen.time.slice(k), n);
    assert(r.length >= 1 && r.every((e) => e.cause === 'viewer'), JSON.stringify(r));
  });
  await check('held Left/Right auto-repeat advances time in both directions', async () => {
    await inPage(() => window.host.viewer.control.setPlaying(false));
    await page.locator('#viewer canvas').click({ position: { x: 300, y: 40 } });
    const time = () => inPage(() => window.host.viewer.control.getTime());
    const start = await time();
    await page.keyboard.down('ArrowRight');
    const first = await time();
    await page.keyboard.down('ArrowRight'); // Playwright sends a repeat keydown while still held
    const second = await time();
    await page.keyboard.up('ArrowRight');
    const step = first - start;
    assert(step > 0 && Math.abs((second - first) - step) < 1e-6,
      `held Right did not repeat: ${JSON.stringify({ start, first, second })}`);

    await page.keyboard.down('ArrowLeft');
    const backFirst = await time();
    await page.keyboard.down('ArrowLeft');
    const backSecond = await time();
    await page.keyboard.up('ArrowLeft');
    assert(Math.abs((second - backFirst) - step) < 1e-6 && Math.abs(backSecond - start) < 1e-6,
      `held Left did not repeat: ${JSON.stringify({ start, second, backFirst, backSecond })}`);
  });
  await check('playback notifications are coalesced and end on the clock\'s value', async () => {
    const r = await inPage(async () => {
      const { viewer, seen } = window.host;
      const c = viewer.control;
      const n = seen.time.length;
      let frames = 0;
      const tick = () => { frames++; if (c.isPlaying()) requestAnimationFrame(tick); };
      c.setTimeRate(30);
      c.setPlaying(true);
      requestAnimationFrame(tick);
      await new Promise((res) => setTimeout(res, 1500));
      c.setPlaying(false);
      await new Promise((res) => setTimeout(res, 400));
      const events = seen.time.slice(n).filter((e) => e.cause === 'playback');
      return { events: events.length, frames, last: events.at(-1)?.et, now: c.getTime() };
    });
    assert(r.events >= 3 && r.events <= 10 && r.frames > r.events, `coalescing: ${JSON.stringify(r)}`);
    assert(r.last === r.now, `last playback notification ${r.last} vs clock ${r.now}`);
  });
  await check('selection both ways', async () => {
    await inPage(() => window.host.viewer.control.select('SC-2'));
    assert((await page.locator('#selection').innerText()) === 'SC-2', 'host did not see its own select');
    const info = page.locator('#viewer button[aria-label="Body info"]');
    if (await info.getAttribute('aria-pressed') !== 'true') await info.click();
    await page.locator('#viewer button[aria-label="Close SC-2"]').click();
    assert(await inPage(() => window.host.viewer.control.getSelected()) === 'SC-2', 'closing inspector cleared selection');
    // The viewer's explicit deselection gesture propagates back to the host.
    await info.focus();
    await page.keyboard.press('Escape');

    const r = await inPage(() => ({ last: window.host.seen.select.at(-1), selected: window.host.viewer.control.getSelected() }));
    assert(r.last.name === null && r.selected === null, JSON.stringify(r));
    await inPage(() => { window.host.viewer.control.select('SC-1'); window.host.viewer.control.deselect(); });
    assert(await page.locator('#selection').innerText() === '—', 'explicit host deselect did not synchronize');
  });

  console.log('Source orchestration');
  await check('rapid seeks abort obsolete requests; late answers are discarded', async () => {
    const r = await inPage(async () => {
      const { viewer, archive, archiveSource, T0 } = window.host;
      archive.latencyMs = 600;
      archive.ignoreAbort = true; // a backend that answers anyway
      viewer.missionState.replaceSource(archiveSource(archive, 'sc2')); // empty cache
      const n = archive.log.length;
      viewer.control.setTime({ kind: 'et', et: T0 + 5000 });
      viewer.control.setTime({ kind: 'et', et: T0 + 13000 });
      await new Promise((res) => setTimeout(res, 1500));
      archive.latencyMs = 40;
      archive.ignoreAbort = false;
      const status = viewer.missionState.status('sc2');
      return {
        log: archive.log.slice(n).map((e) => [Math.round(e.start - T0), Math.round(e.end - T0), e.outcome]),
        stale: status.position.loaded.some((w) => w.start <= T0 + 5000 && w.end >= T0 + 5000),
        current: viewer.control.getObjectState('SC-2').positionAvailability.available,
      };
    });
    assert(r.log.some(([a, b, o]) => a <= 5000 && b >= 5000 && o === 'aborted'), `no aborted request: ${JSON.stringify(r.log)}`);
    assert(!r.stale && r.current, JSON.stringify(r));
  });
  await check('source replacement takes effect without a scene rebuild', async () => {
    await seek(2000);
    const r = await inPage(async () => {
      const { viewer, archive, archiveSource, T0, fixtures } = window.host;
      const objects = viewer.control.listObjects().join();
      archive.sc2OffsetM = [2000, 0, 0];
      viewer.missionState.replaceSource(archiveSource(archive, 'sc2', { version: '2' }));
      for (let i = 0; i < 100 && !viewer.control.getObjectState('SC-2').position; i++) await new Promise((res) => setTimeout(res, 25));
      const p = viewer.control.getObjectState('SC-2', { frame: 'ECLIPJ2000' }).position;
      const truth = fixtures.sc2State(T0 + 2000).position;
      archive.sc2OffsetM = [0, 0, 0];
      return { dx: p[0] - truth[0], dyz: Math.hypot(p[1] - truth[1], p[2] - truth[2]), same: viewer.control.listObjects().join() === objects };
    });
    assert(Math.abs(r.dx - 2) < 1e-3 && r.dyz < 1e-3 && r.same, JSON.stringify(r));
  });
  await check('live updates extend coverage; pending, stale and disconnected are distinct', async () => {
    const r = await inPage(async () => {
      const { viewer, archive, live, T0 } = window.host;
      const c = viewer.control;
      const edge = 4 * 3600;
      live.advance(240, archive);
      c.setTime({ kind: 'et', et: T0 + edge + 120 });
      const liveData = c.getObjectState('SC-1').positionAvailability.available;
      const win = c.getTimelineWindow();
      c.setTime({ kind: 'et', et: T0 + edge + 400 });
      const pending = c.getObjectState('SC-1').positionAvailability.reason;
      await new Promise((res) => setTimeout(res, 3300));
      c.setTime({ kind: 'et', et: T0 + edge + 401 });
      const stale = c.getObjectState('SC-1').positionAvailability.reason;
      live.setConnected(false);
      const disconnected = c.getObjectState('SC-1').positionAvailability.reason;
      live.setConnected(true);
      return { liveData, inWindow: win.start <= T0 + edge + 120 && win.end >= T0 + edge + 120, pending, stale, disconnected };
    });
    assert(r.liveData && r.inWindow, JSON.stringify(r));
    assert(r.pending === 'pending' && r.stale === 'stale' && r.disconnected === 'disconnected', JSON.stringify(r));
  });

  console.log('Resizing and scene switching');
  await check('follows its container, including into the compact layout', async () => {
    await page.click('#narrow');
    await page.waitForFunction(() => { const root = document.getElementById('viewer').shadowRoot; return root.querySelector('canvas').clientWidth === 600 && !!root.querySelector('.compact-dock'); });
    const narrow = await inPage(() => {
      const root = document.getElementById('viewer').shadowRoot;
      return { w: root.querySelector('canvas').clientWidth, h: root.querySelector('canvas').clientHeight, px: root.querySelector('canvas').width, compact: !!root.querySelector('.compact-dock') };
    });
    await page.click('#narrow');
    await page.waitForFunction(() => { const root = document.getElementById('viewer').shadowRoot; return root.querySelector('canvas').clientWidth > 900 && !root.querySelector('.compact-dock'); });
    const wide = await inPage(() => ({ w: document.getElementById('viewer').shadowRoot.querySelector('canvas').clientWidth, compact: !!document.getElementById('viewer').shadowRoot.querySelector('.compact-dock') }));
    assert(Math.abs(narrow.w - 600) <= 2 && Math.abs(narrow.h - 480) <= 2 && narrow.compact, `narrow ${JSON.stringify(narrow)}`);
    assert(narrow.px === Math.round(narrow.w * (await inPage(() => devicePixelRatio))), `drawing buffer ${narrow.px} for ${narrow.w} CSS px`);
    assert(wide.w > 900 && !wide.compact, `wide ${JSON.stringify(wide)}`);
  });
  await check('switches scenes; sources, activities and subscriptions carry over', async () => {
    const r = await inPage(async () => {
      const { viewer, sceneCatalog, seen } = window.host;
      const n = seen.ready.length;
      await viewer.loadCatalog({ json: sceneCatalog(false), baseUrl: document.baseURI });
      const without = viewer.control.listObjects();
      const acts = viewer.control.listActivities().length;
      await viewer.loadCatalog({ json: sceneCatalog(true), baseUrl: document.baseURI });
      return { without, acts, with: viewer.control.listObjects(), readies: seen.ready.length - n, sources: viewer.missionState.sourceIds() };
    });
    assert(!r.without.includes('SC-2') && r.with.includes('SC-2') && r.readies === 2, JSON.stringify(r));
    assert(r.acts >= 5 && r.sources.join() === 'sc1,sc2', JSON.stringify(r));
    await seek(2463.25);
    const err = await inPage(() => {
      const { viewer, T0, fixtures } = window.host;
      const p = viewer.control.getObjectState('SC-1', { frame: 'J2000' }).position, t = fixtures.sc1State(T0 + 2463.25).position;
      return Math.hypot(p[0] - t[0], p[1] - t[1], p[2] - t[2]);
    });
    assert(err < 1e-3, `SC-1 after scene switch: ${err} km`);
  });
  await check('host observation sources share the browser and clear stale selection on replacement and scene load', async () => {
    const first = await inPage(() => {
      const { viewer, T0 } = window.host;
      viewer.observations.replace('planned-overflight', [{
        name: 'Host overflight', target: 'Earth', archive: 'Host plan',
        groups: [{ startEt: T0, endEt: T0 + 90, obsRate: 0, provenance: 'planned' }],
        coverage: { kind: 'footprint', polygonLonLat: [[[10, 10], [11, 10], [11, 11], [10, 10]]] },
      }]);
      return viewer.control.listObservations().find(row => row.runtimeSource === 'host:planned-overflight');
    });
    assert(first?.provenance === 'planned' && first.target === 'Earth', JSON.stringify(first));
    await page.getByRole('button', { name: 'Observations', exact: true }).first().click();
    await page.getByRole('list', { name: 'Observations in scene' }).getByRole('button', { name: /Host overflight/ }).click();
    const report = await inPage(async record => {
      const { viewer, T0, sceneCatalog } = window.host;
      const selected = viewer.control.getSelected() === record.ref.observation;
      viewer.observations.replace('planned-overflight', [{
        name: 'Host overflight', target: 'Earth',
        groups: [{ startEt: T0 + 45, endEt: T0 + 90, obsRate: 0, provenance: 'simulated' }],
        coverage: { kind: 'unavailable' },
      }]);
      const stale = !viewer.control.selectObservation(record.ref) && viewer.control.getSelected() === null;
      const current = viewer.control.listObservations().filter(row => row.runtimeSource === 'host:planned-overflight');
      await viewer.loadCatalog({ json: sceneCatalog(true), baseUrl: document.baseURI });
      return { selected, stale, current: current.map(row => row.provenance),
        after: viewer.control.listObservations().some(row => row.runtimeSource === 'host:planned-overflight') };
    }, first);
    deepEqual(report, { selected: true, stale: true, current: ['simulated'], after: false });
  });
  await check('host images can be shown and hidden from In scene in a narrow embed', async () => {
    const initial = await inPage(() => {
      const { viewer, T0 } = window.host;
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 16;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = 'orange';
      ctx.fillRect(0, 0, 16, 16);
      viewer.control.setPlaying(false);
      viewer.observations.replace('camera-test', [{
        name: 'Host camera image', target: 'Earth', coverage: { kind: 'unavailable' },
        groups: [{ startEt: T0, endEt: T0 + 90, exposureEt: T0 + 45, obsRate: 0, recordId: 'host-detector-01',
          image: { url: canvas.toDataURL(), provenance: 'simulated',
            camera: { widthPx: 16, heightPx: 16, focalLengthPx: [16, 16], principalPointPx: [8, 8], calibrationSource: 'Fixture' },
            acquisition: { source: 'explicit', positionKm: [0, 0, 7000], cameraToTarget: [0, 1, 0, 0] } },
        }],
      }]);
      return viewer.control.getTime();
    });
    await page.click('#narrow');
    await page.locator('.compact-dock').waitFor();
    const tool = page.getByRole('button', { name: 'Observations', exact: true }).first();
    if (!(await page.getByRole('list', { name: 'Observations in scene' }).isVisible())) await tool.click();
    await page.getByLabel('Search observations in scene').fill('host-detector-01');
    const row = page.getByRole('list', { name: 'Observations in scene' }).getByRole('listitem');
    await row.getByText('Image available', { exact: true }).waitFor();
    await row.getByRole('button', { name: 'Show image on surface', exact: true }).click();
    await page.waitForFunction(() => window.host.viewer.control.listObservationProjections().some(p =>
      p.recordId === 'host-detector-01' && p.visible && p.timeDisplay === 'always' && p.state === 'ready'));
    await row.getByRole('button', { name: 'Hide surface image', exact: true }).click();
    await row.getByText('Hidden', { exact: true }).waitFor();
    assert((await inPage(() => window.host.viewer.control.getTime())) === initial, 'Toggling the host image moved the clock');
    await page.getByLabel('Search observations in scene').fill('');
    await inPage(() => window.host.viewer.observations.remove('camera-test'));
    await page.click('#narrow');
    await page.locator('.compact-dock').waitFor({ state: 'hidden' });
  });
  await check('host activities clashing with a newly loaded catalog reject the load, naming the owner', async () => {
    const r = await inPage(async () => {
      const { viewer, sceneCatalog } = window.host;
      await viewer.loadCatalog({ json: { ...sceneCatalog(true), activities: [] }, baseUrl: document.baseURI });
      // Registered while no scene record holds the ID; the next catalog does.
      viewer.activities.replace('clash', [structuredClone(sceneCatalog().activities[0])]);
      let error = null;
      try { await viewer.loadCatalog({ json: sceneCatalog(true), baseUrl: document.baseURI }); } catch (e) { error = { name: e.name, conflicts: e.conflicts }; }
      const ids = viewer.control.listActivities().map((a) => a.id);
      const owners = viewer.activities.owners();
      viewer.activities.remove('clash');
      return { error, ids, owners, objects: viewer.control.listObjects() };
    });
    assert(r.error?.name === 'ActivityConflictError' && r.error.conflicts.length === 1 && r.error.conflicts[0].owner === 'clash', JSON.stringify(r.error));
    // The scene is up, the catalog's record and the other owners' are shown, the clashing owner is not.
    assert(r.objects.includes('SC-2') && r.ids.filter((id) => id === 'catalog-campaign').length === 1 && r.ids.includes('sc2-perigee-1'), JSON.stringify(r));
    assert(r.owners.includes('clash') && r.owners.includes('mission-plan'), JSON.stringify(r.owners));
  });

  console.log('Disposal and remount');
  await check('dispose releases everything and leaves the page as it found it', async () => {
    const r = await inPage(async () => {
      const { viewer } = window.host;
      await viewer.dispose();
      await new Promise((res) => setTimeout(res, 100));
      const shadow = document.getElementById('viewer').shadowRoot;
      return {
        shadowChildren: shadow.childElementCount,
        globalStyle: !!document.querySelector('style[data-cosmolabe]'),
        liveWorkers: window.__probe.liveWorkers(), workers: window.__probe.workers(),
        liveContexts: window.__probe.liveContexts(),
        listeners: window.__probe.listeners(),
      };
    });
    await inPage(() => { window.host.viewer = null; });
    assert(r.shadowChildren === 0 && !r.globalStyle, JSON.stringify(r));
    assert(r.liveWorkers === 0, `workers still running: ${r.liveWorkers} of ${r.workers}`);
    assert(r.liveContexts === 0, `WebGL contexts not released: ${r.liveContexts}`);
    // Svelte's runtime registers one document 'reset' listener the first time
    // any component binds a form value, and keeps it for the page's life. It
    // is inert for host forms and does not grow with remounts (checked below).
    const extra = r.listeners.filter((l, i) => r.listeners.indexOf(l) === i && r.listeners.filter((x) => x === l).length > bareListeners.filter((x) => x === l).length);
    const leaked = extra.filter((l) => l !== 'reset');
    disposedListeners = r.listeners;
    assert(leaked.length === 0, `window/document listeners left: ${leaked.join(', ')} (bare page: ${bareListeners.join(', ')})`);
    assert((await hostStyle()) === before, 'host page changed after dispose');
  });
  await check('remounts clean: fresh panels, selection and timeline; data correct', async () => {
    const r = await inPage(async () => {
      const v = await window.host.mount();
      return { selected: v.control.getSelected(), activity: v.control.getSelectedActivity()?.id ?? null, objects: v.control.listObjects() };
    });
    assert(r.selected === null && r.activity === null && r.objects.includes('SC-2'), JSON.stringify(r));
    await seek(1000.5);
    const err = await inPage(() => {
      const { viewer, T0, fixtures } = window.host;
      const p = viewer.control.getObjectState('SC-1', { frame: 'J2000' }).position, t = fixtures.sc1State(T0 + 1000.5).position;
      return Math.hypot(p[0] - t[0], p[1] - t[1], p[2] - t[2]);
    });
    assert(err < 1e-3, `SC-1 after remount: ${err} km`);
    await inPage(() => window.host.viewer.dispose());
    const again = await inPage(() => window.__probe.listeners());
    assert(again.join() === disposedListeners.join(), `listeners after a second mount cycle: ${again} vs ${disposedListeners}`);
    await inPage(() => window.host.mount());
  });

  // Dispose A while its catalog request is held, mount B, then let A's request
  // finish: A must not tear down, report into, or otherwise touch B.
  for (const outcome of ['resolves', 'rejects']) {
    await check(`a disposed mount's late catalog ${outcome === 'resolves' ? 'answer' : 'failure'} and old handles never touch the next mount`, async () => {
      let held, onHit;
      const hit = new Promise((resolve) => { onHit = resolve; });
      await page.route('**/delayed-catalog.json', (route) => { held = route; onHit(); });
      await inPage(async () => {
        await window.host.viewer.dispose();
        const a = await window.host.mountCosmolabe(document.getElementById('viewer'));
        window.__oldViewer = a;
        window.__oldLoad = a.loadCatalog('delayed-catalog.json').then(() => 'resolved', (e) => e.message);
      });
      await hit;
      await inPage(async () => {
        await window.__oldViewer.dispose();
        await window.host.mount();
      });
      await seek(1000.5);
      const before = await inPage(() => ({ t: window.host.viewer.control.getTime(), sel: window.host.viewer.control.getSelected() }));
      if (outcome === 'resolves') {
        const body = JSON.stringify(await inPage(() => window.host.sceneCatalog(false)));
        await held.fulfill({ contentType: 'application/json', body });
      } else {
        expectedAborts++;
        await held.abort('failed');
      }
      await page.unroute('**/delayed-catalog.json');
      const r = await inPage(async () => {
        const old = window.__oldViewer, v = window.host.viewer;
        const oldLoad = await window.__oldLoad;
        await new Promise((res) => setTimeout(res, 300));
        const attempts = {
          setTime: () => old.control.setTime({ kind: 'et', et: window.host.T0 + 50 }),
          select: () => old.control.select('SC-2'),
          track: () => old.control.track('SC-2'),
          on: () => old.control.on('time', () => {}),
          getTime: () => old.control.getTime(),
          capabilities: () => old.capabilities.listCapabilities(),
          addSource: () => old.missionState.addSource({ id: 'x', position: { timeScale: 'TDB', frame: 'J2000', center: 'Earth', positionUnits: 'km', velocityUnits: 'km/s', maxSampleSpacing: 60 } }),
          removeActivities: () => old.activities.remove('mission-plan'),
          loadCatalog: () => old.loadCatalog({ json: window.host.sceneCatalog(false) }),
        };
        const refused = [];
        for (const [name, fn] of Object.entries(attempts)) {
          try { const p = fn(); if (p?.then) await p; } catch (e) { if (/disposed/.test(e.message)) refused.push(name); }
        }
        const { T0, fixtures } = window.host;
        const p = v.control.getObjectState('SC-1', { frame: 'J2000' }).position, truth = fixtures.sc1State(T0 + 1000.5).position;
        return {
          oldLoad, refused, attempted: Object.keys(attempts),
          t: v.control.getTime(), sel: v.control.getSelected(), tracked: v.control.getTracked(),
          objects: v.control.listObjects(), activities: v.control.listActivities().map((a) => a.id),
          err: Math.hypot(p[0] - truth[0], p[1] - truth[1], p[2] - truth[2]),
          liveContexts: window.__probe.liveContexts(),
          loadError: !!document.getElementById('viewer').shadowRoot.textContent.match(/Couldn't load/),
        };
      });
      assert(/disposed/.test(r.oldLoad), `old load settled as: ${r.oldLoad}`);
      assert(r.refused.join() === r.attempted.join(), `old handle accepted: ${r.attempted.filter((n) => !r.refused.includes(n))}`);
      assert(r.t === before.t && r.sel === before.sel && r.tracked !== 'SC-2', `new mount changed: ${JSON.stringify(r)} vs ${JSON.stringify(before)}`);
      assert(r.objects.includes('SC-2') && r.activities.includes('sc2-perigee-1') && r.err < 1e-3, JSON.stringify(r));
      assert(r.liveContexts === 1 && !r.loadError, `scene torn down or error shown: ${JSON.stringify(r)}`);
    });
  }

  await check('a custom non-PDS archive uses the same search and surface actions', async () => {
    const start = await inPage(async () => {
      const host = window.host;
      await host.viewer.dispose();
      const footprint = [[[[0, 0], [4, 0], [4, 4], [0, 4], [0, 0]]]];
      let replayKnown = false;
      window.reinspectSurvey = () => { replayKnown = true; };
      const viewer = await host.mountCosmolabe(document.getElementById('viewer'), {
        observationArchives: [{
          id: 'survey-plans', name: 'Survey plans', targets: ['Earth'], defaults: { target: 'Earth' },
          async search(query) {
            if (query.target !== 'Earth') throw new Error('Expected scene target');
            return { records: [{ id: 'survey-12', target: 'Earth', archive: 'Survey plans', timeSystem: 'UTC',
              startTime: '2026-08-18T10:22:04Z', footprint },
              ...['sky-1', 'sky-2'].map((id) => ({ id, target: 'Sky', surfaceTargets: ['Earth'], archive: 'Survey plans', timeSystem: 'UTC', startTime: '2026-08-18T10:23:04Z' }))],
            total: 3, more: false };
          },
          async inspect(record) {
            if (record.id === 'sky-1') return { availability: { surface: 'none', replay: 'none', projectionReason: 'The field of view misses Earth.' } };
            return { availability: { surface: 'footprint', replay: replayKnown ? 'on-demand' : 'none' }, ...(record.id === 'sky-2' ? { surfaceTarget: 'Earth' } : {}) };
          },
          // As a provider that cannot place a record nothing was found in view for.
          previewFootprint(record, details) {
            if (record.id === 'sky-1' && details) throw new Error('This product targets a body outside the scene.');
            return null;
          },
          async replay() { throw new Error('The fixture geometry source is offline.'); },
          async load({ id }) {
            return { observation: { name: id, target: 'Earth', archive: 'Survey plans',
              coverage: { kind: 'footprint', polygonLonLat: [footprint[0][0]] },
              groups: [{ recordId: id, obsRate: 0, startEt: host.T0 + 60, endEt: host.T0 + 90,
                exposureEt: replayKnown ? host.T0 + 65 : undefined, provenance: 'planned' }] } };
          },
        }],
      });
      window.customArchiveViewer = viewer;
      await viewer.loadCatalog({ json: host.sceneCatalog(false), baseUrl: document.baseURI });
      viewer.control.setPlaying(false);
      return viewer.control.getTime();
    });
    await page.getByRole('button', { name: 'Observations', exact: true }).first().click();
    await page.getByRole('button', { name: 'Discover', exact: true }).click();
    await page.getByRole('button', { name: 'Find observations', exact: true }).click();
    const result = page.getByRole('list', { name: 'Archive results' }).getByRole('button', { name: /survey-12/ });
    await result.click();
    await page.getByRole('button', { name: 'Show footprint', exact: true }).click();
    await page.waitForFunction(() => window.customArchiveViewer.control.listObservations().some(row => row.productId === 'survey-12'));
    await page.getByRole('button', { name: 'Release footprint', exact: true, pressed: true }).waitFor();
    const current = await inPage(() => {
      const viewer = window.customArchiveViewer;
      return { time: viewer.control.getTime(), records: viewer.control.listObservations() };
    });
    assert(current.time === start, 'Showing the host footprint changed time');
    assert(current.records.some(row => row.productId === 'survey-12' && row.provenance === 'planned'), 'The host product was not loaded');
    // Aimed at the sky: one with nothing in view stays a photo without an error, one with Earth in view goes on Earth.
    const archive = page.getByRole('list', { name: 'Archive results' });
    await archive.getByRole('button', { name: /sky-1/ }).click();
    const selection = page.getByRole('region', { name: 'Archive observation details' });
    await selection.getByText('The field of view misses Earth.', { exact: true }).waitFor();
    assert(await selection.getByRole('heading', { name: 'sky-1' }).isVisible() && await selection.getByRole('button', { name: /Show/ }).count() === 0
      && await selection.getByRole('button', { name: 'Go to Sky' }).isDisabled(), 'A record with nothing in view offered a projection');
    await archive.getByRole('button', { name: /sky-2/ }).click();
    await selection.getByText(/^Earth · /).waitFor();
    await selection.getByRole('button', { name: 'Show footprint', exact: true }).click();
    await selection.getByRole('button', { name: 'Release footprint', exact: true, pressed: true }).waitFor();
    // Selecting another record and coming back finds it again, by the body it was checked on.
    await archive.getByRole('button', { name: /survey-12/ }).click();
    await archive.getByRole('button', { name: /sky-2/ }).click();
    await selection.getByRole('button', { name: 'Release footprint', exact: true, pressed: true }).waitFor();
    const sky = await inPage(() => window.customArchiveViewer.control.listObservations().filter((row) => row.productId === 'sky-2'));
    assert(sky.length === 1 && sky[0].target === 'Earth' && sky[0].runtimeSource === 'archive:["survey-plans","sky-2","Earth"]', JSON.stringify(sky));
    await inPage(() => window.reinspectSurvey());
    await result.click();
    await page.getByRole('button', { name: 'Replay acquisition', exact: true }).click();
    await page.getByText('The fixture geometry source is offline.', { exact: true }).waitFor();
    const replay = await inPage(async () => {
      const control = window.customArchiveViewer.control;
      const row = control.listObservations().find(r => r.productId === 'survey-12');
      const refused = !control.selectObservation(row.ref, { action: 'instrument' });
      let error;
      try { await control.replayObservation(row.ref); } catch (e) { error = e.message; }
      const afterFailure = control.getTime();
      const instrument = control.getInstrument();
      const seek = control.selectObservation(row.ref, { action: 'seek' });
      return { refused, error, afterFailure, instrument, seek, seekEt: control.getTime(), acquisitionEt: row.acquisitionEt, ref: row.ref };
    });
    assert(replay.refused && replay.error === 'The fixture geometry source is offline.', JSON.stringify(replay));
    assert(replay.afterFailure === start && !replay.instrument, JSON.stringify(replay));
    deepEqual(replay.ref, current.records.find(row => row.productId === 'survey-12').ref);
    assert(replay.acquisitionEt !== null && replay.seek && replay.seekEt === replay.acquisitionEt, JSON.stringify(replay));
    await page.getByRole('button', { name: 'Product details', exact: true }).click();
    await page.getByRole('button', { name: 'Remove from scene', exact: true }).click();
    assert(!await inPage(() => window.customArchiveViewer.control.listObservations().some(r => r.productId === 'survey-12')),
      'The product was still loaded after removing it from Search');
    await inPage(() => window.customArchiveViewer.dispose());
  });

  await check('automatic discovery shows a host archive as playback reaches it, within its budgets, and leaves nothing behind', async () => {
    const start = await inPage(async () => {
      const host = window.host;
      // One exposure a minute from T0 + 30 min, on a wide camera above Earth, one of them of a body this scene
      // lacks, one aimed at the sky with Earth in view, one aimed at the sky alone, and five more at the same instant as auto-16.
      const requests = window.autoRequests = { searches: [], inspected: [], loads: 0, live: 0, peak: 0, photos: 0 };
      const image = (n) => {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 64;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = `hsl(${n * 40} 90% 55%)`;
        ctx.fillRect(0, 0, 64, 64);
        return canvas;
      };
      const iso = (s) => host.utc(host.T0 + s).replace('Z', '');
      const offset = window.autoStart = (id) => 1800 + 60 * Math.min(Number(id.slice(5)), 100) - (Number(id.slice(5)) >= 100 ? 60 * 84 : 0);
      const records = [...Array.from({ length: 40 }, (_, n) => n), 100, 101, 102, 103, 104].map((n) => ({ id: `auto-${n}`,
        target: n === 1 ? 'Ceres' : n === 0 || n === 3 ? 'Sky' : 'Earth', ...(n === 0 ? { surfaceTargets: ['Earth'] } : n === 3 ? { surfaceTargets: [] } : {}), archive: 'Survey', timeSystem: 'UTC', startTime: iso(offset(`auto-${n}`)), stopTime: iso(offset(`auto-${n}`) + 1) }));
      const counted = async (work) => {
        requests.peak = Math.max(requests.peak, ++requests.live);
        try { await new Promise((r) => setTimeout(r, 40)); return work(); } finally { requests.live--; }
      };
      const viewer = await host.mountCosmolabe(document.getElementById('viewer'), {
        observationArchives: [{
          id: 'survey', name: 'Survey', targets: ['Earth'], defaults: { target: 'Earth' }, supportsAllTargets: true,
          // Thumbnails one at a time, as an archive that lists none with its results gives them.
          photo: { matches: (id) => id.startsWith('auto-'), resolve: async (id) => { requests.photos++; return image(Number(id.slice(5))).toDataURL(); } },
          search: (query) => counted(() => {
            requests.searches.push({ allTargets: query.allTargets, start: query.start, end: query.end });
            const found = records.filter((r) => r.stopTime >= query.start && r.startTime <= query.end);
            return { records: found.slice(query.offset, query.offset + 24), total: found.length, more: query.offset + 24 < found.length };
          }),
          inspect: (record) => counted(() => { requests.inspected.push(record.id); (window.autoTimes ??= []).push(`${record.id.slice(5)}@${Math.round(performance.now())}`);
            return { availability: { surface: 'image', replay: 'none' }, surfaceTarget: 'Earth' }; }),
          async load(record) {
            const n = Number(record.id.slice(5));
            const startEt = host.T0 + offset(record.id);
            return { observation: { name: record.id, target: 'Earth', archive: 'Survey', coverage: { kind: 'unavailable' },
              groups: [{ recordId: record.id, obsRate: 0, startEt, endEt: startEt + 1, exposureEt: startEt, provenance: 'simulated', image: {
                url: 'https://survey.invalid/never-fetched', provenance: 'simulated',
                camera: { widthPx: 64, heightPx: 64, focalLengthPx: [32, 32], principalPointPx: [32, 32], calibrationSource: 'Fixture' },
                acquisition: { source: 'explicit', positionKm: [0, 0, 20000], cameraToTarget: [0, 1, 0, 0] } } }] },
            image: { kind: 'loader', load: async () => { requests.loads++; return { width: 64, height: 64, source: image(n) }; } } };
          },
        }],
      });
      window.autoViewer = viewer;
      await viewer.loadCatalog({ json: host.sceneCatalog(false), baseUrl: document.baseURI });
      viewer.control.setPlaying(false);
      viewer.control.setTime({ kind: 'et', et: host.T0 + 1780 });
      viewer.control.setCamera([9000, 0, 30000], [0, 0, 0]);
      const c = viewer.control.getCamera();
      return { et: viewer.control.getTime(), camera: JSON.stringify([c.position, c.target]) };
    });
    const automatic = () => inPage(() => window.autoViewer.control.listObservations().filter((r) => r.runtimeSource?.startsWith('auto-archive:')).length);
    await page.getByRole('button', { name: 'Observations', exact: true }).first().click();
    await page.getByRole('button', { name: 'Automatic', exact: true }).click();
    const toggle = page.getByRole('checkbox', { name: 'Automatic discovery', exact: true });
    assert(!(await toggle.isChecked()), 'Automatic discovery should start off');
    await page.waitForTimeout(600);
    assert((await inPage(() => window.autoRequests.searches.length)) === 0, 'The archive was searched before discovery was turned on');

    await toggle.check();
    const rows = page.getByRole('list', { name: 'Automatic observations' });
    /** The list marks as many as the renderer drew. It follows within one update. */
    const marked = async (n) => {
      const until = Date.now() + 15_000;
      let count;
      while ((count = await rows.locator('[data-auto-shown="true"]').count()) !== n) {
        assert(Date.now() < until, `The list marks ${count} on screen, not ${n}`);
        await page.waitForTimeout(100);
      }
    };
    await rows.locator('[data-auto-result="image"]').first().waitFor();
    await rows.getByText(/Photo only · Ceres is not in this scene/).waitFor();
    await rows.getByText(/Photo only · Survey lists no body’s surface in view/).waitFor();
    await rows.getByText(/Earth \(intended: Sky\)/).waitFor();
    const paused = await inPage(() => {
      const c = window.autoViewer.control.getCamera();
      return { et: window.autoViewer.control.getTime(), camera: JSON.stringify([c.position, c.target]), instrument: window.autoViewer.control.getInstrument() };
    });
    assert(paused.et === start.et && paused.camera === start.camera && !paused.instrument, `Discovery moved the scene: ${JSON.stringify({ start, paused })}`);

    // Stopped for longer than ten seconds, the list holds still: no row, picture or thumbnail state changes, and nothing is asked again.
    await page.locator('[data-auto-status="ready"]').waitFor();
    await rows.locator('[data-thumbnail="ready"]').first().waitFor();
    await rows.locator('[data-thumbnail="loading"]').waitFor({ state: 'detached' });
    const photos = await inPage(() => window.autoRequests.photos);
    await rows.evaluate((list) => {
      window.autoChanges = [];
      window.autoObserver = new MutationObserver((changes) => window.autoChanges.push(...changes.map((c) => `${c.type} ${c.attributeName ?? ''} ${c.target.className}`)));
      window.autoObserver.observe(list, { subtree: true, childList: true, attributes: true, attributeFilter: ['src', 'data-thumbnail', 'data-auto-id'] });
    });
    await page.waitForTimeout(11_000);
    const changes = await inPage(() => { window.autoObserver.disconnect(); return window.autoChanges; });
    assert(!changes.length, `The list changed ${changes.length} times with the clock stopped: ${[...new Set(changes)].slice(0, 5)}`);
    assert((await inPage(() => window.autoRequests.photos)) === photos, 'Thumbnails were asked for again with the clock stopped');

    // Every exposure found is on the timeline, prepared or not. A row's time goes to its exposure, and so does its mark.
    const expand = page.getByTitle('Expand the observation timeline');
    if (await expand.count()) await expand.click();
    const lane = page.locator('[data-tl-row="plugin:automatic-observations"]');
    const marks = () => lane.locator('[data-tl-event-mark]').evaluateAll((all) => all.map((mark) => mark.getAttribute('aria-label')));
    const listed = await marks();
    assert(listed.length > (await automatic()) && listed.length >= (await inPage(() => window.autoRequests.inspected.length)), `The timeline lists ${listed.length} exposures`);
    const { height } = await lane.boundingBox();
    const last = rows.locator('[data-auto-phase="upcoming"][data-auto-result="pending"]').last();
    const goal = await last.getAttribute('data-auto-id');
    await last.getByRole('button', { name: `Jump to ${goal} at`, exact: false }).click();
    const jumped = await inPage((id) => window.autoViewer.control.getTime() - window.host.T0 - window.autoStart(id), goal);
    assert(Math.abs(jumped) < 0.002, `The jump to ${goal} missed its shutter by ${jumped} s`);
    await rows.locator(`.focused[data-auto-id="${goal}"]`).waitFor();
    await lane.locator(`[aria-label^="Jump to ${goal} "][aria-pressed="true"]`).waitFor();
    await lane.locator('[aria-label^="Jump to auto-0 "]').press('Enter');
    const back = await inPage(() => window.autoViewer.control.getTime() - window.host.T0 - window.autoStart('auto-0'));
    assert(Math.abs(back) < 0.002, `The mark of auto-0 missed its shutter by ${back} s`);
    await inPage((et) => window.autoViewer.control.setTime({ kind: 'et', et }), start.et);
    await page.waitForTimeout(500);
    await page.locator('[data-auto-status="ready"]').waitFor();

    if (await page.getByRole('button', { name: 'Collapse timeline', exact: true }).count()) await page.getByRole('button', { name: 'Collapse timeline', exact: true }).first().click();
    await inPage((et) => window.autoViewer.control.setTime({ kind: 'et', et }), start.et);
    await page.waitForTimeout(500);
    await page.locator('[data-auto-status="ready"]').waitFor();

    // Play 60x: every exposure lasts one second, a sixtieth of a second of playback, and is held for 6 s of it.
    // Every frame is sampled, not only the scheduler's own updates four times a second.
    await inPage(() => {
      window.autoTicks = []; let last = performance.now(); setInterval(() => { const n = performance.now(); window.autoTicks.push(Math.round(n - last)); last = n; }, 250);
      window.autoTimes?.push(`play@${Math.round(performance.now())}`); window.autoStatus = [];
      const { control } = window.autoViewer;
      const seen = window.autoSeen = { drawn: [], frames: 0, held: 0, records: 0, together: 0, early: [], late: [] };
      const watch = () => {
        seen.frames++;
        const projections = control.listObservationProjections();
        const drawn = projections.filter((p) => p.display === 'drawn');
        const now = control.getTime() - window.host.T0;
        for (const { recordId } of drawn) {
          if (!seen.drawn.includes(recordId)) seen.drawn.push(recordId);
          const start = window.autoStart(recordId);
          if (now < start) seen.early.push([recordId, now - start]);
          if (now > start + 360 + 60) seen.late.push([recordId, now - start]); // a second of slack for a slow frame
        }
        seen.together = Math.max(seen.together, drawn.length);
        seen.held = Math.max(seen.held, projections.length);
        seen.records = Math.max(seen.records, control.listObservations().filter((r) => r.runtimeSource?.startsWith('auto-archive:')).length);
        window.autoWatch = requestAnimationFrame(watch);
      };
      watch();
      control.setTimeRate(60);
      control.setPlaying(true);
    });
    /** Wait for playback to get there, or say how far it got. */
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval', { interval: 1000 }); await cdp.send('Profiler.start');
    setTimeout(async () => {
      const { profile } = await cdp.send('Profiler.stop');
      const nodes = new Map(profile.nodes.map((n) => [n.id, n])); const parent = new Map(); for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
      const nm = (n) => `${n.callFrame.functionName || 'anon'}:${n.callFrame.lineNumber}:${n.callFrame.columnNumber}`;
      const self = new Map();
      profile.samples.forEach((id, k) => { const ms = profile.timeDeltas[k] / 1000; const stack = []; for (let at = id; at; at = parent.get(at)) stack.push(nm(nodes.get(at))); const key = stack.slice(0, 9).join(' < '); self.set(key, (self.get(key) ?? 0) + ms); });
      for (const [k, ms] of [...self].sort((a, b) => b[1] - a[1]).slice(0, 14)) console.log(`DIAG ${Math.round(ms)} ms ${k}`);
      console.log(`DIAG programs ${JSON.stringify(await page.evaluate(() => window.autoViewer.renderer?.renderer?.info?.programs?.length ?? null))}`);
    }, 18_000);
    const played = (done) => page.waitForFunction(done, null, { timeout: 60_000 }).catch(async () => {
      const state = await inPage(() => {
        const { control } = window.autoViewer;
        return { clock: control.getTime() - window.host.T0, playing: control.isPlaying(), rate: control.getRate?.(), seen: window.autoSeen,
          times: window.autoTimes, ticks: window.autoTicks.slice(0, 120), requests: { ...window.autoRequests, searches: window.autoRequests.searches.length },
          images: control.listObservationProjections().map((p) => `${p.recordId} ${p.state} ${p.display}`) };
      });
      throw new Error(`Playback did not get there: ${JSON.stringify(state)}`);
    });
    await played(() => window.autoSeen.drawn.length >= 4);
    // "All" shows the user's own images at any time. These keep to their shutters, and to their limit when six open at once.
    await inPage(() => window.autoViewer.control.setObservationDisplayMode('image', 'all'));
    await played(() => window.autoSeen.drawn.filter((id) => window.autoStart(id) === window.autoStart('auto-16')).length >= 3);
    await inPage(() => { window.autoViewer.control.setPlaying(false); cancelAnimationFrame(window.autoWatch); });
    const r = await inPage(() => ({ seen: window.autoSeen, requests: window.autoRequests }));
    assert(r.seen.together === 3 && r.seen.held <= 6 && r.seen.records <= 13, `Drew too few, or went over budget: ${JSON.stringify(r.seen)}`);
    assert(!r.seen.early.length && !r.seen.late.length, `Drawn outside its exposure and hold: ${JSON.stringify(r.seen)}`);
    assert(r.seen.drawn.includes('auto-0'), 'An exposure aimed at the sky was not drawn on the body in view');
    assert(r.requests.peak <= 2, `More than one search and one check ran at once: ${r.requests.peak}`);
    assert(r.requests.searches.every((q) => q.allTargets), 'The provider can search all targets, so it should be asked to');
    assert(new Set(r.requests.inspected).size === r.requests.inspected.length && !r.requests.inspected.some((id) => id === 'auto-1' || id === 'auto-3'), `Repeated or needless checks: ${r.requests.inspected}`);
    await marked(3);
    if (await page.getByRole('button', { name: 'Expand timeline', exact: true }).count()) await page.getByRole('button', { name: 'Expand timeline', exact: true }).first().click();
    const kept = await marks();
    assert(listed.every((mark) => kept.includes(mark)), `Left the timeline during playback: ${listed.filter((mark) => !kept.includes(mark))}`);
    assert((await lane.boundingBox()).height === height, 'The timeline track changed height');
    if (process.env.CL_SHOTS) await page.screenshot({ path: path.join(process.env.CL_SHOTS, 'embed-automatic-playback.png') });
    await inPage(() => window.autoViewer.control.setObservationDisplayMode('image', 'off'));
    await page.waitForFunction(() => window.autoViewer.control.listObservationProjections().length === 0);
    await marked(0);
    await inPage(() => window.autoViewer.control.setObservationDisplayMode('image', 'auto'));
    await page.waitForFunction(() => window.autoViewer.control.listObservationProjections().filter((p) => p.display === 'drawn').length === 3);

    // What the user hides stays away when discovery is turned off and on, until it is restored.
    const shownRow = rows.locator('[data-auto-shown="true"]').first();
    const hidden = (await shownRow.getByRole('button', { name: /^Hide / }).getAttribute('aria-label')).slice(5);
    await shownRow.getByRole('button', { name: /^Hide / }).click();
    await toggle.uncheck();
    await toggle.check();
    await marked(3);
    assert((await rows.getByText(hidden, { exact: true }).count()) === 0, `${hidden} came back after it was hidden`);
    await page.getByRole('button', { name: 'Restore 1 hidden', exact: true }).click();
    await rows.getByText(hidden, { exact: true }).waitFor();

    // A kept record becomes the user's; everything else leaves with the setting.
    await rows.getByRole('button', { name: /^Keep .* in scene$/ }).first().click();
    await page.getByRole('button', { name: 'In scene (1)', exact: true }).waitFor();
    await toggle.uncheck();
    assert((await automatic()) === 0, 'Turning discovery off left its records in the scene');
    const left = await inPage(() => window.autoViewer.control.listObservationProjections());
    assert(left.length === 1 && left[0].timeDisplay === 'always', `Kept images: ${JSON.stringify(left)}`);

    // The setting carries to the next scene, its records do not.
    await toggle.check();
    await page.waitForFunction(() => window.autoViewer.control.listObservations().some((row) => row.runtimeSource?.startsWith('auto-archive:')));
    await inPage(() => window.autoViewer.loadCatalog({ json: window.host.sceneCatalog(false), baseUrl: document.baseURI }));
    assert(!(await inPage(() => window.autoViewer.control.listObservations().some((row) => row.runtimeSource?.startsWith('archive:')))), 'The kept record outlived its scene');
    await inPage(() => window.autoViewer.dispose());
    const after = await inPage(() => window.autoRequests.searches.length);
    await page.waitForTimeout(1000);
    assert((await inPage(() => window.autoRequests.searches.length)) === after, 'Discovery outlived the workspace');
  });

  await check('no console errors or page errors', async () => {
    assert(problems.length === 0, problems.join('\n'));
  });
} finally {
  await browser.close();
  server.kill();
}

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  for (const f of failures) console.log(` - ${f}`);
  process.exit(1);
}
