#!/usr/bin/env node
/**
 * What coverage-indexed residency would save on a real catalog, against the
 * eager loader, measured rather than estimated (#440).
 *
 * Drives `KernelResidency` (apps/viewer/src/lib/kernel-residency.ts) over a
 * real CSPICE instance through the scenarios the issue names -- cold open,
 * forward and reverse playback across the whole tour at several rates, distant
 * random seeks, and repeated crossings of one seam -- and reports, per
 * scenario: bytes that would cross the network (served sizes, `.gz` where the
 * catalog serves it), the most decoded bytes held at once (what a SPICE
 * instance stages, and what every worker copy of the set would cost too), how
 * often a kernel had to be fetched again, the slowest single commit (the
 * synchronous furnish/unload a frame would absorb), and how many frames found
 * their epoch not ready before that frame's fetches landed -- the frames a
 * coherent clock would have to hold for the network.
 *
 * Network time is not modelled: fetches resolve on the next tick, in a
 * shuffled order. Browser fetch/gunzip timing and real-device memory belong to
 * the browser pilot (#88); this measures what the policy itself costs.
 *
 * Usage:
 *   node scripts/measure-kernel-residency.mjs apps/viewer/test-catalogs/cassini-soi.json [--json out.json]
 *
 * Needs the packages built (npm run build) and the catalog's kernels present.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { performance } from 'node:perf_hooks';
import { createSpiceBindings } from 'cspice-wasm';
import { buildManifest } from './build-kernel-manifest.mjs';
import { KernelResidency, DEFAULT_RESIDENCY_POLICY } from '../apps/viewer/src/lib/kernel-residency.ts';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { json: { type: 'string' } } });
if (positionals.length !== 1) {
  console.error('usage: node scripts/measure-kernel-residency.mjs <catalog.json> [--json out.json]');
  process.exit(2);
}
const catalog = resolve(positionals[0]);
const root = dirname(catalog);
const manifest = await buildManifest(catalog);
const decoded = new Map(
  manifest.kernels.map((k) => {
    const b = readFileSync(resolve(root, k.url));
    return [k.name, new Uint8Array(k.url.endsWith('.gz') ? gunzipSync(b) : b)];
  }),
);
const byName = new Map(manifest.kernels.map((k) => [k.name, k]));
const MB = (b) => +(b / 1e6).toFixed(1);

const temporal = manifest.kernels.filter((k) => k.residency === 'temporal');
const tourStart = Math.min(...temporal.map((k) => k.coverage[0][0]));
const tourEnd = Math.max(...temporal.map((k) => k.coverage.at(-1)[1]));
const sum = (ks, f) => ks.reduce((s, k) => s + (f(k) ?? 0), 0);

const eager = {
  transfer: sum(manifest.kernels, (k) => k.transferBytes),
  decoded: sum(manifest.kernels, (k) => k.bytes),
  temporalDecoded: sum(temporal, (k) => k.bytes),
  baselineDecoded: sum(manifest.kernels.filter((k) => k.residency !== 'temporal'), (k) => k.bytes),
};
{
  const s = await createSpiceBindings();
  const t0 = performance.now();
  for (const k of manifest.kernels) s.furnsh(k.name, decoded.get(k.name));
  eager.furnishMs = +(performance.now() - t0).toFixed(1);
}

function rng(seed) {
  return () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

/**
 * Run one scenario: a list of [epoch, rate] frames. Each frame updates the
 * plan, lets fetches land, and commits once -- as a render loop would. An epoch
 * is "held" when it is not ready on its frame; the frame then waits (as a
 * coherent clock would) until it is.
 */
async function scenario(name, frames, policy = DEFAULT_RESIDENCY_POLICY) {
  const rand = rng(440);
  const spice = await createSpiceBindings();
  let transfer = 0;
  let fetches = 0;
  const fetchedOnce = new Set();
  let refetches = 0;
  let worstCommitMs = 0;
  let peakDecoded = 0;
  let held = 0;
  let commits = 0;
  const pending = [];
  const r = new KernelResidency(manifest, {
    policy,
    pool: {
      furnish: (n, b) => spice.furnsh(n, b),
      unload: (n) => spice.unload(n),
      // FS.readFile's result is a fresh copy, so it survives the unlink.
      bytesOf: (n) => spice.readKernelBytes(n),
    },
    fetchBytes: (k) => {
      fetches++;
      transfer += k.transferBytes ?? k.bytes ?? 0;
      if (fetchedOnce.has(k.name)) refetches++;
      fetchedOnce.add(k.name);
      return new Promise((res) => pending.push(() => res(decoded.get(k.name))));
    },
  });
  const settle = async () => {
    // Land what is in flight, in shuffled order.
    while (pending.length) pending.splice(Math.floor(rand() * pending.length), 1)[0]();
    await new Promise((res) => setImmediate(res));
  };
  const commit = () => {
    const t0 = performance.now();
    if (r.commit()) commits++;
    worstCommitMs = Math.max(worstCommitMs, performance.now() - t0);
    peakDecoded = Math.max(peakDecoded, sum(r.loaded.map((n) => byName.get(n)), (k) => k.bytes));
  };
  let readyAtOpen = null;
  for (const [i, [epoch, rate]] of frames.entries()) {
    r.update(epoch, rate);
    // Would this frame have waited on the network? Asked before anything new
    // lands: prefetch exists to make the answer "no" during playback.
    commit();
    if (r.readiness(epoch).status !== 'ready') held++;
    for (let g = 0; g < 20; g++) {
      await settle();
      commit();
      if (r.readiness(epoch).status === 'ready' && pending.length === 0) break;
    }
    if (r.readiness(epoch).status !== 'ready') throw new Error(`${name}: epoch ${epoch} never became ready`);
    if (i === 0) readyAtOpen = transfer;
  }
  r.dispose();
  return {
    scenario: name,
    frames: frames.length,
    transferMB: MB(transfer),
    firstReadyTransferMB: MB(readyAtOpen),
    peakResidentMB: MB(peakDecoded),
    fetches,
    refetches,
    commits,
    worstCommitMs: +worstCommitMs.toFixed(1),
    waitedFrames: held,
  };
}

const play = (from, to, rate, fps = 30) => {
  const out = [];
  const step = rate / fps;
  for (let t = from; rate > 0 ? t <= to : t >= to; t += step) out.push([t, rate]);
  return out;
};
const defaultTime = (() => {
  const json = JSON.parse(readFileSync(catalog, 'utf8'));
  return json.defaultTime ? Date.parse(json.defaultTime) / 1000 - 946_727_935.816 : tourStart;
})();

const rand = rng(7);
const seeks = Array.from({ length: 100 }, () => [tourStart + rand() * (tourEnd - tourStart), 0]);
const seam = temporal.find((k, i) => i > 0 && k.kind === 'SPK' && k.coverage[0][0] > tourStart)?.coverage[0][0] ?? tourStart;
const crossings = [];
for (let i = 0; i < 40; i++) crossings.push([seam + (i % 2 ? 1 : -1) * 3 * 86_400, i % 2 ? 3600 : -3600]);

const results = [
  await scenario('cold open at defaultTime, paused', [[defaultTime, 0]]),
  await scenario('play whole tour forward, 1 day/s', play(tourStart, tourEnd, 86_400)),
  await scenario('play whole tour forward, 10 days/s', play(tourStart, tourEnd, 864_000)),
  await scenario('play whole tour in reverse, 1 day/s', play(tourEnd, tourStart, -86_400)),
  await scenario('100 random distant seeks, paused', seeks),
  await scenario('40 crossings of one SPK seam (±3 d)', crossings),
];

console.log(`catalog ${manifest.catalog}: ${manifest.kernels.length} kernels, ${temporal.length} temporal`);
console.log(
  `eager: transfer ${MB(eager.transfer)} MB, resident ${MB(eager.decoded)} MB ` +
    `(baseline ${MB(eager.baselineDecoded)} + temporal ${MB(eager.temporalDecoded)}), furnish ${eager.furnishMs} ms`,
);
console.table(results);
if (values.json) {
  writeFileSync(values.json, `${JSON.stringify({ catalog: manifest.catalog, policy: DEFAULT_RESIDENCY_POLICY, eager, results }, null, 2)}\n`);
}
