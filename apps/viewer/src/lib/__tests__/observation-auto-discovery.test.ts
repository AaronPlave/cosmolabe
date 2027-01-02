import { describe, expect, it, vi } from 'vitest';
import type { ArchiveObservation } from '@cosmolabe/interop';
import type { ObservationArchiveDetails, ObservationArchiveProvider, ObservationArchiveQuery } from '../../embed-api';
import { AUTO_LIMITS, AutoDiscovery, supportsAutoDiscovery, type AutoDiscoveryHost, type AutoInterval, type AutoUserAction } from '../observation-auto-discovery';

/** Times are plain seconds: `utc` and the records both carry ET as text. */
const shot = (id: string, start: number, target = 'Rhea', seconds = 1): ArchiveObservation =>
  ({ id, archive: 'Fixture', target, startTime: String(start), stopTime: String(start + seconds), timeSystem: 'UTC' });

const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

function setup(records: ArchiveObservation[], options: {
  provider?: Partial<ObservationArchiveProvider>; scene?: string[]; pageSize?: number; et?: number; rate?: number; playing?: boolean; dismissed?: Set<string>;
  inspect?: (record: ArchiveObservation, signal: AbortSignal) => Promise<ObservationArchiveDetails>;
} = {}) {
  const clock = { et: options.et ?? 0, rate: options.rate ?? 60, playing: options.playing ?? true, minEt: -1e6, maxEt: 1e6 };
  let now = 0;
  const log: string[] = [];
  /** One per product check. */
  const signals: AbortSignal[] = [];
  const placed = new Map<string, { id: string; surface: 'image' | 'footprint'; pixels: boolean; window: AutoInterval; shutter: AutoInterval }>();
  /** Images whose pixels cannot be read. */
  const broken = new Set<string>();
  const user = new Map<string, AutoUserAction>();
  const scene = new Set(options.scene);
  const kept: [string, boolean][] = [];
  let images = true;
  let view: AutoInterval | null = null;
  let inUse = '';
  const peak = { placed: 0, images: 0 };
  const search = vi.fn(async (q: ObservationArchiveQuery, _signal: AbortSignal): ReturnType<ObservationArchiveProvider['search']> => {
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
    target: () => 'Rhea', unplaceable: r => [r.target, ...r.surfaceTargets ?? []].some(name => name === 'Rhea' || name === 'Dione') ? undefined : `${r.target} is not in this scene.`,
    visible: () => view, sceneProducts: () => new Set(scene), imagesAllowed: () => images, inUse: name => name === inUse,
    async place(r, details) {
      const surface = details.availability?.surface === 'image' ? 'image' as const : 'footprint' as const;
      placed.set(`auto:${r.id}`, { id: r.id, surface, pixels: false, window: { startEt: 1, endEt: 0 }, shutter: { startEt: 0, endEt: 0 } });
      return { name: `auto:${r.id}`, surface, epochEt: Number(r.startTime) + 0.5 };
    },
    release: (r, name) => { log.push(`release ${r.id}`); placed.delete(name); },
    keep: (r, name, show) => { kept.push([r.id, show]); scene.add(r.id); placed.delete(name); return true; },
    userAction: name => user.get(name) ?? null,
    present: (name, plan) => { Object.assign(placed.get(name)!, plan); },
    display: name => {
      const p = placed.get(name)!;
      return { image: !p.pixels ? 'pending' : broken.has(p.id) ? 'failed' : 'resident', shown: visible().includes(p.id),
        ...(broken.has(p.id) ? { message: 'Unreadable pixels' } : {}) };
    },
  };
  const discovery = new AutoDiscovery(provider, host, options.dismissed);
  const update = async () => {
    const snapshot = discovery.update();
    const held = [...placed.values()].filter(p => p.pixels);
    peak.placed = Math.max(peak.placed, placed.size);
    peak.images = Math.max(peak.images, held.length);
    await flush();
    return snapshot;
  };
  /** What the renderer draws at the clock, by the rules `ObservationProjectionLayer` applies each frame. */
  const visible = () => {
    const on = [...placed.values()].filter(p => clock.et >= p.window.startEt && clock.et <= p.window.endEt);
    const away = ({ shutter }: { shutter: AutoInterval }) => Math.max(0, shutter.startEt - clock.et, clock.et - shutter.endEt);
    return [...on.filter(p => p.surface === 'footprint'), ...on.filter(p => p.pixels && !broken.has(p.id))
      .sort((a, b) => away(a) - away(b) || b.shutter.startEt - a.shutter.startEt || (a.id < b.id ? -1 : 1)).slice(0, AUTO_LIMITS.drawn)].map(p => p.id).sort();
  };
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
  return { clock, log, signals, placed, broken, user, scene, kept, peak, search, inspect, discovery, provider, visible, run, update,
    look: (startEt: number, endEt: number) => { view = { startEt, endEt }; },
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
    expect(t.placed.get('auto:a')!.window.endEt).toBe(AUTO_LIMITS.maxHoldSeconds);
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
    expect(snapshot.metrics).toMatchObject({ resident: AUTO_LIMITS.images, drawn: AUTO_LIMITS.drawn });
    expect(snapshot.metrics.placed).toBeLessThanOrEqual(AUTO_LIMITS.geometry);
    // One product check at a time, spaced out: far fewer than the archive offered.
    expect(t.inspect.mock.calls.length).toBeLessThanOrEqual(60 / (AUTO_LIMITS.inspectIntervalMs / 1000) + 1);
    // Overlapping search buckets do not list or check an exposure twice.
    expect(new Set(t.inspect.mock.calls.map(([r]) => r.id)).size).toBe(t.inspect.mock.calls.length);
  });

  it.each([['with', true], ['without', false]])('halves a crowded window around the clock, in a bounded number of requests, %s a total', async (_, counted) => {
    // 360 in half an hour, 24 to a page.
    const t = setup(Array.from({ length: 360 }, (_, i) => shot(`p${i}`, i * 5)), { playing: false, et: 900 });
    const search = t.search.getMockImplementation()!;
    if (!counted) t.search.mockImplementation(async (q, s) => ({ ...await search(q, s), total: null }));
    const snapshot = await t.run(60);
    // The half hour, its halves, then the three quarters within reach at four pages each.
    expect(t.search.mock.calls.length).toBe(counted ? 1 + 2 + 12 : 4 + 8 + 12);
    expect(snapshot).toMatchObject({ truncated: false, status: 'ready' });
    // The latest few still held, those open, what comes next in order, then what has passed.
    expect(snapshot.rows.map(r => r.startEt - 900)).toEqual([-15, -10, -5, ...Array.from({ length: 45 }, (_, i) => i * 5), ...Array.from({ length: 12 }, (_, i) => -20 - i * 5)]);
  });

  it('says so when even the shortest window holds more than it will read', async () => {
    const t = setup(Array.from({ length: 1800 }, (_, i) => shot(`p${i}`, i / 4)), { playing: false, et: 50 });
    const snapshot = await t.run(60);
    expect(snapshot).toMatchObject({ truncated: true, status: 'ready' });
    const calls = t.search.mock.calls.length;
    expect(calls).toBeLessThanOrEqual(4 + 2 * 2 * AUTO_LIMITS.pagesPerBucket);
    await t.run(60);
    expect(t.search).toHaveBeenCalledTimes(calls);
  });

  it.each([['forward', 1], ['in reverse', -1]])('reaches every part of a crowded stretch %s, though the archive lists it oldest first', async (_, way) => {
    // 300 in each half hour: the first four pages hold only its first tenth of an hour.
    const t = setup(Array.from({ length: 600 }, (_, i) => shot(`r${i}`, i * 6)), { et: way > 0 ? -60 : 3660, rate: 20 * way });
    const seen = new Set<number>();
    await t.run(170, () => { for (const id of t.visible()) seen.add(Math.floor(Number(id.slice(1)) * 6 / 300)); });
    // Some exposure appeared in each five minutes of the hour.
    expect([...seen].sort((a, b) => a - b).slice(0, way > 0 ? 11 : undefined)).toEqual(expect.arrayContaining([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
    // 170 s of playback at most every 1.5 s, and far fewer in fact.
    expect(t.search.mock.calls.length).toBeLessThanOrEqual(45);
  });

  describe.each([['forward', 1], ['in reverse', -1]])('a dense sequence %s', (_, way) => {
    // One-second exposures every 10 s at 10x: one a second of playback, and six held at a time.
    const dense = () => setup(Array.from({ length: 60 }, (_, i) => shot(`d${String(i).padStart(2, '0')}`, 600 + i * 10)),
      { et: way > 0 ? 0 : 1801, rate: 10 * way });

    it('keeps the images just exposed on screen while the next ones load', async () => {
      const t = dense();
      let full = 0;
      let ticks = 0;
      await t.run(105, () => {
        // Well inside the sequence, the three most recent exposures are up at every tick.
        const passed = way > 0 ? t.clock.et - 600 : 1191 - t.clock.et;
        if (passed < 60 || passed > 440) return;
        ticks++;
        const latest = way > 0 ? Math.floor((t.clock.et - 600) / 10) : Math.ceil((t.clock.et - 601) / 10);
        const recent = [0, 1, 2].map(n => `d${String(latest - n * way).padStart(2, '0')}`).sort();
        if (JSON.stringify(t.visible()) === JSON.stringify(recent)) full++;
      });
      expect(ticks).toBeGreaterThan(100);
      expect(full).toBe(ticks);
      expect(t.peak.images).toBeLessThanOrEqual(AUTO_LIMITS.images);
    });

    it('shows each image only while its shutter is open when brief images are not held', async () => {
      const t = dense();
      t.discovery.hold = false;
      const seen = new Set<string>();
      const wrong: number[] = [];
      await t.run(125, () => {
        for (const id of t.visible()) {
          seen.add(id);
          const start = 600 + Number(id.slice(1)) * 10;
          if (t.clock.et < start || t.clock.et > start + 1) wrong.push(t.clock.et);
        }
      });
      expect(wrong).toEqual([]);
      expect(seen.size).toBe(60);
    });
  });

  it('holds only what is brief: an exposure longer than the hold ends with its shutter', async () => {
    const t = setup([shot('long', 100, 'Rhea', 300), shot('short', 110, 'Rhea', 20)], { playing: false, rate: 10, et: 100 });
    await t.run(4);
    // 6 s of playback at 10x is 60 s: 40 more than the short one lasted, and less than the long one did.
    expect(t.placed.get('auto:long')!.window).toEqual({ startEt: 100, endEt: 400 });
    expect(t.placed.get('auto:short')!.window).toEqual({ startEt: 110, endEt: 170 });
    expect(t.placed.get('auto:short')!.shutter).toEqual({ startEt: 110, endEt: 130 });
  });

  it('shows the images still open at a crowded moment before it loads the next ones', async () => {
    // Five long exposures open together, then ten more to come.
    const t = setup([...Array.from({ length: 5 }, (_, i) => shot(`open${i}`, 100 + i, 'Rhea', 500)),
      ...Array.from({ length: 10 }, (_, i) => shot(`next${i}`, 700 + i * 5))], { playing: false, et: 590 });
    await t.run(15);
    expect(t.visible()).toEqual(['open2', 'open3', 'open4']);
    const held = [...t.placed.values()].filter(p => p.pixels).map(p => p.id);
    expect(held).toEqual(expect.arrayContaining(['open2', 'open3', 'open4', 'next0', 'next1', 'next2']));
  });

  it('reports what the renderer has, and gives a failed image’s place to another', async () => {
    const t = setup([shot('bad', 0, 'Rhea', 50), ...Array.from({ length: 6 }, (_, i) => shot(`n${i}`, 10 + i, 'Rhea', 50))], { playing: false, et: 5 });
    t.broken.add('bad');
    const { rows, metrics } = await t.run(12);
    expect(rows.find(r => r.id === 'bad')).toMatchObject({ result: 'image', image: 'failed', shown: false, reason: 'Unreadable pixels' });
    expect(rows.find(r => r.id === 'n0')).toMatchObject({ result: 'image', image: 'resident', shown: false });
    expect(metrics).toMatchObject({ placed: 7, resident: 6, drawn: 0 });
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

  it('checks and shows an exposure aimed elsewhere that has a scene body in view, once, and names both', async () => {
    const sky = { ...shot('sky', 20, 'Sky'), surfaceTargets: ['Rhea', 'Saturn'] };
    const t = setup([sky, { ...shot('empty', 30, 'Sky'), surfaceTargets: [] }], { playing: false,
      inspect: async () => ({ availability: { surface: 'image', replay: 'none' }, surfaceTarget: 'Rhea' }) });
    const { rows } = await t.run(5);
    expect(rows.map(r => [r.id, r.result, r.record.target, r.surfaceTarget])).toEqual([['sky', 'image', 'Sky', 'Rhea'], ['empty', 'photo', 'Sky', undefined]]);
    expect(t.inspect).toHaveBeenCalledTimes(1);
    t.clock.et = 20.5;
    await t.run(1);
    expect(t.visible()).toEqual(['sky']);
  });

  it('shows a footprint-only product as a footprint while its exposure is on', async () => {
    const t = setup([shot('nac', 100, 'Rhea', 10)], { playing: false, et: 50,
      inspect: async () => ({ availability: { surface: 'footprint', replay: 'none' } }) });
    await t.run(4);
    expect(t.placed.get('auto:nac')).toMatchObject({ surface: 'footprint', pixels: false, window: { startEt: 100, endEt: 460 } });
    expect(t.visible()).toEqual([]);
    t.clock.et = 105;
    expect((await t.run(1)).rows[0]).toMatchObject({ result: 'footprint', shown: true });
    expect(t.visible()).toEqual(['nac']);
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

  it('remembers what was hidden for the next time it is on', async () => {
    const dismissed = new Set<string>();
    const first = setup([shot('a', 10), shot('b', 20)], { playing: false, dismissed });
    await first.run(5);
    first.discovery.dismiss('a');
    first.discovery.stop();
    const second = setup([shot('a', 10), shot('b', 20)], { playing: false, dismissed });
    expect((await second.run(5)).rows.map(r => r.id)).toEqual(['b']);
    second.discovery.restoreDismissed();
    expect((await second.run(5)).rows.map(r => r.id)).toEqual(['a', 'b']);
  });

  it('hands a kept record to the user, who still has it after discovery stops', async () => {
    const t = setup([shot('a', 10), shot('b', 20)], { playing: false });
    await t.run(5);
    expect(t.discovery.keep('a')).toBe('auto:a');
    t.user.set('auto:b', 'kept'); // pinned or shown persistently from elsewhere
    await t.run(1);
    // Only the Keep button shows it for good; a pin or display the user set is left as it is.
    expect(t.kept).toEqual([['a', true], ['b', false]]);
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

  it('counts the selected record against its geometry budget through a seek into a crowded window', async () => {
    const crowd = Array.from({ length: 15 }, (_, i) => shot(`c${i}`, 10_000 + i));
    const t = setup([shot('a', 0), ...crowd], { playing: false });
    const most = { placed: 0 };
    const run = (seconds: number) => t.run(seconds, () => { most.placed = Math.max(most.placed, t.placed.size); });
    await run(3);
    t.use('auto:a');
    t.clock.et = 10_005;
    let snapshot = await run(30);
    // The selection stays, in one of the twelve places, and discovery is done rather than waiting for a thirteenth.
    expect(t.placed.has('auto:a')).toBe(true);
    expect(t.placed.size).toBe(AUTO_LIMITS.geometry);
    expect(snapshot.metrics.placed).toBe(AUTO_LIMITS.geometry);
    expect(snapshot.status).toBe('ready');
    t.use('');
    snapshot = await run(5);
    expect(t.placed.has('auto:a')).toBe(false);
    expect(t.placed.size).toBe(AUTO_LIMITS.geometry);
    expect(snapshot.status).toBe('ready');
    expect(most.placed).toBe(AUTO_LIMITS.geometry);
  });

  it('holds no pixels while surface images are off for the scene', async () => {
    const t = setup([shot('a', 10)], { playing: false });
    t.images(false);
    await t.run(4);
    expect(t.placed.get('auto:a')).toMatchObject({ pixels: false });
    t.images(true);
    await t.run(1);
    expect(t.placed.get('auto:a')!.pixels).toBe(true);
  });

  it('searches one target at a time when the provider cannot search them all', async () => {
    const t = setup([shot('r', 10), shot('d', 20, 'Dione')], { playing: false, provider: { supportsAllTargets: false } });
    expect((await t.run(4)).rows.map(r => r.id)).toEqual(['r']);
    expect(t.search.mock.calls[0]![0]).toMatchObject({ target: 'Rhea' });
    expect(t.search.mock.calls[0]![0].allTargets).toBeUndefined();
    expect(supportsAutoDiscovery({ ...t.provider, needsRegion: true })).toBe(false);
  });

  describe('what is known, apart from what is placed', () => {
    const ids = (events: readonly { id: string }[]) => events.map(e => e.id);

    it('puts an exposure on the timeline with the search that finds it, with its own shutter times, and keeps it there', async () => {
      const crowd = Array.from({ length: 40 }, (_, i) => shot(`c${i}`, 300 + i * 30));
      const t = setup(crowd, { rate: 60, pageSize: 50, inspect: r => r.id === 'c3' ? Promise.reject(new Error('No label')) : Promise.resolve({ availability: { surface: 'image', replay: 'none' } }) });
      let snapshot = await t.run(0.5);
      expect(t.inspect.mock.calls.length).toBeLessThanOrEqual(1);
      expect(ids(snapshot.track.events)).toEqual(crowd.map(r => r.id));
      expect(snapshot.track.events[5]).toMatchObject({ startEt: 450, endEt: 451, epochEt: 450, target: 'Rhea', result: 'pending' });
      // Through placement, eviction, failure and the hold: the same marks at the same times, on every tick.
      const marks = JSON.stringify(snapshot.track.events.map(({ id, startEt, endEt }) => [id, startEt, endEt]));
      const placed = new Set<number>();
      snapshot = await t.run(40, () => placed.add(t.placed.size));
      expect(placed.size).toBeGreaterThan(3);
      expect(JSON.stringify(snapshot.track.events.map(({ id, startEt, endEt }) => [id, startEt, endEt]))).toBe(marks);
      expect(snapshot.track.events.filter(e => e.result === 'image').length).toBeGreaterThan(AUTO_LIMITS.geometry);
      // Once checked, a jump goes to the verified epoch, also after its record has gone from the scene.
      const gone = snapshot.track.events.find(e => e.result === 'image' && !t.placed.has(`auto:${e.id}`))!;
      expect(gone.epochEt).toBe(gone.startEt + 0.5);
    });

    it('says what has been searched, and where more exist than were read', async () => {
      const t = setup([shot('a', 100)], { playing: false, et: 100 });
      let { track } = await t.run(4);
      expect(track).toMatchObject({ searched: [{ startEt: -1800, endEt: 1800 }], capped: [] });
      t.clock.et = 50_000;
      ({ track } = await t.run(4));
      expect(track.searched).toEqual([{ startEt: -1800, endEt: 1800 }, { startEt: 48_600, endEt: 50_400 }]);
      expect(ids(track.events)).toEqual(['a']);
      const dense = setup(Array.from({ length: 1800 }, (_, i) => shot(`p${i}`, i / 4)), { playing: false, et: 50 });
      expect((await dense.run(30)).track.capped).toEqual([{ startEt: 0, endEt: 225 }]);
    });

    it.each([['forward', 1], ['in reverse', -1]])('looks further along the visible timeline %s, once done near the clock, and then stops', async (_, way) => {
      const t = setup([shot('far', way * 9000), shot('beyond', way * 40_000)], { playing: false, et: 60, rate: 60 * way });
      t.look(-1e6, 1e6); // years, as far as this scene goes
      let snapshot = await t.run(1);
      expect(snapshot.status).not.toBe('ready');
      snapshot = await t.run(60);
      expect(snapshot.status).toBe('ready');
      expect(ids(snapshot.track.events)).toEqual(['far']);
      expect(snapshot.rows.map(r => [r.id, r.phase, r.result])).toEqual([['far', 'upcoming', 'pending']]);
      const size = AUTO_LIMITS.bucketSeconds;
      const [ahead, behind] = [AUTO_LIMITS.aheadBuckets * size, AUTO_LIMITS.behindBuckets * size];
      expect(snapshot.track.searched).toEqual([way > 0 ? { startEt: -behind, endEt: size + ahead } : { startEt: -ahead, endEt: size + behind }]);
      const calls = t.search.mock.calls.length;
      expect(calls).toBe(1 + AUTO_LIMITS.aheadBuckets + AUTO_LIMITS.behindBuckets);
      // One step at a time in playback order, then the other way.
      const starts = t.search.mock.calls.map(([q]) => Number(q.start) / size);
      expect(starts.slice(-3)).toEqual([2, 3, 4].map(n => -way * n));
      await t.run(60);
      expect(t.search).toHaveBeenCalledTimes(calls);
      expect(t.inspect).not.toHaveBeenCalled();
    });

    it('searches a short visible range whole, on or off the clock, and nothing outside it', async () => {
      const t = setup([shot('seen', 30_000), shot('unseen', 45_000)], { playing: false, et: 0 });
      t.look(27_000, 36_000);
      const { track } = await t.run(40);
      expect(ids(track.events)).toEqual(['seen']);
      expect(track.searched.at(-1)).toEqual({ startEt: 27_000, endEt: 37_800 });
    });

    it('stops short of listing a dense stretch to its end', async () => {
      const t = setup(Array.from({ length: 3000 }, (_, i) => shot(`d${i}`, i * 10)), { playing: false, et: 0 });
      t.look(-1e6, 1e6);
      const snapshot = await t.run(120);
      expect(snapshot.status).toBe('ready');
      expect(snapshot.track.events.length).toBeGreaterThan(AUTO_LIMITS.furtherRecords);
      expect(snapshot.track.events.length).toBeLessThan(AUTO_LIMITS.furtherRecords * 3);
      expect(snapshot.rows.length).toBe(AUTO_LIMITS.listed);
      expect(t.peak.placed).toBeLessThanOrEqual(AUTO_LIMITS.geometry);
    });

    it('puts what is near the clock before what is further along', async () => {
      const t = setup([], { playing: false });
      t.look(-1e6, 1e6);
      await t.run(3);
      t.clock.et = 500_000;
      const before = t.search.mock.calls.length;
      await t.run(2.5);
      expect(Number(t.search.mock.calls[before]![0].start)).toBe(Math.floor(500_000 / 1800) * 1800);
    });

    it('takes off what is hidden or the user’s own, and brings back what is restored', async () => {
      const t = setup([shot('a', 10), shot('b', 20), shot('c', 30)], { playing: false });
      await t.run(5);
      t.discovery.dismiss('a');
      t.discovery.keep('b');
      expect(ids((await t.run(1)).track.events)).toEqual(['c']);
      t.discovery.restoreDismissed();
      expect(ids((await t.run(1)).track.events)).toEqual(['a', 'c']);
    });

    it('publishes nothing new while nothing changes, and only the rows that do', async () => {
      const t = setup([shot('a', 10), shot('b', 60)], { playing: false });
      const settled = await t.run(6);
      const seen = new Set([settled]);
      for (let i = 0; i < 60; i++) seen.add(await t.run(0.25));
      expect(seen.size).toBe(1);
      t.clock.et = 10.5;
      const next = await t.run(1);
      expect(next).not.toBe(settled);
      expect(next.track).toBe(settled.track);
      expect(next.rows.find(r => r.id === 'a')).not.toBe(settled.rows.find(r => r.id === 'a'));
      expect(next.rows.find(r => r.id === 'b')).toBe(settled.rows.find(r => r.id === 'b'));
    });

    it('keeps the one the user picked out listed wherever the clock goes', async () => {
      const t = setup([shot('a', 10), shot('b', 90_000)], { playing: false });
      await t.run(4);
      t.discovery.focus = 'a';
      t.clock.et = 90_000;
      expect((await t.run(4)).rows.map(r => r.id)).toEqual(['b', 'a']);
      t.discovery.focus = null;
      expect((await t.run(1)).rows.map(r => r.id)).toEqual(['b']);
    });

    it('renews lapsed availability answers a few at a time', async () => {
      const availability = vi.fn(() => ({ surface: 'unverified' as const, replay: 'none' as const }));
      const t = setup(Array.from({ length: 40 }, (_, i) => shot(`p${i}`, 10 + i)), { playing: false, provider: { availability }, inspect: () => new Promise(() => {}) });
      await t.run(5);
      let most = 0;
      let last = availability.mock.calls.length;
      await t.run(30, () => { const n = availability.mock.calls.length; most = Math.max(most, n - last); last = n; });
      expect(most).toBeGreaterThan(0);
      expect(most).toBeLessThanOrEqual(AUTO_LIMITS.availabilityRenewals);
    });
  });
});
