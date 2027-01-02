import { describe, expect, it, vi } from 'vitest';
import type { BodyMesh } from '@cosmolabe/three';
import { ShapeClearance, clearanceSurface, clearanceWithoutPosition } from './surface-clearance';

const metadata = { bodyId: 'Bennu', frame: 'IAU_BENNU', source: { id: 'bennu_v20.bds', version: 'v20', kind: 'triangle-mesh' as const }, shape: { kind: 'mesh' as const }, coverage: 'complete-product' as const };
/** A spherical "shape" of radius R: the outermost plate along any direction is at R. */
function bennu(opts: { resident: boolean; R?: number; streamed?: boolean; answer?: 'hit' | 'miss' | 'error'; revision?: number }) {
  const R = opts.R ?? 0.25;
  const unit = (d: readonly number[]) => { const l = Math.hypot(d[0], d[1], d[2]); return [d[0] / l, d[1] / l, d[2] / l]; };
  const revision = { value: opts.revision ?? 1 };
  const requests: { direction: readonly number[]; settle: () => void }[] = [];
  const mesh = {
    body: { name: 'Bennu', geometryType: 'Dsk' },
    dskRadialRay: (d: readonly number[]) => ({ origin: { xKm: 0, yKm: 0, zKm: 0 }, direction: d.map(v => -v), nearKm: 0, farKm: 10, _d: d }),
    intersectDskRay: (ray: { _d: readonly number[] }) => {
      if (!opts.resident) return { kind: 'unavailable', reason: 'not-resident', metadata };
      const u = unit(ray._d);
      return { kind: 'hit', position: { xKm: u[0] * R, yKm: u[1] * R, zKm: u[2] * R }, normal: u, distanceKm: 0, triangleIndex: 1, metadata,
        accuracy: { meshDeviationBoundKm: 0.0016 }, detail: 'sufficient' };
    },
    hasCanonicalDskQuery: opts.streamed ?? true,
    get dskCanonicalSource() { return (opts.streamed ?? true) ? { id: 'canonical-bennu', version: 'v20', revision: revision.value, deviationKm: 0.008 } : null; },
    requestDskRadialSurface: (d: readonly number[]) => new Promise((done, fail) => {
      const u = unit(d);
      requests.push({ direction: d, settle: () => opts.answer === 'error' ? fail(new Error('fetch failed'))
        : done(opts.answer === 'miss' ? { kind: 'miss', metadata }
          : { kind: 'hits', hits: [{ kind: 'hit', position: { xKm: u[0] * R, yKm: u[1] * R, zKm: u[2] * R } }], metadata, meshDeviationBoundKm: 0.008 }) });
    }),
  } as unknown as BodyMesh;
  return { mesh, requests, revision };
}

describe('ShapeClearance', () => {
  it('answers from resident source plates only when the shape has no canonical product', () => {
    const { mesh } = bennu({ resident: true, streamed: false });
    expect(new ShapeClearance(() => {}).read(mesh, [0.26, 0, 0], 'OSIRIS-REx')).toMatchObject({
      surface: 'shape', status: 'current', uncertaintyKm: 0.0016, sourceId: 'bennu_v20.bds', convention: 'radial' });
    expect(new ShapeClearance(() => {}).read(mesh, [0.26, 0, 0], 'OSIRIS-REx').valueKm).toBeCloseTo(0.01, 9);
  });

  it('measures the canonical product whatever is resident, so the camera cannot change the source', async () => {
    // Resident plates (a close camera) and none (a far one) give the same, canonical, answer.
    for (const resident of [true, false]) {
      const { mesh, requests } = bennu({ resident });
      const onSettle = vi.fn();
      const shape = new ShapeClearance(onSettle);
      expect(shape.read(mesh, [0.3, 0, 0], 'OSIRIS-REx', 0)).toMatchObject({ status: 'pending', valueKm: null });
      requests[0].settle();
      await vi.waitFor(() => expect(onSettle).toHaveBeenCalled());
      expect(shape.read(mesh, [0.3, 0, 0], 'OSIRIS-REx', 10)).toMatchObject({ status: 'current', uncertaintyKm: 0.008, sourceId: 'canonical-bennu', sourceVersion: 'v20' });
    }
  });

  it('holds a nearby reading during small moves, and asks again after a jump', async () => {
    const { mesh, requests } = bennu({ resident: false });
    const onSettle = vi.fn();
    const shape = new ShapeClearance(onSettle);
    shape.read(mesh, [0.3, 0, 0], 'OSIRIS-REx', 0);
    requests[0].settle();
    await vi.waitFor(() => expect(onSettle).toHaveBeenCalled());
    const now = shape.read(mesh, [0.3, 0, 0], 'OSIRIS-REx', 10);
    expect(now.valueKm).toBeCloseTo(0.05, 9);
    expect(shape.read(mesh, [0.3, 0.0001, 0], 'OSIRIS-REx', 20).status).toBe('held');
    // A large jump (a seek) is pending again, never a stale value.
    expect(shape.read(mesh, [0, 0.3, 0], 'OSIRIS-REx', 30)).toMatchObject({ status: 'pending', valueKm: null });
    expect(requests).toHaveLength(2);
  });

  it('follows a continuously moving camera without dropping out, never mixing radius and direction, and settles when it stops', async () => {
    const { mesh, requests } = bennu({ resident: false });
    const onSettle = vi.fn();
    const shape = new ShapeClearance(onSettle);
    // A camera 20 m above the 250 m sphere, orbiting 0.1° (about 0.5 m) a frame:
    // five times the old angular limit per second, and each answer lands after the camera has moved on.
    const at = (i: number, up = 0.02): [number, number, number] => {
      const a = i * 0.1 * Math.PI / 180, r = 0.25 + up;
      return [r * Math.cos(a), r * Math.sin(a), 0];
    };
    shape.read(mesh, at(0), 'camera', 0);
    requests[0].settle();
    await vi.waitFor(() => expect(onSettle).toHaveBeenCalledTimes(1));
    let settled = 1;
    for (let i = 1; i <= 120; i++) {
      // Climb as it orbits, so a new radius against an old direction would show.
      const r = shape.read(mesh, at(i, 0.02 + i * 0.0001), 'camera', i * 16);
      expect(r.valueKm).not.toBeNull();
      // The value is a reading taken somewhere on the path: radius and surface together.
      const heights = Array.from({ length: i + 1 }, (_, k) => 0.02 + k * 0.0001);
      expect(heights.some(h => Math.abs(h - r.valueKm!) < 1e-9)).toBe(true);
      // Answer every third frame: a query takes about 50 ms.
      if (i % 3 === 0 && requests.length > settled) { requests[requests.length - 1].settle(); settled++; await vi.waitFor(() => expect(onSettle).toHaveBeenCalledTimes(settled)); }
    }
    // The camera stops: the next answer is for where it is, and the reading is current there.
    const rest = at(120, 0.032);
    let final = shape.read(mesh, rest, 'camera', 2000);
    for (let t = 2100; final.status !== 'current' && t < 3000; t += 100) {
      if (requests.length > settled) { requests[requests.length - 1].settle(); settled++; await vi.waitFor(() => expect(onSettle).toHaveBeenCalledTimes(settled)); }
      final = shape.read(mesh, rest, 'camera', t);
    }
    expect(final.status).toBe('current');
    expect(final.valueKm).toBeCloseTo(0.032, 9);
  });

  it('sends a second query when the camera leaves the first one\'s reach, and no more than two', async () => {
    const { mesh, requests } = bennu({ resident: false });
    const onSettle = vi.fn();
    const shape = new ShapeClearance(onSettle);
    shape.read(mesh, [0.35, 0, 0], 'camera', 0);
    requests[0].settle();
    await vi.waitFor(() => expect(onSettle).toHaveBeenCalledTimes(1));
    // 100 m up: a 25 m reach. A small move waits on its one query.
    shape.read(mesh, [0.35, 0.01, 0], 'camera', 100);
    shape.read(mesh, [0.35, 0.012, 0], 'camera', 200);
    expect(requests).toHaveLength(2);
    // Beyond the reach of that query's position: a second goes out at once.
    shape.read(mesh, [0.35, 0.05, 0], 'camera', 300);
    expect(requests).toHaveLength(3);
    // Two in flight is the limit, however far the camera goes.
    shape.read(mesh, [0.35, 0.1, 0], 'camera', 400);
    expect(requests).toHaveLength(3);
  });

  it('keeps a delayed reading delayed while answers keep arriving late, and clears it once one is taken in place', async () => {
    const { mesh, requests } = bennu({ resident: false });
    const onSettle = vi.fn();
    const shape = new ShapeClearance(onSettle);
    shape.read(mesh, [0.35, 0, 0], 'camera', 0);
    requests[0].settle();
    await vi.waitFor(() => expect(onSettle).toHaveBeenCalledTimes(1));
    // The camera moves; the next answer is 1.6 s coming: delayed.
    expect(shape.read(mesh, [0.35, 0.005, 0], 'camera', 1600)).toMatchObject({ status: 'held', delayed: true });
    requests[1].settle();
    await vi.waitFor(() => expect(onSettle).toHaveBeenCalledTimes(2));
    // It lands 1.2 s later, already 1.2 s old: still delayed, not flipping back.
    expect(shape.read(mesh, [0.35, 0.008, 0], 'camera', 2800)).toMatchObject({ status: 'held', delayed: true });
    // The camera stops where the last answer was asked: current, and no longer delayed.
    expect(shape.read(mesh, [0.35, 0.005, 0], 'camera', 2900)).toMatchObject({ status: 'current', delayed: false });
  });

  it('holds a reading only within a reach proportional to its clearance', async () => {
    const { mesh, requests } = bennu({ resident: false });
    const onSettle = vi.fn();
    const shape = new ShapeClearance(onSettle);
    // 30 km above the sphere: a 5 km drift keeps the reading, a 20 km one does not.
    shape.read(mesh, [30.25, 0, 0], 'camera', 0);
    requests[0].settle();
    await vi.waitFor(() => expect(onSettle).toHaveBeenCalled());
    expect(shape.read(mesh, [30.25, 5, 0], 'camera', 10)).toMatchObject({ status: 'held' });
    expect(shape.read(mesh, [30.25, 5, 0], 'camera', 10).valueKm).toBeCloseTo(30, 9);
    expect(shape.read(mesh, [30.25, 20, 0], 'camera', 20)).toMatchObject({ status: 'pending', valueKm: null });
  });

  it('asks once at a paused epoch, and keeps a miss as uncovered without asking again', async () => {
    const { mesh, requests } = bennu({ resident: false, answer: 'miss' });
    const onSettle = vi.fn();
    const shape = new ShapeClearance(onSettle);
    shape.read(mesh, [0.3, 0, 0], 'OSIRIS-REx', 0);
    requests[0].settle();
    await vi.waitFor(() => expect(onSettle).toHaveBeenCalled());
    for (let t = 10; t < 60_000; t += 16) expect(shape.read(mesh, [0.3, 0, 0], 'OSIRIS-REx', t).status).toBe('uncovered');
    expect(requests).toHaveLength(1);
  });

  it('asks once at a paused, non-axis-aligned position, for a hit and for a miss', async () => {
    // acos(dot/(|a||b|)) of this vector with itself is about 1e-6°, not 0.
    const p = [0.35, 0.15, 0.01] as const;
    for (const answer of ['hit', 'miss'] as const) {
      const { mesh, requests } = bennu({ resident: false, answer });
      const shape = new ShapeClearance(() => {});
      for (let t = 0; t <= 2000; t += 250) {
        const r = shape.read(mesh, p, 'OSIRIS-REx', t);
        if (t > 0) expect(r.status, `${answer} at ${t} ms`).toBe(answer === 'hit' ? 'current' : 'uncovered');
        requests.at(-1)?.settle();
        await Promise.resolve(); await Promise.resolve();
      }
      expect(requests, answer).toHaveLength(1);
    }
  });

  it('still refreshes a subject that is really moving', async () => {
    const { mesh, requests } = bennu({ resident: false });
    const shape = new ShapeClearance(() => {});
    for (let i = 0; i <= 8; i++) {
      // About 0.01° per step: inside the hold angle, so held, and refreshed every 200 ms.
      const a = i * 1.7e-4;
      shape.read(mesh, [0.3 * Math.cos(a), 0.3 * Math.sin(a), 0.02], 'OSIRIS-REx', i * 250);
      requests.at(-1)?.settle();
      await Promise.resolve(); await Promise.resolve();
    }
    expect(requests.length).toBeGreaterThan(5);
  });

  it('retries a failing query a bounded number of times, then stays unavailable with its reason', async () => {
    const { mesh, requests } = bennu({ resident: false, answer: 'error' });
    const shape = new ShapeClearance(() => {});
    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      for (let i = 0; i < 40; i++) {
        shape.read(mesh, [0.3, 0, 0], 'OSIRIS-REx');
        requests.at(-1)?.settle();
        await Promise.resolve(); await Promise.resolve();
        vi.advanceTimersByTime(10_000);
      }
    } finally { vi.useRealTimers(); }
    expect(requests).toHaveLength(3);
    expect(shape.read(mesh, [0.3, 0, 0], 'OSIRIS-REx')).toMatchObject({ status: 'unavailable', valueKm: null, reason: 'Shape model query failed' });
  });

  it('starts afresh for another product revision or mesh, and never reuses their answers', async () => {
    const first = bennu({ resident: false });
    const onSettle = vi.fn();
    const shape = new ShapeClearance(onSettle);
    shape.read(first.mesh, [0.3, 0, 0], 'OSIRIS-REx', 0);
    first.requests[0].settle();
    await vi.waitFor(() => expect(onSettle).toHaveBeenCalled());
    expect(shape.read(first.mesh, [0.3, 0, 0], 'OSIRIS-REx', 10).status).toBe('current');
    // Same body name, same subject, a different mesh with another product: no reuse.
    const second = bennu({ resident: false, R: 0.2, revision: 2 });
    expect(shape.read(second.mesh, [0.3, 0, 0], 'OSIRIS-REx', 20)).toMatchObject({ status: 'pending', valueKm: null });
    // The same mesh with its product replaced: no reuse either.
    first.revision.value = 7;
    expect(shape.read(first.mesh, [0.3, 0, 0], 'OSIRIS-REx', 30)).toMatchObject({ status: 'pending', valueKm: null });
  });

  it('keeps the surface kind and product while the position is missing, and reuses its answer on recovery', async () => {
    const { mesh, requests } = bennu({ resident: false });
    expect(clearanceSurface(mesh)).toBe('shape');
    expect(clearanceSurface(undefined)).toBe('none');
    expect(clearanceWithoutPosition(mesh)).toMatchObject({ surface: 'shape', convention: 'radial', status: 'unavailable', valueKm: null,
      reason: 'No position now', sourceId: 'canonical-bennu', sourceVersion: 'v20' });
    const onSettle = vi.fn();
    const shape = new ShapeClearance(onSettle);
    shape.read(mesh, [0.35, 0.15, 0.01], 'OSIRIS-REx', 0);
    requests[0].settle();
    await vi.waitFor(() => expect(onSettle).toHaveBeenCalled());
    // A gap (no read), then the same position again: the held answer, no new query.
    expect(shape.read(mesh, [0.35, 0.15, 0.01], 'OSIRIS-REx', 5000).status).toBe('current');
    expect(requests).toHaveLength(1);
  });

  it('is unavailable without any physical query, never a mean-radius stand-in', () => {
    const { mesh } = bennu({ resident: false, streamed: false });
    expect(new ShapeClearance(() => {}).read(mesh, [0.3, 0, 0], 'OSIRIS-REx')).toMatchObject({ status: 'unavailable', valueKm: null, reason: 'Shape model not loaded' });
  });
});
