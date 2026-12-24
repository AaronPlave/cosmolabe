/**
 * Surface-site searches are always geometric (#471 review): switching a
 * body-pair search that runs under the context's LT+S to a surface site,
 * capturing it into a link and restoring that link all carry NONE, and core
 * rejects an explicit correction the site kinds do not compute with.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  Body, builtinEventKinds, EventSearch, FixedPointTrajectory, FixedRotation, surfaceSiteFromCoordinates, Universe,
} from '@cosmolabe/core';
import { analysis, analysisContext, createConfiguredEventQuery } from '../analysis.svelte';
import { captureSharedEvents, currentConfiguredQuery, ef, openConfiguredQuery, resetForScene, searchAbcorr, setDistanceMode, setParam } from '../event-finder.svelte';
import { validateEventLinkState } from '../event-link-state';
import { resolveViewerEventQuery } from '../event-query-signature';

const u = new Universe();
u.addBody(new Body({ name: 'Rock', radii: [100, 100, 100], trajectory: new FixedPointTrajectory([0, 0, 0]), rotation: new FixedRotation([1, 0, 0, 0], 'ECLIPJ2000') }));
const site = surfaceSiteFromCoordinates(u.getBody('Rock')!, 0, 0, 0, 'Pad')!;
const registry = builtinEventKinds();

afterEach(() => { resetForScene(); analysis.items = []; analysis.reference = { frame: 'J2000', abcorr: 'LT+S' }; });

describe('surface-site searches never inherit an aberration correction', () => {
  it('a body-pair LT+S search switched to a site search captures and restores as NONE', () => {
    analysis.reference = { frame: 'J2000', abcorr: 'LT+S' };
    const item = createConfiguredEventQuery({ kind: 'closest-approach', bodies: { observer: 'Rock', target: 'Craft' }, window: { start: 0, end: 1000 }, step: 60, abcorr: 'LT+S', params: { scope: 'local' } }, 'Rock / Craft', 'explicit');
    openConfiguredQuery(item.id);
    expect(currentConfiguredQuery()?.query.abcorr).toBe('LT+S');

    setDistanceMode('site', 'closest');
    setParam('site', JSON.stringify(site));
    expect(ef.kind).toBe('site-closest-approach');
    expect(currentConfiguredQuery()?.query.abcorr).toBe('NONE');
    expect(searchAbcorr(registry.get('site-closest-approach')!)).toBe('NONE');
    expect(resolveViewerEventQuery(currentConfiguredQuery()!, analysisContext()).abcorr).toBe('NONE');

    const link = captureSharedEvents()!;
    expect(link.queries[link.current!].query.abcorr).toBe('NONE');
    expect(validateEventLinkState(link).queries[link.current!].query.abcorr).toBe('NONE');
  });

  it('an older link that recorded the context correction for a site search restores as NONE', () => {
    const restored = validateEventLinkState({ version: 1, current: 0, queries: [{
      query: { id: 'q', kind: 'site-range', bodies: { target: 'Craft' }, window: { start: 0, end: 100 }, step: 10, abcorr: 'LT+S', params: { site, relation: '<', distanceKm: 250 } },
      label: 'Pad range', enabled: true, visible: true, windowMode: 'explicit', searched: false,
    }] });
    expect(restored.queries[0].query.abcorr).toBe('NONE');
  });

  it('a configured site search with no correction resolves to NONE, not the context reference', () => {
    analysis.reference = { frame: 'J2000', abcorr: 'LT+S' };
    const item = createConfiguredEventQuery({ kind: 'site-horizon', bodies: { target: 'Sun' }, window: { start: 0, end: 1000 }, params: { site } }, 'Pad sun', 'explicit');
    expect(resolveViewerEventQuery(item, analysisContext()).abcorr).toBe('NONE');
  });

  it('core rejects an explicit correction a site kind does not compute with', async () => {
    const search = new EventSearch({ registry, provider: {} as never, siteAnalysis: { geometry: () => ({ available: false }) } as never });
    const result = await search.run({ id: 'q', kind: 'site-horizon', bodies: { target: 'Sun' }, window: { start: 0, end: 10 }, step: 1, abcorr: 'LT+S', params: { site } });
    expect(result).toMatchObject({ ok: false, fault: { code: 'invalid-params', message: expect.stringMatching(/NONE/) } });
  });
});
