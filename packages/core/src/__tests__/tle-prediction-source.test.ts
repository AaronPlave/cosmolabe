// A TLE prediction as a mission-state source: J2000 states inside its validity,
// classified planned, and nothing outside it.
import { describe, expect, it } from 'vitest';
import { HostDataAdapter, MissionStateManager, TLETrajectory, Universe, etFromCalendarString, tlePredictionSource, type CatalogJson } from '../index.js';

// ISS, CelesTrak, epoch 2026-11-05.
const L1 = '1 25544U 98067A   26309.85296296  .00010000  00000-0  18000-3 0  9990';
const L2 = '2 25544  51.6300 120.0000 0005000  90.0000 270.0000 15.50000000 10000';
const adapter = new HostDataAdapter('test');

describe('tlePredictionSource', () => {
  const source = tlePredictionSource({ id: 'iss-predicted', line1: L1, line2: L2, validFrom: '2026-11-05T00:00:00Z', validTo: '2026-11-07T00:00:00Z', adapter });
  const t0 = etFromCalendarString('2026-11-06T00:00:00Z');

  it('serves planned J2000 states inside its validity, one TEME rotation from SGP4', async () => {
    const batch = await source.request!('position', { start: t0, end: t0 + 120 }, new AbortController().signal);
    expect(batch.provenance.classification).toBe('planned');
    const samples = (batch.value as unknown as { samples: { t: number; position: number[] }[] }).samples;
    // The request's own ends, and the 30 s grid between them.
    expect(samples[0].t).toBe(t0);
    expect(samples[samples.length - 1].t).toBe(t0 + 120);
    const inner = samples.slice(1, -1);
    expect(inner.length).toBe(4);
    expect(inner.every((s) => s.t % 30 === 0)).toBe(true);
    expect(inner[1].t - inner[0].t).toBe(30);
    const teme = new TLETrajectory({ line1: L1, line2: L2 }).stateAt(samples[0].t).position;
    const j2000 = samples[0].position;
    // A rotation (same length), and not the identity: ~26 years of precession since J2000.
    expect(Math.hypot(...j2000)).toBeCloseTo(Math.hypot(...teme), 6);
    expect(Math.hypot(j2000[0] - teme[0], j2000[1] - teme[1], j2000[2] - teme[2])).toBeGreaterThan(10);
  });

  it('serves nothing outside its validity', async () => {
    const after = etFromCalendarString('2026-11-08T00:00:00Z');
    const batch = await source.request!('position', { start: after, end: after + 600 }, new AbortController().signal);
    expect((batch.value as unknown as { samples: unknown[] }).samples).toEqual([]);
    expect(source.coverage!.position!.end).toBe(etFromCalendarString('2026-11-07T00:00:00Z'));
  });

  it('refuses an empty validity', () => {
    expect(() => tlePredictionSource({ id: 'x', line1: L1, line2: L2, validFrom: '2026-11-07T00:00:00Z', validTo: '2026-11-05T00:00:00Z', adapter })).toThrow(/validTo/);
  });
});

describe('tlePredictionSource.stateAt', () => {
  it('evaluates inside the validity and nowhere else', () => {
    const s = tlePredictionSource({ id: 'p', line1: L1, line2: L2, validFrom: '2026-11-05T00:00:00Z', validTo: '2026-11-07T00:00:00Z', adapter });
    expect(Math.hypot(...s.stateAt(etFromCalendarString('2026-11-06T00:00:00Z'))!.position)).toBeGreaterThan(6600);
    expect(s.stateAt(etFromCalendarString('2026-11-08T00:00:00Z'))).toBeNull();
  });
});

describe('tlePredictionSource through a MissionStateManager', () => {
  // A validity that starts and ends off the 30 s grid.
  const validFrom = '2026-11-06T00:00:07.25Z', validTo = '2026-11-06T01:00:13.5Z';
  const from = etFromCalendarString(validFrom), to = etFromCalendarString(validTo);
  const flush = () => new Promise((r) => setTimeout(r, 0));

  function iss(source = tlePredictionSource({ id: 'iss-predicted', line1: L1, line2: L2, validFrom, validTo, adapter })) {
    const m = new MissionStateManager();
    const u = new Universe(undefined, { trajectoryFactories: m.trajectoryFactories });
    u.loadCatalog({
      name: 'tle-prediction',
      items: [
        { name: 'Earth', trajectory: { type: 'FixedPoint', position: [0, 0, 0] } },
        { name: 'ISS', center: 'Earth', class: 'spacecraft', trajectory: { type: 'MissionState', source: 'iss-predicted' } },
      ],
    } as unknown as CatalogJson);
    m.bind(u);
    m.addSource(source);
    return { m, u, source };
  }

  it('is available at and inside off-grid validity ends, and not just outside them', async () => {
    const { m, u, source } = iss();
    expect(from % 30).not.toBe(0);
    expect(to % 30).not.toBe(0);
    for (const [et, available] of [[from, true], [from + 0.5, true], [to - 0.5, true], [to, true], [from - 0.5, false], [to + 0.5, false]] as const) {
      m.focus(et);
      await flush();
      const a = u.stateAvailability('ISS', et).position;
      expect(a.available, `available at ${et - from} s from validFrom`).toBe(available);
      if (available) {
        expect(a.classification).toBe('planned');
        // The interpolated state matches SGP4 at the boundary itself.
        const p = u.getBody('ISS')!.stateAt(et).position, direct = source.stateAt(et)!.position;
        expect(Math.hypot(p[0] - direct[0], p[1] - direct[1], p[2] - direct[2])).toBeLessThan(0.01);
      }
    }
  });

  it('has state across a validity shorter than one step', async () => {
    const short = tlePredictionSource({ id: 'iss-predicted', line1: L1, line2: L2, validFrom: '2026-11-06T00:00:01Z', validTo: '2026-11-06T00:00:11Z', adapter });
    const { m, u } = iss(short);
    const a = etFromCalendarString('2026-11-06T00:00:01Z'), b = etFromCalendarString('2026-11-06T00:00:11Z');
    m.focus(a + 5);
    await flush();
    for (const et of [a, a + 5, b]) expect(u.stateAvailability('ISS', et).position.available).toBe(true);
    expect(u.stateAvailability('ISS', b + 1).position.available).toBe(false);
  });

  it('joins adjacent requests on a shared, off-grid sample', async () => {
    const s = tlePredictionSource({ id: 'p', line1: L1, line2: L2, validFrom, validTo, adapter });
    const mid = from + 1000.5;
    const samples = async (start: number, end: number) =>
      ((await s.request!('position', { start, end }, new AbortController().signal)).value as unknown as { samples: { t: number; position: number[] }[] }).samples;
    const left = await samples(from - 100, mid), right = await samples(mid, to + 100);
    expect(left[0].t).toBe(from);
    expect(left[left.length - 1].t).toBe(mid);
    expect(right[0].t).toBe(mid);
    expect(right[0].position).toEqual(left[left.length - 1].position);
    expect(right[right.length - 1].t).toBe(to);
  });
});
