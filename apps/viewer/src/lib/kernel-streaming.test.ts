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
import { TimeController } from '@cosmolabe/three';
import { KernelStreaming, type StreamingScene } from './kernel-streaming';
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
      k(4, 'next.bsp', 'temporal', [[100 * DAY, 200 * DAY]]),
      k(5, 'late.bc', 'temporal', [[1000 * DAY, 1100 * DAY]]),
      k(6, 'late-overlap.bc', 'temporal', [[1049 * DAY, 1100 * DAY]]),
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
    release(name: string, response = new Response(new Uint8Array(4))) {
      for (const w of waiting.get(name) ?? []) w.resolve(response);
      waiting.delete(name);
    },
  };
}

function fakeSpice(log: string[], opts: { failUnload?: string; failFurnish?: string; failClear?: boolean } = {}) {
  const held = new Map<string, Uint8Array>();
  return {
    frames: {
      furnish: (n: string, b: Uint8Array) => {
        if (n === opts.failFurnish) {
          opts.failFurnish = undefined;
          throw new Error(`SPICE(BADKERNEL): ${n}`);
        }
        held.set(n, b);
        log.push(`+${n}`);
      },
      kernelBytes: (n: string) => held.get(n)!,
      clearAll: () => {
        if (opts.failClear) throw new Error('SPICE(KCLEAR): no');
        held.clear();
        log.push('clear');
      },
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

interface Calls {
  /** Each trail refresh: `all` and the displayed epoch it ran at. */
  bakes: { all: boolean; et: number }[];
  hidden: boolean[];
}

function scene(tc: TimeController, calls: Calls): StreamingScene {
  return {
    timeController: tc,
    kernelsChanged() {},
    trajectoriesChanged(all) {
      calls.bakes.push({ all, et: tc.et });
      return 1;
    },
    setSceneHidden(hidden) {
      calls.hidden.push(hidden);
    },
    framesChanged() {},
    formatEt: (et) => `${et / DAY}d`,
  };
}

async function primed(log: string[] = [], spiceOpts: Parameters<typeof fakeSpice>[1] = {}, trailDays = 0, coverage = manifest()) {
  const net = controlledFetch();
  const stream = new KernelStreaming(fakeSpice(log, spiceOpts), coverage, {
    manifestUrl: 'http://x/m.json', trajectoryWindows: trailDays ? [{ before: trailDays * DAY, after: 0 }] : [],
  });
  const ready = stream.prime(50 * DAY, () => {});
  await settle();
  net.release('naif.tls');
  net.release('early.bsp');
  await ready;
  const tc = new TimeController(50 * DAY);
  const calls: Calls = { bakes: [], hidden: [] };
  stream.attach(scene(tc, calls));
  return { net, stream, tc, calls, log };
}

describe('KernelStreaming driving a gated clock', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('retries a broken kernel response body while holding the requested seek', async () => {
    const { net, stream, tc } = await primed();
    vi.useFakeTimers();
    try {
      tc.setTime(1050 * DAY);
      net.release('late.bsp', new Response(new ReadableStream({
        start(controller) { controller.error(new TypeError('connection interrupted')); },
      })));
      await vi.advanceTimersByTimeAsync(499);
      expect(tc.et).toBe(50 * DAY);
      expect(stream.residency.state('late.bsp')).toBe('pending');
      expect(net.requested.filter(name => name === 'late.bsp')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(net.requested.filter(name => name === 'late.bsp')).toHaveLength(2);
      net.release('late.bsp');
      await vi.advanceTimersByTimeAsync(0);
      expect(tc.et).toBe(1050 * DAY);
      expect(stream.stats.fetches).toBe(3);
    } finally {
      stream.dispose();
      vi.useRealTimers();
    }
  });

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

  it('shows positions once the SPKs are here, and furnishes attitude after them', async () => {
    const { net, tc, stream } = await primed();
    tc.setTime(1050 * DAY);
    await settle();
    // Positions queue first: the CK is asked for after the SPK.
    expect(net.requested.indexOf('late.bsp')).toBeGreaterThanOrEqual(0);
    expect(net.requested.indexOf('late.bc')).toBeGreaterThan(net.requested.indexOf('late.bsp'));
    net.release('late.bsp');
    await settle();
    expect(tc.et).toBe(1050 * DAY); // shown without attitude
    expect(stream.residency.readiness(1050 * DAY).status).toBe('pending');
    expect(stream.residency.readiness(1050 * DAY, { positions: true }).status).toBe('ready');
    net.release('late-overlap.bc');
    await settle();
    expect(stream.residency.loaded).not.toContain('late-overlap.bc');
    expect(stream.residency.readiness(1050 * DAY).status).toBe('pending');
    net.release('late.bc');
    await settle();
    expect(stream.residency.loaded.slice(-2)).toEqual(['late.bc', 'late-overlap.bc']);
    expect(stream.residency.readiness(1050 * DAY).status).toBe('ready');
  });

  it.each(['cancel', 'CK failure', 'missing live pose', 'success'])(
    'holds replay at the original epoch after SPKs stage: %s', async outcome => {
      const { net, stream, tc, log, calls } = await primed();
      const cancel = new AbortController();
      const initial = tc.et;
      const validate = vi.fn(() => {
        expect(tc.et).toBe(initial);
        expect(stream.residency.readiness(1050 * DAY).status).toBe('ready');
        if (outcome === 'missing live pose') throw new Error('No live pointing');
      });
      const replay = stream.prepareReplay(1050 * DAY, cancel.signal, validate);
      const result = replay.catch(error => error);
      net.release('late.bsp');
      await settle();
      expect(stream.residency.state('late.bsp')).toBe('staged');
      expect(tc.et).toBe(initial);
      expect(tc.requestedEt).toBe(initial);
      expect(validate).not.toHaveBeenCalled();
      expect(log).not.toContain('-early.bsp');

      if (outcome === 'cancel') cancel.abort();
      else {
        net.release('late-overlap.bc');
        net.release('late.bc', outcome === 'CK failure' ? new Response(null, { status: 404 }) : undefined);
      }

      if (outcome === 'success') {
        await expect(result).resolves.toBeUndefined();
        expect(tc.et).toBe(1050 * DAY);
        expect(validate).toHaveBeenCalledOnce();
      } else {
        expect(await result).toMatchObject(outcome === 'cancel' ? { name: 'AbortError' }
          : { message: outcome === 'CK failure' ? 'Live geometry failed to load. Retry replay.' : 'No live pointing' });
        expect(tc.et).toBe(initial);
        expect(tc.requestedEt).toBe(initial);
        expect(stream.residency.state('early.bsp')).toBe('resident');
        expect(calls.hidden).toEqual([]);
      }
    },
  );

  it('leaves a newer seek to the replay epoch in control of the clock', async () => {
    const { net, stream, tc } = await primed();
    const cancel = new AbortController();
    const target = 1050 * DAY;
    const validate = vi.fn();
    const replay = stream.prepareReplay(target, cancel.signal, validate);
    const result = expect(replay).rejects.toMatchObject({ name: 'AbortError' });
    tc.setTime(target);
    cancel.abort();
    net.release('late.bsp');
    await result;
    await settle();
    expect(tc.et).toBe(target);
    expect(validate).not.toHaveBeenCalled();
  });

  it('loads the replay instrument CK with no live consumer and skips unrelated CKs', async () => {
    const base = manifest();
    const kernels = base.kernels.map(kernel => kernel.kind === 'CK'
      ? { ...kernel, ck: [{ id: kernel.name === 'late.bc' ? -85000 : -85020, refs: [1] }] }
      : kernel);
    const { net, stream, tc } = await primed([], {}, 0, { ...base, kernels });
    vi.spyOn(stream, 'structuresFor').mockReturnValue(new Set([-85000]));
    const target = 1050 * DAY;
    const initial = tc.et;
    const validate = vi.fn(() => {
      expect(tc.et).toBe(initial);
      expect(stream.residency.loaded).toContain('late.bc');
    });
    try {
      const replay = stream.prepareReplay(target, new AbortController().signal, validate, ['CAMERA']);
      net.release('late.bsp');
      await settle();
      expect(validate).not.toHaveBeenCalled();
      expect(net.requested).not.toContain('late-overlap.bc');
      net.release('late.bc');
      await replay;
      expect(tc.et).toBe(target);
      expect(validate).toHaveBeenCalledOnce();
    } finally {
      stream.dispose();
    }
  });

  it('does not roll back a newer replay when an old caller cancels', async () => {
    const { net, stream, tc } = await primed();
    const cancel = new AbortController();
    const first = stream.prepareReplay(1050 * DAY, cancel.signal, vi.fn());
    const superseded = expect(first).rejects.toMatchObject({ name: 'AbortError' });
    const second = stream.prepareReplay(2050 * DAY, new AbortController().signal, vi.fn());
    cancel.abort();
    net.release('later.bsp');
    await superseded;
    await second;
    expect(tc.et).toBe(2050 * DAY);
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

  it('a small seek to a boundary the plan does not cover is planned at once, inside the throttle', async () => {
    const { net, tc } = await primed();
    tc.setTime(99.5 * DAY); // within a day of next.bsp: it is required, and nothing asked for it yet
    expect(tc.et).toBe(50 * DAY);
    await settle();
    expect(net.requested).toContain('next.bsp');
    net.release('next.bsp');
    await settle();
    expect(tc.et).toBe(99.5 * DAY);
  });

  it('never commits a plan made for an epoch the user has left', async () => {
    const { net, tc, stream } = await primed();
    tc.setTime(1050 * DAY); // plans for 1050: early.bsp is not wanted there
    await settle();
    tc.setTime(60 * DAY); // back inside the throttle; early.bsp is still loaded
    expect(tc.et).toBe(60 * DAY);
    net.release('late.bsp'); // a commit now must not apply the 1050 plan
    await settle();
    expect(stream.isReady(60 * DAY)).toBe(true);
    expect(stream.residency.loaded).toContain('early.bsp');
    expect(stream.displayValid).toBe(true);
  });

  it('refreshes trails as the displayed epoch moves, and once per far seek, at the new epoch', async () => {
    const { net, tc, calls } = await primed();
    calls.bakes.length = 0;
    tc.setTime(51 * DAY);
    expect(calls.bakes).toEqual([{ all: false, et: 51 * DAY }]); // the renderer decides which lines are stale
    calls.bakes.length = 0;
    tc.setTime(1050 * DAY);
    await settle();
    net.release('late.bsp');
    await settle();
    expect(tc.et).toBe(1050 * DAY);
    expect(calls.bakes).toEqual([{ all: true, et: 1050 * DAY }]);
  });

  it('takes the files that only extend the trail together, without holding the seek', async () => {
    const { net, tc, calls, stream } = await primed([], {}, 1900);
    calls.bakes.length = 0;
    const commits = stream.stats.commits;
    tc.setTime(2050 * DAY); // needs later.bsp; its trail also crosses late.bsp and next.bsp
    await settle();
    net.release('later.bsp');
    await settle();
    expect(tc.et).toBe(2050 * DAY); // shown at once
    net.release('next.bsp');
    await settle();
    expect(calls.bakes).toHaveLength(1);
    net.release('late.bsp');
    await settle();
    expect(stream.residency.loaded).toEqual(expect.arrayContaining(['next.bsp', 'late.bsp', 'later.bsp']));
    expect(calls.bakes).toHaveLength(2);
    expect(stream.stats.commits - commits).toBe(2);
    stream.dispose();
  });

  it('does not wait long for a slow file to add those that are here', async () => {
    const { net, tc, stream } = await primed([], {}, 1900);
    tc.setTime(2050 * DAY);
    await settle();
    net.release('later.bsp');
    await settle();
    net.release('next.bsp');
    await settle();
    expect(stream.residency.loaded).not.toContain('next.bsp');
    await new Promise((r) => setTimeout(r, 450));
    expect(stream.residency.loaded).toContain('next.bsp');
    expect(stream.residency.state('late.bsp')).toBe('pending');
    stream.dispose();
  });

  it('goes back to where it was without another download', async () => {
    const { net, tc, stream } = await primed();
    tc.setTime(1050 * DAY);
    await settle();
    net.release('late.bsp');
    await settle();
    expect(stream.residency.loaded).not.toContain('early.bsp');
    tc.setTime(60 * DAY);
    await settle();
    expect(tc.et).toBe(60 * DAY);
    expect(net.requested.filter((n) => n === 'early.bsp')).toHaveLength(1);
    expect(stream.stats.reused).toBe(1);
    stream.dispose();
  });

  it('defers planning while a drag sweeps across unloaded time, and plans where it rests', async () => {
    const { net, tc } = await primed();
    for (const d of [300, 600, 900]) tc.setTime(d * DAY);
    tc.setTime(1050 * DAY);
    await settle();
    expect(net.requested).not.toContain('late.bsp');
    await new Promise((r) => setTimeout(r, 200));
    expect(net.requested).toContain('late.bsp');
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

  it('hides the scene when a furnish fails after older files were unloaded, and recovers on retry', async () => {
    const { net, tc, stream, calls } = await primed([], { failFurnish: 'late.bsp' });
    tc.setTime(1050 * DAY);
    await settle();
    net.release('late.bsp'); // unloads early.bsp, then late.bsp is rejected
    await settle();
    expect(tc.et).toBe(50 * DAY);
    expect(stream.isReady(50 * DAY)).toBe(false);
    expect(stream.displayValid).toBe(false);
    expect(calls.hidden).toEqual([true]);
    stream.retry();
    await settle();
    net.release('late.bsp');
    await settle();
    expect(tc.et).toBe(1050 * DAY);
    expect(stream.displayValid).toBe(true);
    expect(calls.hidden).toEqual([true, false]);
  });

  it('resets to a cleared pool after an unload throws, hiding the scene until it is served again', async () => {
    const log: string[] = [];
    const { net, tc, stream, calls } = await primed(log, { failUnload: 'early.bsp' });
    tc.setTime(1050 * DAY);
    await settle();
    net.release('late.bsp');
    await settle();
    expect(stream.residency.resets).toBe(1);
    expect(log).toContain('clear');
    expect(stream.residency.loaded).toEqual([]);
    expect(tc.et === 50 * DAY && !stream.displayValid).toBe(true);
    for (const n of ['naif.tls', 'late.bsp']) net.release(n);
    await settle();
    expect(tc.et).toBe(1050 * DAY);
    expect(stream.displayValid).toBe(true);
    expect(calls.hidden).toEqual([true, false]);
  });

  it('refuses everything once a reset cannot even clear the pool', async () => {
    const { net, tc, stream } = await primed([], { failUnload: 'early.bsp', failClear: true });
    tc.setTime(1050 * DAY);
    await settle();
    net.release('late.bsp');
    await settle();
    expect(stream.residency.broken).toBeTruthy();
    expect(stream.isReady(50 * DAY)).toBe(false);
    expect(stream.isReady(1050 * DAY)).toBe(false);
    expect(stream.displayValid).toBe(false);
    tc.setTime(60 * DAY);
    expect(tc.et).toBe(50 * DAY);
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

describe('prepared (gzipped) kernels', () => {
  afterEach(() => vi.unstubAllGlobals());

  async function fetchOne(served: Uint8Array, entry: Partial<ManifestKernel>) {
    vi.stubGlobal('fetch', async () => new Response(served as Uint8Array<ArrayBuffer>));
    const held = new Map<string, Uint8Array>();
    const spice = {
      frames: { furnish: (n: string, b: Uint8Array) => held.set(n, b), kernelBytes: (n: string) => held.get(n)!, clearAll: () => held.clear() },
      unload: (n: string) => held.delete(n),
    } as unknown as HeritageSpice;
    const m = parseKernelManifest({
      schema: KERNEL_MANIFEST_SCHEMA,
      catalog: 'c.json',
      kernels: [{ order: 0, name: 'k.bsp', url: 'k.bsp.gz', kind: 'SPK', residency: 'baseline', bytes: 4, ...entry }],
    });
    const stream = new KernelStreaming(spice, m, { manifestUrl: 'http://x/m.json', trajectoryWindows: [] });
    let error: unknown = null;
    await stream.prime(0, () => {}).catch((e) => (error = e));
    return { held, stream, error };
  }

  it('gunzips a .gz kernel, furnishes the decoded bytes and counts both sizes', async () => {
    const { gzipSync } = await import('node:zlib');
    const { createHash } = await import('node:crypto');
    const raw = new Uint8Array([1, 2, 3, 4]);
    const gz = new Uint8Array(gzipSync(raw));
    const { held, stream, error } = await fetchOne(gz, { transferBytes: gz.length, sha256: createHash('sha256').update(raw).digest('hex') });
    expect(error).toBeNull();
    expect([...held.get('k.bsp')!]).toEqual([1, 2, 3, 4]);
    expect(stream.stats.fetchedBytes).toBe(4);
    expect(stream.stats.transferredBytes).toBe(gz.length);
  });

  it('uses bytes a server already decoded as they are, never gunzipping twice', async () => {
    const { held, error } = await fetchOne(new Uint8Array([9, 8, 7, 6]), {});
    expect(error).toBeNull();
    expect([...held.get('k.bsp')!]).toEqual([9, 8, 7, 6]);
  });

  it('refuses decoded bytes whose sha256 does not match the manifest', async () => {
    const { gzipSync } = await import('node:zlib');
    const { held, stream } = await fetchOne(new Uint8Array(gzipSync(new Uint8Array([1, 2, 3, 4]))), { sha256: '0'.repeat(64) });
    expect(held.has('k.bsp')).toBe(false);
    expect(stream.residency.state('k.bsp')).toBe('failed');
  });
});

// ── A cold instrument-boresight viewpoint (#486 review) ──

import { viewpointAttitudeFrames, viewpointReadiness } from './streamed-attitude';

describe('a cold instrument-boresight viewpoint', () => {
  afterEach(() => vi.unstubAllGlobals());

  const fk = [
    'KPL/FK', '\\begindata',
    "FRAME_LRO_SC_BUS = -85000", 'FRAME_-85000_NAME = \'LRO_SC_BUS\'', 'FRAME_-85000_CLASS = 3', 'FRAME_-85000_CLASS_ID = -85000',
    "FRAME_LRO_LROCNACL = -85600", 'FRAME_-85600_NAME = \'LRO_LROCNACL\'', 'FRAME_-85600_CLASS = 3', 'FRAME_-85600_CLASS_ID = -85600',
    '\\begintext', '',
  ].join('\n');

  async function lro() {
    const kernel = (order: number, name: string, kind: ManifestKernel['kind'], residency: ManifestKernel['residency'], extra: Partial<ManifestKernel> = {}): ManifestKernel =>
      ({ order, name, url: name, kind, residency, bytes: 4, ...extra });
    const coverage = parseKernelManifest({
      schema: KERNEL_MANIFEST_SCHEMA, catalog: 'lro.json',
      kernels: [
        kernel(0, 'naif.tls', 'LSK', 'baseline'),
        kernel(1, 'lro.tf', 'FK', 'baseline', { bytes: new TextEncoder().encode(fk).byteLength }),
        kernel(2, 'lro.bsp', 'SPK', 'temporal', { coverage: [[0, 100 * DAY]] }),
        kernel(3, 'bus.bc', 'CK', 'temporal', { coverage: [[0, 100 * DAY]], ck: [{ id: -85000, refs: [1] }] }),
        kernel(4, 'nac.bc', 'CK', 'temporal', { coverage: [[0, 100 * DAY]], ck: [{ id: -85600, refs: [-85000] }] }),
      ],
    });
    const net = controlledFetch();
    const attitude = { frames: ['LRO_SC_BUS'], framePrefixes: ['LRO_'], bodies: ['LRO'] };
    const stream = new KernelStreaming(fakeSpice([]), coverage, { manifestUrl: 'http://x/m.json', trajectoryWindows: [], attitude });
    const ready = stream.prime(50 * DAY, () => {});
    await settle();
    net.release('naif.tls');
    net.release('lro.tf', new Response(fk));
    net.release('lro.bsp');
    await ready;
    const tc = new TimeController(50 * DAY);
    stream.attach(scene(tc, { bakes: [], hidden: [] }));
    return { net, stream, attitude };
  }

  it('resolves the boresight frames and waits for, and plans, their own CKs rather than only the bus', async () => {
    const { net, stream, attitude } = await lro();
    try {
      const boresight = { name: 'LROC NAC: along the boresight', center: 'LRO', distance: 0.012,
        from: { kind: 'axis', axis: '-Z', frame: 'LRO_LROCNACL' }, up: { kind: 'axis', axis: '-Y', frame: 'LRO_LROCNACL' } } as const;
      const frames = viewpointAttitudeFrames(attitude, boresight);
      expect(frames).toEqual(['LRO_LROCNACL']);
      // Cold: nothing has asked for any attitude, so no CK is planned or loaded.
      expect(net.requested.filter(n => n.endsWith('.bc'))).toEqual([]);
      expect(viewpointReadiness(stream, 50 * DAY, frames)).toBe('pending');
      await settle();
      // Asking planned the camera's CK and the bus CK its segments are relative to.
      expect(net.requested).toEqual(expect.arrayContaining(['nac.bc', 'bus.bc']));
      net.release('bus.bc');
      await settle();
      // The bus alone does not make the boresight view ready.
      expect(viewpointReadiness(stream, 50 * DAY, frames)).toBe('pending');
      net.release('nac.bc');
      await settle();
      expect(viewpointReadiness(stream, 50 * DAY, frames)).toBe('ready');
    } finally {
      stream.dispose();
    }
  });

  it('would report ready on the bus alone, with the camera CK never requested (the old check)', async () => {
    const { net, stream, attitude } = await lro();
    try {
      expect(viewpointReadiness(stream, 50 * DAY, attitude.frames)).toBe('pending');
      await settle();
      net.release('bus.bc');
      await settle();
      expect(viewpointReadiness(stream, 50 * DAY, attitude.frames)).toBe('ready');
      expect(net.requested).not.toContain('nac.bc');
    } finally {
      stream.dispose();
    }
  });

  it('keeps a manifest without CK structure records (older Cassini publications) on every CK', async () => {
    const { net, stream, tc } = await primed();
    try {
      tc.setTime(1050 * DAY);
      await settle();
      net.release('late.bsp');
      await settle();
      expect(stream.structuresFor(['CASSINI_ISS_NAC'])).toBeNull();
      expect(viewpointReadiness(stream, 1050 * DAY, ['CASSINI_ISS_NAC'])).toBe('pending');
      net.release('late.bc');
      net.release('late-overlap.bc');
      await settle();
      expect(viewpointReadiness(stream, 1050 * DAY, ['CASSINI_ISS_NAC'])).toBe('ready');
      expect(stream.residency.loaded).toEqual(expect.arrayContaining(['late.bc', 'late-overlap.bc']));
    } finally {
      stream.dispose();
    }
  });

  it('keeps body-fixed views on the configured frames and inertial views free of attitude', () => {
    const attitude = { frames: ['LRO_SC_BUS'], framePrefixes: ['LRO_'], bodies: ['LRO'] };
    expect(viewpointAttitudeFrames(attitude, { name: 'Track LRO', center: 'LRO', distance: 500 })).toEqual(['LRO_SC_BUS']);
    expect(viewpointAttitudeFrames(attitude, { name: 'Inertial', center: 'LRO', frame: 'J2000', distance: 1 })).toBeNull();
    expect(viewpointAttitudeFrames(attitude, { name: 'Moon', center: 'Moon', distance: 6000 })).toBeNull();
    expect(viewpointAttitudeFrames({ frames: [], framePrefixes: [], bodies: ['LRO'] }, { name: 'Body-fixed', center: 'LRO', distance: 1 })).toEqual([]);
  });
});
