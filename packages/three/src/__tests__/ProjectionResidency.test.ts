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
  it('loads only when active, and reports ready with its texture bytes', async () => {
    const r = new ProjectionResidency();
    const loader = deferredLoader();
    const e = r.add(projection('a'), loader.source, { active: false });
    expect(e.state).toBe('idle');
    expect(loader.calls).toHaveLength(0);
    r.setActive('a', true);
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
    r.setActive('a', false); r.setActive('a', true);
    expect(loader.calls).toHaveLength(1);
  });

  it('evicts hidden, unpinned images least-recently-shown first, never a visible one', async () => {
    const ids = ['a', 'b', 'c'];
    const r2 = new ProjectionResidency({ maxResidentBytes: 3 * BYTES, fetchImage: async () => image() });
    for (const id of ids) r2.add(projection(id), { kind: 'url', url: id });
    await flush();
    expect(r2.residentBytes).toBe(3 * BYTES);
    r2.setPinned('a', true);
    r2.setActive('a', false);
    r2.setActive('b', false);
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
    r2.setActive('b', true);
    await flush();
    expect(r2.get('b')).toMatchObject({ state: 'unavailable', reason: 'budget' });
    r2.setPinned('a', false);
    r2.setActive('c', false);
    r2.remove('e');
    await flush();
    expect(r2.get('b')!.state).toBe('ready');
  });

  it('bounds the number of projections held', () => {
    const r = new ProjectionResidency({ maxProjections: 2 });
    r.add(projection('a'), { kind: 'image', image: image() }, { active: false });
    r.add(projection('b'), { kind: 'image', image: image() }, { active: false });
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

  it('closes an owned image exactly once on every path, and never a borrowed one', async () => {
    const counted = (w = W, h = H) => { const img = { ...image(w, h), closes: 0 }; img.close = () => { img.closes++; }; return img; };
    const r = new ProjectionResidency();
    const hidden = counted(), mismatch = counted(W * 2, H), borrowedMismatch = counted(W * 2, H);
    r.add(projection('hidden'), { kind: 'image', image: hidden, owned: true }, { active: false });
    r.add(projection('mismatch'), { kind: 'image', image: mismatch, owned: true });
    r.add(projection('borrowed'), { kind: 'image', image: borrowedMismatch });
    expect(mismatch.closes).toBe(1); // refused: closed at once
    r.remove('hidden'); r.remove('mismatch'); r.remove('borrowed');
    expect([hidden.closes, mismatch.closes, borrowedMismatch.closes]).toEqual([1, 1, 0]);
    // An owned image refused for budget is kept for a retry, then closed once on removal.
    const tight = new ProjectionResidency({ maxResidentBytes: BYTES });
    const first = counted(), second = counted();
    tight.add(projection('a'), { kind: 'image', image: first, owned: true });
    tight.add(projection('b'), { kind: 'image', image: second, owned: true });
    expect(tight.get('b')).toMatchObject({ state: 'unavailable', reason: 'budget' });
    tight.dispose();
    expect([first.closes, second.closes]).toEqual([1, 1]);
  });

  it('decides admission before fetching, so loads in flight are bounded by the budget', async () => {
    const r = new ProjectionResidency({ maxResidentBytes: 2 * BYTES });
    const loader = deferredLoader();
    for (const id of ['a', 'b', 'c']) r.add(projection(id), loader.source);
    expect(loader.calls).toHaveLength(2); // c never started a fetch
    expect(r.get('c')).toMatchObject({ state: 'unavailable', reason: 'budget' });
    expect(r.committedBytes).toBe(2 * BYTES);
    loader.calls[0]!.reject(new Error('gone')); // a's reservation frees: c starts
    await flush();
    expect(loader.calls).toHaveLength(3);
    expect(r.get('c')!.state).toBe('loading');
  });

  it('unpinning an inactive image lets a budget-blocked one in', async () => {
    const r = new ProjectionResidency({ maxResidentBytes: BYTES, fetchImage: async () => image() });
    r.add(projection('a'), { kind: 'url', url: 'a' }, { pinned: true });
    await flush();
    r.setActive('a', false);
    r.add(projection('b'), { kind: 'url', url: 'b' });
    expect(r.get('b')).toMatchObject({ state: 'unavailable', reason: 'budget' });
    r.setPinned('a', false);
    await flush();
    expect(r.get('a')!.state).toBe('evicted');
    expect(r.get('b')!.state).toBe('ready');
  });
});
