import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { Body, FixedPointTrajectory, Universe } from '@cosmolabe/core';
import { ObservationsVisualizer } from '../plugins/ObservationsVisualizer.js';
import type { RendererContext } from '../plugins/RendererContext.js';

describe('a record shown on the host’s initiative', () => {
  const universe = new Universe();
  universe.addBody(new Body({ name: 'Moon', radii: [1737, 1737, 1737], trajectory: new FixedPointTrajectory([0, 0, 0]),
    rotation: { sourceFrame: 'ECLIPJ2000', rotationAt: () => [1, 0, 0, 0] } }));
  const ctx = { universe, scaleFactor: 1e-6, getBodyMesh: () => ({ position: new THREE.Vector3() }) } as unknown as RendererContext;

  it('shows its coverage in its window alone, in every display mode, unless it is pinned or selected', () => {
    const vis = new ObservationsVisualizer();
    const object = vis.createVisualForObservation({ name: 'shot', target: 'Moon', groups: [{ startEt: 100, endEt: 101, obsRate: 0, recordId: 'shot' }],
      coverage: { kind: 'footprint', polygonLonLat: [[[0, 0], [4, 0], [4, 4], [0, 0]]] } }, ctx);
    const shown = (et: number) => { vis.updateObservation(object, et, ctx); return object.visible; };
    const times = [99, 100.5, 130, 161, 5000];
    expect(times.map(shown)).toEqual([false, true, false, false, false]);
    vis.setTransientWindow('shot', { startEt: 100, endEt: 160 });
    expect(times.map(shown)).toEqual([false, true, true, false, false]);
    vis.setShowAll(true);
    vis.setShowAllTimes(true);
    expect(times.map(shown)).toEqual([false, true, true, false, false]);
    vis.setPinned('shot', 0, true);
    expect(times.map(shown)).toEqual([true, true, true, true, true]);
    vis.setPinned('shot', 0, false);
    vis.setShowAllTimes(false);
    vis.setTransientWindow('shot', null);
    expect(times.map(shown)).toEqual([false, true, true, true, true]);
  });
});
