import { describe, expect, it } from 'vitest';
import { GlobeTextureResidency, LoadLimiter } from '../GlobeTextureResidency.js';

// Issue #88: globe maps load when their body is big enough on screen to show
// them, and are released after it recedes, without thrashing at a threshold.

describe('globe texture residency', () => {
  const options = { baseAtPx: 6, detailAtPx: 100, releaseDelayMs: 1000 };

  it('loads nothing for a distant or off-screen body', () => {
    const residency = new GlobeTextureResidency(['base', 'detail'], options);
    expect(residency.update(true, 2, 0)).toEqual({ load: [], release: [] });
    expect(residency.update(false, 500, 16)).toEqual({ load: [], release: [] });
  });

  it('loads each tier once, at its own threshold', () => {
    const residency = new GlobeTextureResidency(['base', 'detail'], options);
    expect(residency.update(true, 10, 0).load).toEqual(['base']);
    expect(residency.update(true, 50, 16).load).toEqual([]);
    expect(residency.update(true, 150, 32).load).toEqual(['detail']);
    expect(residency.update(true, 400, 48)).toEqual({ load: [], release: [] });
  });

  it('opens straight at a close view with both tiers', () => {
    const residency = new GlobeTextureResidency(['base', 'detail'], options);
    expect(residency.update(true, Infinity, 0).load).toEqual(['base', 'detail']);
  });

  it('keeps a tier across the hysteresis band and a short look away', () => {
    const residency = new GlobeTextureResidency(['base', 'detail'], options);
    residency.update(true, 150, 0);
    // Between half the threshold and the threshold: kept, however long.
    expect(residency.update(true, 60, 100).release).toEqual([]);
    expect(residency.update(true, 60, 5000).release).toEqual([]);
    // A turn away shorter than the delay is forgiven.
    expect(residency.update(false, 150, 5100).release).toEqual([]);
    expect(residency.update(true, 150, 5600)).toEqual({ load: [], release: [] });
    expect(residency.isResident('detail')).toBe(true);
  });

  it('releases a tier after the delay, and loads it again on a revisit', () => {
    const residency = new GlobeTextureResidency(['base', 'detail'], options);
    residency.update(true, 150, 0);
    expect(residency.update(true, 20, 100).release).toEqual([]);
    expect(residency.update(true, 20, 1099).release).toEqual([]);
    expect(residency.update(true, 20, 1100).release).toEqual(['detail']);
    expect(residency.isResident('base')).toBe(true);
    expect(residency.update(false, 20, 1200).release).toEqual([]);
    expect(residency.update(false, 20, 2200).release).toEqual(['base']);
    expect(residency.update(true, 150, 3000).load).toEqual(['base', 'detail']);
  });

  it('never loads a tier the globe has no maps for', () => {
    const residency = new GlobeTextureResidency(['detail'], options);
    expect(residency.update(true, 150, 0).load).toEqual(['detail']);
    expect(residency.isResident('base')).toBe(false);
  });

  it('retries a tier whose load failed once it is wanted again', () => {
    const residency = new GlobeTextureResidency(['base'], options);
    expect(residency.update(true, 10, 0).load).toEqual(['base']);
    residency.forget('base');
    expect(residency.update(true, 10, 16).load).toEqual(['base']);
  });
});

describe('load limiter', () => {
  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(r => { resolve = r; });
    return { promise, resolve };
  }

  it('runs at most its limit at once, in order', async () => {
    const limiter = new LoadLimiter(1);
    const order: string[] = [];
    const a = deferred(), b = deferred();
    const first = limiter.run(async () => { order.push('a'); await a.promise; });
    const second = limiter.run(async () => { order.push('b'); await b.promise; });
    expect(order).toEqual(['a']);
    expect([limiter.active, limiter.waiting]).toEqual([1, 1]);
    a.resolve(); await first;
    expect(order).toEqual(['a', 'b']);
    b.resolve(); await second;
    expect([limiter.active, limiter.waiting]).toEqual([0, 0]);
  });

  it('skips a queued job that is no longer wanted, and frees its slot', async () => {
    const limiter = new LoadLimiter(1);
    const a = deferred();
    let wanted = true;
    let ranSkipped = false, ranLast = false;
    const first = limiter.run(() => a.promise);
    const skipped = limiter.run(async () => { ranSkipped = true; }, () => wanted);
    const last = limiter.run(async () => { ranLast = true; });
    wanted = false;
    a.resolve();
    await first;
    expect(await skipped).toBeUndefined();
    await last;
    expect([ranSkipped, ranLast]).toEqual([false, true]);
  });

  it('frees a slot when a job fails, and reports the failure', async () => {
    const limiter = new LoadLimiter(1);
    await expect(limiter.run(() => Promise.reject(new Error('404')))).rejects.toThrow('404');
    await expect(limiter.run(() => { throw new Error('sync'); })).rejects.toThrow('sync');
    expect(await limiter.run(async () => 7)).toBe(7);
  });
});
