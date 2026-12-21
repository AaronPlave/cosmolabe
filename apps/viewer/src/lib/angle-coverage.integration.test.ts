/**
 * Coverage for corrected phase-angle searches against real CSPICE (#216).
 *
 * Phase reads the target from the observer at light-time corrected epochs and
 * the illuminator from the target at the *target's* epoch, `t - lt`. The
 * suggested range has to follow that: an illuminator gap shows up in search
 * epochs a full observer–target light time later than the same gap would for
 * a vector read at the search epoch. The kernels are written here so the gap
 * and the light time (about 1,100 s) are known exactly.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { createSpiceBindings, type SpiceBindings } from 'cspice-wasm';
import { createHeritageSpice, type HeritageSpice } from '@cosmolabe/frames';
import { EventSearch, assessEventCoverage, builtinEventKinds, eventGeometry, type EtInterval, type EventQuery } from '@cosmolabe/core';
import { spiceCoverageSource, spiceGeometryFinder } from './event-finder.svelte';

const fixture = (name: string): ArrayBuffer => {
  const buf = readFileSync(fileURLToPath(new URL(`../../../../kernels/fixtures/${name}`, import.meta.url)));
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
};

const DAY = 86_400;
const registry = builtinEventKinds();

/** A body on a slow straight line, sampled hourly. */
function line(
  writer: SpiceBindings, file: string, body: number, center: number, start: number, end: number,
  origin: [number, number, number], velocity: [number, number, number],
): ArrayBuffer {
  const count = Math.floor((end - start) / 3600) + 1;
  const epochs = new Float64Array(count);
  const states = new Float64Array(count * 6);
  for (let i = 0; i < count; i++) {
    const t = i === count - 1 ? end : start + i * 3600;
    const dt = t - start;
    epochs[i] = t;
    states.set([origin[0] + velocity[0] * dt, origin[1] + velocity[1] * dt, origin[2] + velocity[2] * dt, ...velocity], i * 6);
  }
  writer.writeSpkType13(file, body, center, 'J2000', file, 3, epochs, states);
  const bytes = writer.readKernelBytes(file);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

describe('corrected phase-angle coverage against real SPICE', () => {
  let spice: HeritageSpice;
  let t0: number;
  let gap: EtInterval;
  const SPACECRAFT = '-999';

  beforeAll(async () => {
    const writer = await createSpiceBindings();
    writer.furnsh('naif0012.tls', new Uint8Array(fixture('naif0012.tls')));
    t0 = writer.str2et('2020-01-01T00:00:00');
    const end = t0 + 40 * DAY;
    gap = { start: t0 + 15 * DAY, end: t0 + 20 * DAY };
    const kernels: Record<string, ArrayBuffer> = {
      // The Sun, with a five-day hole in its ephemeris.
      'sun-a.bsp': line(writer, 'sun-a.bsp', 10, 0, t0, gap.start, [0, 0, 0], [0, 0, 0.001]),
      'sun-b.bsp': line(writer, 'sun-b.bsp', 10, 0, gap.end, end, [0, 0, 0.001 * (gap.end - t0)], [0, 0, 0.001]),
      'earth-bary.bsp': line(writer, 'earth-bary.bsp', 3, 0, t0, end, [1.5e8, 0, 0], [0, 30, 0]),
      'earth.bsp': line(writer, 'earth.bsp', 399, 3, t0, end, [4000, 0, 0], [0, 0.01, 0]),
      'mars-bary.bsp': line(writer, 'mars-bary.bsp', 4, 0, t0, end, [0, 3.0e8, 0], [-24, 0, 0]),
      'mars.bsp': line(writer, 'mars.bsp', 499, 4, t0, end, [1, 0, 0], [0, 0, 0]),
      'sc.bsp': line(writer, 'sc.bsp', -999, 499, t0, end, [5000, 0, 0], [0, 1, 0]),
    };
    spice = await createHeritageSpice();
    await spice.furnish({ type: 'buffer', data: fixture('naif0012.tls'), filename: 'naif0012.tls' });
    await spice.furnish({ type: 'buffer', data: fixture('pck00011.tpc'), filename: 'pck00011.tpc' });
    for (const [filename, data] of Object.entries(kernels)) await spice.furnish({ type: 'buffer', data, filename });
  }, 120_000);

  const cases = [
    { name: 'a planet seen from Earth', observer: 'EARTH', target: 'MARS' },
    { name: 'a spacecraft as the target', observer: 'EARTH', target: SPACECRAFT },
    { name: 'a spacecraft as the observer', observer: SPACECRAFT, target: 'EARTH' },
  ];

  for (const c of cases) {
    it(`never offers an epoch phaseq cannot evaluate, around an illuminator gap, for ${c.name}`, async () => {
      const window = { start: t0 + DAY, end: t0 + 39 * DAY };
      const query: EventQuery = {
        id: 'q', kind: 'phase-angle', bodies: { observer: c.observer, target: c.target, illuminator: 'SUN' },
        window, step: 3600, abcorr: 'LT+S', params: { relation: '<', angleDeg: 179 },
      };
      const assessment = assessEventCoverage(eventGeometry(query, registry.get('phase-angle')!)!, spiceCoverageSource(spice));
      expect(assessment.status).toBe('available');
      expect(assessment.windows.length).toBe(2);
      const evaluable = (et: number) => {
        try { spice.phaseq(et, c.target, 'SUN', c.observer, 'LT+S'); return true; } catch { return false; }
      };

      // Every offered epoch evaluates, edges included and densely sampled
      // across the gap's neighbourhood.
      for (const w of assessment.windows) {
        for (let k = 0; k <= 400; k++) {
          const et = w.start + ((w.end - w.start) * k) / 400;
          expect(evaluable(et), `${c.name} at ${et - t0}`).toBe(true);
        }
        for (let et = Math.max(w.start, gap.start - 2 * 3600); et <= Math.min(w.end, gap.end + 2 * 3600); et += 10) {
          expect(evaluable(et), `${c.name} at ${et - t0}`).toBe(true);
        }
      }
      // And the windows reach the real edges of what evaluates, not a margin
      // short: just past each inner edge, phaseq fails.
      const [before, after] = assessment.windows;
      expect(evaluable(before.end + 60)).toBe(false);
      expect(evaluable(after.start - 60)).toBe(false);

      // Each offered window searches with GFPA; the window across the gap does
      // not claim a result over it.
      const search = new EventSearch({ registry, provider: spiceGeometryFinder(spice) });
      for (const w of assessment.windows) {
        const r = await search.run({ ...query, window: w });
        expect(r.ok, r.ok ? '' : r.fault.message).toBe(true);
      }
      const whole = await search.run(query);
      expect(whole.ok).toBe(false);

    });
  }
});
