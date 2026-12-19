/**
 * #361 against real SPICE, through the eager and the streamed search paths.
 *
 * Rosetta's bus origin (-226000) is placed relative to its centre of mass in a
 * CK frame, so even a distance from it needs that frame's definition, clock
 * and attitude. The Rosetta archive is too large to commit, so this builds the
 * same shape from the committed Cassini fixtures: the CK frame BESSEL_CASSINI_CK
 * (-82000) with its FK and SCLK, and kernels written here by CSPICE --
 *
 *   - an SPK for a structure point -82999 relative to Cassini (-82) in that
 *     frame, as ROS_STRUCT_V8 places -226000. The offset is 20 000 km, far
 *     from physical, so that the frame's orientation dominates the range and a
 *     wrong attitude kernel changes every answer.
 *   - bus attitude in three CKs that spin the frame, with angular velocity (as
 *     the thinned Rosetta CKs carry it): A, then B over a later span with a
 *     quarter-turn phase offset, overlapping A and furnished after it so that it
 *     must win there (CK precedence), a genuine gap with no attitude while the
 *     trajectory continues, then C.
 *   - an attitude CK outside the window, and an articulation CK for another
 *     structure, neither of which a search may load.
 *
 * Each search runs on an instance furnished with exactly the kernels its scope
 * names -- the analysis worker's job, done here in-process -- through the same
 * `EventSearch`, kind geometry and dependency resolution the Event Finder uses,
 * and is compared with the fully furnished instance.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll } from 'vitest';
import { createHeritageSpice, type HeritageSpice } from '@cosmolabe/frames';
import { createSpiceBindings } from 'cspice-wasm';
import {
  EventSearch,
  builtinEventKinds,
  eventGeometry,
  type EventQuery,
  type GeometryEvent,
  type GeometryFinderProvider,
} from '@cosmolabe/core';
import type { GeometrySearch } from '@cosmolabe/three';
import type { KernelWindow } from './geometry-kernels';
import { workerKernels, type FurnishedKernel } from './kernel-set';
import { KERNEL_MANIFEST_SCHEMA, parseKernelManifest, type ManifestKernel } from './kernel-residency';
import { describeUnavailable, textKernelFrames, type SearchDependencies } from './frame-dependencies';
import { eagerSearchKernels, measureKernelFacts, searchDependenciesOf, spiceEnvironment } from './search-kernels';
import { StreamedAnalysisPlan, chunkedProvider, type StreamedScope } from './streamed-analysis';
import { kernelsForWindow } from './geometry-kernels';

const fixture = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(fileURLToPath(new URL(`../../../../kernels/fixtures/${name}`, import.meta.url))));

const DAY = 86_400;
const STRUCTURE = '-82999';
const SPIN = 2e-3; // rad/s: a 52-minute rotation
const ORDER = [
  'naif0012.tls', 'pck00011.tpc', 'cassini-demo.tf', 'cassini-demo.tsc',
  'de440s-inner-cassini.bsp', 'cassini-soi.bsp', 'cassini-struct.bsp',
  'bus-a.bc', 'articulation.bc', 'bus-b.bc', 'bus-c.bc', 'later.bc',
];
const GENERATED = new Set(['cassini-struct.bsp', 'bus-a.bc', 'articulation.bc', 'bus-b.bc', 'bus-c.bc', 'later.bc']);

let S = 0;
const at = (days: number) => S + days * DAY;
const bytes = new Map<string, Uint8Array>();
let full: HeritageSpice;
let furnished: FurnishedKernel[];

beforeAll(async () => {
  const w = await createSpiceBindings();
  for (const name of ['naif0012.tls', 'cassini-demo.tf', 'cassini-demo.tsc']) w.furnsh(name, fixture(name));
  S = w.str2et('2004-06-29T00:00:00');

  // The structure point: 20 000 km along the frame's +X, for six days.
  const n = 145;
  const epochs = new Float64Array(n);
  const states = new Float64Array(n * 6);
  for (let i = 0; i < n; i++) {
    epochs[i] = at((6 * i) / (n - 1));
    states.set([20_000, 0, 0, 0, 0, 0], i * 6);
  }
  w.writeSpkType13('cassini-struct.bsp', -82999, -82, 'BESSEL_CASSINI_CK', 'STRUCT', 3, epochs, states);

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
  ck('bus-a.bc', -82000, 'J2000', at(0), at(2.6));
  ck('articulation.bc', -82100, 'BESSEL_CASSINI_CK', at(0), at(6));
  // B joins A smoothly, then runs a quarter turn ahead: wherever both cover,
  // which one SPICE uses is visible in the range, with no jump to bracket.
  ck('bus-b.bc', -82000, 'J2000', at(2.2), at(4.0), (t) => (Math.PI / 2) * Math.min(1, Math.max(0, (t - at(2.2)) / (0.1 * DAY))));
  ck('bus-c.bc', -82000, 'J2000', at(4.5), at(6));
  ck('later.bc', -82000, 'J2000', at(20), at(21));

  for (const name of ORDER) bytes.set(name, GENERATED.has(name) ? w.readKernelBytes(name).slice() : fixture(name));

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
}, 180_000);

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
const approach = (window: KernelWindow, target = STRUCTURE, observer = 'SATURN'): EventQuery =>
  ({ id: 'q', kind: 'closest-approach', bodies: { observer, target }, window, step: 300, params: {} }) as EventQuery;

/** What the Event Finder resolves a query's dependencies to. */
function depsOf(query: EventQuery): SearchDependencies {
  return searchDependenciesOf(eventGeometry(query, registry.get(query.kind)!)!, full);
}

async function events(provider: GeometryFinderProvider, query: EventQuery): Promise<GeometryEvent[]> {
  const result = await new EventSearch({ registry, provider }).run(query);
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

describe('eager scenes', () => {
  let window: KernelWindow;
  beforeAll(() => { window = span(); });

  it('reproduces #361: the position-only worker set cannot place the structure', async () => {
    const positionOnly = kernelsForWindow(workerKernels(furnished), (k) => k.coverage, window).map((k) => k.name);
    const worker = await instance(positionOnly);
    expect(() => worker.spkpos(STRUCTURE, at(1), 'J2000', 'NONE', 'SATURN')).toThrow(/-82000 is not a recognized id-code for a reference frame/);
  });

  it('adds the frame, clock and bus attitude kernels -- not the articulation or out-of-window CKs', () => {
    const plan = eagerSearchKernels(furnished, full, window, depsOf(approach(window)));
    expect(plan.names).toEqual([
      'naif0012.tls', 'pck00011.tpc', 'cassini-demo.tf', 'cassini-demo.tsc',
      'de440s-inner-cassini.bsp', 'cassini-soi.bsp', 'cassini-struct.bsp',
      'bus-a.bc', 'bus-b.bc', 'bus-c.bc',
    ]);
    expect(plan.closure?.unavailable).toEqual([]);
    expect(plan.closure?.incomplete).toEqual([]);
  });

  it('finds the same closest approaches as the fully furnished instance, through the bus CK overlap', async () => {
    const query = approach(window);
    const worker = await instance(eagerSearchKernels(furnished, full, window, depsOf(query)).names);
    const ours = await events(finder(worker), query);
    const reference = await events(finder(full), query);
    expect(ours.length).toBeGreaterThan(50);
    expectSameEvents(ours, reference);
    // Inside the overlap the later CK (B, a quarter turn ahead) is the one used.
    const overlap = at(2.4);
    expect(rangeAt(worker, overlap)).toBeCloseTo(rangeAt(full, overlap), 6);
    const withoutB = await instance(eagerSearchKernels(furnished, full, window, depsOf(query)).names.filter((n) => n !== 'bus-b.bc'));
    expect(Math.abs(rangeAt(withoutB, overlap) - rangeAt(full, overlap))).toBeGreaterThan(1000);
  });

  it('adds nothing to an inertial search', () => {
    const query = approach(window, 'CASSINI', 'SATURN');
    const plan = eagerSearchKernels(furnished, full, window, depsOf(query));
    expect(plan.names).toEqual(kernelsForWindow(workerKernels(furnished), (k) => k.coverage, window).map((k) => k.name));
    expect(plan.names.some((n) => n.endsWith('.bc') || n.endsWith('.tf') || n.endsWith('.tsc'))).toBe(false);
  });

  it('reports a genuine attitude gap by frame and span, where SPICE itself has no answer', () => {
    const gappy = { start: at(3.5), end: at(5) };
    const plan = eagerSearchKernels(furnished, full, gappy, depsOf(approach(gappy)));
    expect(plan.closure?.unavailable).toHaveLength(1);
    const [u] = plan.closure!.unavailable;
    expect(u).toMatchObject({ frame: -82000, name: 'BESSEL_CASSINI_CK', reason: 'no-orientation' });
    expect(u!.gaps).toHaveLength(1);
    expect(u!.gaps[0]!.start).toBeCloseTo(at(4), 0);
    expect(u!.gaps[0]!.end).toBeCloseTo(at(4.5), 0);
    expect(() => full.spkpos(STRUCTURE, at(4.25), 'J2000', 'NONE', 'SATURN')).toThrow(/insufficient information available to transform/);
    expect(describeUnavailable(u!, (et) => String(Math.round((et - S) / 3600)))).toMatch(/BESSEL_CASSINI_CK.*from 96 to 108/);
  });

  it('measures CK coverage against the pool as it is when the search runs', async () => {
    // The CKs furnished before their clock: coverage cannot be converted when
    // they are furnished, and must not be decided then.
    const late = ['naif0012.tls', 'pck00011.tpc', 'de440s-inner-cassini.bsp', 'cassini-soi.bsp', 'cassini-struct.bsp',
      'bus-a.bc', 'bus-b.bc', 'later.bc', 'cassini-demo.tf', 'cassini-demo.tsc'];
    const s = await createHeritageSpice();
    const entries: FurnishedKernel[] = [];
    for (const name of late) {
      const data = bytes.get(name)!;
      await s.furnish({ type: 'buffer', data: data.slice().buffer as ArrayBuffer, filename: name });
      entries.push({ source: { url: name }, name, coverage: /\.bsp$/.test(name) ? s.spkFileCoverage(name) : null, ...measureKernelFacts(s, name, data) });
    }
    const plan = eagerSearchKernels(entries, s, window, depsOf(approach(window)));
    expect(plan.names.filter((n) => n.endsWith('.bc'))).toEqual(['bus-a.bc', 'bus-b.bc']);
  });
});

/** The manifest the offline indexer writes for this kernel set, with or without #361's facts. */
function manifest(facts: boolean, budgetKinds = new Set(['cassini-soi.bsp', 'cassini-struct.bsp'])): ManifestKernel[] {
  return ORDER.map((name, order): ManifestKernel => {
    const data = bytes.get(name)!;
    const head = new TextDecoder().decode(data.subarray(0, 8)).trimEnd();
    const kind = head === 'DAF/SPK' ? 'SPK' : head === 'DAF/CK' ? 'CK'
      : name.endsWith('.tls') ? 'LSK' : name.endsWith('.tpc') ? 'PCK' : name.endsWith('.tf') ? 'FK' : 'SCLK';
    const base = { order, name, url: name, kind, bytes: data.byteLength };
    if (kind === 'SPK') {
      const segs = full.spkSegments().filter((g) => g.file === name);
      const coverage = full.spkFileCoverage(name).map(({ start, end }) => [start, end] as [number, number]);
      const residency = budgetKinds.has(name) ? 'temporal' as const : 'baseline' as const;
      return facts
        ? { ...base, residency, coverage, spk: segs.map((g) => ({ body: g.body, center: g.center, frame: g.frame, windows: [[g.start, g.end] as [number, number]] })) }
        : { ...base, residency, coverage, bodies: [...new Set(segs.map((g) => g.body))] };
    }
    if (kind === 'CK') {
      const ids = full.ckobj(name);
      const segs = full.ckSegments(name);
      const per = ids.map((id) => ({
        id,
        windows: full.ckFileCoverage(name, id, { level: 'INTERVAL' }).map(({ start, end }) => [start, end] as [number, number]),
        references: [...new Set(segs.filter((g) => g.inst === id).map((g) => g.reference))],
      }));
      const coverage = per.flatMap((p) => p.windows).sort((a, b) => a[0] - b[0]);
      return facts
        ? { ...base, residency: 'temporal', coverage, ck: per }
        : { ...base, residency: 'temporal', coverage, structures: ids };
    }
    return { ...base, residency: 'baseline' };
  });
}

/** A streamed scene's analysis plan, with its text kernels noted as the loader notes them. */
function streamedPlan(facts: boolean, budgetBytes?: number): StreamedAnalysisPlan {
  const m = parseKernelManifest({ schema: KERNEL_MANIFEST_SCHEMA, catalog: 'c.json', kernels: manifest(facts) });
  const plan = new StreamedAnalysisPlan(m, 'https://example.test/m.json', { budgetBytes, pad: 3_600 });
  plan.setEnvironment(spiceEnvironment(full));
  for (const k of m.kernels) {
    const frames = textKernelFrames(bytes.get(k.name)!);
    if (frames !== null) plan.noteTextKernel(k.name, frames);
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

describe('streamed scenes', () => {
  let window: KernelWindow;
  beforeAll(() => { window = span(); });
  const ck = (name: string) => bytes.get(name)!.byteLength;
  const spk = () => bytes.get('cassini-soi.bsp')!.byteLength + bytes.get('cassini-struct.bsp')!.byteLength;

  it('searches chunk by chunk with each chunk\'s attitude closure, matching the full instance across seams', async () => {
    // Room for the SPKs and one bus CK at a time: the overlap forces a seam.
    const plan = streamedPlan(true, spk() + Math.max(ck('bus-a.bc'), ck('bus-b.bc')) + 1);
    const query = approach(window);
    const deps = depsOf(query);
    expect(plan.closure(window, deps).unavailable).toEqual([]);
    const scopes: StreamedScope[] = [];
    const run = chunkedProvider(plan, searcher(plan, scopes), window, undefined, deps);
    const ours = await events(run.provider, query);
    expect(run.chunks).toBeGreaterThan(1);
    expectSameEvents(ours, await events(finder(full), query));
    const loaded = scopeNames(plan, scopes);
    expect(loaded.has('bus-a.bc') && loaded.has('bus-b.bc')).toBe(true);
    expect(loaded.has('articulation.bc')).toBe(false);
    expect(loaded.has('later.bc')).toBe(false);
    expect(loaded.has('bus-c.bc')).toBe(false);
    // Each working set was planned with its attitude kernels counted: within
    // budget, unless one day (the smallest chunk) already needs more.
    for (const s of scopes) {
      const core = s.window.end - s.window.start - 2 * 3_600;
      expect(plan.temporalBytes(s.window, deps) <= plan.budgetBytes || core <= DAY + 1).toBe(true);
    }
    expect(scopes.some((s) => plan.temporalBytes(s.window, deps) > spk() + Math.max(ck('bus-a.bc'), ck('bus-b.bc')))).toBe(true);
    // The range lookup after the search uses a chunk's scope, CK closure included.
    expect(await run.provider.range!(STRUCTURE, 'NONE', 'SATURN', at(2.4))).toBeCloseTo(rangeAt(full, at(2.4)), 6);
  });

  it('loads no attitude kernel for an inertial search', async () => {
    const plan = streamedPlan(true);
    const query = approach(window, 'CASSINI', 'SATURN');
    const scopes: StreamedScope[] = [];
    const run = chunkedProvider(plan, searcher(plan, scopes), window, undefined, depsOf(query));
    expectSameEvents(await events(run.provider, query), await events(finder(full), query));
    expect([...scopeNames(plan, scopes)].some((n) => /\.(bc)$/.test(n))).toBe(false);
  });

  it('treats an older manifest conservatively: every CK covering the window, and still the right answer', async () => {
    const plan = streamedPlan(false);
    const query = approach(window);
    const deps = depsOf(query);
    expect(plan.closure(window, deps).incomplete.length).toBeGreaterThan(0);
    const scopes: StreamedScope[] = [];
    const run = chunkedProvider(plan, searcher(plan, scopes), window, undefined, deps);
    expectSameEvents(await events(run.provider, query), await events(finder(full), query));
    const loaded = scopeNames(plan, scopes);
    expect(loaded.has('articulation.bc')).toBe(true);
    expect(loaded.has('later.bc')).toBe(false);
  });

  it('reports the attitude gap from the manifest before searching', () => {
    const plan = streamedPlan(true);
    const gappy = { start: at(3.5), end: at(5) };
    const [u] = plan.closure(gappy, depsOf(approach(gappy))).unavailable;
    expect(u).toMatchObject({ frame: -82000, reason: 'no-orientation' });
    expect(u!.gaps[0]!.start).toBeCloseTo(at(4), 0);
    expect(u!.gaps[0]!.end).toBeCloseTo(at(4.5), 0);
  });

  it('stops at cancellation and opens no further working sets', async () => {
    const plan = streamedPlan(true, spk() + Math.max(ck('bus-a.bc'), ck('bus-b.bc')) + 1);
    const query = approach(window);
    const scopes: StreamedScope[] = [];
    let run: ReturnType<typeof chunkedProvider> | null = null;
    run = chunkedProvider(plan, searcher(plan, scopes, (n) => { if (n === 1) run?.cancel(); }), window, undefined, depsOf(query));
    const result = await new EventSearch({ registry, provider: run.provider }).run(query);
    expect(result.ok).toBe(false);
    expect(scopes.length).toBe(1);
    await expect(run.provider.range!(STRUCTURE, 'NONE', 'SATURN', at(1))).rejects.toThrow(/cancelled/);
    expect(scopes.length).toBe(1);
  });
});
