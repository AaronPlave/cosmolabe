/**
 * The streaming driver, the full Cassini mission manifest and the inspector's
 * answer, with the clock held still (#43 review): pointing goes from loading to
 * ready, or to failed, while paused, and the answer follows each step without
 * the clock moving. CK-only commits must re-read CK state (they used to leave
 * a paused inspector on "Loading"), and must not force SPK or trail work.
 *
 * The SPICE engine is a stand-in that answers the bus attitude where a loaded
 * bus CK covers the epoch (by the manifest's own windows); everything else is
 * the real driver, residency controller, archive index and SpiceRotation.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TimeController } from '@cosmolabe/three';
import { SpiceRotation, Universe } from '@cosmolabe/core';
import type { HeritageSpice } from '@cosmolabe/frames';
import { KernelStreaming, type StreamingScene } from './kernel-streaming';
import { parseKernelManifest, type KernelManifest } from './kernel-residency';

const DAY = 86_400;
const manifestPath = fileURLToPath(new URL('../../test-catalogs/cassini-mission.prepared.kernels.json', import.meta.url));

/** The real manifest, served as 4-byte stand-ins: same order, residency, coverage, structures and bodies. */
function cassiniManifest(): KernelManifest {
  const raw = JSON.parse(readFileSync(manifestPath, 'utf8'));
  return parseKernelManifest({
    ...raw,
    kernels: raw.kernels.map((k: Record<string, unknown>) => ({ ...k, url: k.name, bytes: 4, transferBytes: undefined, sha256: undefined })),
  });
}

/** fetch() whose responses the test releases by kernel name; `fail` answers 404. */
function network() {
  const waiting = new Map<string, ((r: Response) => void)[]>();
  vi.stubGlobal('fetch', (url: string, init?: { signal?: AbortSignal }) => new Promise<Response>((resolve, reject) => {
    const name = decodeURIComponent(new URL(url).pathname.split('/').pop()!);
    waiting.set(name, [...(waiting.get(name) ?? []), resolve]);
    init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  }));
  const answer = (name: string, response: () => Response) => {
    for (const r of waiting.get(name) ?? []) r(response());
    waiting.delete(name);
  };
  return {
    waiting: () => [...waiting.keys()],
    release: (name: string) => answer(name, () => new Response(new Uint8Array(4))),
    fail: (name: string) => answer(name, () => new Response(null, { status: 404 })),
  };
}

function standInSpice(manifest: KernelManifest) {
  const loaded = new Map<string, Uint8Array>();
  const ck = manifest.kernels.filter((k) => k.kind === 'CK');
  const windowsOf = (name: string) => (manifest.kernels.find((k) => k.name === name)?.coverage ?? []).map(([start, end]) => ({ start, end }));
  return {
    frames: {
      furnish: (n: string, b: Uint8Array) => { loaded.set(n, b); },
      kernelBytes: (n: string) => loaded.get(n)!,
      clearAll: () => loaded.clear(),
    },
    unload: (n: string) => { loaded.delete(n); },
    frameInfo: (name: string) => (name === 'CASSINI_SC_COORD' ? { id: -82000, center: -82, frameClass: 3, classId: -82000 } : null),
    ckSources: (id: number) => ck.filter((k) => loaded.has(k.name) && k.structures?.includes(id)).map((k) => ({ kernel: k.name, coverage: windowsOf(k.name) })),
    spkSourceIndex: () => new Map(),
    pxform: (_from: string, _to: string, et: number) => {
      const covered = ck.some((k) => loaded.has(k.name) && (k.coverage ?? []).some(([s, e]) => et >= s && et <= e));
      if (!covered) throw Object.assign(new Error('insufficient information available to transform'), { shortMessage: 'SPICE(NOFRAMECONNECT)' });
      return [1, 0, 0, 0, 1, 0, 0, 0, 1];
    },
  } as unknown as HeritageSpice;
}

const settle = () => new Promise((r) => setTimeout(r, 0));
/** onBufferChange is throttled to every 200 ms. */
const throttle = () => new Promise((r) => setTimeout(r, 250));

describe('streamed Cassini pointing while the clock is held', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('goes loading, then ready, then failed, with the paused answer following every step', async () => {
    const manifest = cassiniManifest();
    const spice = standInSpice(manifest);
    const net = network();
    const stream = new KernelStreaming(spice, manifest, { manifestUrl: 'http://x/cassini.json', trajectoryWindows: [] });
    const universe = new Universe(spice as never);
    const rotation = new SpiceRotation(spice as never, 'CASSINI_SC_COORD', 'J2000');

    // Three tour epochs, each inside a bus CK window, years apart.
    const bus = manifest.kernels.filter((k) => k.kind === 'CK' && k.structures?.includes(-82000));
    const at = (year: number) => {
      const k = bus.find((c) => c.coverage![0]![0] > (year - 2000) * 365.25 * DAY)!;
      const [s, e] = k.coverage![0]!;
      return (s + e) / 2;
    };
    const [e1, e2, e3] = [at(2005), at(2008), at(2011)];

    // Answer every request (baseline and the first view's files) until the first view is up.
    let releasing = true;
    const pump = (async () => { while (releasing) { for (const n of net.waiting()) net.release(n); await settle(); } })();
    await stream.prime(e1, () => {});
    releasing = false;
    await pump;

    const calls = { frames: 0, kernels: 0, bakes: 0 };
    const tc = new TimeController(e1);
    const scene: StreamingScene = {
      timeController: tc,
      kernelsChanged: () => { calls.kernels++; universe.invalidateKernelPool(); },
      trajectoriesChanged: () => { calls.bakes++; return 0; },
      framesChanged: () => { calls.frames++; universe.invalidateFrameKernels(); },
      formatEt: (et) => String(et),
    };
    stream.attach(scene);
    let bufferChanges = 0;
    stream.onBufferChange(() => { bufferChanges++; });
    // The manifest records CK base frames, so CKs are planned only while something
    // asks for a frame they serve (#457). The loader's attitude guard asks on every
    // pointing query; this scene has no guard, so ask for the bus frame here.
    stream.attitudeReadiness(e1, ['CASSINI_SC_COORD']);

    // Seek to e2, letting positions and text kernels in but holding the bus CK.
    tc.setTime(e2);
    for (let i = 0; i < 40 && tc.et !== e2; i++) {
      for (const n of net.waiting()) if (manifest.kernels.find((k) => k.name === n)?.kind !== 'CK') net.release(n);
      await settle();
    }
    expect(tc.et).toBe(e2);
    tc.pause();
    const heldCk = net.waiting().filter((n) => bus.some((k) => k.name === n));
    expect(heldCk.length).toBeGreaterThan(0);
    // The bus CKs that cover e2: what the CK-only commit must bring in.
    const coveringE2 = bus.filter((k) => k.coverage!.some(([s, e]) => e2 >= s && e2 <= e)).map((k) => k.name);
    expect(heldCk).toEqual(expect.arrayContaining(coveringE2));
    expect(rotation.availabilityAt(e2)).toMatchObject({ available: false, reason: 'pending' });
    expect(rotation.kernels?.map((k) => k.kernel) ?? []).not.toEqual(expect.arrayContaining(coveringE2));

    // The CK lands while paused: a CK-only commit. The answer is ready at the same epoch,
    // the inspector is told (buffer change), and no SPK or trail work is forced.
    const before = { ...calls, buffer: bufferChanges };
    for (let i = 0; i < 20 && net.waiting().length; i++) { for (const n of net.waiting()) net.release(n); await settle(); }
    await throttle();
    expect(tc.et).toBe(e2);
    expect(calls.frames).toBeGreaterThan(before.frames);
    expect(calls.kernels).toBe(before.kernels);
    expect(calls.bakes).toBe(before.bakes);
    expect(bufferChanges).toBeGreaterThan(before.buffer);
    expect(rotation.availabilityAt(e2)).toMatchObject({ available: true });
    // The rotation's cached C-kernel list was re-read on the CK-only commit.
    expect(rotation.kernels?.map((k) => k.kernel)).toEqual(expect.arrayContaining(coveringE2));

    // Seek to e3 and let its bus CK fail: positions show, pointing is load-failed (not a gap),
    // and the answer changes while paused.
    tc.setTime(e3);
    for (let i = 0; i < 40 && tc.et !== e3; i++) {
      for (const n of net.waiting()) if (manifest.kernels.find((k) => k.name === n)?.kind !== 'CK') net.release(n);
      await settle();
    }
    expect(tc.et).toBe(e3);
    tc.pause();
    expect(rotation.availabilityAt(e3).reason).toBe('pending');
    await throttle();
    const changes = bufferChanges;
    for (const n of net.waiting()) if (bus.some((k) => k.name === n)) net.fail(n);
    for (let i = 0; i < 10; i++) await settle();
    await throttle();
    expect(bufferChanges).toBeGreaterThan(changes);
    const failed = rotation.availabilityAt(e3);
    expect(failed).toMatchObject({ available: false, reason: 'load-failed' });
    expect(failed.kernels?.some((c) => c.residency === 'failed')).toBe(true);
    expect(tc.et).toBe(e3);

    // Back to e1 across residency changes: its files were evicted (not loaded, or loading once
    // asked for again) or kept; either way never a gap.
    expect(['not-loaded', 'pending', undefined]).toContain(rotation.availabilityAt(e1).available ? undefined : rotation.availabilityAt(e1).reason);
    stream.dispose();
  });
});
