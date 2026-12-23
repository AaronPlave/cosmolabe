/**
 * Angular separation and phase angle through the viewer's own SPICE provider
 * (issue #216): the numbers on the events are SPICE's, catalog names reach
 * SPICE as SPICE names, and the suggested range keeps a corrected phase search
 * inside the coverage it actually reads.
 *
 * Cassini's Saturn Orbit Insertion fixtures (2004-07-01) are the scene: the
 * phase of Saturn from Cassini swings from about 25° to 155° in six hours.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { createHeritageSpice, type HeritageSpice } from '@cosmolabe/frames';
import {
  EventSearch,
  assessEventCoverage,
  builtinEventKinds,
  eventGeometry,
  isIntervalEvent,
  type EventQuery,
} from '@cosmolabe/core';
import { spiceAngle } from '@cosmolabe/three';
import { spiceCoverageSource, spiceGeometryFinder, withSpiceNames } from './event-finder.svelte';

const fixture = (name: string): ArrayBuffer => {
  const buf = readFileSync(fileURLToPath(new URL(`../../../../kernels/fixtures/${name}`, import.meta.url)));
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
};

const KERNELS = ['naif0012.tls', 'pck00011.tpc', 'de440s-inner-cassini.bsp', 'cassini-soi.bsp'];
const CASSINI = '-82';
const SATURN = '699';
const DEG = Math.PI / 180;
const registry = builtinEventKinds();

describe('angular event kinds through the viewer provider', () => {
  let spice: HeritageSpice;
  let soi: { start: number; end: number };

  beforeAll(async () => {
    spice = await createHeritageSpice();
    for (const name of KERNELS) {
      await spice.furnish({ type: 'buffer', data: fixture(name), filename: name });
    }
    soi = { start: spice.str2et('2004-07-01T00:00:00'), end: spice.str2et('2004-07-01T06:00:00') };
  }, 120_000);

  it('reports a corrected phase boundary where phaseq says the threshold is', async () => {
    const search = new EventSearch({ registry, provider: spiceGeometryFinder(spice) });
    const result = await search.run({
      id: 'phase', kind: 'phase-angle', bodies: { observer: CASSINI, target: SATURN, illuminator: 'SUN' },
      window: soi, step: 300, abcorr: 'LT+S', params: { relation: '>', angleDeg: 90 },
    });
    if (!result.ok) throw new Error(result.fault.message);
    expect(result.events).toHaveLength(1);
    const [event] = result.events;
    if (!isIntervalEvent(event)) throw new Error('expected a window');
    expect(Math.abs(spice.phaseq(event.start, SATURN, 'SUN', CASSINI, 'LT+S') / DEG - 90)).toBeLessThan(1e-5);
    const max = event.metrics!.find((m) => m.key === 'maxPhase')!;
    expect(max.unit).toBe('deg');
    expect(max.value).toBeGreaterThan(150);
  });

  it('hands SPICE names to the angle measurement, not catalog display names', async () => {
    const names: Record<string, string> = { Cassini: CASSINI, Saturn: SATURN, Sun: 'SUN' };
    const provider = withSpiceNames(spiceGeometryFinder(spice), (name) => names[name] ?? name);
    const et = (soi.start + soi.end) / 2;
    const phase = await provider.angle!({ quantity: 'phase', target: 'Saturn', illuminator: 'Sun', observer: 'Cassini', abcorr: 'LT+S' }, et);
    expect(phase).toBe(spice.phaseq(et, SATURN, 'SUN', CASSINI, 'LT+S'));
    const sep = await provider.angle!({ quantity: 'separation', target: 'Sun', secondary: 'Saturn', observer: 'Cassini', abcorr: 'LT+S' }, et);
    expect(sep).toBe(spiceAngle(spice, { quantity: 'separation', target: 'SUN', secondary: SATURN, observer: CASSINI, abcorr: 'LT+S' }, et));
  });

  it('suggests only windows the corrected phase search can compute, and each one searches', async () => {
    const wide = { start: spice.str2et('2004-06-01'), end: spice.str2et('2004-08-01') };
    const query: EventQuery = {
      id: 'q', kind: 'phase-angle', bodies: { observer: CASSINI, target: SATURN, illuminator: 'SUN' },
      window: wide, step: 600, abcorr: 'LT+S', params: { relation: '>', angleDeg: 90 },
    };
    const assessment = assessEventCoverage(eventGeometry(query, registry.get(query.kind)!)!, spiceCoverageSource(spice));
    expect(assessment.status).toBe('available');
    const cassini = spice.spkcov(-82);
    for (const w of assessment.windows) {
      // Nothing offered reaches past what the Cassini SPK covers.
      expect(cassini.some((c) => w.start >= c.start && w.end <= c.end)).toBe(true);
    }
    const search = new EventSearch({ registry, provider: spiceGeometryFinder(spice) });
    for (const window of assessment.windows) {
      const result = await search.run({ ...query, window });
      expect(result.ok, result.ok ? '' : result.fault.message).toBe(true);
    }
    // The full window crosses the coverage edge, and the search says so
    // instead of answering for the part it could compute.
    const whole = await search.run(query);
    expect(whole.ok).toBe(false);
  });
});
