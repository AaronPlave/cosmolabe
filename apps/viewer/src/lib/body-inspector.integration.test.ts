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
function inspect(u: Universe, name: string, et: number, clearance: ClearanceFact = { surface: 'terrain', valueKm: 0.001, status: 'current' }) {
  const f = inspectorMotionFacts(u, name, et, { positionAvailable: u.stateAvailability(name, et).position.available })!;
  const op = f.surfaceAsset ? surfaceState(f.activities, et, f.windowSamples ? windowMotion(f.windowSamples) : 'unknown', f.surfaceAsset) : undefined;
  return { f, m: buildInspector({ ...f, clearance, surfaceState: op?.state, stateEvidence: op?.evidence, camera: { rangeKm: 1, height: null } }) };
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

  it('keeps every hopper landed while parked, whatever the clearance reads', () => {
    const parked = etFromCalendarString('2028-12-16T00:00:00Z');
    for (const name of ['Polaris-A', 'Polaris-B', 'Polaris-C', 'Polaris-D']) {
      // Terrain refinement or a camera move changes clearance; it must not change the state.
      for (const valueKm of [0.001, 0.0011, 0.0009, null]) {
        const { m } = inspect(u, name, parked, { surface: 'terrain', valueKm, status: valueKm == null ? 'pending' : 'current' });
        expect(m.subtitle, `${name} at ${valueKm}`).toBe('Landed on the Moon');
        expect(m.primary.map(r => r.id)).toEqual(['lat-lon', 'height']);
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

  it('flies during a flight and lands on the parked arc after it, with state throughout', () => {
    const f1 = flight(1), f2 = flight(2);
    const mid = inspect(u, 'Ingenuity', (f1.start + f1.end) / 2);
    expect(mid.f.positionAvailable).toBe(true);
    expect(mid.m.subtitle).toBe('Flying over Mars');
    // Between flights the scientific state now exists: the estimated parked site.
    const between = (f1.end + f2.start) / 2;
    expect(u.stateAvailability('Ingenuity', between).position.available).toBe(true);
    expect(u.stateAvailability('Ingenuity', between).attitude?.available).not.toBe(false);
    const parked = inspect(u, 'Ingenuity', between);
    expect(parked.m.subtitle).toBe('Landed on Mars');
    expect(parked.f.surface!.groundSpeedKmS).toBeLessThan(1e-6);
    // Just after touchdown, inside the flight arc's last seconds or the parked arc's first.
    expect(inspect(u, 'Ingenuity', f1.end + 30).m.subtitle).toBe('Landed on Mars');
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
