import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { createSpiceBindings } from 'cspice-wasm';
import { bufferReader, ckCoverage, writeCk } from './lib/daf.mjs';
import { ARRAYS, attitudeOrder, BUS, CLOCK, comparePointing, parseAttitudeName, reduceFile, selectAttitude, TICKS, uncovered, union } from './lib/clipper-attitude.mjs';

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
    const { files, flownEnd } = selectAttitude(NAMES, 'bus', claimed);
    expect(files.map(f => f.name)).toEqual([
      'clipper_sc_rq_260712_260718_26193_v01.bc', 'clipper_sc_rq_260705_260711_26186_v01.bc',
      'clipper_sc_pb_261224_270204_v02.bc', 'clipper_sc_pb_261112_261224_v20261020_174945_cruise019_pass1.bc',
      'clipper_sc_pb_260709_260820_v02.bc', 'clipper_sc_pa_251023_300426_cruise_bg_attitude.bc',
    ]);
    expect(flownEnd).toBe(claimed('clipper_sc_rq_260712_260718_26193_v01.bc')[0][1]);
  });

  it('keeps an older version that covers time the newest one lacks', () => {
    const [v3, v2] = [NAMES[11], NAMES[12]];
    const windows = { [v3]: [[0, 100 * TICKS]], [v2]: [[0, 400 * TICKS]] };
    expect(selectAttitude([v2, v3], 'arrays', n => windows[n]).files.map(f => f.name)).toEqual([v3, v2]);
    expect(selectAttitude([v2, v3], 'arrays', () => windows[v3]).files.map(f => f.name)).toEqual([v3]);
    expect([v3, v2].map(parseAttitudeName).sort(attitudeOrder)[0].name).toBe(v2);
  });

  it('subtracts windows', () => {
    expect(union([[5, 7], [0, 2], [1, 3]])).toEqual([[0, 3], [5, 7]]);
    expect(uncovered(0, 10, [[0, 3], [5, 7]])).toEqual([[3, 5], [7, 10]]);
    expect(uncovered(1, 2, [[0, 3]])).toEqual([]);
    expect(uncovered(4, 5, [[-Infinity, 4]])).toEqual([[4, 5]]);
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
