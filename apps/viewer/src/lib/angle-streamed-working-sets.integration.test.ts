/**
 * Streamed angular searches over separately furnished working sets (#216).
 *
 * Each chunk of a real multi-chunk plan is searched by its own CSPICE instance,
 * furnished with exactly the kernels `plan.sourcesFor(scope)` names for that
 * chunk -- as the geometry worker furnishes it -- and nothing else. The
 * coverage check runs in that instance too, as the worker's `coverage` call
 * does. The kernels are written here: the Sun fixed at the origin, Earth and
 * Mars on fast circular orbits, in ten-day pieces, so angles swing every few
 * weeks and their features land on chunk seams.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { createSpiceBindings, type SpiceBindings } from 'cspice-wasm';
import { createHeritageSpice, type HeritageSpice } from '@cosmolabe/frames';
import {
  EventSearch,
  assessEventCoverage,
  builtinEventKinds,
  eventGeometry,
  type EtInterval,
  type EventGeometryDependencies,
  type EventQuery,
  type GeometryEvent,
  type GeometryFinderProvider,
} from '@cosmolabe/core';
import { spiceCoverageSource, type GeometrySearch } from '@cosmolabe/three';
import { KERNEL_MANIFEST_SCHEMA, parseKernelManifest, type ManifestKernel } from './kernel-residency';
import { StreamedAnalysisPlan, StreamedCoverageGap, chunkedProvider, type StreamedScope } from './streamed-analysis';
import { spiceGeometryFinder } from './event-finder.svelte';

const fixture = (name: string): ArrayBuffer => {
  const buf = readFileSync(fileURLToPath(new URL(`../../../../kernels/fixtures/${name}`, import.meta.url)));
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
};

const DAY = 86_400;
const HOUR = 3600;
const MB = 1024 * 1024;
const PIECE = 10 * DAY;
const PIECES = 8;
const registry = builtinEventKinds();

type Motion = (t: number) => [number, number, number, number, number, number];

const still: Motion = () => [0, 0, 0, 0, 0, 0];
/** A circular orbit whose radius grows by `drift` km/s, so no two swings repeat exactly and every global extremum is unique. */
function circle(radius: number, period: number, phase: number, drift = 0): Motion {
  const w = (2 * Math.PI) / period;
  return (t) => {
    const a = phase + w * t;
    const r = radius + drift * t;
    const c = Math.cos(a);
    const s = Math.sin(a);
    return [r * c, r * s, 0, drift * c - r * w * s, drift * s + r * w * c, 0];
  };
}

/** One SPK segment of `body` relative to the solar system barycenter over [start, end], sampled every half hour. */
function segment(writer: SpiceBindings, file: string, body: number, motion: Motion, t0: number, start: number, end: number): ArrayBuffer {
  const count = Math.ceil((end - start) / 1800) + 1;
  const epochs = new Float64Array(count);
  const states = new Float64Array(count * 6);
  for (let i = 0; i < count; i++) {
    const t = Math.min(end, start + i * 1800);
    epochs[i] = t;
    states.set(motion(t - t0), i * 6);
  }
  writer.writeSpkType13(file, body, 0, 'J2000', file, 7, epochs, states);
  const bytes = writer.readKernelBytes(file);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

interface Mission {
  readonly plan: StreamedAnalysisPlan;
  readonly buffers: ReadonlyMap<string, ArrayBuffer>;
}

/**
 * The mission in ten-day pieces, one kernel per body per piece, each listed in
 * the manifest at 100 MB, 300 MB a piece. The budget holds a chunk's padded
 * window (#361): 700 MB is two pieces, so every chunk crosses at most one
 * seam, padding included. With `gap`, the Sun's kernel for that piece has a hole.
 */
function mission(writer: SpiceBindings, t0: number, tag: string, gap?: EtInterval): Mission {
  const buffers = new Map<string, ArrayBuffer>();
  const kernels: ManifestKernel[] = [
    { order: 0, name: 'naif0012.tls', url: 'naif0012.tls', kind: 'LSK', residency: 'baseline', bytes: 1 },
  ];
  buffers.set('naif0012.tls', fixture('naif0012.tls'));
  const bodies: [string, number, Motion][] = [
    ['sun', 10, still],
    ['earth', 399, circle(1.5e8, 20 * DAY, 0)],
    ['mars', 499, circle(2.3e8, 47 * DAY, 2, 15)],
  ];
  for (let i = 0; i < PIECES; i++) {
    const start = t0 + i * PIECE;
    const end = start + PIECE;
    for (const [label, id, motion] of bodies) {
      const name = `${tag}-${label}-${i}.bsp`;
      const holed = label === 'sun' && gap && gap.start > start && gap.end < end;
      const data = holed
        // Two kernels' worth of segments in one file would need a second
        // writer call per file; the hole is two files listed as one piece.
        ? null
        : segment(writer, name, id, motion, t0, start, end);
      if (data) {
        buffers.set(name, data);
        kernels.push({ order: kernels.length, name, url: name, kind: 'SPK', residency: 'temporal', bytes: 100 * MB, coverage: [[start, end]] });
        continue;
      }
      for (const [part, a, b] of [['a', start, gap!.start], ['b', gap!.end, end]] as const) {
        const partName = `${tag}-${label}-${i}${part}.bsp`;
        buffers.set(partName, segment(writer, partName, id, motion, t0, a, b));
        kernels.push({ order: kernels.length, name: partName, url: partName, kind: 'SPK', residency: 'temporal', bytes: 50 * MB, coverage: [[a, b]] });
      }
    }
  }
  const plan = new StreamedAnalysisPlan(
    parseKernelManifest({ schema: KERNEL_MANIFEST_SCHEMA, catalog: 'c.json', kernels }),
    'http://x/m.json',
    { budgetBytes: 700 * MB },
  );
  return { plan, buffers };
}

async function furnished(buffers: ReadonlyMap<string, ArrayBuffer>, names: readonly string[]): Promise<HeritageSpice> {
  const spice = await createHeritageSpice();
  for (const name of names) {
    const data = buffers.get(name);
    if (!data) throw new Error(`no kernel ${name}`);
    await spice.furnish({ type: 'buffer', data: data.slice(0), filename: name });
  }
  return spice;
}

/**
 * A chunk's search over its own instance: what the geometry worker gives the
 * chunked provider, down to `coverage` assessed over that instance's kernels.
 * Every GF window must lie inside the chunk's working set.
 */
function workingSetSearch(scope: StreamedScope, ready: Promise<HeritageSpice>): GeometrySearch {
  const inside = (cnfine: EtInterval[]) => {
    for (const w of cnfine) {
      if (w.start < scope.window.start || w.end > scope.window.end) throw new Error('searched outside the working set');
    }
  };
  const finder = async () => spiceGeometryFinder(await ready);
  const provider: GeometryFinderProvider = {
    gfsep: async (...args) => { inside(args[12]); return (await finder()).gfsep(...args); },
    gfpa: async (...args) => { inside(args[8]); return (await finder()).gfpa!(...args); },
    gfdist: async (...args) => { inside(args[7]); return (await finder()).gfdist(...args); },
    gfoclt: async (...args) => (await finder()).gfoclt(...args),
    gfposc: async (...args) => (await finder()).gfposc(...args),
    range: async (...args) => (await finder()).range!(...args),
    angle: async (...args) => (await finder()).angle!(...args),
  };
  return {
    provider,
    coverage: async (dependencies: EventGeometryDependencies) => assessEventCoverage(dependencies, spiceCoverageSource(await ready)),
    cancelled: false, progress: null, busy: false, cancel() {}, finish() {},
  } as unknown as GeometrySearch;
}

describe('streamed angular searches over separately furnished working sets', () => {
  let writer: SpiceBindings;
  let t0: number;
  let whole: Mission;
  let holed: Mission;
  let gap: EtInterval;
  let eager: HeritageSpice;
  let eagerHoled: HeritageSpice;

  beforeAll(async () => {
    writer = await createSpiceBindings();
    writer.furnsh('naif0012.tls', new Uint8Array(fixture('naif0012.tls')));
    t0 = writer.str2et('2030-01-01T00:00:00');
    whole = mission(writer, t0, 'w');
    // Two hours, in the middle of the fifth piece, well clear of the
    // six-hour search grid's samples from the window start.
    gap = { start: t0 + 4 * PIECE + 4 * DAY + 1.5 * HOUR, end: t0 + 4 * PIECE + 4 * DAY + 3.5 * HOUR };
    holed = mission(writer, t0, 'h', gap);
    eager = await furnished(whole.buffers, [...whole.buffers.keys()]);
    eagerHoled = await furnished(holed.buffers, [...holed.buffers.keys()]);
  }, 180_000);

  const window = () => ({ start: t0 + 2 * DAY, end: t0 + PIECES * PIECE - 2 * DAY });

  /** The query run chunk by chunk, each chunk over its own instance. */
  async function streamed(m: Mission, query: EventQuery, check = true) {
    const instances = new Map<string, Promise<HeritageSpice>>();
    const scopes: StreamedScope[] = [];
    const chunked = chunkedProvider(m.plan, (scope) => {
      scopes.push(scope);
      let ready = instances.get(scope.key);
      if (!ready) {
        ready = furnished(m.buffers, m.plan.sourcesFor(scope).map((source) => (source as { name: string }).name));
        instances.set(scope.key, ready);
      }
      return workingSetSearch(scope, ready);
    }, query.window, undefined, check
      ? { dependencies: () => eventGeometry(query, registry.get(query.kind)!) }
      : undefined);
    const result = await new EventSearch({ registry, provider: chunked.provider }).run(query);
    return { result, chunks: chunked.chunks, scopes, instances };
  }

  const same = (a: GeometryEvent[], b: GeometryEvent[]) => {
    expect(a.length).toBe(b.length);
    a.forEach((e, i) => {
      const f = b[i];
      expect(e.temporality).toBe(f.temporality);
      if (e.temporality === 'interval' && f.temporality === 'interval') {
        expect(Math.abs(e.start - f.start)).toBeLessThan(1e-3);
        expect(Math.abs(e.end - f.end)).toBeLessThan(1e-3);
      } else if (e.temporality === 'instant' && f.temporality === 'instant') {
        expect(Math.abs(e.et - f.et)).toBeLessThan(1e-2);
      }
      e.metrics?.forEach((m, k) => {
        expect(Math.abs(m.value - f.metrics![k].value)).toBeLessThan(1e-5);
        if (m.et !== undefined) expect(Math.abs(m.et - f.metrics![k].et!)).toBeLessThan(1e-2);
      });
    });
  };

  const kinds = [
    { name: 'separation', kind: 'angular-separation', bodies: { observer: 'EARTH', target: 'MARS', secondary: 'SUN' }, threshold: 60 },
    { name: 'phase', kind: 'phase-angle', bodies: { observer: 'EARTH', target: 'MARS', illuminator: 'SUN' }, threshold: 30 },
  ] as const;

  for (const k of kinds) {
    it(`${k.name}: matches eager across seams, each chunk furnished only with its own kernels`, async () => {
      const seams: number[] = [];
      for (const params of [{ relation: '<', angleDeg: k.threshold }, { relation: 'LOCMIN' }, { relation: 'LOCMAX' }, { relation: 'ABSMAX' }]) {
        const query: EventQuery = { id: 'q', kind: k.kind, bodies: { ...k.bodies }, window: window(), step: 6 * HOUR, abcorr: 'LT+S', params };
        const s = await streamed(whole, query);
        const e = await new EventSearch({ registry, provider: spiceGeometryFinder(eager) }).run(query);
        expect(s.result.ok, s.result.ok ? '' : s.result.fault.message).toBe(true);
        expect(e.ok, e.ok ? '' : e.fault.message).toBe(true);
        if (!s.result.ok || !e.ok) return;
        expect(s.result.events.length, JSON.stringify(params)).toBeGreaterThan(0);
        same(s.result.events, e.events);

        expect(s.chunks).toBeGreaterThan(3);
        // Different kernels per chunk, and none of them the whole mission.
        const furnishedSets = new Set(s.scopes.map((scope) => scope.key));
        expect(furnishedSets.size).toBeGreaterThan(3);
        for (const scope of s.scopes) {
          expect(whole.plan.sourcesFor(scope).length).toBeLessThan(whole.buffers.size);
        }
        if (seams.length === 0) seams.push(...whole.plan.chunks(window()).slice(1).map((c) => c.start));
        if (params.relation === '<') {
          // Some window straddles a seam, and comes back as one interval.
          expect(s.result.events.some((ev) => ev.temporality === 'interval' && seams.some((t) => ev.start < t && ev.end > t))).toBe(true);
        }
      }
    }, 300_000);

    it(`${k.name}: refuses an interior Sun gap shorter than the search step, in that chunk's working set`, async () => {
      const query: EventQuery = {
        id: 'q', kind: k.kind, bodies: { ...k.bodies }, window: window(), step: 6 * HOUR, abcorr: 'LT+S',
        params: { relation: '<', angleDeg: k.threshold },
      };
      expect(gap.end - gap.start).toBeLessThan(query.step!);

      if (k.kind === 'angular-separation') {
        // Unchecked, GFSEP's six-hour grid steps over the hole and answers as
        // if it were not there. (GFPA happens to land in it here, and SPICE
        // stops it; nothing guarantees that.)
        const unchecked = await streamed(holed, query, false);
        expect(unchecked.result.ok, unchecked.result.ok ? '' : unchecked.result.fault.message).toBe(true);
      }

      const checked = await streamed(holed, query);
      expect(checked.result.ok).toBe(false);
      if (checked.result.ok) return;
      expect(checked.result.fault.code).toBe('provider-error');
      expect(checked.result.fault.cause).toBeInstanceOf(StreamedCoverageGap);
      const outside = (checked.result.fault.cause as StreamedCoverageGap).outside;
      // The refusal names the hole (widened by the light-time shift and the
      // derivative margin), not the whole chunk.
      expect(outside.some((w) => w.start <= gap.end && w.end >= gap.start)).toBe(true);
      for (const w of outside) expect(w.end - w.start).toBeLessThan(DAY);

      // The same check on the whole mission's kernels finds the same hole:
      // what the chunk assessed is what eager assessment would have refused.
      const eagerAssessment = assessEventCoverage(eventGeometry(query, registry.get(k.kind)!)!, spiceCoverageSource(eagerHoled));
      expect(eagerAssessment.windows.length).toBe(2);
    }, 300_000);
  }
});
