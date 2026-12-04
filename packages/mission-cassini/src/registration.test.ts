import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { Universe, type CatalogJson } from '@cosmolabe/core';
import { installMissionPlugins, type RendererContext } from '@cosmolabe/three';
import registration from './registration.js';
import { CassiniMissionPlugin } from './plugin.js';

const catalog = (name: string): CatalogJson =>
  JSON.parse(readFileSync(new URL(`../../../apps/viewer/test-catalogs/${name}`, import.meta.url), 'utf8'));

/** The demo's observations, with the Cassini sensors they name, loaded offline (no SPICE). */
function demo(): Universe {
  const obs = catalog('cassini-observations.json') as unknown as { items: unknown[] };
  const universe = new Universe();
  universe.loadCatalog({
    items: [
      { name: 'Saturn', trajectory: { type: 'FixedPoint', position: [0, 0, 0] } },
      { name: 'Titan', center: 'Saturn', trajectory: { type: 'FixedPoint', position: [1e6, 0, 0] } },
      {
        name: 'Cassini', center: 'Saturn', trajectory: { type: 'FixedPoint', position: [2e6, 0, 0] },
        items: ['ISS NAC', 'ISS WAC'].map((name) => ({
          name, center: 'Cassini', trajectory: { type: 'FixedPoint', position: [0, 0, 0] }, geometry: { type: 'Sensor' },
        })),
      },
      ...obs.items,
    ],
  } as never);
  return universe;
}

describe('Cassini mission plugin registration', () => {
  it('applies to the Cassini observations demo and installs one plugin', () => {
    const used: unknown[] = [];
    expect(installMissionPlugins({ use: (p) => used.push(p) }, demo(), [registration])).toEqual(['cassini-observations']);
    expect(used).toHaveLength(1);
  });

  it('does not apply to a Cassini scene without observations', () => {
    const universe = new Universe();
    universe.loadCatalog({ items: [{ name: 'Cassini', trajectory: { type: 'FixedPoint', position: [0, 0, 0] } }] } as never);
    expect(registration.appliesTo(universe)).toBe(false);
  });

  it('groups the demo into its 22 archive campaigns, labels raw, and ticks each unique exposure', () => {
    const plugin = new CassiniMissionPlugin();
    const ctx = { universe: demo() } as unknown as RendererContext;
    const [campaigns, frames] = plugin.ui.timelineTracks!;
    const spans = campaigns!.getIntervals(-Infinity, Infinity, ctx);
    expect(spans).toHaveLength(22);
    expect(spans.some((s) => s.label?.startsWith('ISS_000RI_SOISPTURN183_SP · '))).toBe(true);
    const exposures = frames!.getIntervals(-Infinity, Infinity, ctx);
    expect(exposures).toHaveLength(299);
    const record = exposures.find(iv => iv.observation?.exposure?.recordId === 'co-iss-n1467453380')!;
    expect(record.observation?.target).toBe('Titan');
    expect(record.observationAlternatives?.map(o => o.target)).toEqual(['Saturn']);
    expect(frames!.getIntervals(record.startEt, record.endEt, ctx)).toContain(record);
  });

  it('opens every campaign on the primary component of its first exposure and retains the full span', () => {
    const plugin = new CassiniMissionPlugin();
    const ctx = { universe: demo() } as RendererContext;
    const [campaigns, frames] = plugin.ui.timelineTracks!;
    const exposures = frames!.getIntervals(-Infinity, Infinity, ctx);
    const spans = campaigns!.getIntervals(-Infinity, Infinity, ctx);
    for (const span of spans) {
      const records = exposures.filter(iv => iv.observation?.campaign === span.observation?.campaign);
      const first = [...records].sort((a, b) => a.startEt - b.startEt)[0]!;
      expect(span.observation).toMatchObject({ name: first.observation!.name, target: first.observation!.target });
      expect(span.observation?.exposure).toBeUndefined();
      expect(span.startEt).toBe(first.startEt);
      expect(span.endEt).toBe(Math.max(...records.map(iv => iv.endEt)));
    }
    expect(spans.find(iv => iv.observation?.campaign === 'ISS_000TI_SPOLEB001_PRIME')?.observation?.target).toBe('Titan');
  });

  it('uses the image index for Iapetus and counts each product once across all geometry rows', () => {
    const plugin = new CassiniMissionPlugin();
    const frameTrack = plugin.ui.timelineTracks![1]!;
    const products = frameTrack.getIntervals(-Infinity, Infinity, { universe: demo() } as RendererContext);
    const iapetus = products.find(iv => iv.observation?.exposure?.recordId === 'co-iss-n1467546410')!;
    expect(iapetus.observation).toMatchObject({
      target: 'Iapetus', exposure: { intendedTarget: 'Iapetus', archiveTarget: 'IAPETUS', geometryReferences: ['Iapetus', 'Saturn'] },
    });
    expect(iapetus.observationAlternatives?.map(o => o.target)).toEqual(['Saturn']);
    expect(iapetus.endEt - iapetus.startEt).toBeCloseTo(1.2);
    expect(new Set(products.map(product => product.observation?.exposure?.recordId)).size).toBe(299);
    expect(products.filter(product => product.observationAlternatives?.length)).toHaveLength(215);
    for (const product of products) {
      for (const component of product.observationAlternatives ?? []) {
        expect(component.exposure?.recordId).toBe(product.observation?.exposure?.recordId);
        expect(component.exposure?.intendedTarget).toBe(product.observation?.exposure?.intendedTarget);
      }
    }
  });

  it('creates an independent plugin for each scene', () => {
    expect(registration.create()).not.toBe(registration.create());
  });
});
