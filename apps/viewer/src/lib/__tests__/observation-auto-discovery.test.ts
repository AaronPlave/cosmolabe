import { describe, expect, it, vi } from 'vitest';
import type { ArchiveObservation } from '@cosmolabe/interop';
import type { ObservationArchiveDetails, ObservationArchiveProvider, ObservationArchiveQuery } from '../../embed-api';
import { AUTO_LIMITS, AutoDiscovery, supportsAutoDiscovery, type AutoDiscoveryHost, type AutoUserAction } from '../observation-auto-discovery';

/** Times are plain seconds: `utc` and the records both carry ET as text. */
const shot = (id: string, start: number, target = 'Rhea', seconds = 1): ArchiveObservation =>
  ({ id, archive: 'Fixture', target, startTime: String(start), stopTime: String(start + seconds), timeSystem: 'UTC' });

const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

function setup(records: ArchiveObservation[], options: {
  provider?: Partial<ObservationArchiveProvider>; scene?: string[]; pageSize?: number; et?: number; rate?: number; playing?: boolean;
  inspect?: (record: ArchiveObservation, signal: AbortSignal) => Promise<ObservationArchiveDetails>;
} = {}) {
  const clock = { et: options.et ?? 0, rate: options.rate ?? 60, playing: options.playing ?? true, minEt: -1e6, maxEt: 1e6 };
  let now = 0;
  const log: string[] = [];
  /** One per product check. */
  const signals: AbortSignal[] = [];
  const placed = new Map<string, { id: string; image: { startEt: number; endEt: number; drawn: boolean } | null; footprint: boolean }>();
  const user = new Map<string, AutoUserAction>();
  const scene = new Set(options.scene);
  const kept: string[] = [];
  let images = true;
  let inUse = '';
  const peak = { placed: 0, images: 0, drawn: 0 };
  const search = vi.fn(async (q: ObservationArchiveQuery, _signal: AbortSignal) => {
    log.push(`search ${q.start}`);
    const hits = records.filter(r => Number(r.stopTime) >= Number(q.start) && Number(r.startTime) <= Number(q.end) &&
      (q.allTargets || r.target === q.target));
    const page = options.pageSize ?? 24;
    return { records: hits.slice(q.offset, q.offset + page), total: hits.length, more: q.offset + page < hits.length };
  });
  const inspect = vi.fn(options.inspect ?? (async () => ({ availability: { surface: 'image', replay: 'none' } }) as ObservationArchiveDetails));
  const provider: ObservationArchiveProvider = {
    id: 'fixture', name: 'Fixture', targets: ['Rhea', 'Dione'], defaults: { target: 'Rhea' }, supportsAllTargets: true, search,
    ...options.provider, inspect: (r, signal) => { signals.push(signal); log.push(`inspect ${r.id}`); return inspect(r, signal); },
  };
  const host: AutoDiscoveryHost = {
    clock: () => ({ ...clock }), now: () => now, utc: String,
    window: r => ({ startEt: Number(r.startTime), endEt: Number(r.stopTime) }),
    target: () => 'Rhea', canPlace: r => r.target === 'Rhea' || r.target === 'Dione',
    sceneProducts: () => new Set(scene), imagesAllowed: () => images, inUse: name => name === inUse,
    async place(r, details) {
      const surface = details.availability?.surface === 'image' ? 'image' as const : 'footprint' as const;
      placed.set(`auto:${r.id}`, { id: r.id, image: null, footprint: false });
      return { name: `auto:${r.id}`, surface };
    },
    release: (r, name) => { log.push(`release ${r.id}`); placed.delete(name); },
    keep: (r, name) => { kept.push(r.id); scene.add(r.id); placed.delete(name); return true; },
    userAction: name => user.get(name) ?? null,
    setImage: (name, display) => { placed.get(name)!.image = display; return !!display; },
    setFootprint: (name, shown) => { placed.get(name)!.footprint = shown; },
  };
  const discovery = new AutoDiscovery(provider, host);
  const update = async () => {
    const snapshot = discovery.update();
    const held = [...placed.values()].filter(p => p.image);
    peak.placed = Math.max(peak.placed, placed.size);
    peak.images = Math.max(peak.images, held.length);
    peak.drawn = Math.max(peak.drawn, visible().length);
    await flush();
    return snapshot;
  };
  const visible = () => [...placed.values()].filter(({ image, footprint }) =>
    footprint || image?.drawn && clock.et >= image.startEt && clock.et <= image.endEt).map(p => p.id).sort();
  /** Advance wall time in the viewer's 250 ms ticks; the clock moves with it while playing. */
  const run = async (seconds: number, each?: () => void) => {
    let snapshot = discovery.update();
    for (let t = 0; t < seconds; t += 0.25) {
      now += 250;
      if (clock.playing) clock.et += clock.rate / 4;
      snapshot = await update();
      each?.();
    }
    return snapshot;
  };
  return { clock, log, signals, placed, user, scene, kept, peak, search, inspect, discovery, provider, visible, run, update,
    images: (on: boolean) => { images = on; }, use: (name: string) => { inUse = name; }, wait: (ms: number) => { now += ms; } };
}

describe('automatic archive discovery', () => {
  it('finds and draws exposures of several targets as playback reaches them', async () => {
    const t = setup([shot('rhea-1', 600), shot('dione-1', 1200, 'Dione'), shot('rhea-2', 2400)]);
    const seen = new Map<string, number>();
    await t.run(45, () => { for (const id of t.visible()) if (!seen.has(id)) seen.set(id, t.clock.et); });
    expect([...seen.keys()]).toEqual(['rhea-1', 'dione-1', 'rhea-2']);
    // Never before the shutter opens, and within one tick of playback after it does.
    for (const [id, start] of [['rhea-1', 600], ['dione-1', 1200], ['rhea-2', 2400]] as const) {
      expect(seen.get(id)! - start).toBeGreaterThanOrEqual(0);
      expect(seen.get(id)! - start).toBeLessThanOrEqual(15);
    }
    expect(t.search.mock.calls.every(([q]) => q.allTargets)).toBe(true);
    expect(t.inspect).toHaveBeenCalledTimes(3);
  });

  it('searches in the playback direction, and reaches the same exposures in reverse', async () => {
    const t = setup([shot('a', -600), shot('b', -3000)], { et: 60, rate: -60 });
    const seen: string[] = [];
    await t.run(60, () => { for (const id of t.visible()) if (!seen.includes(id)) seen.push(id); });
    expect(seen).toEqual(['a', 'b']);
    const starts = t.search.mock.calls.map(([q]) => Number(q.start));
    expect(starts.slice(0, 3)).toEqual([0, -1800, -3600]);
  });

  it('holds a brief image after the shutter closes only when asked, without changing its times', async () => {
    const t = setup([shot('a', 100, 'Rhea', 1)], { et: 0, playing: false, rate: 10 });
    await t.run(4);
    t.clock.et = 100.5;
    let snapshot = await t.run(1);
    expect(t.visible()).toEqual(['a']);
    expect(snapshot.rows[0]).toMatchObject({ phase: 'open', shown: true, startEt: 100, endEt: 101 });
    t.clock.et = 101 + 6 * 10 - 1;
    snapshot = await t.run(1);
    expect(snapshot.rows[0]).toMatchObject({ phase: 'held', shown: true, startEt: 100, endEt: 101 });
    t.discovery.hold = false;
    snapshot = await t.run(1);
    expect(t.visible()).toEqual([]);
    expect(snapshot.rows[0]).toMatchObject({ phase: 'past', shown: false });
    // In reverse the hold follows the other edge.
    t.discovery.hold = true;
    t.clock.rate = -10;
    t.clock.et = 99;
    await t.run(1);
    expect(t.visible()).toEqual(['a']);
  });

  it('caps the hold in mission time', async () => {
    const t = setup([shot('a', 0)], { et: 0, rate: 1000, playing: false });
    await t.run(4);
    expect(t.placed.get('auto:a')!.image!.endEt).toBe(1 + AUTO_LIMITS.maxHoldSeconds);
  });

  it('pauses with a finite amount of work and repeats none of it', async () => {
    const t = setup([shot('a', 30), shot('b', 5000)], { et: 900, playing: false });
    t.clock.et = 20;
    await t.run(20);
    const calls = [t.search.mock.calls.length, t.inspect.mock.calls.length];
    expect(calls[1]).toBe(1); // b is far from a paused clock
    expect((await t.run(120)).status).toBe('ready');
    expect([t.search.mock.calls.length, t.inspect.mock.calls.length]).toEqual(calls);
  });

  it('aborts what a seek leaves behind, waits for the clock to settle, and reuses what it knows', async () => {
    const t = setup([shot('near', 60), shot('far', 90_060)], { playing: false, inspect: (record, signal) => record.id === 'near'
      ? new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason as Error)))
      : Promise.resolve({ availability: { surface: 'image', replay: 'none' } }) });
    await t.run(4);
    expect(t.log).toContain('inspect near');
    const pending = t.signals.at(-1)!;
    expect(pending.aborted).toBe(false);
    // Scrub: a jump on every tick. Nothing is asked of the archive until it stops.
    const searches = t.search.mock.calls.length;
    for (let i = 1; i <= 9; i++) { t.clock.et = i * 10_000; await t.run(0.25); }
    expect(pending.aborted).toBe(true);
    expect(t.search.mock.calls.length).toBe(searches);
    const snapshot = await t.run(6);
    expect(snapshot.rows.map(r => r.id)).toEqual(['far']);
    expect(snapshot.rows[0]!.result).toBe('image');
    expect(snapshot.metrics.failures).toBe(0);
    // Back again: the metadata is still known.
    const after = t.search.mock.calls.length;
    t.clock.et = 0;
    expect((await t.run(3)).rows.map(r => r.id)).toContain('near');
    expect(t.search.mock.calls.length).toBe(after);
  });

  it('discards an answer that arrives after its request was abandoned', async () => {
    let answer!: (value: Awaited<ReturnType<ObservationArchiveProvider['search']>>) => void;
    const t = setup([], { playing: false, provider: { search: () => new Promise(resolve => { answer = resolve; }) } });
    await t.run(0.5);
    const late = answer;
    t.clock.et = 50_000;
    await t.run(1);
    late({ records: [shot('late', 50_000)], total: 1, more: false });
    await flush();
    expect((await t.run(0.25)).rows).toEqual([]);
  });

  it('stays within its geometry, image and draw budgets where exposures are dense and overlap', async () => {
    const t = setup(Array.from({ length: 90 }, (_, i) => shot(`d${i}`, 60 + i * 20, i % 2 ? 'Rhea' : 'Dione', 40)), { rate: 20 });
    const snapshot = await t.run(60);
    expect(t.peak.placed).toBeLessThanOrEqual(AUTO_LIMITS.geometry);
    expect(t.peak.images).toBe(AUTO_LIMITS.images);
    expect(t.peak.drawn).toBe(AUTO_LIMITS.drawn);
    expect(snapshot.metrics.placed).toBeLessThanOrEqual(AUTO_LIMITS.geometry);
    // One product check at a time, spaced out: far fewer than the archive offered.
    expect(t.inspect.mock.calls.length).toBeLessThanOrEqual(60 / (AUTO_LIMITS.inspectIntervalMs / 1000) + 1);
    // Overlapping search buckets do not list or check an exposure twice.
    expect(new Set(t.inspect.mock.calls.map(([r]) => r.id)).size).toBe(t.inspect.mock.calls.length);
  });

  it('reads a bounded number of pages and says when there is more', async () => {
    const t = setup(Array.from({ length: 200 }, (_, i) => shot(`p${i}`, i * 5)), { playing: false, et: 900 });
    const snapshot = await t.run(12);
    expect(t.search).toHaveBeenCalledTimes(AUTO_LIMITS.pagesPerBucket);
    expect(snapshot).toMatchObject({ truncated: true, status: 'ready' });
  });

  it('does not chase exposures it cannot check in time, and stops asking when playback is too fast', async () => {
    const slow = () => new Promise<ObservationArchiveDetails>(resolve => { waiting.push(resolve); });
    const waiting: ((d: ObservationArchiveDetails) => void)[] = [];
    const t = setup(Array.from({ length: 60 }, (_, i) => shot(`s${i}`, 100 + i * 100)), { rate: 600, inspect: slow });
    await t.run(3);
    // The default estimate is 2.5 s of wall time: 1500 s of mission time ahead, less the hold.
    const first = t.inspect.mock.calls[0]![0];
    expect(Number(first.startTime)).toBeGreaterThan(t.clock.et - 600);
    t.clock.rate = AUTO_LIMITS.maxRate * 10;
    const calls = t.search.mock.calls.length;
    const snapshot = await t.run(5);
    expect(snapshot.status).toBe('too-fast');
    expect(t.search.mock.calls.length).toBe(calls);
  });

  it('keeps photo-only products listed with the reason, and never checks or places them', async () => {
    const t = setup([shot('clouds', 30, 'Saturn'), shot('gone', 40, 'Phoebe'), shot('miss', 50)], {
      playing: false,
      provider: { availability: r => r.id === 'clouds' ? { surface: 'none', replay: 'none', projectionReason: 'Clouds are not a surface.' } : { surface: 'unverified', replay: 'none' } },
      inspect: async () => ({ availability: { surface: 'none', replay: 'none', projectionReason: 'The field of view misses the body.' } }),
    });
    const { rows } = await t.run(6);
    expect(rows.map(r => [r.id, r.result, r.reason])).toEqual([
      ['clouds', 'photo', 'Saturn is not in this scene.'], ['gone', 'photo', 'Phoebe is not in this scene.'], ['miss', 'photo', 'The field of view misses the body.'],
    ]);
    expect(t.inspect).toHaveBeenCalledTimes(1);
    expect(t.placed.size).toBe(0);
  });

  it('shows a footprint-only product as a footprint while its exposure is on', async () => {
    const t = setup([shot('nac', 100, 'Rhea', 10)], { playing: false, et: 50,
      inspect: async () => ({ availability: { surface: 'footprint', replay: 'none' } }) });
    await t.run(4);
    expect(t.placed.get('auto:nac')).toMatchObject({ image: null, footprint: false });
    t.clock.et = 105;
    expect((await t.run(1)).rows[0]).toMatchObject({ result: 'footprint', shown: true });
    expect(t.placed.get('auto:nac')!.footprint).toBe(true);
  });

  it('backs off when the archive fails, then recovers', async () => {
    let broken = true;
    const t = setup([shot('a', 30)], { playing: false });
    const good = t.search.getMockImplementation()!;
    t.search.mockImplementation((q, s) => broken ? Promise.reject(new Error('HTTP 503')) : good(q, s));
    const snapshot = await t.run(60);
    // 2, 4, 8, 16, 32 s apart, not every 1.5 s.
    expect(t.search.mock.calls.length).toBeLessThanOrEqual(6);
    expect(snapshot).toMatchObject({ status: 'backoff', message: 'HTTP 503' });
    broken = false;
    expect((await t.run(70)).rows[0]).toMatchObject({ id: 'a', result: 'image' });
  });

  it('gives up on a product check after two attempts, and on a request that never answers', async () => {
    const t = setup([shot('bad', 30)], { playing: false, inspect: async () => { throw new Error('Label unreadable'); } });
    expect((await t.run(30)).rows[0]).toMatchObject({ result: 'failed', reason: 'Label unreadable' });
    expect(t.inspect).toHaveBeenCalledTimes(AUTO_LIMITS.attempts);
    const hung = setup([shot('a', 30)], { playing: false, inspect: () => new Promise(() => {}) });
    await hung.run(3);
    const signal = hung.signals.at(-1)!;
    const snapshot = await hung.run(61);
    expect(signal.aborted).toBe(true);
    expect(snapshot.metrics.failures).toBe(1);
  });

  it('never re-shows what the user hid or removed, and leaves the user’s own records alone', async () => {
    const t = setup([shot('a', 10), shot('b', 20), shot('mine', 30)], { playing: false, scene: ['mine'] });
    await t.run(5);
    expect([...t.placed.keys()].sort()).toEqual(['auto:a', 'auto:b']);
    t.user.set('auto:a', 'hidden');
    let snapshot = await t.run(5);
    expect([...t.placed.keys()]).toEqual(['auto:b']);
    expect(snapshot).toMatchObject({ dismissed: 1 });
    // Taking the user's own copy out does not bring it back automatically.
    t.scene.delete('mine');
    snapshot = await t.run(5);
    expect(snapshot.rows.map(r => r.id)).toEqual(['b']);
    expect(snapshot.dismissed).toBe(2);
    t.user.clear();
    t.discovery.restoreDismissed();
    expect((await t.run(5)).rows.map(r => r.id)).toEqual(['a', 'b', 'mine']);
  });

  it('hands a kept record to the user, who still has it after discovery stops', async () => {
    const t = setup([shot('a', 10), shot('b', 20)], { playing: false });
    await t.run(5);
    expect(t.discovery.keep('a')).toBe('auto:a');
    t.user.set('auto:b', 'kept'); // pinned or shown persistently from elsewhere
    await t.run(1);
    expect(t.kept).toEqual(['a', 'b']);
    t.discovery.stop();
    expect(t.log.filter(entry => entry.startsWith('release'))).toEqual([]);
  });

  it('releases everything and aborts its request when stopped', async () => {
    const t = setup([shot('a', 10), shot('b', 20)], { playing: false, inspect: (r, signal) => r.id === 'a'
      ? Promise.resolve({ availability: { surface: 'image', replay: 'none' } })
      : new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason as Error))) });
    await t.run(4);
    expect(t.placed.size).toBe(1);
    t.discovery.stop();
    await flush();
    expect(t.placed.size).toBe(0);
    expect(t.signals.at(-1)!.aborted).toBe(true);
  });

  it('does not take away the record the user has selected', async () => {
    const t = setup([shot('a', 10)], { playing: false });
    await t.run(3);
    t.use('auto:a');
    t.clock.et = 20_000;
    await t.run(3);
    expect([...t.placed.keys()]).toEqual(['auto:a']);
    t.use('');
    await t.run(1);
    expect(t.placed.size).toBe(0);
  });

  it('holds no pixels while surface images are off for the scene', async () => {
    const t = setup([shot('a', 10)], { playing: false });
    t.images(false);
    await t.run(4);
    expect(t.placed.get('auto:a')).toMatchObject({ image: null });
    t.images(true);
    await t.run(1);
    expect(t.placed.get('auto:a')!.image).not.toBeNull();
  });

  it('searches one target at a time when the provider cannot search them all', async () => {
    const t = setup([shot('r', 10), shot('d', 20, 'Dione')], { playing: false, provider: { supportsAllTargets: false } });
    expect((await t.run(4)).rows.map(r => r.id)).toEqual(['r']);
    expect(t.search.mock.calls[0]![0]).toMatchObject({ target: 'Rhea' });
    expect(t.search.mock.calls[0]![0].allTargets).toBeUndefined();
    expect(supportsAutoDiscovery({ ...t.provider, needsRegion: true })).toBe(false);
  });
});
