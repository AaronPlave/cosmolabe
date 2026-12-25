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

  it('preloads an inactive image into free budget only, and leaves it evictable', async () => {
    const r = new ProjectionResidency({ maxResidentBytes: 2 * BYTES });
    const [ahead, kept, late] = [deferredLoader(), deferredLoader(), deferredLoader()];
    const a = r.add(projection('ahead'), ahead.source, { active: false });
    const k = r.add(projection('kept'), kept.source, { active: false });
    const l = r.add(projection('late'), late.source, { active: false });
    expect(r.preload('ahead')).toBe(true);
    expect(r.preload('ahead')).toBe(false); // already loading
    expect(r.preload('kept')).toBe(true);
    ahead.calls[0]!.resolve(image());
    kept.calls[0]!.resolve(image());
    await flush();
    expect([a.state, k.state]).toEqual(['ready', 'ready']);
    // Full: a speculative load never evicts, but an active one takes the older preloaded image's place.
    expect(r.preload('late')).toBe(false);
    expect([l.state, late.calls.length]).toEqual(['idle', 0]);
    r.setActive('late', true);
    expect([a.state, k.state, l.state]).toEqual(['evicted', 'ready', 'loading']);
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
    r.retryImage('a');
    r.retryImage('a');
    expect(loader.calls).toHaveLength(2);
    loader.calls[1]!.resolve(image());
    await flush();
    expect(r.get('a')).toBe(e);
    expect(e.state).toBe('ready');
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
    // An owned image that cannot fit is refused at add: ownership stays with the caller (not closed).
    const tight = new ProjectionResidency({ maxResidentBytes: BYTES });
    const first = counted(), second = counted();
    tight.add(projection('a'), { kind: 'image', image: first, owned: true });
    expect(() => tight.add(projection('b'), { kind: 'image', image: second, owned: true })).toThrow(/ownership stays with the caller/);
    expect(tight.get('b')).toBeUndefined();
    tight.dispose();
    expect([first.closes, second.closes]).toEqual([1, 0]);
  });

  it('holds owned host images in the budget for their lifetime and never evicts host pixels', async () => {
    const r = new ProjectionResidency({ maxResidentBytes: 2 * BYTES, fetchImage: async () => image() });
    const owned = image(), borrowed = image();
    // Inactive from the start: still held, so still counted.
    r.add(projection('owned'), { kind: 'image', image: owned, owned: true }, { active: false });
    r.add(projection('borrowed'), { kind: 'image', image: borrowed }, { active: false });
    expect(r.get('owned')!.state).toBe('ready');
    expect(r.residentBytes).toBe(BYTES);
    expect(r.borrowedBytes).toBe(BYTES); // reported, outside the budget
    // A URL image fits beside the owned one; a second does not, and the inactive owned image is not evicted.
    r.add(projection('u1'), { kind: 'url', url: 'u1' });
    await flush();
    r.add(projection('u2'), { kind: 'url', url: 'u2' });
    expect(r.get('u2')).toMatchObject({ state: 'unavailable', reason: 'budget' });
    expect(r.get('owned')!.state).toBe('ready');
    expect(owned.closed).toBe(false);
    // Deactivating the URL image makes it the one evicted.
    r.setActive('u1', false);
    await flush();
    expect(r.get('u1')!.state).toBe('evicted');
    expect(r.get('u2')!.state).toBe('ready');
    expect(r.residentBytes).toBe(2 * BYTES);
    r.dispose();
    expect([owned.closed, borrowed.closed]).toEqual([true, false]);
  });

  it('retries a budget-blocked entry when a load completes into an inactive projection', async () => {
    // Playback leaves A's window while A loads and enters B's; B is refused while A's bytes are reserved.
    const r = new ProjectionResidency({ maxResidentBytes: BYTES });
    const loader = deferredLoader();
    r.add(projection('a'), loader.source);
    r.setActive('a', false);
    r.add(projection('b'), loader.source);
    expect(r.get('b')).toMatchObject({ state: 'unavailable', reason: 'budget' });
    expect(loader.calls).toHaveLength(1);
    loader.calls[0]!.resolve(image()); // A lands inactive and unpinned: evictable, so B goes ahead
    await flush();
    expect(r.get('a')!.state).toBe('evicted');
    expect(r.get('b')!.state).toBe('loading');
    loader.calls[1]!.resolve(image());
    await flush();
    expect(r.get('b')!.state).toBe('ready');
    // Rapid back-and-forth with a load in flight settles with the active one resident.
    r.setActive('b', false); r.setActive('a', true); r.setActive('a', false); r.setActive('b', true);
    expect(r.get('b')).toMatchObject({ state: 'unavailable', reason: 'budget' }); // A's reload holds the budget
    loader.calls[2]!.resolve(image());
    await flush();
    expect(r.get('a')!.state).toBe('evicted');
    loader.calls[3]!.resolve(image());
    await flush();
    expect(r.get('b')!.state).toBe('ready');
    expect(r.committedBytes).toBeLessThanOrEqual(BYTES);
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
