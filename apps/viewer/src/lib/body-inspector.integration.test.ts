/**
 * The Selected Body inspector's facts on the real MoonFall scene (#349):
 * Polaris-B at Shackleton is a surface flight, its ground speed is measured
 * over the rotating Moon in MOON_ME, and its centre distance and osculating
 * elements no longer lead. The Moon itself reads as a natural body.
 */
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadCatalogFromUrl, etFromCalendarString, Universe, type CatalogJson } from '@cosmolabe/core';
import { createHeritageSpice } from '@cosmolabe/frames';
import { buildInspector, inspectorMotionFacts, surfaceMotionState } from './body-inspector';

const CATALOG = new URL('../../test-catalogs/moonfall-shackleton.json', import.meta.url).href;
const readJson = async (url: string) => JSON.parse(readFileSync(new URL(url), 'utf8')) as CatalogJson;

describe('inspector facts on moonfall-shackleton.json', () => {
  let u: Universe;
  const inFlight = etFromCalendarString('2028-12-15T10:04:00Z');
  const afterLanding = etFromCalendarString('2028-12-15T10:20:00Z');

  beforeAll(async () => {
    const graph = await loadCatalogFromUrl(CATALOG, readJson);
    const spice = await createHeritageSpice();
    for (const k of graph.kernels) {
      const raw = readFileSync(fileURLToPath(k.url));
      const buf = k.url.endsWith('.gz') ? gunzipSync(raw) : raw;
      await spice.furnish({ type: 'buffer', data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer, filename: k.url.split('/').pop()!.replace(/\.gz$/, '') });
    }
    u = new Universe(spice);
    for (const c of graph.catalogs) u.loadCatalog(c.json);
  });

  const model = (name: string, et: number, clearanceKm: number | null = 0.2) => {
    const f = inspectorMotionFacts(u, name, et, { positionAvailable: u.stateAvailability(name, et).position.available })!;
    return { f, m: buildInspector({ ...f, terrain: { clearanceKm, status: clearanceKm == null ? 'no-terrain' : 'sampled' },
      surfaceState: f.windowSamples ? surfaceMotionState(f.windowSamples, clearanceKm) : undefined, camera: { rangeKm: 17.7, height: null } }) };
  };

  it('leads Polaris-B in flight with clearance and a ground speed measured over the Moon', () => {
    const { f, m } = model('Polaris-B', inFlight);
    expect(f.surfaceRelative).toBe(true);
    expect(f.parent?.name).toBe('Moon');
    expect(m.context).toBe('surface');
    expect(m.subtitle).toBe('Spacecraft · Moon · Surface flight');
    expect(m.primary.map(r => r.id)).toEqual(['clearance', 'ground-speed']);
    // A hopper's ground speed is metres per second, far below the Moon's inertial motion about Earth.
    expect(f.surface!.groundSpeedKmS!).toBeGreaterThan(0);
    expect(f.surface!.groundSpeedKmS!).toBeLessThan(0.5);
    expect(f.surface!.latDeg).toBeLessThan(-89);
    expect(m.trajectory.map(r => r.id)).toEqual(['center-distance', 'relative-speed']);
  });

  it('reads Polaris-B as landed once it stops after its first hop', () => {
    const { m } = model('Polaris-B', afterLanding, 0);
    expect(m.subtitle).toBe('Spacecraft · Moon · Landed');
    expect(m.primary.map(r => r.id)).toEqual(['lat-lon', 'height']);
  });

  it('describes the Moon as a natural body about Earth', () => {
    const { m } = model('Moon', inFlight, null);
    expect(m.context).toBe('natural');
    expect(m.primary.map(r => r.id)).toEqual(['mean-radius', 'center-distance']);
    expect(m.primary[1].value).toMatch(/K km$/);
  });
});
