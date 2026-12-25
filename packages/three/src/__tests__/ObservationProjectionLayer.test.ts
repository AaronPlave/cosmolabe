import { describe, expect, it } from 'vitest';
import { createImageProjection, lookAtCameraToTarget } from '@cosmolabe/core';
import { ObservationProjectionLayer } from '../surface/ObservationProjectionLayer.js';

/** No GPU: what may show at a clock time, and so what is loaded, is decided before anything is drawn. */
const flush = () => new Promise(r => setTimeout(r, 0));
const shot = (id: string, startEt: number, endEt: number, options: { transient?: boolean; hold?: number; load?: () => Promise<never> } = {}) => ({
  projection: createImageProjection({
    id, provenance: 'simulated',
    camera: { kind: 'pinhole', widthPx: 8, heightPx: 8, focalLengthPx: [8, 8], principalPointPx: [4, 4] },
    pose: { target: 'MOON', frame: 'IAU_MOON', acquisitionEt: startEt, targetEpochEt: startEt, positionKm: [3000, 0, 0],
      cameraToTarget: lookAtCameraToTarget([3000, 0, 0], [0, 0, 0], [0, 0, 1]), correction: 'NONE' as const, source: 'explicit' as const },
  }),
  image: { kind: 'loader' as const, load: options.load ?? (async () => ({ width: 8, height: 8, source: new Uint8Array(256) })) },
  display: { startEt, endEt: endEt + (options.hold ?? 0) },
  ...(options.transient === false ? {} : { transient: { startEt, endEt } }),
});
/** Projections the clock and the limits let show now. */
const admitted = (layer: ObservationProjectionLayer) => layer.statuses()
  .filter(s => !['hidden', 'outside-display-window', 'draw-budget'].includes(s.display)).map(s => s.id).sort();

describe('transient projections', () => {
  it('shows at most three at any clock time, however many become active at once', async () => {
    const layer = new ObservationProjectionLayer(1);
    for (let i = 0; i < 6; i++) layer.add(shot(`p${i}`, 100 + i / 10, 110));
    for (let i = 0; i < 6; i++) layer.residency.preload(`p${i}`);
    await flush();
    expect(layer.statuses().every(s => s.state === 'ready')).toBe(true);
    // The clock alone moves, as it does between two host updates.
    for (let et = 95; et <= 115; et += 0.05) {
      layer.setTime(et);
      expect(admitted(layer).length).toBeLessThanOrEqual(3);
      if (et < 100 || et > 110.01) expect(admitted(layer)).toEqual([]);
    }
    layer.setTime(105);
    expect(admitted(layer)).toEqual(['p3', 'p4', 'p5']);
    expect(layer.statuses().filter(s => s.display === 'draw-budget').map(s => s.id)).toEqual(['p0', 'p1', 'p2']);
    // One hidden or failed makes room.
    layer.setVisible('p4', false);
    expect(admitted(layer)).toEqual(['p2', 'p3', 'p5']);
    layer.dispose();
  });

  it('prefers an open shutter to a held image, and the latest of those held', () => {
    const layer = new ObservationProjectionLayer(1, { maxTransientDrawn: 2 });
    for (const [i, start] of [0, 10, 20, 30].entries()) layer.add(shot(`h${i}`, start, start + 1, { hold: 60 }));
    layer.setTime(30.5);
    expect(admitted(layer)).toEqual(['h2', 'h3']);
    layer.setTime(25);
    expect(admitted(layer)).toEqual(['h1', 'h2']);
    layer.dispose();
  });

  it('keeps to its window in every display mode, and leaves the user’s projections alone', () => {
    const layer = new ObservationProjectionLayer(1);
    for (let i = 0; i < 5; i++) layer.add(shot(`auto${i}`, 100 + i * 100, 101 + i * 100));
    for (let i = 0; i < 5; i++) layer.add(shot(`mine${i}`, 100 + i * 100, 101 + i * 100, { transient: false }));
    layer.setTime(100.5);
    expect(admitted(layer)).toEqual(['auto0', 'mine0']);
    layer.setDisplayMode('all');
    expect(admitted(layer)).toEqual(['auto0', 'mine0', 'mine1', 'mine2', 'mine3', 'mine4']);
    layer.setTime(150);
    expect(admitted(layer)).toEqual(['mine0', 'mine1', 'mine2', 'mine3', 'mine4']);
    layer.setDisplayMode('off');
    expect(admitted(layer)).toEqual([]);
    // Handed to the user, it is an ordinary projection.
    layer.setTransient('auto3', null);
    layer.setDisplayMode('all');
    expect(admitted(layer)).toContain('auto3');
    layer.dispose();
  });

  it('gives a failed image’s place to the next', async () => {
    const layer = new ObservationProjectionLayer(1, { maxTransientDrawn: 1 });
    layer.add(shot('good', 0, 10));
    layer.add(shot('bad', 1, 10, { load: () => Promise.reject(new Error('Unreadable')) }));
    layer.setTime(5);
    expect(admitted(layer)).toEqual(['bad']);
    await flush();
    layer.setTime(5);
    expect(layer.status('bad')).toMatchObject({ state: 'unavailable', reason: 'image-failed', transient: true });
    expect(admitted(layer)).toEqual(['good']);
    layer.dispose();
  });
});
