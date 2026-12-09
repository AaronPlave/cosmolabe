import { describe, it, expect } from 'vitest';
import { createImageProjection, lookAtCameraToTarget, type ImageProjection } from '@cosmolabe/core';
import { ProjectionResidency, projectionImageBytes, type ProjectionImage } from '../surface/ProjectionResidency.js';

const W = 64, H = 32;
const BYTES = projectionImageBytes(W, H);

function projection(id: string, width = W, height = H): ImageProjection {
  return createImageProjection({
    id, provenance: 'simulated',
    camera: { kind: 'pinhole', widthPx: width, heightPx: height, focalLengthPx: [100, 100], principalPointPx: [width / 2, height / 2] },
    pose: { target: 'MOON', frame: 'IAU_MOON', acquisitionEt: 0, targetEpochEt: 0, positionKm: [3000, 0, 0],
      cameraToTarget: lookAtCameraToTarget([3000, 0, 0], [0, 0, 0], [0, 0, 1]), correction: 'NONE', source: 'explicit' },
  });
}

function image(width = W, height = H): ProjectionImage & { closed: boolean } {
  const img = { width, height, source: new Uint8Array(width * height * 4), closed: false, close() { img.closed = true; } };
  return img;
}

/** A loader the test resolves by hand, recording abort signals. */
function deferredLoader() {
  const calls: { signal: AbortSignal; resolve: (i: ProjectionImage) => void; reject: (e: unknown) => void }[] = [];
  return {
    calls,
    source: { kind: 'loader' as const, load: (signal: AbortSignal) => new Promise<ProjectionImage>((resolve, reject) => calls.push({ signal, resolve, reject })) },
  };
}

const flush = () => new Promise(r => setTimeout(r, 0));

describe('ProjectionResidency', () => {
  it('loads only when visible, and reports ready with its texture bytes', async () => {
    const r = new ProjectionResidency();
    const loader = deferredLoader();
    const e = r.add(projection('a'), loader.source, { visible: false });
    expect(e.state).toBe('idle');
    expect(loader.calls).toHaveLength(0);
    r.setVisible('a', true);
    expect(e.state).toBe('loading');
    loader.calls[0]!.resolve(image());
    await flush();
    expect(e.state).toBe('ready');
    expect(r.residentBytes).toBe(BYTES);
  });

  it('removing a projection mid-load aborts it and discards the late image', async () => {
    const r = new ProjectionResidency();
    const loader = deferredLoader();
    r.add(projection('a'), loader.source);
    r.remove('a');
    expect(loader.calls[0]!.signal.aborted).toBe(true);
    const late = image();
    loader.calls[0]!.resolve(late);
    await flush();
    expect(late.closed).toBe(true);
    expect(r.residentBytes).toBe(0);
    expect(r.size).toBe(0);
  });

  it('refuses an image whose size is not the calibrated detector', async () => {
    const r = new ProjectionResidency();
    const e = r.add(projection('a'), { kind: 'image', image: image(W * 2, H) });
    await flush();
    expect(e).toMatchObject({ state: 'unavailable', reason: 'calibration-mismatch' });
    expect(r.residentBytes).toBe(0);
  });

  it('reports a failed load without retrying in a loop', async () => {
    const r = new ProjectionResidency();
    const loader = deferredLoader();
    const e = r.add(projection('a'), loader.source);
    loader.calls[0]!.reject(new Error('HTTP 404'));
    await flush();
    expect(e).toMatchObject({ state: 'unavailable', reason: 'image-failed', message: 'HTTP 404' });
    r.setVisible('a', false); r.setVisible('a', true);
    expect(loader.calls).toHaveLength(1);
  });

  it('evicts hidden, unpinned images least-recently-shown first, never a visible one', async () => {
    const ids = ['a', 'b', 'c'];
    const r2 = new ProjectionResidency({ maxResidentBytes: 3 * BYTES, fetchImage: async () => image() });
    for (const id of ids) r2.add(projection(id), { kind: 'url', url: id });
    await flush();
    expect(r2.residentBytes).toBe(3 * BYTES);
    r2.setPinned('a', true);
    r2.setVisible('a', false);
    r2.setVisible('b', false);
    r2.touch('c');
    // d needs room: a is pinned and c visible, so b goes.
    r2.add(projection('d'), { kind: 'url', url: 'd' });
    await flush();
    expect(r2.get('b')!.state).toBe('evicted');
    expect(r2.get('a')!.state).toBe('ready');
    expect(r2.get('c')!.state).toBe('ready');
    expect(r2.get('d')!.state).toBe('ready');
    // e cannot fit: only visible or pinned images remain. Explicit budget status, nothing evicted.
    r2.add(projection('e'), { kind: 'url', url: 'e' });
    await flush();
    expect(r2.get('e')).toMatchObject({ state: 'unavailable', reason: 'budget' });
    expect(r2.residentBytes).toBe(3 * BYTES);
    // Removing a resident projection lets the waiting one in.
    r2.remove('d');
    await flush();
    expect(r2.get('e')!.state).toBe('ready');
    // The evicted one reloads when shown again (and, with no room, says why).
    r2.setVisible('b', true);
    await flush();
    expect(r2.get('b')).toMatchObject({ state: 'unavailable', reason: 'budget' });
    r2.setPinned('a', false);
    r2.setVisible('c', false);
    r2.remove('e');
    await flush();
    expect(r2.get('b')!.state).toBe('ready');
  });

  it('bounds the number of projections held', () => {
    const r = new ProjectionResidency({ maxProjections: 2 });
    r.add(projection('a'), { kind: 'image', image: image() }, { visible: false });
    r.add(projection('b'), { kind: 'image', image: image() }, { visible: false });
    expect(() => r.add(projection('c'), { kind: 'image', image: image() })).toThrow(/At most 2/);
    expect(() => r.add(projection('a'), { kind: 'image', image: image() })).toThrow(/already exists/);
  });

  it('closes owned host images on removal and leaves borrowed ones alone', async () => {
    const r = new ProjectionResidency();
    const owned = image(), borrowed = image();
    r.add(projection('a'), { kind: 'image', image: owned, owned: true });
    r.add(projection('b'), { kind: 'image', image: borrowed });
    await flush();
    r.dispose();
    expect(owned.closed).toBe(true);
    expect(borrowed.closed).toBe(false);
  });
});
