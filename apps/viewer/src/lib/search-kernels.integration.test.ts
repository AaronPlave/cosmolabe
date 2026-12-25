/**
 * #361 against real SPICE, through the eager and the streamed search paths.
 *
 * Rosetta's bus origin (-226000) is placed relative to its centre of mass in a
 * CK frame, so even a distance from it needs that frame's definition, clock
 * and attitude. The Rosetta archive is too large to commit, so this builds the
 * same shape from the committed Cassini fixtures: the CK frame BESSEL_CASSINI_CK
 * (-82000) with its FK and SCLK, and kernels written here by CSPICE --
 *
 *   - cassini-struct.bsp: a structure point -82999 relative to Cassini (-82) in
 *     that frame, as ROS_STRUCT_V8 places -226000. The offset is 20 000 km, far
 *     from physical, so that the frame's orientation dominates the range and a
 *     wrong attitude kernel changes every answer.
 *   - mixed.bsp: one file with two segments for -82998, an inertial one and
 *     then, later in the file and so preferred by SPICE, one in the CK frame.
 *     The indexer's grouped facts list them the other way round.
 *   - pair.bsp: two bodies (-82901, -82902) relative to the structure point, in
 *     J2000. Their distance never needs the structure point's own chain: SPICE
 *     stops at the node they share.
 *   - switch.tf and switched.bsp: a switch frame aligned with the CK frame
 *     where there is attitude and with J2000 where there is not, and a body
 *     placed in it.
 *   - early.bsp and late.bsp: one body's ephemeris split between two files, for
 *     a light-time corrected search whose first reads are in the earlier one.
 *   - bus attitude in CKs that spin the frame, with angular velocity (as
 *     the thinned Rosetta CKs carry it): A, then B over a later span with a
 *     quarter-turn phase offset, overlapping A and furnished after it so that it
 *     must win there (CK precedence), a genuine gap with no attitude while the
 *     trajectory continues, then C. A is in two overlapping files.
 *   - instant.bc: a single discrete attitude record inside the gap.
 *   - an attitude CK outside the window, and an articulation CK for another
 *     structure, neither of which a search may load.
 *
 * Each search runs on an instance furnished with exactly the kernels its scope
 * names -- the analysis worker's job, done here in-process -- through the same
 * `EventSearch`, kind geometry and dependency resolution the Event Finder uses,
 * and is compared with the fully furnished instance. Streamed scenes plan from
 * the manifest the offline indexer (`scripts/build-kernel-manifest.mjs`)
 * writes for these files.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { createHeritageSpice, type HeritageSpice } from '@cosmolabe/frames';
import { createSpiceBindings } from 'cspice-wasm';
import {
  CompositeTrajectory,
  EventSearch,
  SpiceTrajectory,
  builtinEventKinds,
  eventGeometry,
  type EventQuery,
  type GeometryEvent,
  type Body,
  type GeometryFinderProvider,
} from '@cosmolabe/core';
import { GeometrySearchWorker, type GeometrySearch } from '@cosmolabe/three';
import type { KernelWindow } from './geometry-kernels';
import { workerKernels, type FurnishedKernel } from './kernel-set';
import { parseKernelManifest, type KernelManifest, type ManifestKernel } from './kernel-residency';
import { textKernelFrames, type SearchDependencies } from './search-frame-closure';
import { eagerSearchKernels, kernelKindOf, measureKernelFacts, searchDependenciesOf, spiceEnvironment } from './search-kernels';
import { AnalysisBudgetError, StreamedAnalysisPlan, chunkedProvider, type StreamedScope } from './streamed-analysis';
import { StreamedProfileSampler } from './streamed-profiles';
import { searchSpiceName, spiceNameForBody, withSpiceNames } from './search-participants';
import { kernelsForWindow } from './geometry-kernels';

const fixture = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(fileURLToPath(new URL(`../../../../kernels/fixtures/${name}`, import.meta.url))));
const INDEXER = new URL('../../../../scripts/build-kernel-manifest.mjs', import.meta.url).href;
const WORKER = new URL('../../../../packages/three/src/workers/spice-cache.worker.ts', import.meta.url).href;
const WASM = fileURLToPath(new URL('../../../../packages/cspice-wasm/wasm/cspice.wasm', import.meta.url));

const DAY = 86_400;
const STRUCTURE = '-82999';
const MIXED = '-82998';
const SWITCHED = '-82903';
const SPIN = 2e-3; // rad/s: a 52-minute rotation
// Later frames in the list take precedence: the CK frame wherever it has attitude.
const SWITCH_TF = `KPL/FK
\\begindata
FRAME_SW_TEST              = -82990
FRAME_-82990_NAME          = 'SW_TEST'
FRAME_-82990_CLASS         = 6
FRAME_-82990_CLASS_ID      = -82990
FRAME_-82990_CENTER        = -82
FRAME_-82990_ALIGNED_WITH  = ( 'J2000', 'BESSEL_CASSINI_CK' )
\\begintext
`;
const ORDER = [
  'naif0012.tls', 'pck00011.tpc', 'cassini-demo.tf', 'switch.tf', 'cassini-demo.tsc',
  'de440s-inner-cassini.bsp', 'cassini-soi.bsp', 'cassini-struct.bsp', 'mixed.bsp', 'pair.bsp', 'switched.bsp',
  'early.bsp', 'late.bsp',
  'bus-a1.bc', 'bus-a2.bc', 'articulation.bc', 'bus-b.bc', 'bus-c.bc', 'instant.bc', 'later.bc',
];
const GENERATED = new Set(['cassini-struct.bsp', 'mixed.bsp', 'pair.bsp', 'switched.bsp', 'early.bsp', 'late.bsp',
  'bus-a1.bc', 'bus-a2.bc', 'articulation.bc', 'bus-b.bc', 'bus-c.bc', 'instant.bc', 'later.bc']);
/** A body whose ephemeris is split across two files at three days, in J2000. */
const SPLIT = '-82904';
/** The one epoch, inside the bus attitude gap, with a discrete attitude record. */
const INSTANT_DAY = 4.25;

let S = 0;
const at = (days: number) => S + days * DAY;
const bytes = new Map<string, Uint8Array>();
let full: HeritageSpice;
let furnished: FurnishedKernel[];
let indexed: KernelManifest;
let dir: string | undefined;

beforeAll(async () => {
  const w = await createSpiceBindings();
  for (const name of ['naif0012.tls', 'cassini-demo.tf', 'cassini-demo.tsc']) w.furnsh(name, fixture(name));
  w.furnsh('switch.tf', new TextEncoder().encode(SWITCH_TF));
  S = w.str2et('2004-06-29T00:00:00');

  // States for six days.
  const samples = (state: (t: number) => number[], step = 3_600) => {
    const n = (6 * DAY) / step + 1;
    const et = new Float64Array(n);
    const states = new Float64Array(n * 6);
    for (let i = 0; i < n; i++) {
      et[i] = at(0) + i * step;
      states.set(state(et[i]!), i * 6);
    }
    return { et, states };
  };
  const fixed = (x: number, y: number) => samples(() => [x, y, 0, 0, 0, 0]);
  const struct = fixed(20_000, 0);
  w.writeSpkType13('cassini-struct.bsp', -82999, -82, 'BESSEL_CASSINI_CK', 'STRUCT', 3, struct.et, struct.states);
  w.writeSpkSegments('mixed.bsp', [
    { body: -82998, center: -82, frame: 'J2000', segid: 'MIXED INERTIAL', degree: 3, ...fixed(0, 30_000) },
    { body: -82998, center: -82, frame: 'BESSEL_CASSINI_CK', segid: 'MIXED CK', degree: 3, ...fixed(20_000, 0) },
  ]);
  // A swings 500 km about 1000 km from B every six hours; both ride the structure point.
  const w6 = (2 * Math.PI) / (6 * 3_600);
  w.writeSpkSegments('pair.bsp', [
    { body: -82901, center: -82999, frame: 'J2000', segid: 'PAIR A', degree: 7,
      ...samples((t) => [1_000 + 500 * Math.cos(w6 * (t - S)), 0, 0, -500 * w6 * Math.sin(w6 * (t - S)), 0, 0], 600) },
    { body: -82902, center: -82999, frame: 'J2000', segid: 'PAIR B', degree: 3, ...fixed(0, 0) },
  ]);
  const switched = fixed(20_000, 0);
  w.writeSpkType13('switched.bsp', -82903, -82, 'SW_TEST', 'SWITCHED', 3, switched.et, switched.states);
  // -82904 circles Cassini every six hours; its ephemeris changes file at three days.
  const circling = samples((t) => {
    const a = w6 * (t - S);
    return [50_000 * Math.cos(a), 50_000 * Math.sin(a), 0, -50_000 * w6 * Math.sin(a), 50_000 * w6 * Math.cos(a), 0];
  }, 600);
  const half = (circling.et.length - 1) / 2;
  const part = (from: number, to: number) => ({ et: circling.et.slice(from, to), states: circling.states.slice(from * 6, to * 6) });
  const early = part(0, half + 1);
  const late = part(half, circling.et.length);
  w.writeSpkType13('early.bsp', -82904, -82, 'J2000', 'EARLY', 7, early.et, early.states);
  w.writeSpkType13('late.bsp', -82904, -82, 'J2000', 'LATE', 7, late.et, late.states);

  // Spinning attitude about +Z relative to J2000, sampled each minute.
  const ck = (name: string, inst: number, ref: string, from: number, to: number, phase: (t: number) => number = () => 0) => {
    const count = Math.ceil((to - from) / 60) + 1;
    const ticks = new Float64Array(count);
    const quats = new Float64Array(count * 4);
    const avvs = new Float64Array(count * 3);
    for (let i = 0; i < count; i++) {
      const t = Math.min(from + i * 60, to);
      ticks[i] = w.sce2c(-82, t);
      const half = (SPIN * (t - S) + phase(t)) / 2;
      quats.set([Math.cos(half), 0, 0, Math.sin(half)], i * 4);
      avvs.set([0, 0, SPIN], i * 3);
    }
    w.writeCk03(name, inst, ref, name.toUpperCase(), ticks, quats, avvs, new Float64Array([ticks[0]!]));
  };
  // A in two files that overlap, so a working set can hold half of it.
  ck('bus-a1.bc', -82000, 'J2000', at(0), at(1.4));
  ck('bus-a2.bc', -82000, 'J2000', at(1.3), at(2.6));
  ck('articulation.bc', -82100, 'BESSEL_CASSINI_CK', at(0), at(6));
  // B joins A smoothly, then runs a quarter turn ahead: wherever both cover,
  // which one SPICE uses is visible in the range, with no jump to bracket.
  ck('bus-b.bc', -82000, 'J2000', at(2.2), at(4.0), (t) => (Math.PI / 2) * Math.min(1, Math.max(0, (t - at(2.2)) / (0.1 * DAY))));
  ck('bus-c.bc', -82000, 'J2000', at(4.5), at(6));
  // One discrete attitude record inside the gap: coverage of a single instant.
  const instant = w.sce2c(-82, at(INSTANT_DAY));
  w.writeCk03('instant.bc', -82000, 'J2000', 'INSTANT', new Float64Array([instant]), new Float64Array([1, 0, 0, 0]),
    new Float64Array([0, 0, 0]), new Float64Array([instant]));
  ck('later.bc', -82000, 'J2000', at(20), at(21));

  for (const name of ORDER) {
    bytes.set(name, name === 'switch.tf' ? new TextEncoder().encode(SWITCH_TF)
      : GENERATED.has(name) ? w.readKernelBytes(name).slice() : fixture(name));
  }

  // The main thread: everything furnished, each kernel measured as the loader measures it.
  full = await createHeritageSpice();
  furnished = [];
  for (const name of ORDER) {
    const data = bytes.get(name)!;
    await full.furnish({ type: 'buffer', data: data.slice().buffer as ArrayBuffer, filename: name });
    furnished.push({
      source: { url: `https://example.test/${name}` },
      name,
      coverage: /\.bsp$/.test(name) ? full.spkFileCoverage(name) : null,
      ...measureKernelFacts(full, name, data),
    });
  }

  // What the offline indexer writes for the same files, in the same order.
  dir = mkdtempSync(join(tmpdir(), 'search-kernels-'));
  for (const name of ORDER) writeFileSync(join(dir, name), bytes.get(name)!);
  writeFileSync(join(dir, 'catalog.json'), JSON.stringify({ name: 'search kernels', version: '1.0', spiceKernels: ORDER, items: [] }));
  const { buildManifest } = (await import(/* @vite-ignore */ INDEXER)) as { buildManifest: (path: string) => Promise<unknown> };
  indexed = parseKernelManifest(await buildManifest(join(dir, 'catalog.json')));
}, 240_000);

afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

/** An instance holding exactly `names`, in the order given. */
async function instance(names: readonly string[]): Promise<HeritageSpice> {
  const s = await createHeritageSpice();
  for (const name of names) await s.furnish({ type: 'buffer', data: bytes.get(name)!.slice().buffer as ArrayBuffer, filename: name });
  return s;
}

/** Centre-to-centre range, as the viewer's provider measures it. */
const rangeAt = (s: HeritageSpice, et: number, target = STRUCTURE, observer = 'SATURN') =>
  s.vnorm(s.spkpos(target, et, 'J2000', 'NONE', observer).position);

/** The viewer's GF provider over one instance (`spiceGeometryFinder`). */
function finder(s: HeritageSpice): GeometryFinderProvider {
  const pass = <K extends 'gfsep' | 'gfoclt' | 'gfposc'>(k: K) =>
    ((...args: unknown[]) => (s[k] as (...a: unknown[]) => unknown)(...args)) as GeometryFinderProvider[K];
  return {
    gfdist: (t, a, o, r, v, adj, step, cn) => s.gfdist(t, a, o, r, v, adj, step, cn),
    gfsep: pass('gfsep'),
    gfoclt: pass('gfoclt'),
    gfposc: pass('gfposc'),
    range: (t, a, o, et) => s.vnorm(s.spkpos(t, et, 'J2000', a as never, o).position),
  };
}

const registry = builtinEventKinds();
const approach = (window: KernelWindow, target = STRUCTURE, observer = 'SATURN', abcorr = 'NONE'): EventQuery =>
  ({ id: 'q', kind: 'closest-approach', bodies: { observer, target }, window, step: 300, abcorr, params: {} }) as EventQuery;

/** What the Event Finder resolves a query's dependencies to, measured on the main-thread instance. */
function depsOf(query: EventQuery): SearchDependencies {
  return searchDependenciesOf(eventGeometry(query, registry.get(query.kind)!)!, full, query.window);
}

const run = (provider: GeometryFinderProvider, query: EventQuery) => new EventSearch({ registry, provider }).run(query);

async function events(provider: GeometryFinderProvider, query: EventQuery): Promise<GeometryEvent[]> {
  const result = await run(provider, query);
  if (!result.ok) throw new Error(`search failed: ${result.fault.message}`);
  return result.events;
}

function expectSameEvents(ours: GeometryEvent[], reference: GeometryEvent[]): void {
  expect(ours.length).toBe(reference.length);
  ours.forEach((e, i) => {
    const r = reference[i]!;
    expect(e.temporality === 'instant' && r.temporality === 'instant').toBe(true);
    if (e.temporality !== 'instant' || r.temporality !== 'instant') return;
    expect(Math.abs(e.et - r.et)).toBeLessThan(0.01);
    const range = (x: GeometryEvent) => x.metrics?.find((m) => m.key === 'range')?.value;
    expect(range(e)).toBeCloseTo(range(r)!, 3);
  });
}

/** The search window, once the epochs are known (after `beforeAll`). */
const span = () => ({ start: at(0.2), end: at(3.8) });
/** Across the bus attitude gap (4.0 to 4.5 days). */
const acrossGap = () => ({ start: at(3.5), end: at(5) });
/** Starts an hour and a minute after -82904's ephemeris changes file: corrected for light time from Earth (about 83 minutes), its reads start in the earlier file. */
const lightTimeWindow = () => ({ start: at(3) + 3_660, end: at(3.5) });

/**
 * Searches whose chains pass through the CK frame but that read no attitude
 * where there is none: a shared center, and a switch frame's fallback.
 */
const NEVER_IN_THE_GAP = [
  { what: 'a shared center', query: () => approach(acrossGap(), '-82901', '-82902') },
  { what: "a switch frame's fallback", query: () => approach(acrossGap(), SWITCHED) },
];
/** A corrected search whose earliest reads are a light time before its window. */
const corrected = () => approach(lightTimeWindow(), SPLIT, 'EARTH', 'LT');

describe('eager scenes', () => {
  let window: KernelWindow;
  beforeAll(() => { window = span(); });
  const plan = (query: EventQuery) => eagerSearchKernels(furnished, full, query.window, depsOf(query));

  it('reproduces #361: the position-only worker set cannot place the structure', async () => {
    const positionOnly = kernelsForWindow(workerKernels(furnished), (k) => k.coverage, window).map((k) => k.name);
    const worker = await instance(positionOnly);
    expect(() => worker.spkpos(STRUCTURE, at(1), 'J2000', 'NONE', 'SATURN')).toThrow(/-82000 is not a recognized id-code for a reference frame/);
  });

  it('adds the frame, clock and bus attitude kernels -- not the articulation or out-of-window CKs', () => {
    const p = plan(approach(window));
    expect(p.names).toEqual([
      'naif0012.tls', 'pck00011.tpc', 'cassini-demo.tf', 'cassini-demo.tsc',
      'de440s-inner-cassini.bsp', 'cassini-soi.bsp', 'cassini-struct.bsp', 'mixed.bsp', 'pair.bsp', 'switched.bsp',
      'early.bsp', 'late.bsp', 'bus-a1.bc', 'bus-a2.bc', 'bus-b.bc', 'bus-c.bc', 'instant.bc',
    ]);
    expect(p.closure).toMatchObject({ incomplete: [], everything: false });
  });

  it('finds the same closest approaches as the fully furnished instance, through the bus CK overlap', async () => {
    const query = approach(window);
    const worker = await instance(plan(query).names);
    const ours = await events(finder(worker), query);
    const reference = await events(finder(full), query);
    expect(ours.length).toBeGreaterThan(50);
    expectSameEvents(ours, reference);
    // Inside the overlap the later CK (B, a quarter turn ahead) is the one used.
    const overlap = at(2.4);
    expect(rangeAt(worker, overlap)).toBeCloseTo(rangeAt(full, overlap), 6);
    const withoutB = await instance(plan(query).names.filter((n) => n !== 'bus-b.bc'));
    expect(Math.abs(rangeAt(withoutB, overlap) - rangeAt(full, overlap))).toBeGreaterThan(1000);
  });

  it('follows the segment SPICE prefers within a file: the later one, in the CK frame', async () => {
    const query = approach(window, MIXED);
    const p = plan(query);
    expect(p.names).toEqual(expect.arrayContaining(['cassini-demo.tf', 'cassini-demo.tsc', 'bus-a1.bc', 'bus-a2.bc', 'bus-b.bc']));
    expectSameEvents(await events(finder(await instance(p.names)), query), await events(finder(full), query));
    // The structure point and -82998 coincide: the CK-frame segment is the one used.
    expect(rangeAt(full, at(1), MIXED)).toBeCloseTo(rangeAt(full, at(1), STRUCTURE), 6);
  });

  it('adds nothing to an inertial search', () => {
    const p = plan(approach(window, 'CASSINI', 'SATURN'));
    expect(p.names).toEqual(kernelsForWindow(workerKernels(furnished), (k) => k.coverage, window).map((k) => k.name));
    expect(p.names.some((n) => n.endsWith('.bc') || n.endsWith('.tf') || n.endsWith('.tsc'))).toBe(false);
  });

  it('claims nothing before a search across the attitude gap: SPICE fails there, in the worker as in the full instance', async () => {
    const query = approach(acrossGap());
    const p = plan(query);
    expect(p.closure).not.toHaveProperty('unavailable');
    expect(() => full.spkpos(STRUCTURE, at(4.3), 'J2000', 'NONE', 'SATURN')).toThrow(/insufficient information available to transform/);
    const ours = await run(finder(await instance(p.names)), query);
    const reference = await run(finder(full), query);
    expect(ours.ok).toBe(false);
    expect(reference.ok).toBe(false);
    if (!ours.ok && !reference.ok) expect(ours.fault.message).toBe(reference.fault.message);
  });

  for (const { what, query } of NEVER_IN_THE_GAP) {
    it(`runs, with the full instance's answer, where ${what} keeps every read out of the gap`, async () => {
      const q = query();
      const ours = await events(finder(await instance(plan(q).names)), q);
      expect(ours.length).toBeGreaterThan(0);
      expectSameEvents(ours, await events(finder(full), q));
    });
  }

  it('selects the switch frame and every frame it may fall back to', () => {
    const p = plan(approach(acrossGap(), SWITCHED));
    expect(p.names).toEqual(expect.arrayContaining(['cassini-demo.tf', 'switch.tf', 'cassini-demo.tsc', 'bus-b.bc', 'bus-c.bc']));
    expect(p.closure?.frames.map((f) => f.name)).toEqual(expect.arrayContaining(['SW_TEST', 'BESSEL_CASSINI_CK']));
  });

  it('records the light time a corrected search reaches across', () => {
    expect(depsOf(corrected()).lightTime).toBeGreaterThan(4_900);
    expect(depsOf(approach(lightTimeWindow(), SPLIT, 'EARTH', 'NONE')).lightTime).toBeUndefined();
  });

  it("runs a light-time corrected search with the full instance's answer", async () => {
    const q = corrected();
    const ours = await events(finder(await instance(plan(q).names)), q);
    expect(ours.length).toBeGreaterThan(0);
    expectSameEvents(ours, await events(finder(full), q));
  });

  it('measures CK coverage against the pool as it is when the search runs', async () => {
    // The CKs furnished before their clock: coverage cannot be converted when
    // they are furnished, and must not be decided then.
    const late = ['naif0012.tls', 'pck00011.tpc', 'de440s-inner-cassini.bsp', 'cassini-soi.bsp', 'cassini-struct.bsp',
      'bus-a1.bc', 'bus-a2.bc', 'bus-b.bc', 'later.bc', 'cassini-demo.tf', 'cassini-demo.tsc'];
    const s = await createHeritageSpice();
    const entries: FurnishedKernel[] = [];
    for (const name of late) {
      const data = bytes.get(name)!;
      await s.furnish({ type: 'buffer', data: data.slice().buffer as ArrayBuffer, filename: name });
      entries.push({ source: { url: name }, name, coverage: /\.bsp$/.test(name) ? s.spkFileCoverage(name) : null, ...measureKernelFacts(s, name, data) });
    }
    const p = eagerSearchKernels(entries, s, window, depsOf(approach(window)));
    expect(p.names.filter((n) => n.endsWith('.bc'))).toEqual(['bus-a1.bc', 'bus-a2.bc', 'bus-b.bc']);
  });

  it("identifies a legacy NAIF/DAF kernel by CSPICE's own reading, not its id word", async () => {
    const legacy = bytes.get('cassini-struct.bsp')!.slice();
    legacy.set(new TextEncoder().encode('NAIF/DAF'), 0);
    expect(kernelKindOf(legacy)).toBe('UNKNOWN');
    const s = await createHeritageSpice();
    for (const name of ['naif0012.tls', 'cassini-demo.tf']) {
      await s.furnish({ type: 'buffer', data: bytes.get(name)!.slice().buffer as ArrayBuffer, filename: name });
    }
    await s.furnish({ type: 'buffer', data: legacy.slice().buffer as ArrayBuffer, filename: 'legacy.bsp' });
    expect(s.kernelType('legacy.bsp')).toBe('SPK');
    expect(measureKernelFacts(s, 'legacy.bsp', legacy).kind).toBe('SPK');
  });
});

/** The indexer's manifest, or the same files as a manifest built before #361 recorded segment frames. */
function manifestKernels(facts: boolean): ManifestKernel[] {
  if (facts) return [...indexed.kernels];
  return indexed.kernels.map((k) => {
    const { spk, ck, ...rest } = k;
    if (spk) return { ...rest, bodies: [...new Set(spk.map((c) => c.body))] };
    if (ck) return { ...rest, structures: ck.map((c) => c.id) };
    return rest;
  });
}

/** A streamed scene's analysis plan, with its resident kernels noted as the loader notes them. */
function streamedPlan(facts: boolean, budgetBytes?: number, pad = 3_600): StreamedAnalysisPlan {
  const m = parseKernelManifest({ ...indexed, kernels: manifestKernels(facts) });
  const plan = new StreamedAnalysisPlan(m, 'https://example.test/m.json', { budgetBytes, pad });
  plan.setEnvironment(spiceEnvironment(full));
  for (const k of m.kernels) {
    const data = bytes.get(k.name)!;
    if (k.residency !== 'temporal') plan.noteKernel(k.name, { kind: kernelKindOf(data), frames: textKernelFrames(data) });
  }
  return plan;
}

/** The analysis worker, in-process: an instance furnished with the scope's sources. */
function searcher(plan: StreamedAnalysisPlan, scopes: StreamedScope[], onOpen?: (n: number) => void) {
  const instances = new Map<string, Promise<HeritageSpice>>();
  return (scope: StreamedScope): GeometrySearch => {
    scopes.push(scope);
    onOpen?.(scopes.length);
    const names = plan.sourcesFor(scope).map((k) => (typeof k === 'string' ? k : k.name));
    if (!instances.has(scope.key)) instances.set(scope.key, instance(names));
    const ready = instances.get(scope.key)!;
    const provider: GeometryFinderProvider = {
      gfdist: async (...args) => finder(await ready).gfdist(...args),
      gfsep: async (...args) => finder(await ready).gfsep(...args),
      gfoclt: async (...args) => finder(await ready).gfoclt(...args),
      gfposc: async (...args) => finder(await ready).gfposc(...args),
      range: async (...args) => finder(await ready).range!(...args),
    } as GeometryFinderProvider;
    return { provider, cancel() {}, finish() {}, cancelled: false } as unknown as GeometrySearch;
  };
}

const scopeNames = (plan: StreamedAnalysisPlan, scopes: StreamedScope[]) =>
  new Set(scopes.flatMap((s) => plan.sourcesFor(s).map((k) => (typeof k === 'string' ? k : k.name))));

const kernelBytes = (name: string) => bytes.get(name)!.byteLength;
/**
 * Position kernels for `window` and the two bus CKs that overlap late in it
 * (the second half of A, and B), but not all three: a search over the window
 * must split, and every chunk can fit.
 */
const chunkBudget = (window: KernelWindow) =>
  streamedPlan(true).temporalBytes({ start: window.start - 2 * 3_600, end: window.end + 2 * 3_600 })
    + kernelBytes('bus-a2.bc') + kernelBytes('bus-b.bc') + 1;

describe("streamed scenes, planned from the indexer's manifest", () => {
  let window: KernelWindow;
  beforeAll(() => { window = span(); });

  it('the indexer records the mixed file as a set of chains, the CK frame listed first', () => {
    expect(indexed.kernels.find((k) => k.name === 'mixed.bsp')!.spk?.map((c) => c.frame)).toEqual([-82000, 1]);
  });

  it('searches chunk by chunk within the budget, each with its attitude closure, matching the full instance across seams', async () => {
    const query = approach(window);
    const deps = depsOf(query);
    const budget = chunkBudget(window);
    const plan = streamedPlan(true, budget);
    const scopes: StreamedScope[] = [];
    const chunked = chunkedProvider(plan, searcher(plan, scopes), window, undefined, undefined, deps);
    const ours = await events(chunked.provider, query);
    expect(chunked.chunks).toBeGreaterThan(1);
    expectSameEvents(ours, await events(finder(full), query));
    const loaded = scopeNames(plan, scopes);
    expect(loaded.has('bus-a1.bc') && loaded.has('bus-a2.bc') && loaded.has('bus-b.bc')).toBe(true);
    expect(loaded.has('articulation.bc')).toBe(false);
    expect(loaded.has('later.bc')).toBe(false);
    expect(loaded.has('bus-c.bc')).toBe(false);
    // Every working set opened fits the budget, attitude kernels counted.
    for (const s of scopes) expect(plan.temporalBytes(s.window, deps)).toBeLessThanOrEqual(budget);
    // The range lookup after the search uses a chunk's scope, CK closure included.
    expect(await chunked.provider.range!(STRUCTURE, 'NONE', 'SATURN', at(2.4))).toBeCloseTo(rangeAt(full, at(2.4)), 6);
  });

  it("loads the CK frame a file's later segment needs, though the indexer lists that chain first", async () => {
    const plan = streamedPlan(true);
    const query = approach(window, MIXED);
    const scopes: StreamedScope[] = [];
    const chunked = chunkedProvider(plan, searcher(plan, scopes), window, undefined, undefined, depsOf(query));
    expectSameEvents(await events(chunked.provider, query), await events(finder(full), query));
    const loaded = scopeNames(plan, scopes);
    expect(loaded.has('bus-a2.bc') && loaded.has('bus-b.bc') && loaded.has('cassini-demo.tsc')).toBe(true);
  });

  it('loads no attitude kernel for an inertial search', async () => {
    const plan = streamedPlan(true);
    const query = approach(window, 'CASSINI', 'SATURN');
    const scopes: StreamedScope[] = [];
    const chunked = chunkedProvider(plan, searcher(plan, scopes), window, undefined, undefined, depsOf(query));
    expectSameEvents(await events(chunked.provider, query), await events(finder(full), query));
    expect([...scopeNames(plan, scopes)].some((n) => /\.(bc)$/.test(n))).toBe(false);
  });

  for (const { what, query } of NEVER_IN_THE_GAP) {
    it(`runs, with the full instance's answer, where ${what} keeps every read out of the gap`, async () => {
      const q = query();
      const plan = streamedPlan(true);
      const scopes: StreamedScope[] = [];
      const chunked = chunkedProvider(plan, searcher(plan, scopes), q.window, undefined, undefined, depsOf(q));
      const ours = await events(chunked.provider, q);
      expect(ours.length).toBeGreaterThan(0);
      expectSameEvents(ours, await events(finder(full), q));
    });
  }

  it('reaches a light time past its pad for a corrected search, and needs to', async () => {
    const q = corrected();
    // Half an hour of pad: with the search's own pad, an hour either side, less than the light time.
    const plan = streamedPlan(true, undefined, 1_800);
    const scopes: StreamedScope[] = [];
    const chunked = chunkedProvider(plan, searcher(plan, scopes), q.window, undefined, undefined, depsOf(q));
    expectSameEvents(await events(chunked.provider, q), await events(finder(full), q));
    expect(scopeNames(plan, scopes).has('early.bsp')).toBe(true);
    // Without the light time the earlier file is left out, and SPICE cannot answer.
    const { lightTime: _lt, ...uncorrected } = depsOf(q);
    const short: StreamedScope[] = [];
    const without = chunkedProvider(plan, searcher(plan, short), q.window, undefined, undefined, uncorrected);
    expect((await run(without.provider, q)).ok).toBe(false);
    expect(scopeNames(plan, short).has('early.bsp')).toBe(false);
  });

  it('treats an older manifest as unknown: every attitude kernel that can reach the window, and still the right answer', async () => {
    const plan = streamedPlan(false);
    const query = approach(window);
    const deps = depsOf(query);
    expect(plan.closure(window, deps).everything).toBe(true);
    expect(plan.closure(window, deps).incomplete.length).toBeGreaterThan(0);
    const scopes: StreamedScope[] = [];
    const chunked = chunkedProvider(plan, searcher(plan, scopes), window, undefined, undefined, deps);
    expectSameEvents(await events(chunked.provider, query), await events(finder(full), query));
    const loaded = scopeNames(plan, scopes);
    expect(loaded.has('articulation.bc')).toBe(true);
    expect(loaded.has('later.bc')).toBe(false);
  });

  it('refuses a search whose working set cannot fit the budget however it is split, and opens nothing', async () => {
    const query = approach(window);
    const plan = streamedPlan(true, kernelBytes('bus-a1.bc') / 2);
    const scopes: StreamedScope[] = [];
    const chunked = chunkedProvider(plan, searcher(plan, scopes), window, undefined, undefined, depsOf(query));
    const result = await run(chunked.provider, query);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.fault.cause).toBeInstanceOf(AnalysisBudgetError);
      expect(result.fault.message).toMatch(/analysis budget/);
    }
    await expect(chunked.provider.range!(STRUCTURE, 'NONE', 'SATURN', at(1))).rejects.toBeInstanceOf(AnalysisBudgetError);
    expect(scopes).toEqual([]);
  });

  it('stops at cancellation and opens no further working sets', async () => {
    const plan = streamedPlan(true, chunkBudget(window));
    const query = approach(window);
    const scopes: StreamedScope[] = [];
    let chunked: ReturnType<typeof chunkedProvider> | null = null;
    chunked = chunkedProvider(plan, searcher(plan, scopes, (n) => { if (n === 1) chunked?.cancel(); }), window, undefined, undefined, depsOf(query));
    const result = await run(chunked.provider, query);
    expect(result.ok).toBe(false);
    expect(scopes.length).toBe(1);
    await expect(chunked.provider.range!(STRUCTURE, 'NONE', 'SATURN', at(1))).rejects.toThrow(/cancelled/);
    expect(scopes.length).toBe(1);
  });
});

describe('streamed profiles', () => {
  // A phase angle whose illuminator, not its target or observer, is placed in
  // the CK frame: only the illuminator's vector needs attitude kernels.
  const bodies = { target: 'CASSINI', observer: 'SATURN', illuminator: STRUCTURE };
  const depsFor = (target: string, observer: string) => searchDependenciesOf({ vectors: [{ target, observer }] }, full);

  function sampler(plan: StreamedAnalysisPlan) {
    const opened: StreamedScope[] = [];
    const worker = {
      runScoped: async (scope: StreamedScope, _signal: AbortSignal, fn: (s: { states: (t: string, o: string, ets: number[]) => Promise<Float64Array> }) => Promise<Float64Array>) => {
        opened.push(scope);
        return fn({ states: async (_t, _o, ets) => new Float64Array(ets.length * 6).fill(1) });
      },
    } as unknown as GeometrySearchWorker;
    return { opened, sampler: new StreamedProfileSampler(plan, worker, depsFor) };
  }
  const idle = async (s: StreamedProfileSampler) => {
    const inner = s as unknown as { queue: unknown[]; running: boolean };
    for (let i = 0; i < 500 && (inner.queue.length || inner.running); i++) await new Promise((r) => setTimeout(r, 10));
  };

  it("sizes its chunks for every vector it queues, the illuminator's included", async () => {
    const window = span();
    const budget = chunkBudget(window);
    const plan = streamedPlan(true, budget);
    const { opened, sampler: s } = sampler(plan);
    s.series('row', 'phase-angle', bodies, window, 200);
    await idle(s);
    expect(opened.some((scope) => scope.deps?.bodies.includes(-82999))).toBe(true);
    for (const scope of opened) expect(plan.temporalBytes(scope.window, scope.deps ?? false)).toBeLessThanOrEqual(budget);
    s.dispose();
  });

  it("opens nothing, and says why, when the illuminator's attitude alone exceeds the budget", async () => {
    const plan = streamedPlan(true, kernelBytes('bus-a1.bc') / 2);
    const { opened, sampler: s } = sampler(plan);
    const series = s.series('row', 'phase-angle', bodies, span(), 200);
    await idle(s);
    expect(opened).toEqual([]);
    // Refused for this view, not failed: no retry changes it.
    expect(series.failed).toBe(false);
    expect(series.unavailableKind).toBe('budget');
    expect(series.unavailable).toMatch(/analysis budget/);
    s.dispose();
  });
});

/**
 * The analysis worker's own code (`spice-cache.worker.ts`), run in-process: a
 * fresh module instance per worker, with `self` as its end of the channel.
 * One worker is alive at a time, as `GeometrySearchWorker` keeps it.
 */
let workerInstances = 0;
class InProcessWorker {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  private readonly handler: Promise<(event: { data: unknown }) => unknown>;
  constructor() {
    const end = {
      postMessage: (data: unknown) => queueMicrotask(() => this.onmessage?.({ data } as MessageEvent)),
      onmessage: null as ((event: { data: unknown }) => unknown) | null,
    };
    this.handler = (async () => {
      (globalThis as unknown as { self: unknown }).self = end;
      await import(/* @vite-ignore */ `${WORKER}?instance=${++workerInstances}`);
      return end.onmessage!;
    })();
  }
  postMessage(data: unknown): void { void this.handler.then((h) => h({ data })); }
  terminate(): void { this.onmessage = null; }
  addEventListener(): void {}
  removeEventListener(): void {}
}

describe('streamed scenes, through the analysis worker', () => {
  let previousSelf: unknown;
  beforeAll(() => {
    previousSelf = (globalThis as { self?: unknown }).self;
    // The host side recognises a worker instance by its class.
    vi.stubGlobal('Worker', InProcessWorker);
    // The worker fetches each source by its manifest URL, and checks its size and hash.
    vi.stubGlobal('fetch', async (url: string | URL) => {
      const name = String(url).split('/').pop()!;
      const data = bytes.get(name);
      return data ? new Response(data.slice()) : new Response(null, { status: 404 });
    });
  });
  afterAll(() => {
    vi.unstubAllGlobals();
    (globalThis as { self?: unknown }).self = previousSelf;
  });

  function analysisWorker(plan: StreamedAnalysisPlan) {
    const furnished: string[][] = [];
    const worker = new GeometrySearchWorker({
      createWorker: () => new InProcessWorker() as unknown as Worker,
      wasmUrl: WASM,
      kernels: (scope) => {
        const sources = plan.sourcesFor(scope as StreamedScope);
        furnished.push(sources.map((k) => (typeof k === 'string' ? k : k.name)));
        return sources;
      },
    });
    return { worker, furnished };
  }

  it('finds the full instance\'s closest approaches chunk by chunk, each worker furnished with its closure', async () => {
    const window = span();
    const query = approach(window);
    const deps = depsOf(query);
    const plan = streamedPlan(true, chunkBudget(window));
    const { worker, furnished: sets } = analysisWorker(plan);
    try {
      const chunked = chunkedProvider(plan, (scope) => worker.search({ scope }), window, undefined, undefined, deps);
      const ours = await events(chunked.provider, query);
      expect(chunked.chunks).toBeGreaterThan(1);
      expectSameEvents(ours, await events(finder(full), query));
      expect(sets.length).toBeGreaterThan(1);
      for (const set of sets) {
        expect(set).toEqual(expect.arrayContaining(['cassini-demo.tf', 'cassini-demo.tsc', 'cassini-struct.bsp']));
        expect(set).not.toContain('articulation.bc');
        expect(set).not.toContain('later.bc');
      }
      expect(await chunked.provider.range!(STRUCTURE, 'NONE', 'SATURN', at(2.4))).toBeCloseTo(rangeAt(full, at(2.4)), 6);
    } finally {
      worker.dispose();
    }
  }, 240_000);

  it('samples a profile whose illuminator needs attitude, within the budget', async () => {
    const window = span();
    const budget = chunkBudget(window);
    const plan = streamedPlan(true, budget);
    const { worker } = analysisWorker(plan);
    const depsFor = (target: string, observer: string) => searchDependenciesOf({ vectors: [{ target, observer }] }, full);
    const s = new StreamedProfileSampler(plan, worker, depsFor);
    try {
      const bodies = { target: 'CASSINI', observer: 'SATURN', illuminator: STRUCTURE };
      s.series('row', 'phase-angle', bodies, window, 40);
      const inner = s as unknown as { queue: unknown[]; running: boolean };
      for (let i = 0; i < 2_000 && (inner.queue.length || inner.running); i++) await new Promise((r) => setTimeout(r, 20));
      const series = s.series('row', 'phase-angle', bodies, window, 40);
      expect(series.failed).toBe(false);
      expect(series.pending.every((p) => !p)).toBe(true);
      // Phase angle at Cassini between the structure point and Saturn, as the full instance has it.
      const t = series.ets[Math.floor(series.ets.length / 2)]!;
      const toIllum = full.spkpos(STRUCTURE, t, 'J2000', 'NONE', 'CASSINI').position;
      const toObserver = full.spkpos('SATURN', t, 'J2000', 'NONE', 'CASSINI').position;
      const angle = (Math.acos(full.vdot(toIllum, toObserver) / (full.vnorm(toIllum) * full.vnorm(toObserver))) * 180) / Math.PI;
      expect(series.values[Math.floor(series.ets.length / 2)]).toBeCloseTo(angle, 3);
    } finally {
      s.dispose();
      worker.dispose();
    }
  }, 240_000);
});

describe('participants are named once, for the plan and the search', () => {
  // A catalog body whose display name is not a SPICE name, flown by two arcs
  // of the same SPICE target: the structure point in the CK frame.
  const arcs = () => new CompositeTrajectory([
    { trajectory: new SpiceTrajectory(full as never, STRUCTURE, '-82', 'J2000'), startTime: at(0), endTime: at(2) },
    { trajectory: new SpiceTrajectory(full as never, STRUCTURE, '-82', 'J2000'), startTime: at(2), endTime: at(6) },
  ]);
  const bodies = (): Record<string, Body | undefined> => ({ 'Bus point': { name: 'Bus point', trajectory: arcs() } as unknown as Body });
  const resolve = (name: string) => searchSpiceName(bodies()[name], name, true);
  const planned = (query: EventQuery, toSpice: (name: string) => string) => {
    const g = eventGeometry(query, registry.get(query.kind)!)!;
    return searchDependenciesOf(
      { ...g, vectors: g.vectors.map((v) => ({ ...v, target: toSpice(v.target), observer: toSpice(v.observer) })) }, full, query.window);
  };

  it('plans a streamed composite trajectory under the SPICE target its search uses, and matches the full instance', async () => {
    const window = span();
    const query = approach(window, 'Bus point');
    // The eager resolver alone would plan under the display name.
    expect(spiceNameForBody(bodies()['Bus point'], 'Bus point')).toBe('Bus point');
    expect(resolve('Bus point')).toBe(STRUCTURE);
    const deps = planned(query, resolve);
    expect(deps.bodies).toContain(-82999);
    expect(deps.unresolved).toBeUndefined();
    const plan = streamedPlan(true);
    const scopes: StreamedScope[] = [];
    const chunked = chunkedProvider(plan, searcher(plan, scopes), window, undefined, undefined, deps);
    const ours = await events(withSpiceNames(chunked.provider, resolve), query);
    expectSameEvents(ours, await events(finder(full), approach(window)));
    expect(scopeNames(plan, scopes).has('bus-b.bc')).toBe(true);
  });

  it('selects everything, not a position-only set, for a name the planner cannot place', () => {
    const window = span();
    const deps = planned(approach(window, 'Bus point'), (name) => name);
    expect(deps.unresolved?.join()).toMatch(/Bus point/);
    const closure = streamedPlan(true).closure(window, deps);
    expect(closure.everything).toBe(true);
    expect(eagerSearchKernels(furnished, full, window, deps).names).toEqual(expect.arrayContaining(['bus-a1.bc', 'bus-b.bc', 'articulation.bc']));
  });
});

describe('a single discrete attitude record', () => {
  it('is covered as an instant, selected, and answers a lookup at exactly that epoch', async () => {
    // The record's epoch, as the indexer converts it back from its clock tick.
    const coverage = indexed.kernels.find((k) => k.name === 'instant.bc')!.coverage!;
    expect(coverage).toHaveLength(1);
    const [start, end] = coverage[0]!;
    expect(end).toBe(start);
    expect(start).toBeCloseTo(at(INSTANT_DAY), 3);
    // The epoch the record was written for: SPICE finds it there and nowhere else.
    const t = at(INSTANT_DAY);
    const window = { start: t - 600, end: t + 600 };
    const deps = depsOf(approach(window));
    expect(eagerSearchKernels(furnished, full, window, deps).names).toContain('instant.bc');
    const plan = streamedPlan(true);
    const scopes: StreamedScope[] = [];
    const chunked = chunkedProvider(plan, searcher(plan, scopes), window, undefined, undefined, deps);
    expect(await chunked.provider.range!(STRUCTURE, 'NONE', 'SATURN', t)).toBeCloseTo(rangeAt(full, t), 6);
    expect(scopeNames(plan, scopes).has('instant.bc')).toBe(true);
  });
});

describe('eager kernels are chosen by what they are, not their names', () => {
  it('keeps an SPK named .spk and a text PCK named .txt in the plan, and the search matches', async () => {
    const names = ['naif0012.tls', 'pck.txt', 'cassini-demo.tf', 'cassini-demo.tsc', 'de440s-inner-cassini.bsp', 'cassini-soi.bsp',
      'struct.spk', 'bus-a1.bc', 'bus-a2.bc', 'bus-b.bc'];
    bytes.set('struct.spk', bytes.get('cassini-struct.bsp')!);
    bytes.set('pck.txt', bytes.get('pck00011.tpc')!);
    const s = await instance(names);
    const entries: FurnishedKernel[] = names.map((name) => {
      const facts = measureKernelFacts(s, name, bytes.get(name)!);
      return { source: { url: name }, name, coverage: facts.kind === 'SPK' ? s.spkFileCoverage(name) : null, ...facts };
    });
    const window = span();
    const query = approach(window);
    const p = eagerSearchKernels(entries, s, window, searchDependenciesOf(eventGeometry(query, registry.get(query.kind)!)!, s, window));
    expect(p.names).toEqual(expect.arrayContaining(['struct.spk', 'pck.txt', 'cassini-demo.tf', 'bus-a1.bc', 'bus-b.bc']));
    expectSameEvents(await events(finder(await instance(p.names)), query), await events(finder(s), query));
  });
});

describe('a working set whose decoded size is unknown', () => {
  /** The indexer's manifest with the struct SPK's size removed, or replaced by an invalid one. */
  const withSize = (bytes: unknown) => {
    const m = parseKernelManifest({ ...indexed, kernels: indexed.kernels.map((k) => {
      if (k.name !== 'cassini-struct.bsp') return k;
      const { bytes: _b, ...rest } = k;
      return bytes === undefined ? rest : { ...rest, bytes };
    }) });
    const plan = new StreamedAnalysisPlan(m as KernelManifest, 'https://example.test/m.json', { pad: 3_600 });
    plan.setEnvironment(spiceEnvironment(full));
    return plan;
  };

  for (const [what, size] of [['absent (an older manifest)', undefined], ['negative', -1], ['fractional', 1.5], ['a string', '3']] as const) {
    it(`is refused before loading when a size is ${what}`, async () => {
      const plan = withSize(size);
      const window = span();
      expect(plan.temporalBytes(window)).toBe(Infinity);
      expect(() => plan.boundedScope(window)).toThrow(AnalysisBudgetError);
      expect(() => plan.boundedScope(window)).toThrow(/cassini-struct\.bsp/);
      const scopes: StreamedScope[] = [];
      const query = approach(window);
      const chunked = chunkedProvider(plan, searcher(plan, scopes), window, undefined, undefined, depsOf(query));
      const result = await run(chunked.provider, query);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.fault.message).toMatch(/size the scene's manifest doesn't record/);
      expect(scopes).toEqual([]);
    });
  }
});
