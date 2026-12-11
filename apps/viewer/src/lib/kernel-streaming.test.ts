import { describe, expect, it } from 'vitest';
import { parseDuration, readStreamingConfig } from './kernel-streaming';

describe('kernelStreaming catalog block', () => {
  it('reads durations', () => {
    expect(parseDuration('10d')).toBe(864_000);
    expect(parseDuration('1y')).toBe(365.25 * 86_400);
    expect(parseDuration(42)).toBe(42);
    expect(() => parseDuration('soon')).toThrow(/duration/);
  });

  it('resolves the manifest against the catalog and reads trajectory windows', () => {
    const cfg = readStreamingConfig(
      { kernelStreaming: { manifest: 'm.kernels.json', trajectoryWindows: [{ until: 'T', before: '1y', after: '1d' }, { before: '10d' }] } },
      'http://x/test-catalogs/c.json',
      () => 100,
    )!;
    expect(cfg.manifestUrl).toBe('http://x/test-catalogs/m.kernels.json');
    expect(cfg.trajectoryWindows).toEqual([
      { from: undefined, until: 100, before: 365.25 * 86_400, after: 86_400 },
      { from: undefined, until: undefined, before: 864_000, after: 0 },
    ]);
  });

  it('leaves catalogs without the block eager', () => {
    expect(readStreamingConfig({ name: 'x' }, 'http://x/c.json', () => 0)).toBeNull();
  });
});

// ── The streaming driver against a real TimeController and a fake pool ──

import { afterEach, vi } from 'vitest';
import { TimeController } from '../../../../packages/three/src/controls/TimeController';
import { KernelStreaming, TRAIL_CACHE_MARGIN, type StreamingScene } from './kernel-streaming';
import { KERNEL_MANIFEST_SCHEMA, parseKernelManifest, type ManifestKernel } from './kernel-residency';
import type { HeritageSpice } from '@cosmolabe/frames';

const DAY = 86_400;

function manifest() {
  const k = (order: number, name: string, residency: ManifestKernel['residency'], coverage?: [number, number][]): ManifestKernel => ({
    order, name, url: name, kind: name.endsWith('.bsp') ? 'SPK' : name.endsWith('.bc') ? 'CK' : 'LSK', residency, coverage, bytes: 4,
  });
  return parseKernelManifest({
    schema: KERNEL_MANIFEST_SCHEMA,
    catalog: 'c.json',
    kernels: [
      k(0, 'naif.tls', 'baseline'),
      k(1, 'early.bsp', 'temporal', [[0, 100 * DAY]]),
      k(2, 'late.bsp', 'temporal', [[1000 * DAY, 1100 * DAY]]),
      k(3, 'later.bsp', 'temporal', [[2000 * DAY, 2100 * DAY]]),
    ],
  });
}

/** fetch() whose responses the test releases by kernel name. */
function controlledFetch() {
  const waiting = new Map<string, { resolve: (r: Response) => void; reject: (e: unknown) => void }[]>();
  const requested: string[] = [];
  vi.stubGlobal('fetch', (url: string, init?: { signal?: AbortSignal }) => {
    const name = new URL(url).pathname.split('/').pop()!;
    requested.push(name);
    return new Promise<Response>((resolve, reject) => {
      const list = waiting.get(name) ?? [];
      list.push({ resolve, reject });
      waiting.set(name, list);
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
  });
  return {
    requested,
    release(name: string) {
      for (const w of waiting.get(name) ?? []) w.resolve(new Response(new Uint8Array(4)));
      waiting.delete(name);
    },
  };
}

function fakeSpice(log: string[], opts: { failUnload?: string } = {}) {
  const held = new Map<string, Uint8Array>();
  return {
    frames: {
      furnish: (n: string, b: Uint8Array) => {
        held.set(n, b);
        log.push(`+${n}`);
      },
      kernelBytes: (n: string) => held.get(n)!,
    },
    unload: (n: string) => {
      if (n === opts.failUnload) {
        opts.failUnload = undefined;
        throw new Error(`SPICE(BOGUS): ${n}`);
      }
      held.delete(n);
      log.push(`-${n}`);
    },
  } as unknown as HeritageSpice;
}

const settle = () => new Promise((r) => setTimeout(r, 0));

function scene(tc: TimeController, calls: { rebakes: number }): StreamingScene {
  return {
    timeController: tc,
    kernelsChanged() {},
    trajectoriesChanged() {
      calls.rebakes++;
    },
    framesChanged() {},
    formatEt: (et) => `${et / DAY}d`,
  };
}

async function primed(log: string[] = [], spiceOpts = {}) {
  const net = controlledFetch();
  const stream = new KernelStreaming(fakeSpice(log, spiceOpts), manifest(), { manifestUrl: 'http://x/m.json', trajectoryWindows: [] });
  const ready = stream.prime(50 * DAY, () => {});
  await settle();
  net.release('naif.tls');
  net.release('early.bsp');
  await ready;
  const tc = new TimeController(50 * DAY);
  const calls = { rebakes: 0 };
  stream.attach(scene(tc, calls));
  return { net, stream, tc, calls, log };
}

describe('KernelStreaming driving a gated clock', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('holds the displayed epoch until the requested epoch is ready, then moves there', async () => {
    const { net, tc } = await primed();
    const shown: number[] = [];
    tc.onTimeChange((et) => shown.push(et));
    tc.setTime(1050 * DAY);
    expect(tc.et).toBe(50 * DAY); // nothing drawn from a pool without late.bsp
    expect(tc.requestedEt).toBe(1050 * DAY);
    expect(tc.holding).toBe(true);
    await settle();
    expect(net.requested).toContain('late.bsp');
    net.release('late.bsp');
    await settle();
    expect(tc.et).toBe(1050 * DAY);
    expect(tc.holding).toBe(false);
    expect(shown).toEqual([1050 * DAY]);
  });

  it('lets the latest request win over a slower earlier one', async () => {
    const { net, tc } = await primed();
    tc.setTime(1050 * DAY);
    await settle();
    tc.setTime(2050 * DAY);
    await settle();
    net.release('late.bsp'); // the superseded seek's kernel: no move to 1050
    await settle();
    expect(tc.et).toBe(50 * DAY);
    net.release('later.bsp');
    await settle();
    expect(tc.et).toBe(2050 * DAY);
  });

  it('a seek back into what is loaded is immediate and drops the far request', async () => {
    const { tc } = await primed();
    tc.setTime(1050 * DAY);
    tc.setTime(60 * DAY);
    expect(tc.et).toBe(60 * DAY);
    expect(tc.holding).toBe(false);
  });

  it('a small seek just outside resident coverage is planned and fetched, not skipped by throttling', async () => {
    const { net, tc } = await primed();
    tc.setTime(1050 * DAY);
    await settle();
    net.release('late.bsp');
    await settle();
    tc.setTime(1100 * DAY + 3 * DAY); // past late.bsp: only the baseline is required
    expect(tc.et).toBe(1103 * DAY);
  });

  it('rebakes trails when the displayed epoch leaves the window they were baked for, both ways', async () => {
    const { tc, calls } = await primed();
    const n0 = calls.rebakes;
    tc.setTime(50 * DAY + TRAIL_CACHE_MARGIN / 4);
    expect(calls.rebakes).toBe(n0);
    tc.setTime(50 * DAY + TRAIL_CACHE_MARGIN);
    expect(calls.rebakes).toBe(n0 + 1);
    tc.setTime(50 * DAY - TRAIL_CACHE_MARGIN);
    expect(calls.rebakes).toBe(n0 + 2);
  });

  it('settles a first load cancelled while it waits for bytes', async () => {
    controlledFetch();
    const stream = new KernelStreaming(fakeSpice([]), manifest(), { manifestUrl: 'http://x/m.json', trajectoryWindows: [] });
    const ctl = new AbortController();
    const p = stream.prime(50 * DAY, () => {}, ctl.signal);
    await settle();
    ctl.abort();
    await expect(p).rejects.toThrow();

    const s2 = new KernelStreaming(fakeSpice([]), manifest(), { manifestUrl: 'http://x/m.json', trajectoryWindows: [] });
    const p2 = s2.prime(50 * DAY, () => {});
    await settle();
    s2.dispose();
    await expect(p2).rejects.toThrow(/disposed/);
  });

  it('resets the pool instead of trusting it after an unload throws', async () => {
    const { net, tc, stream } = await primed([], { failUnload: 'early.bsp' });
    tc.setTime(1050 * DAY);
    await settle();
    net.release('late.bsp');
    await settle();
    expect(stream.residency.resets).toBe(1);
    // Never shown from the half-mutated pool; the reset pool refetches and recovers.
    expect(tc.et === 50 * DAY || stream.isReady(tc.et)).toBe(true);
    for (const n of ['naif.tls', 'late.bsp']) net.release(n);
    await settle();
    for (const n of ['naif.tls', 'late.bsp']) net.release(n);
    await settle();
    expect(tc.et).toBe(1050 * DAY);
  });
});

describe('TimeController gate during playback', () => {
  it('a seek held while playing is retried, not replaced by the next tick', () => {
    let now = 0;
    vi.stubGlobal('performance', { now: () => now });
    const frames: (() => void)[] = [];
    vi.stubGlobal('requestAnimationFrame', (f: () => void) => frames.push(f));
    vi.stubGlobal('cancelAnimationFrame', () => {});
    const tc = new TimeController(0);
    let open = false;
    tc.setGate((et) => open || et < 100);
    tc.setRate(1);
    tc.play();
    tc.setTime(1000);
    for (let i = 0; i < 5; i++) {
      now += 16;
      frames.shift()!();
    }
    expect(tc.requestedEt).toBe(1000);
    expect(tc.et).toBe(0);
    open = true;
    now += 16;
    frames.shift()!(); // lands on the seek
    expect(tc.et).toBe(1000);
    now += 1000;
    frames.shift()!(); // and plays on from there
    expect(tc.et).toBeCloseTo(1001, 6);
    vi.unstubAllGlobals();
  });
});
