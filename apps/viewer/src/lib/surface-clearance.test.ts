import { describe, expect, it, vi } from 'vitest';
import type { BodyMesh } from '@cosmolabe/three';
import { ShapeClearance } from './surface-clearance';

const metadata = { bodyId: 'Bennu', frame: 'IAU_BENNU', source: { id: 'bennu_v20.bds', version: 'v20', kind: 'triangle-mesh' as const }, shape: { kind: 'mesh' as const }, coverage: 'complete-product' as const };
/** A spherical "shape" of radius R: the outermost plate along any direction is at R. */
function bennu(opts: { resident: boolean; R?: number; streamed?: boolean }) {
  const R = opts.R ?? 0.25;
  const unit = (d: readonly number[]) => { const l = Math.hypot(d[0], d[1], d[2]); return [d[0] / l, d[1] / l, d[2] / l]; };
  let resolve!: () => void;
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
    requestDskRadialSurface: (d: readonly number[]) => new Promise((done) => {
      const u = unit(d);
      requests.push({ direction: d, settle: () => done({ kind: 'hits', hits: [{ kind: 'hit', position: { xKm: u[0] * R, yKm: u[1] * R, zKm: u[2] * R } }], metadata, meshDeviationBoundKm: 0.008 }) });
      resolve = () => requests.at(-1)!.settle();
    }),
  } as unknown as BodyMesh;
  return { mesh, requests, settle: () => resolve() };
}

describe('ShapeClearance', () => {
  it('answers from resident source plates synchronously, along the radial line', () => {
    const { mesh } = bennu({ resident: true });
    expect(new ShapeClearance(() => {}).read(mesh, [0.26, 0, 0], 'OSIRIS-REx')).toMatchObject({
      surface: 'shape', status: 'current', uncertaintyKm: 0.0016, sourceId: 'bennu_v20.bds' });
    expect(new ShapeClearance(() => {}).read(mesh, [0.26, 0, 0], 'OSIRIS-REx').valueKm).toBeCloseTo(0.01, 9);
  });

  it('queries the streamed canonical product when the shape is not resident, then holds it during small moves', async () => {
    const { mesh, requests, settle } = bennu({ resident: false });
    const onSettle = vi.fn();
    const shape = new ShapeClearance(onSettle);
    expect(shape.read(mesh, [0.3, 0, 0], 'OSIRIS-REx', 0)).toMatchObject({ status: 'pending', valueKm: null });
    expect(requests).toHaveLength(1);
    settle();
    await vi.waitFor(() => expect(onSettle).toHaveBeenCalled());
    const now = shape.read(mesh, [0.3, 0, 0], 'OSIRIS-REx', 10);
    expect(now).toMatchObject({ status: 'current', uncertaintyKm: 0.008 });
    expect(now.valueKm).toBeCloseTo(0.05, 9);
    // A small move before a refresh: the nearby reading is held, flagged as such.
    expect(shape.read(mesh, [0.3, 0.0001, 0], 'OSIRIS-REx', 20).status).toBe('held');
    // A large jump (a seek) is pending again, never a stale value.
    expect(shape.read(mesh, [0, 0.3, 0], 'OSIRIS-REx', 30)).toMatchObject({ status: 'pending', valueKm: null });
    expect(requests).toHaveLength(2);
  });

  it('is unavailable without any physical query, never a mean-radius stand-in', () => {
    const { mesh } = bennu({ resident: false, streamed: false });
    expect(new ShapeClearance(() => {}).read(mesh, [0.3, 0, 0], 'OSIRIS-REx')).toMatchObject({ status: 'unavailable', valueKm: null });
  });
});
