import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// Issue #88: the trajectory-cache worker, and its second CSPICE heap, exist
// only while a scene actually builds caches.

class FakeWorkerBase {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: { message: string }) => void) | null = null;
  postMessage(_message: unknown, _transfer?: unknown[]): void {}
  terminate(): void {}
}

beforeAll(() => {
  (globalThis as { Worker?: unknown }).Worker ??= FakeWorkerBase;
});

/** Answers init, kernels and cache builds; remembers what it was sent. */
class FakeWorker extends FakeWorkerBase {
  sent: Record<string, unknown>[] = [];
  terminated = false;
  failKernels = false;
  /** Kernel names that fail to furnish. */
  failing = new Set<string>();
  /** When set, kernel replies wait until `flush` is called. */
  hold = false;
  private held: Array<() => void> = [];

  override postMessage(message: unknown): void {
    const msg = message as Record<string, unknown>;
    this.sent.push(msg);
    queueMicrotask(() => {
      if (msg.type === 'init') this.reply({ type: 'ready' });
      if (msg.type === 'loadKernel') {
        const name = String(msg.url ?? msg.name);
        const answer = () => this.reply(this.failKernels || this.failing.has(name)
          ? { type: 'error', id: msg.id, message: `no such kernel ${name}` }
          : { type: 'kernelLoaded', id: msg.id, decodedBytes: 1 });
        if (this.hold) this.held.push(answer); else answer();
      }
      if (msg.type === 'buildCache') {
        this.reply({ type: 'cacheBuilt', id: msg.id, times: new Float64Array([0, 1]), positions: new Float64Array(6), count: 2 });
      }
    });
  }

  override terminate(): void { this.terminated = true; }

  flush(): void {
    this.hold = false;
    for (const answer of this.held.splice(0)) answer();
  }

  reply(message: Record<string, unknown>): void { this.onmessage?.({ data: message }); }

  kernels(): unknown[] {
    return this.sent.filter(m => m.type === 'loadKernel').map(m => m.url ?? m.name);
  }
}

const { TrajectoryCacheWorker } = await import('../TrajectoryCacheWorker.js');

const request = { bodyName: 'Cassini', target: '-82', center: 'SATURN', frame: 'J2000', searchStart: 0, searchEnd: 10 };

afterEach(() => { vi.useRealTimers(); });

function harness(options: { kernels?: string[]; idleTimeoutMs?: number; prepare?: (worker: FakeWorker, index: number) => void } = {}) {
  const workers: FakeWorker[] = [];
  const list = [...(options.kernels ?? ['naif0012.tls', 'de440s.bsp'])];
  const reads = { count: 0 };
  const cache = new TrajectoryCacheWorker({
    createWorker: () => { const w = new FakeWorker(); options.prepare?.(w, workers.length); workers.push(w); return w as unknown as Worker; },
    kernels: () => { reads.count++; return [...list]; },
    idleTimeoutMs: options.idleTimeoutMs,
  });
  return { cache, workers, list, reads };
}

describe('demand-driven trajectory-cache worker', () => {
  it('starts no worker and reads no kernels until a cache is built', async () => {
    const { cache, workers, reads } = harness();
    await cache.ready();
    expect(await cache.appendKernels(['dropped.bsp'])).toBe(true);
    expect(cache.started).toBe(false);
    expect([workers.length, reads.count]).toEqual([0, 0]);

    const built = await cache.buildCache(request);
    expect(built.count).toBe(2);
    expect(cache.started).toBe(true);
    expect(workers).toHaveLength(1);
    expect(workers[0].kernels()).toEqual(['naif0012.tls', 'de440s.bsp']);
    cache.dispose();
  });

  it('shares one worker between concurrent first builds', async () => {
    const { cache, workers } = harness();
    await Promise.all([cache.buildCache(request), cache.buildCache({ ...request, bodyName: 'Huygens' })]);
    expect(workers).toHaveLength(1);
    expect(cache.starts).toBe(1);
    cache.dispose();
  });

  it('appends a dropped kernel after the start list, never before it', async () => {
    const { cache, workers, list } = harness();
    const first = cache.buildCache(request);
    // Dropped while the start's furnish is still under way: the main thread
    // furnished it after the list was read, so it is an append.
    list.push('dropped.bsp');
    await cache.appendKernels(['dropped.bsp']);
    await first;
    expect(workers[0].kernels()).toEqual(['naif0012.tls', 'de440s.bsp', 'dropped.bsp']);
    cache.dispose();
  });

  it('releases an idle worker and rebuilds it, with the current kernels, on the next build', async () => {
    vi.useFakeTimers();
    const { cache, workers, list } = harness({ idleTimeoutMs: 30_000 });
    await cache.buildCache(request);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(cache.started).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(cache.started).toBe(false);
    expect(workers[0].terminated).toBe(true);

    list.push('dropped.bsp');
    await cache.buildCache(request);
    expect(workers).toHaveLength(2);
    expect(workers[1].kernels()).toEqual(['naif0012.tls', 'de440s.bsp', 'dropped.bsp']);
    cache.dispose();
  });

  it('never releases under a build in flight', async () => {
    vi.useFakeTimers();
    const { cache, workers } = harness({ idleTimeoutMs: 10 });
    await cache.buildCache(request);
    // A second build begins before the idle timer fires: the timer is cleared
    // on entry, and re-armed only once the build settles.
    const build = cache.buildCache(request);
    await vi.advanceTimersByTimeAsync(5);
    await build;
    expect(workers[0].terminated).toBe(false);
    await vi.advanceTimersByTimeAsync(10);
    expect(workers[0].terminated).toBe(true);
    cache.dispose();
  });

  it('keeps the worker for the scene without an idle timeout', async () => {
    vi.useFakeTimers();
    const { cache } = harness();
    await cache.buildCache(request);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(cache.started).toBe(true);
    cache.dispose();
    expect(cache.started).toBe(false);
    await expect(cache.buildCache(request)).rejects.toThrow('disposed');
  });

  it('rejects the build when the furnish fails, so the renderer falls back to the main thread', async () => {
    const workers: FakeWorker[] = [];
    const cache = new TrajectoryCacheWorker({
      createWorker: () => { const w = new FakeWorker(); w.failKernels = true; workers.push(w); return w as unknown as Worker; },
      kernels: () => ['missing.bsp'],
    });
    await expect(cache.buildCache(request)).rejects.toThrow('no such kernel');
    // The worker is discarded, not kept half-furnished.
    expect(cache.started).toBe(false);
    await expect(cache.ready()).resolves.toBeUndefined();
    cache.dispose();
  });

  it('holds the worker through an append that outlasts the idle timeout', async () => {
    vi.useFakeTimers();
    const { cache, workers } = harness({ idleTimeoutMs: 1000 });
    await cache.buildCache(request);
    await vi.advanceTimersByTimeAsync(900);
    workers[0].hold = true;
    const appended = cache.appendKernels(['dropped.bsp']);
    // The append disarmed the timer; the furnish is still running at 5 s.
    await vi.advanceTimersByTimeAsync(5000);
    expect(workers[0].terminated).toBe(false);
    workers[0].flush();
    expect(await appended).toBe(true);
    await vi.advanceTimersByTimeAsync(999);
    expect(workers[0].terminated).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(workers[0].terminated).toBe(true);
    cache.dispose();
  });

  it('discards a worker whose first furnish failed instead of appending past the gap', async () => {
    const { cache, workers, list } = harness({ prepare: (w, i) => { if (i === 0) w.failing.add('de440s.bsp'); } });
    await expect(cache.buildCache(request)).rejects.toThrow('de440s.bsp');
    expect(cache.started).toBe(false);
    expect(workers[0].terminated).toBe(true);

    // A drop after the failure is not appended to a holed pool: there is no
    // worker, and the next one reads the complete list in furnish order.
    list.push('dropped.bsp');
    expect(await cache.appendKernels(['dropped.bsp'])).toBe(true);
    await cache.buildCache(request);
    expect(workers).toHaveLength(2);
    expect(workers[1].kernels()).toEqual(['naif0012.tls', 'de440s.bsp', 'dropped.bsp']);
    cache.dispose();
  });

  it('never marks a worker synchronized when an append fails while its start is still furnishing', async () => {
    const { cache, workers, list } = harness({ prepare: (w, i) => { if (i === 0) { w.hold = true; w.failing.add('de440s.bsp'); } } });
    const build = cache.buildCache(request);
    list.push('dropped.bsp');
    const appended = cache.appendKernels(['dropped.bsp']);
    workers[0].flush();
    await expect(build).rejects.toThrow('de440s.bsp');
    // No worker survives, so the next one reads everything: synchronized.
    expect(await appended).toBe(true);
    expect(workers[0].kernels()).not.toContain('dropped.bsp');
    expect(cache.started).toBe(false);
    cache.dispose();
  });

  it('discards the worker when a dropped kernel fails to furnish, and rebuilds without a hole', async () => {
    const { cache, workers, list } = harness({ prepare: (w, i) => { if (i === 0) w.failing.add('broken.bsp'); } });
    await cache.buildCache(request);
    list.push('broken.bsp');
    expect(await cache.appendKernels(['broken.bsp'])).toBe(true);
    expect(cache.started).toBe(false);
    expect(workers[0].terminated).toBe(true);
    await cache.buildCache(request);
    expect(workers[1].kernels()).toEqual(['naif0012.tls', 'de440s.bsp', 'broken.bsp']);
    cache.dispose();
  });

  it('keeps successive drops in call order, and reads no bytes with no worker running', async () => {
    const { cache, workers, list } = harness();
    let reads = 0;
    expect(await cache.appendKernels(async () => { reads++; return ['never.bsp']; })).toBe(true);
    expect(reads).toBe(0);
    await cache.buildCache(request);
    let releaseFirst!: () => void;
    const firstBytes = new Promise<string[]>(resolve => { releaseFirst = () => resolve(['first.bsp']); });
    list.push('first.bsp', 'second.bsp');
    const first = cache.appendKernels(() => firstBytes);
    const second = cache.appendKernels(async () => ['second.bsp']);
    releaseFirst();
    await Promise.all([first, second]);
    expect(workers[0].kernels()).toEqual(['naif0012.tls', 'de440s.bsp', 'first.bsp', 'second.bsp']);
    cache.dispose();
  });

  it('stops starting workers after repeated failed furnishes until the kernel set changes', async () => {
    const { cache, workers } = harness({ prepare: w => { w.failKernels = true; } });
    await expect(cache.buildCache(request)).rejects.toThrow();
    await expect(cache.buildCache(request)).rejects.toThrow();
    await expect(cache.buildCache(request)).rejects.toThrow('could not be furnished');
    expect(workers).toHaveLength(2);
    await cache.appendKernels(['replacement.bsp']);
    await expect(cache.buildCache(request)).rejects.toThrow();
    expect(workers).toHaveLength(3);
    cache.dispose();
  });

  it('serves concurrent builds across a release and rebuild without losing either', async () => {
    vi.useFakeTimers();
    const { cache, workers } = harness({ idleTimeoutMs: 10 });
    await cache.buildCache(request);
    await vi.advanceTimersByTimeAsync(10);
    expect(cache.started).toBe(false);
    const results = await Promise.all([cache.buildCache(request), cache.buildCache(request), cache.buildCache(request)]);
    expect(results.map(r => r.count)).toEqual([2, 2, 2]);
    expect(workers).toHaveLength(2);
    cache.dispose();
  });
});
