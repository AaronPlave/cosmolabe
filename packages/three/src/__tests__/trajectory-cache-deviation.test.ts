// A chord is accepted by its midpoint deviation as a fraction of its length, so a
// long one can be kilometers off the path. `maxDeviationKm` bounds that distance.
import { describe, expect, it } from 'vitest';
import { TrajectoryCache, type TrajectoryCacheConfig } from '../TrajectoryCache.js';

// A gentle arc like the approach to Clipper's G01: 15 km/s, and about 13 km between
// an 1,800 s chord and the path, which is just under 5e-4 of its length.
const SPEED = 15, RADIUS = 6.9e6;
const path = (t: number): [number, number, number] => [RADIUS * Math.sin(SPEED * t / RADIUS), RADIUS * Math.cos(SPEED * t / RADIUS), 0];
const build = (config: TrajectoryCacheConfig, resolver = path) => TrajectoryCache.build(resolver, 0, 86400, { deviationThreshold: 5e-4, ...config, coverageWindows: [{ start: 0, end: 86400 }] });

function worstChordKm(cache: TrajectoryCache): number {
  let worst = 0;
  for (let i = 1; i < cache.count; i++) {
    const [x, y] = path((cache.times[i - 1] + cache.times[i]) / 2);
    const at = 3 * i, mx = (cache.positions[at - 3] + cache.positions[at]) / 2, my = (cache.positions[at - 2] + cache.positions[at + 1]) / 2;
    worst = Math.max(worst, Math.hypot(x - mx, y - my));
  }
  return worst;
}

describe('TrajectoryCache.maxDeviationKm', () => {
  it('splits a long chord the relative test accepts', () => {
    expect(worstChordKm(build({}))).toBeGreaterThan(10);
    expect(worstChordKm(build({ maxDeviationKm: 5 }))).toBeLessThanOrEqual(5);
  });

  it('samples the same points with the same number of queries when it is not set', () => {
    const count = (config: TrajectoryCacheConfig) => { let calls = 0; const cache = build(config, t => { calls++; return path(t); }); return { calls, times: [...cache.times] }; };
    expect(count({ maxDeviationKm: undefined })).toEqual(count({ maxDeviationKm: 1e9 }));
    expect(count({}).calls).toBeLessThan(count({ maxDeviationKm: 5 }).calls);
  });
});
