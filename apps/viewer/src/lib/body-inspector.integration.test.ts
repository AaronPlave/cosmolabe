/**
 * The Selected Body inspector's facts on real scenes (#349): MoonFall hoppers
 * at Shackleton, Ingenuity's flights and the parked intervals between them.
 * Operational state comes from activities and motion, so it is stable at a
 * fixed time; ground speed is measured over the rotating body.
 */
import { readFileSync, existsSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadCatalogFromUrl, etFromCalendarString, Universe, type CatalogJson } from '@cosmolabe/core';
import { createHeritageSpice } from '@cosmolabe/frames';
import { buildInspector, inspectorMotionFacts, surfaceState, windowMotion, type ClearanceFact } from './body-inspector';

const readJson = async (url: string) => JSON.parse(readFileSync(new URL(url), 'utf8')) as CatalogJson;

async function scene(catalog: string): Promise<Universe> {
  const url = new URL(`../../test-catalogs/${catalog}`, import.meta.url).href;
  const graph = await loadCatalogFromUrl(url, readJson);
  const spice = await createHeritageSpice();
  for (const k of graph.kernels) {
    const raw = readFileSync(fileURLToPath(k.url));
    const buf = k.url.endsWith('.gz') ? gunzipSync(raw) : raw;
    await spice.furnish({ type: 'buffer', data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer, filename: k.url.split('/').pop()!.replace(/\.gz$/, '') });
  }
  const root = new URL('../../test-catalogs/', import.meta.url);
  const u = new Universe(spice, { resolveFile: (source) => readFileSync(new URL(source, root), 'utf8') });
  for (const c of graph.catalogs) u.loadCatalog(c.json);
  return u;
}

/** The inspector at one epoch, from the same facts the panel gathers (clearance supplied). */
function inspect(u: Universe, name: string, et: number, clearance: ClearanceFact = { surface: 'terrain', valueKm: 0.001, status: 'current' }, cameraKm = 1) {
  const f = inspectorMotionFacts(u, name, et, { positionAvailable: u.stateAvailability(name, et).position.available })!;
  const op = f.surfaceAsset ? surfaceState(f.activities, et, f.windowSamples ? windowMotion(f.windowSamples) : 'unknown', f.surfaceAsset, f.positionAvailable, f.parked) : undefined;
  return { f, op, m: buildInspector({ ...f, clearance, surfaceState: op?.state, stateBasis: op?.basis, stateEvidence: op?.evidence, camera: { rangeKm: cameraKm, height: null } }) };
}

const kernelsPresent = existsSync(fileURLToPath(new URL('../../test-catalogs/kernels/lro/moon_080317.tf.gz', import.meta.url)));

describe.skipIf(!kernelsPresent)('inspector on moonfall-shackleton.json', () => {
  let u: Universe;
  beforeAll(async () => { u = await scene('moonfall-shackleton.json'); });

  it('leads Polaris-B mid-hop with clearance and a ground speed measured over the Moon', () => {
    const { f, m } = inspect(u, 'Polaris-B', etFromCalendarString('2028-12-15T10:04:00Z'));
    expect(f.surfaceAsset).toBe('flyer');
    expect(m.subtitle).toBe('Flying over the Moon');
    expect(m.primary.map(r => r.id)).toEqual(['clearance', 'ground-speed']);
    expect(f.surface!.groundSpeedKmS!).toBeGreaterThan(0);
    expect(f.surface!.groundSpeedKmS!).toBeLessThan(0.5);
    expect(f.surface!.latDeg).toBeLessThan(-89);
  });

  const HOPPERS = ['Polaris-A', 'Polaris-B', 'Polaris-C', 'Polaris-D'];

  it('keeps every hopper landed while parked, from its landing record, whatever the clearance or camera reads', () => {
    const parked = etFromCalendarString('2028-12-16T00:00:00Z');
    for (const name of HOPPERS) {
      // Terrain refinement or a camera move changes clearance; it must not change the state.
      for (const valueKm of [0.001, 0.0011, 0.0009, null]) for (const cameraKm of [0.05, 2, 500, 50_000]) {
        const { m, op } = inspect(u, name, parked, { surface: 'terrain', valueKm, status: valueKm == null ? 'pending' : 'current' }, cameraKm);
        expect(m.subtitle, `${name} at ${valueKm} from ${cameraKm} km`).toBe('Landed on the Moon');
        expect(m.primary.map(r => r.id)).toEqual(['lat-lon', 'height']);
        expect(op).toMatchObject({ basis: 'activity' });
        expect(op!.evidence).toMatch(/^Landed at “Landing after /);
      }
    }
  });

  it('flies every hopper during each of its hops', () => {
    for (const name of HOPPERS) {
      const hops = u.activities.list({ vehicle: name }).filter(a => a.kind === 'hop');
      expect(hops.length, name).toBeGreaterThan(0);
      for (const hop of hops) {
        const { m, op } = inspect(u, name, (hop.start + hop.end) / 2);
        expect(m.subtitle, `${name} in ${hop.name}`).toBe('Flying over the Moon');
        expect(op?.basis).toBe('activity');
      }
    }
  });

  it('describes the Moon as a natural body about Earth', () => {
    const { m } = inspect(u, 'Moon', etFromCalendarString('2028-12-15T10:04:00Z'), { surface: 'none', valueKm: null, status: 'unavailable' });
    expect(m.context).toBe('natural');
    expect(m.subtitle).toBe('Moon of Earth');
  });
});

describe('inspector on ingenuity-jezero.json', () => {
  let u: Universe;
  beforeAll(async () => { u = await scene('ingenuity-jezero.json'); });
  const flight = (n: number) => u.activities.get(`ingenuity:flight:${n}`)!;

  it('flies during a flight and is parked on the parked arc after it, with state throughout', () => {
    const f1 = flight(1), f2 = flight(2);
    const mid = inspect(u, 'Ingenuity', (f1.start + f1.end) / 2);
    expect(mid.f.positionAvailable).toBe(true);
    expect(mid.m.subtitle).toBe('Flying over Mars');
    // Between flights the scientific state now exists: the estimated parked site.
    const between = (f1.end + f2.start) / 2;
    expect(u.stateAvailability('Ingenuity', between).position.available).toBe(true);
    expect(u.stateAvailability('Ingenuity', between).attitude?.available).not.toBe(false);
    // The catalog records no landings or outcomes for these flights, so stillness
    // after a flight is shown as stationary, with that reason, not as landed.
    // The parked arc states a fixed surface position: parked, still not landed.
    const parked = inspect(u, 'Ingenuity', between);
    expect(parked.f.parked).toBe(true);
    expect(parked.m.subtitle).toBe('Parked on Mars');
    expect(parked.op).toMatchObject({ basis: 'motion', state: 'stationary' });
    expect(parked.op!.evidence).toMatch(/^Parked: .*No landing is recorded\.$/);
    expect(parked.f.surface!.groundSpeedKmS).toBeLessThan(1e-6);
    expect(inspect(u, 'Ingenuity', f1.end + 30).m.subtitle).toBe('Parked on Mars');
  });

  it('follows host activity replacement and removal at a fixed time', () => {
    const f1 = flight(1), f2 = flight(2);
    const between = (f1.end + f2.start) / 2;
    u.activities.replace('host-test', [{ version: 1, id: 'ingenuity:landing:1', name: 'Flight 1 landing', kind: 'landing', vehicle: 'Ingenuity', body: 'Mars',
      temporality: 'instant', start: f1.end, end: f1.end,
      provenance: { source: 'test', version: '1', authority: 'observed', limitations: 'Test record.', timing: 'estimated' } }]);
    expect(inspect(u, 'Ingenuity', between).m.subtitle).toBe('Landed on Mars');
    u.activities.replace('host-test', []);
    expect(inspect(u, 'Ingenuity', between).m.subtitle).toBe('Parked on Mars');
  });

  it('gives the same vertical and ground speed at an epoch whatever order playback visits it in', () => {
    // Physical velocity is a function of the epoch alone: forward, reverse and
    // repeated reads agree exactly (camera and terrain never enter it).
    const f5 = flight(5);
    const epochs = Array.from({ length: 41 }, (_, i) => f5.start + 10 + i * 0.37);
    const read = (et: number) => { const s = inspectorMotionFacts(u, 'Ingenuity', et, { positionAvailable: true })!.surface!; return [s.verticalSpeedKmS, s.groundSpeedKmS]; };
    const forward = epochs.map(read);
    const reverse = [...epochs].reverse().map(read).reverse();
    expect(reverse).toEqual(forward);
    // The vertical wobble is in the reconstruction itself: tens of mm/s, far below the climb rate.
    const vz = forward.map(([v]) => Math.abs(v!) * 1000);
    expect(Math.max(...vz)).toBeLessThan(0.2);
  });

  it('parks where the flight ended', () => {
    const f1 = flight(1);
    const end = u.stateIn('Ingenuity', f1.end + 5, { frame: u.frames.bodyFixedFrameFor('Mars'), center: 'Mars' }).position!;
    const later = u.stateIn('Ingenuity', flight(2).start - 60, { frame: u.frames.bodyFixedFrameFor('Mars'), center: 'Mars' }).position!;
    expect(Math.hypot(end[0] - later[0], end[1] - later[1], end[2] - later[2])).toBeLessThan(0.001);
  });

  it('stays out of coverage before the first flight', () => {
    expect(u.stateAvailability('Ingenuity', flight(1).start - 86400).position.available).toBe(false);
  });
});
