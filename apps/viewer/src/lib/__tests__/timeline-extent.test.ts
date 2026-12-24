/** The timeline range the shipped catalogs open on, with only the leap seconds loaded. */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadCatalogFromUrl, Universe, type CatalogJson } from '@cosmolabe/core';
import { createHeritageSpice } from '@cosmolabe/frames';
import { extendTimelineBase, vs } from '../viewer-state.svelte';

const YEAR = 365.25 * 86_400;
const ROOT = new URL('../../../test-catalogs/', import.meta.url);
const LSK = readFileSync(fileURLToPath(new URL('kernels/naif0012.tls', ROOT)));
const read = (url: string) => readFileSync(fileURLToPath(new URL(url, ROOT)), 'utf8');

async function extent(name: string) {
  const graph = await loadCatalogFromUrl(new URL(name, ROOT).href, async (url) => JSON.parse(read(url)));
  const spice = await createHeritageSpice();
  await spice.furnish({ type: 'buffer', data: LSK.buffer.slice(LSK.byteOffset, LSK.byteOffset + LSK.byteLength) as ArrayBuffer, filename: 'naif0012.tls' });
  const universe = new Universe(spice, { resolveFile: (source) => { try { return read(source); } catch { return undefined; } } });
  for (const { json } of graph.catalogs) universe.loadCatalog(json as CatalogJson);
  const found = universe.getTimelineExtent();
  return found && { ...found, years: (found.end - found.start) / YEAR, from: new Date(Date.UTC(2000, 0, 1, 12) + found.start * 1000).toISOString().slice(0, 10), to: new Date(Date.UTC(2000, 0, 1, 12) + found.end * 1000).toISOString().slice(0, 10) };
}

describe('the full mission of a shipped catalog', () => {
  it('is launch to impact for Europa Clipper', async () => {
    const clipper = (await extent('europa-clipper.json'))!;
    expect(clipper).toMatchObject({ source: 'mission', from: '2024-10-14', to: '2034-09-03' });
    expect(clipper.years).toBeCloseTo(9.88, 1);
  });

  it('is the whole mission for streamed Cassini, and for a short one', async () => {
    expect(await extent('cassini-mission.json')).toMatchObject({ source: 'mission', from: '1997-10-15', to: '2017-09-15' });
    expect(await extent('ingenuity-jezero.json')).toMatchObject({ source: 'mission', from: '2021-04-19', to: '2025-01-18' });
  });

  it('is not claimed for a planetary catalog', async () => {
    for (const name of ['earth-moon.json', 'inner-planets-keplerian.json']) expect(await extent(name)).toBeUndefined();
  });
});

describe('going outside the mission', () => {
  it('grows the range, and stops calling it the mission', () => {
    Object.assign(vs, { scrubBaseMin: 0, scrubBaseMax: 1000, scrubMin: 0, scrubMax: 1000, scrubBaseIsMission: true });
    extendTimelineBase(500, 600);
    expect(vs.scrubBaseIsMission).toBe(true);
    extendTimelineBase(5000, 5000);
    expect(vs.scrubBaseMax).toBeGreaterThanOrEqual(5000);
    expect([vs.scrubBaseMin, vs.scrubBaseIsMission]).toEqual([0, false]);
  });
});
