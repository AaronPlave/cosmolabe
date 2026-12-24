import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createSpiceEngine, spiceEngineOver, createSpiceBindings, type SpiceEngine } from 'cspice-wasm';
import {
  EventSearch,
  builtinEventKinds,
  cspiceWasmGeometryFinder,
  isIntervalEvent,
  type GeometryEvent,
} from '../geometry/events/index.js';

/**
 * Corrected phase-angle searches through the public cspice-wasm engine and
 * `cspiceWasmGeometryFinder` (#216), not the viewer's heritage adapter: GFPA
 * finds the events and `phaseq` measures them, so a corrected search carries
 * its angles here too. Cassini Saturn Orbit Insertion fixtures, 2004-07-01.
 */
const FIXTURES = join(__dirname, '../../../../kernels/fixtures');
const KERNELS = ['naif0012.tls', 'pck00011.tpc', 'de440s-inner-cassini.bsp', 'cassini-soi.bsp'];
const DEG = Math.PI / 180;

describe('angular kinds through the public cspice-wasm engine', () => {
  let engine: SpiceEngine;
  let window: { start: number; end: number };

  beforeAll(async () => {
    engine = await createSpiceEngine();
    for (const k of KERNELS) await engine.furnsh(k, new Uint8Array(readFileSync(join(FIXTURES, k))));
    window = { start: await engine.str2et('2004-07-01T00:00:00'), end: await engine.str2et('2004-07-01T06:00:00') };
  }, 60_000);

  const search = () => new EventSearch({ registry: builtinEventKinds(), provider: cspiceWasmGeometryFinder(engine) });
  const metric = (e: GeometryEvent, key: string) => e.metrics?.find((m) => m.key === key)?.value;

  it('measures a corrected phase window\'s maximum, and its boundary sits on the threshold', async () => {
    const result = await search().run({
      id: 'p', kind: 'phase-angle', bodies: { observer: '-82', target: 'SATURN' },
      window, step: 300, abcorr: 'LT+S', params: { relation: '>', angleDeg: 90 },
    });
    if (!result.ok) throw new Error(result.fault.message);
    expect(result.events).toHaveLength(1);
    const [e] = result.events;
    if (!isIntervalEvent(e)) throw new Error('expected a window');
    expect(Math.abs((await engine.phaseq(e.start, 'SATURN', 'SUN', '-82', 'LT+S')) / DEG - 90)).toBeLessThan(1e-5);
    const max = metric(e, 'maxPhase');
    expect(max).toBeDefined();
    expect(max!).toBeGreaterThan(150);
  });

  it('measures corrected phase extrema and crossings with phaseq', async () => {
    for (const params of [{ relation: 'LOCMAX' }, { relation: 'ABSMIN' }, { relation: '=', angleDeg: 100 }]) {
      const result = await search().run({
        id: 'p', kind: 'phase-angle', bodies: { observer: '-82', target: 'SATURN' },
        window, step: 300, abcorr: 'CN+S', params,
      });
      if (!result.ok) throw new Error(result.fault.message);
      expect(result.events.length, JSON.stringify(params)).toBeGreaterThan(0);
      for (const e of result.events) {
        if (isIntervalEvent(e)) throw new Error('expected an instant');
        expect(metric(e, 'phase')).toBeCloseTo((await engine.phaseq(e.et, 'SATURN', 'SUN', '-82', 'CN+S')) / DEG, 9);
      }
    }
  });

  it('runs the same through the in-process engine over bindings', async () => {
    const bindings = await createSpiceBindings();
    for (const k of KERNELS) bindings.furnsh(k, new Uint8Array(readFileSync(join(FIXTURES, k))));
    const local = new EventSearch({ registry: builtinEventKinds(), provider: cspiceWasmGeometryFinder(spiceEngineOver(bindings)) });
    const result = await local.run({
      id: 'p', kind: 'phase-angle', bodies: { observer: '-82', target: 'SATURN' },
      window, step: 300, abcorr: 'LT+S', params: { relation: 'ABSMAX' },
    });
    if (!result.ok) throw new Error(result.fault.message);
    expect(metric(result.events[0], 'phase')).toBeGreaterThan(150);
  });
});
