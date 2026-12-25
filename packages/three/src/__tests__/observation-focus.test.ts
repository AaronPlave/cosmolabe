import { describe, expect, it, vi } from 'vitest';
import { createImageProjection, lookAtCameraToTarget, pixelRayInTarget } from '@cosmolabe/core';
import type { SpiceInstance, Vec3 } from '@cosmolabe/core';
import { acquisitionFootprint } from '../acquisition-geometry.js';
import { bodyFocusPixels, detectorFocusPixels } from '../observation-focus.js';
import { UniverseRenderer } from '../UniverseRenderer.js';

/** Cassini NAC on Rhea, co-iss-n1467496822: 129 px in radius, 144 px from the detector centre. */
const radiusKm = 763.5;
const rangeKm = 989_051;
const focal = 2002.7 / 0.012;
const camera = { widthPx: 1024, heightPx: 1024, focalLengthPx: [focal, focal] as [number, number],
  principalPointPx: [512, 512] as [number, number], calibrationSource: 'test' };
const center: Vec3 = [16.4 / focal * rangeKm, 143.5 / focal * rangeKm, rangeKm];

function hitSphere(origin: Vec3, ray: Vec3, about: Vec3) {
  const len = Math.hypot(...ray);
  const d = ray.map(v => v / len) as Vec3;
  const to = about.map((v, i) => v - origin[i]!) as Vec3;
  const near = d.reduce((sum, v, i) => sum + v * to[i]!, 0);
  const gap = Math.hypot(...to.map((v, i) => v - near * d[i]!));
  return near > 0 && gap < radiusKm;
}

describe('a whole body between the detector centre and its edges', () => {
  it.each(['ELLIPSOID', 'DSK/UNPRIORITIZED'])('is in view on its %s surface', surfaceMethod => {
    const pool = {
      getfov: () => { throw new Error('the detector supplies the field of view'); },
      spkpos: () => ({ position: center, lightTime: 0 }),
      sincpt: (_m: string, _t: string, _e: number, _f: string, _c: string, _o: string, _d: string, ray: Vec3) => ({
        found: hitSphere([0, 0, 0], ray, center), point: ray.map(v => v * 1000) as Vec3, srfvec: ray, trgepc: 0,
      }),
      ilumin: () => { throw new Error('the boresight misses'); },
    } as unknown as SpiceInstance;
    const footprint = acquisitionFootprint(pool, {
      acquisition: { source: 'spice', observer: 'CASSINI', instrumentFrame: 'CASSINI_ISS_NAC' }, target: 'Rhea', frame: 'IAU_RHEA', et: 0, surfaceMethod,
    }, -82360, [765, 763.1, 762.4], camera);
    expect(footprint.intersects).toBe(true);
  });

  // The same offset, seen from the body.
  const position: Vec3 = [0, 0, -rangeKm];
  const projection = createImageProjection({
    id: 'rhea', provenance: 'observed',
    camera: { kind: 'pinhole', widthPx: 1024, heightPx: 1024, focalLengthPx: [focal, focal], principalPointPx: [512, 512], calibration: { source: 'test' } },
    pose: { target: 'Rhea', frame: 'IAU_RHEA', acquisitionEt: 0, targetEpochEt: 0, positionKm: position, correction: 'NONE', source: 'explicit',
      cameraToTarget: lookAtCameraToTarget(position, [16.4 / focal * rangeKm, 143.5 / focal * rangeKm, 0], [0, 1, 0]) },
  });

  it('can be framed from its registered image', () => {
    const hits = (pixels: [number, number][]) => pixels.filter(([x, y]) => {
      const { originKm, direction } = pixelRayInTarget(projection, x, y);
      return hitSphere(originKm, direction, [0, 0, 0]);
    });
    expect(hits(detectorFocusPixels(projection))).toHaveLength(0);
    const pixels = bodyFocusPixels(projection, radiusKm);
    expect(hits(pixels)).toHaveLength(5);
    expect(Math.hypot(pixels[0]![0] - 512, pixels[0]![1] - 512)).toBeCloseTo(144.4, 0);
  });

  it('is framed on its reference ellipsoid until its shape model loads, then on the model', () => {
    const shape = vi.fn<(ray: unknown) => unknown>(() => ({ kind: 'unavailable', reason: 'not-resident' }));
    const mesh = { bodyFixedFrame: 'IAU_RHEA', body: { radii: [765, 763.1, 762.4], geometryType: 'Dsk' }, dskPhysicalMetadata: {}, intersectDskRay: shape };
    const renderer = {
      bodyMeshes: new Map([['Rhea', mesh]]), observationImageFocus: new WeakMap(),
      observationProjections: { residency: { get: () => ({ projection }) } }, getObservation: () => undefined,
      _customVisuals: new Map(), _standaloneObservations: new Map(),
    };
    const selection = { name: 'rhea', target: 'Rhea', exposure: { recordId: 'co-iss-n1467496822', groupIndex: 0, sampleIndex: 0 } };
    const focus = () => UniverseRenderer.prototype.getObservationSurfaceFocus.call(renderer as never, selection as never);

    const first = focus()!;
    expect(first.source).toBe('ellipsoid');
    // The side the spacecraft saw, and most of the disk.
    expect(first.positionKm[2]).toBeCloseTo(-762.4, 0);
    expect(first.extentKm).toBeGreaterThan(600);

    let n = 0;
    shape.mockImplementation(() => ({ kind: 'hit', position: { xKm: 100 * n++, yKm: 0, zKm: -760 } }));
    expect(focus()).toMatchObject({ source: 'dsk', positionKm: [0, 0, -760] });
    // A miss on a loaded model is a miss.
    shape.mockImplementation(() => ({ kind: 'miss' }));
    renderer.observationImageFocus = new WeakMap();
    expect(focus()).toBeNull();
  });
});
