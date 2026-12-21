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

  override postMessage(message: unknown): void {
    const msg = message as Record<string, unknown>;
    this.sent.push(msg);
    queueMicrotask(() => {
      if (msg.type === 'init') this.reply({ type: 'ready' });
      if (msg.type === 'loadKernel') {
        this.reply(this.failKernels ? { type: 'error', id: msg.id, message: 'no such kernel' } : { type: 'kernelLoaded', id: msg.id, decodedBytes: 1 });
      }
      if (msg.type === 'buildCache') {
        this.reply({ type: 'cacheBuilt', id: msg.id, times: new Float64Array([0, 1]), positions: new Float64Array(6), count: 2 });
      }
    });
  }

  override terminate(): void { this.terminated = true; }

  reply(message: Record<string, unknown>): void { this.onmessage?.({ data: message }); }

  kernels(): unknown[] {
    return this.sent.filter(m => m.type === 'loadKernel').map(m => m.url ?? m.name);
  }
}

const { TrajectoryCacheWorker } = await import('../TrajectoryCacheWorker.js');

const request = { bodyName: 'Cassini', target: '-82', center: 'SATURN', frame: 'J2000', searchStart: 0, searchEnd: 10 };

afterEach(() => { vi.useRealTimers(); });

function harness(options: { kernels?: string[]; idleTimeoutMs?: number } = {}) {
  const workers: FakeWorker[] = [];
  const list = [...(options.kernels ?? ['naif0012.tls', 'de440s.bsp'])];
  const reads = { count: 0 };
  const cache = new TrajectoryCacheWorker({
    createWorker: () => { const w = new FakeWorker(); workers.push(w); return w as unknown as Worker; },
    kernels: () => { reads.count++; return [...list]; },
    idleTimeoutMs: options.idleTimeoutMs,
  });
  return { cache, workers, list, reads };
}

describe('demand-driven trajectory-cache worker', () => {
  it('starts no worker and reads no kernels until a cache is built', async () => {
    const { cache, workers, reads } = harness();
    await cache.ready();
    await cache.appendKernels(['dropped.bsp']);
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
    await expect(cache.ready()).rejects.toThrow('no such kernel');
    cache.dispose();
  });
});
