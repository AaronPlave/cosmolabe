import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { beforeAll, describe, expect, it } from 'vitest';
import { createSpiceBindings } from 'cspice-wasm';
import { clockTurn } from './build-europa-clipper-attitude.mjs';
import { bufferReader, ckCoverage, ckIntervals, rangeReader, writeCk } from './lib/daf.mjs';
import { arrayAngle, ARRAYS, arrayTurns, attitudeOrder, BUS, CLOCK, comparePointing, parseAttitudeName, reduceFile, sameWindows, selectAttitude, TICKS, uncovered, union } from './lib/clipper-attitude.mjs';

// Names from https://naif.jpl.nasa.gov/pub/naif/EUROPACLIPPER/kernels/ck/ as of 2026-12-04.
const NAMES = [
  'clipper_sc_pa_251023_300410_cruise_bg_attitude_v01.bc', 'clipper_sc_pa_251023_300426_cruise_bg_attitude.bc',
  'clipper_sc_pb_260709_260820_v02.bc', 'clipper_sc_pb_261112_261224_v02.bc', 'clipper_sc_pb_261112_261224_v20261020_174945_cruise019_pass1.bc',
  'clipper_sc_pb_261224_270204_v01.bc', 'clipper_sc_pb_261224_270204_v02.bc', 'clipper_sc_pd_250228_250302_mars_att_MANUAL_CHANGE_RCS_v01.bc',
  'clipper_sc_rq_260705_260711_26186_v01.bc', 'clipper_sc_rq_260712_260718_26193_v01.bc',
  'clipper_sa_pa_251023_300426_cruise_bg_attitude.bc', 'clipper_sa_rq_241020_241026_24294_v03.bc', 'clipper_sa_rq_241020_241026_24day294_24day300_v02.bc',
];
const DAY = 86400;
/** A stand-in for measured windows: the days the name claims. */
const claimed = name => { const f = parseAttitudeName(name); return [[Date.parse(f.begin) / 1000 * TICKS, (Date.parse(f.end) / 1000 + DAY) * TICKS]]; };

describe('Europa Clipper pointing selection', () => {
  it('reads what a pointing file name states', () => {
    expect(parseAttitudeName(NAMES[11])).toMatchObject({ structure: 'arrays', kind: 'flown', begin: '2024-10-20', end: '2024-10-26', version: 3, selectable: true });
    expect(parseAttitudeName(NAMES[4])).toMatchObject({ structure: 'bus', kind: 'planned', version: 20261020174945 });
    expect(parseAttitudeName(NAMES[1])).toMatchObject({ layer: 'background', version: 0 });
    expect(parseAttitudeName(NAMES[7]).selectable).toBe(false);
    expect(parseAttitudeName('clipper_v17.tf')).toBeNull();
  });

  it('prefers flown pointing, then the latest plan, then the background plan', () => {
    const { files, coverage } = selectAttitude(NAMES, 'bus', claimed);
    expect(files.map(f => f.name)).toEqual([
      'clipper_sc_rq_260712_260718_26193_v01.bc', 'clipper_sc_rq_260705_260711_26186_v01.bc',
      'clipper_sc_pb_261224_270204_v02.bc', 'clipper_sc_pb_261112_261224_v20261020_174945_cruise019_pass1.bc',
      'clipper_sc_pb_260709_260820_v02.bc', 'clipper_sc_pa_251023_300426_cruise_bg_attitude.bc',
    ]);
    expect(coverage.get(BUS).flownEnd).toBe(claimed('clipper_sc_rq_260712_260718_26193_v01.bc')[0][1]);
  });

  it('keeps an older version that covers time the newest one lacks', () => {
    const [v3, v2] = [NAMES[11], NAMES[12]];
    const windows = { [v3]: [[0, 100 * TICKS]], [v2]: [[0, 400 * TICKS]] };
    expect(selectAttitude([v2, v3], 'arrays', n => windows[n]).files.map(f => f.name)).toEqual([v3, v2]);
    expect(selectAttitude([v2, v3], 'arrays', () => windows[v3]).files.map(f => f.name)).toEqual([v3]);
    expect([v3, v2].map(parseAttitudeName).sort(attitudeOrder)[0].name).toBe(v2);
  });

  it('looks at each array, and keeps a file however little it adds', () => {
    const [v3, v2] = [NAMES[11], NAMES[12]], [plus, minus] = ARRAYS;
    const pick = windows => { const r = selectAttitude([v2, v3], 'arrays', (n, id) => windows[n][id]); return { files: r.files.map(f => f.name), minus: r.coverage.get(minus).flown }; };
    const all = [[0, 100 * TICKS]];
    // The newer file has the +X array throughout and the -X array with a five-second hole.
    const newer = { [plus]: all, [minus]: [[0, 40 * TICKS], [45 * TICKS, 100 * TICKS]] };
    expect(pick({ [v3]: newer, [v2]: { [plus]: all, [minus]: all } })).toEqual({ files: [v3, v2], minus: all });
    // Nothing to add for either array.
    expect(pick({ [v3]: newer, [v2]: { [plus]: all, [minus]: [[0, 40 * TICKS]] } })).toEqual({ files: [v3], minus: newer[minus] });
  });

  it('covers exactly what every candidate together covers, and plans only after flown pointing', () => {
    // Overlapping, gappy windows for every selectable name, from a fixed sequence.
    let seed = 7;
    const random = () => (seed = seed * 48271 % 2147483647) / 2147483647;
    const windows = new Map(NAMES.filter(n => parseAttitudeName(n).selectable).map(n => [n, union(claimed(n).flatMap(([a, b]) => Array.from({ length: 12 }, () => { const s = a + random() * (b - a); return [s, Math.min(b, s + random() * (b - a) / 8)]; })))]));
    const { files, coverage: got } = selectAttitude(NAMES, 'bus', n => windows.get(n));
    const of = (kind, names) => union(names.filter(n => n.startsWith('clipper_sc') && windows.has(n) && parseAttitudeName(n).kind === kind).flatMap(n => windows.get(n)));
    const { flown, planned, flownEnd } = got.get(BUS);
    expect(flown).toEqual(of('flown', NAMES));
    expect(flown).toEqual(of('flown', files.map(f => f.name)));
    expect(flown.length).toBeGreaterThan(2);
    expect(planned).toEqual(of('planned', NAMES).flatMap(([a, b]) => uncovered(a, b, [[-Infinity, flownEnd]])));
    expect(planned[0][0]).toBeGreaterThanOrEqual(flown.at(-1)[1]);
  });

  it('subtracts windows', () => {
    expect(union([[5, 7], [0, 2], [1, 3]])).toEqual([[0, 3], [5, 7]]);
    expect(uncovered(0, 10, [[0, 3], [5, 7]])).toEqual([[3, 5], [7, 10]]);
    expect(uncovered(1, 2, [[0, 3]])).toEqual([]);
    expect(uncovered(4, 5, [[-Infinity, 4]])).toEqual([[4, 5]]);
    expect(sameWindows([[0, 3]], [[1, 3]], 1)).toBe(true);
    expect(sameWindows([[0, 3]], [[2, 3]], 1)).toBe(false);
    expect(sameWindows([[0, 3]], [[0, 1], [2, 3]], 1)).toBe(false);
  });
});

/** Made-up pointing with a slow drift, a fast turn and a telemetry gap, written and read by CSPICE. */
describe('Europa Clipper pointing reduction', () => {
  const kernels = new URL('../apps/viewer/test-catalogs/kernels/', import.meta.url);
  // The versions change when the kernels are refreshed, so take them from the selection.
  const { text: selected } = JSON.parse(readFileSync(new URL('europa-clipper-kernels.json', import.meta.url), 'utf8'));
  const text = ['naif0012.tls', ...selected.filter(k => /^clipper_v\d+\.tf$|\.tsc$/.test(k.name)).map(k => `europa-clipper/${k.name}`)];
  const ANGLE = 0.005 * Math.PI / 180, LIMITS = { angle: ANGLE, rate: 2e-4 };
  const fresh = async () => {
    const s = await createSpiceBindings();
    for (const t of text) s.furnsh(t.split('/').at(-1), readFileSync(new URL(t, kernels)));
    return s;
  };
  let writer, t0, older, newer, arrays;

  /** Rotation about Z by `angle(t)`; two interpolation intervals with a 300 s gap. */
  const pointing = (name, inst, ref, from, seconds, angle) => {
    const times = [];
    for (let t = 0; t <= seconds; t += 2) if (t <= seconds / 2 || t >= seconds / 2 + 300) times.push(from + t);
    const ticks = Float64Array.from(times, t => t0 + t * TICKS);
    const quats = new Float64Array(times.length * 4), avs = new Float64Array(times.length * 3);
    times.forEach((t, i) => {
      quats.set([Math.cos(angle(t) / 2), 0, 0, Math.sin(angle(t) / 2)], 4 * i);
      avs[3 * i + 2] = (angle(t + 0.5) - angle(t - 0.5));
    });
    const gap = times.findIndex(t => t >= from + seconds / 2 + 300);
    writer.writeCk03(name, inst, ref, 'SYNTHETIC', ticks, quats, avs, Float64Array.of(ticks[0], ticks[gap]));
    return Buffer.from(writer.readKernelBytes(name));
  };

  beforeAll(async () => {
    writer = await fresh();
    t0 = Math.round(writer.sce2c(CLOCK, writer.str2et('2025-06-01')));
    const drift = t => 1e-6 * t + 2e-5 * Math.sin(t / 40);
    const turn = t => drift(t) + 1.2 / (1 + Math.exp(-(t - 1500) / 60));
    older = pointing('older.bc', BUS, 'J2000', 0, 6000, t => drift(t) + 0.3);
    newer = pointing('newer.bc', BUS, 'J2000', 1000, 6000, turn);
    arrays = pointing('arrays.bc', ARRAYS[0], 'EUROPAM_SA_BASE', 0, 6000, t => 2e-4 * t);
  });

  it('keeps the winning file at each instant, its gaps and its angles', async () => {
    const top = await reduceFile(newer, BUS, [], LIMITS, 'newer');
    const low = await reduceFile(older, BUS, top.windows, LIMITS, 'older');
    const wing = await reduceFile(arrays, ARRAYS[0], [], LIMITS, 'arrays');
    expect(top.records).toBeLessThan(top.sourceRecords / 5);
    // The older file supplies its own start and, because SPICE looks further down the stack, the newer one's gap.
    expect(low.windows.map(w => w.map(t => Math.round((t - t0) / TICKS)))).toEqual([[0, 1000], [4000, 4300]]);

    const bytes = writeCk(newer, [...low.segments, ...top.segments, ...wing.segments], 'TEST');
    expect(writeCk(newer, [...low.segments, ...top.segments, ...wing.segments], 'TEST').equals(bytes)).toBe(true);
    const compact = await fresh();
    compact.furnsh('compact.bc', bytes);
    const stacked = await fresh();
    stacked.furnsh('older.bc', older);
    stacked.furnsh('newer.bc', newer);
    stacked.furnsh('arrays.bc', arrays);
    const all = [[t0 - 60 * TICKS, t0 + 7100 * TICKS]];
    const bus = comparePointing(compact, stacked, BUS, 1, all, 4000);
    expect(bus.probes).toBeGreaterThan(3500);
    expect(bus.worst).toBeLessThan(ANGLE * 1.001);
    expect(bus.worst).toBeGreaterThan(0);
    expect(comparePointing(compact, stacked, ARRAYS[0], -159010, all, 2000).worst).toBeLessThan(ANGLE * 1.001);
    expect(await ckCoverage(bufferReader(bytes), BUS)).toEqual([[t0, t0 + 7000 * TICKS]]);
  });

  it('finds the gaps inside a segment, which the segment bounds hide', async () => {
    const seconds = windows => windows.map(w => w.map(t => Math.round((t - t0) / TICKS)));
    const read = bufferReader(newer);
    expect(seconds(await ckCoverage(read, BUS))).toEqual([[1000, 7000]]);
    expect(seconds(await ckIntervals(read, BUS))).toEqual([[1000, 4000], [4300, 7000]]);
    expect(await ckIntervals(read, ARRAYS[0])).toEqual([]);
    // CSPICE agrees at both edges of the gap and inside it.
    const s = await fresh();
    s.furnsh('newer.bc', newer);
    expect([3999, 4001, 4299, 4301].map(t => s.ckgp(BUS, t0 + t * TICKS, 0, 'J2000').found)).toEqual([true, false, false, true]);
    // So an older file is chosen for five minutes it alone has.
    const [v3, v2] = ['clipper_sc_rq_250601_250607_25152_v03.bc', 'clipper_sc_rq_250601_250607_25152_v02.bc'];
    const windows = { [v3]: await ckIntervals(read, BUS), [v2]: [[t0 + 4000 * TICKS, t0 + 4300 * TICKS]] };
    expect(selectAttitude([v3, v2], 'bus', n => windows[n]).files.map(f => f.name)).toEqual([v3, v2]);
    // The same from a file with several segments, big enough to need directories in both lists.
    const many = [0, 1].map(k => {
      const ticks = Array.from({ length: 1500 }, (_, i) => t0 + (k * 20_000 + i * 2 + Math.floor(i / 5) * 3) * TICKS);
      return { inst: BUS, ref: 1, id: `s${k}`, ticks, starts: ticks.filter((_, i) => i % 5 === 0), quats: Float64Array.from({ length: 6000 }, (_, i) => i % 4 ? 0 : 1), avs: null };
    });
    const found = seconds(await ckIntervals(bufferReader(writeCk(newer, many, 'MANY')), BUS));
    expect(found).toHaveLength(600);
    expect([found[0], found[1], found[299], found[300]]).toEqual([[0, 8], [13, 21], [3887, 3895], [20_000, 20_008]]);
  });

  it('writes more segments than one summary record holds', async () => {
    const segments = Array.from({ length: 60 }, (_, i) => ({
      inst: BUS, ref: 1, id: `segment ${i}`, ticks: [t0 + i * 1000, t0 + i * 1000 + 900], starts: [t0 + i * 1000],
      quats: Float64Array.of(Math.cos(i / 100), 0, 0, Math.sin(i / 100), Math.cos(i / 100), 0, 0, Math.sin(i / 100)), avs: null,
    }));
    const s = await fresh();
    s.furnsh('many.bc', writeCk(newer, segments, 'MANY'));
    for (const i of [0, 24, 25, 49, 50, 59]) {
      const { found, cmat } = s.ckgp(BUS, t0 + i * 1000 + 450, 0, 'J2000');
      expect(found).toBe(true);
      expect(Math.abs(s.m2q(cmat)[3])).toBeCloseTo(Math.sin(i / 100), 12);
    }
    expect(s.ckgp(BUS, t0 + 950, 0, 'J2000').found).toBe(false);
  });

  it('refuses a CK type it cannot reproduce', async () => {
    const bytes = Buffer.from(newer);
    const at = bytes.readInt32LE(76) * 1024 - 1024 + 24 + 16 + 8;
    expect(bytes.readInt32LE(at)).toBe(3);
    bytes.writeInt32LE(5, at);
    await expect(reduceFile(bytes, BUS, [], LIMITS, 'x')).rejects.toThrow('CK type 5');
  });
});

describe('reading a kernel header over HTTP', () => {
  const file = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
  /** Serve `file`, and let `answer(request number, response)` take a request over by returning true. */
  const served = async (answer, run) => {
    let requests = 0;
    const server = createServer((req, res) => {
      if (answer(++requests, res)) return;
      const [, a, b] = /bytes=(\d+)-(\d+)/.exec(req.headers.range);
      res.writeHead(206).end(file.subarray(Number(a), Number(b) + 1));
    });
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    try { await run(rangeReader(`http://127.0.0.1:${server.address().port}/k.bc`, { attempts: 3, delayMs: 1 }), () => requests); } finally { server.closeAllConnections(); server.close(); }
  };

  it('asks again when the connection drops, before or during the answer', () => served((n, res) => {
    if (n === 1) { res.destroy(); return true; }
    if (n === 2) { res.writeHead(206, { 'Content-Length': 8 }); res.write(file.subarray(0, 3), () => res.destroy()); return true; }
    return false;
  }, async (read, requests) => {
    expect([...await read(16, 8)]).toEqual([...file.subarray(16, 24)]);
    expect(requests()).toBe(3);
  }));

  it('gives up on a server that keeps dropping it', () => served((_, res) => { res.destroy(); return true; }, async (read, requests) => {
    await expect(read(0, 8)).rejects.toThrow('no answer in 3 attempts');
    expect(requests()).toBe(3);
  }));

  it('does not ask again after a wrong status or a short answer', async () => {
    await served((_, res) => { res.writeHead(200).end(file); return true; }, async (read, requests) => {
      await expect(read(0, 8)).rejects.toThrow('HTTP 200 for a range request');
      expect(requests()).toBe(1);
    });
    await served(() => false, async (read, requests) => {
      await expect(read(252, 8)).rejects.toThrow('4 of 8 bytes');
      expect(requests()).toBe(1);
    });
  });
});

describe('what the choice of clock kernel is worth', () => {
  // One degree a second about Z, and two clocks half a second apart.
  const compact = {
    ckgp: (_, tick) => ({ found: true, cmat: tick / TICKS * Math.PI / 180 }),
    m2q: angle => [Math.cos(angle / 2), 0, 0, Math.sin(angle / 2)],
  };
  const clock = offset => ({ sct2e: (_, tick) => tick / TICKS + offset });
  const turns = windows => clockTurn(compact, { id: BUS, ref: 1, windows }, clock(0.5), clock(0));

  it('measures the turn over the clock difference', () => {
    const out = turns([[0, 1000 * TICKS], [2000 * TICKS, 3000 * TICKS]]);
    expect(out).toHaveLength(200);
    for (const degrees of out) expect(degrees).toBeCloseTo(0.5, 6);
  });

  it('ends on a window of one tick, late in the mission', () => {
    const start = 2 ** 46;
    // The step the build used is lost in a number of this size.
    expect(start + 1 / 200).toBe(start);
    const out = turns([[start, start + 1]]);
    expect(out.length).toBeGreaterThan(0);
    expect(out.length).toBeLessThanOrEqual(200);
  });
});

describe('how the arrays turn', () => {
  const text = JSON.parse(readFileSync(new URL('./europa-clipper-kernels.json', import.meta.url), 'utf8')).text;
  const kernels = new URL('../apps/viewer/test-catalogs/kernels/', import.meta.url);
  const HOUR = 3600;
  let spice, t0;

  beforeAll(async () => {
    spice = await createSpiceBindings();
    spice.furnsh('naif0012.tls', readFileSync(new URL('naif0012.tls', kernels)));
    for (const k of text) spice.furnsh(k.name, readFileSync(new URL(`europa-clipper/${k.name}`, kernels)));
    t0 = spice.str2et('2026-01-01');
    // +X goes from 10 to 70 degrees in hours 24 to 27. -X stays at -170 and then crosses the half turn to 170.
    const write = (id, points) => {
      const ticks = Float64Array.from(points, ([h]) => spice.sce2c(CLOCK, t0 + h * HOUR));
      // A C-kernel turns the base frame into the array's: the inverse rotation of what the array does.
      const quats = Float64Array.from(points.flatMap(([, deg]) => { const h = deg * Math.PI / 360; return [Math.cos(h), -Math.sin(h), 0, 0]; }));
      const name = `${id}.bc`;
      spice.writeCk03(name, id, 'EUROPAM_SA_BASE', 'SYNTHETIC', ticks, quats, null, ticks.slice(0, 1));
      spice.furnsh(name, Buffer.from(spice.readKernelBytes(name)));
    };
    write(ARRAYS[0], [[0, 10], [24, 10], [27, 70], [72, 70]]);
    write(ARRAYS[1], [[0, -170], [40, -170], [41, -190], [72, -190]]);
  });

  it('finds when each one moves, on its own', () => {
    const windows = [[t0, t0 + 72 * HOUR]];
    const plus = arrayTurns(spice, '+', windows, { count: 1 }), minus = arrayTurns(spice, '-', windows, { count: 1 });
    expect([plus.min, plus.max]).toEqual([expect.closeTo(10, 3), expect.closeTo(70, 3)]);
    expect(Math.max(plus.tilt, minus.tilt)).toBeLessThan(0.001);
    const [turn] = plus.turns;
    expect([turn.from, turn.to]).toEqual([expect.closeTo(10, 3), expect.closeTo(70, 3)]);
    expect(turn.start).toBeLessThanOrEqual(t0 + 24 * HOUR + 1);
    expect(turn.end).toBeGreaterThanOrEqual(t0 + 27 * HOUR - 1);
    expect(turn.end - turn.start).toBeLessThanOrEqual(6 * HOUR + 1);
    // Twenty degrees across the half turn, not 340 the other way.
    expect(minus.turns[0].to - minus.turns[0].from).toBeCloseTo(-20, 3);
    expect(arrayAngle(spice, '-', t0 + 50 * HOUR).angle).toBeCloseTo(170, 3);
  });

  it('never joins a turn across a gap', () => {
    const { turns } = arrayTurns(spice, '+', [[t0, t0 + 24 * HOUR], [t0 + 27 * HOUR, t0 + 72 * HOUR]], { count: 1 });
    expect(Math.abs(turns[0].to - turns[0].from)).toBeLessThan(0.001);
  });

  it('turns right-handed about spacecraft +X, carrying the cells with it', () => {
    // At zero the cells face -Y. A quarter turn would bring them to -Z.
    const m = spice.pxform('EUROPAM_SA+X', 'EUROPAM_SPACECRAFT', t0 + 50 * HOUR), cells = [m[2], m[5], m[8]], a = 70 * Math.PI / 180;
    [0, -Math.cos(a), -Math.sin(a)].forEach((v, i) => expect(cells[i]).toBeCloseTo(v, 6));
  });
});
