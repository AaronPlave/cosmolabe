/**
 * Surface-site Event Finder queries and the site-elevation timeline profile
 * (#217 phase 2) through the viewer's portable boundaries: shared-link
 * validation, form round trip, and profile sampling against the core geometry.
 */
import { describe, expect, it } from 'vitest';
import {
  Body, builtinEventKinds, FixedPointTrajectory, FixedRotation, surfacePointTargetGeometry, surfaceSiteFromCoordinates, Universe,
} from '@cosmolabe/core';
import { validateEventLinkState, type EventLinkState } from '../event-link-state';
import { validateProfileLinkState } from '../profile-link-state';
import { buildQuery, formForKind } from '../event-query';
import { profileQuantity, quantityAt, sampleProfile } from '../profile-sampling';
import { siteAnalysisUnsupported, siteProfileId, siteProfileLabel } from '../site-analysis-support';
import { vs } from '../viewer-state.svelte';

const u = new Universe();
u.addBody(new Body({ name: 'Rock', radii: [100, 100, 100], trajectory: new FixedPointTrajectory([0, 0, 0]), rotation: new FixedRotation([1, 0, 0, 0], 'ECLIPJ2000') }));
u.addBody(new Body({ name: 'Craft', trajectory: { stateAt: (et: number) => ({ position: [300 * Math.cos(et / 1000), 300 * Math.sin(et / 1000), 0], velocity: [0, 0, 0] }) } }));
const site = surfaceSiteFromCoordinates(u.getBody('Rock')!, 0, 0, 0, 'Pad')!;

const link = (params: Record<string, unknown>): EventLinkState => ({ version: 1, current: 0, queries: [{
  query: { id: 'q', kind: 'site-range', bodies: { target: 'Craft' }, window: { start: 0, end: 100 }, step: 10, abcorr: 'NONE', params },
  label: 'Pad range', enabled: true, visible: true, windowMode: 'explicit', searched: true,
}] });

describe('surface-site queries through the viewer boundaries', () => {

  it('accepts a portable site in a shared link and rejects a malformed one', () => {
    expect(validateEventLinkState(link({ site, relation: '<', distanceKm: 250 })).queries[0].query.params).toEqual({ site, relation: '<', distanceKm: 250 });
    expect(() => validateEventLinkState(link({ site: { kind: 'surface-point', version: 1, point: { bodyName: 'Rock' } }, relation: '<', distanceKm: 250 }))).toThrow(/site/);
  });

  it('round-trips the site through the string-valued form', () => {
    const kind = builtinEventKinds().get('site-horizon')!;
    const form = formForKind(kind, { start: 0, end: 100 });
    form.params.site = JSON.stringify(site);
    form.bodies.target = 'Craft';
    expect(buildQuery(kind, form, 'x').params).toMatchObject({ site, condition: 'above', reference: 'center' });
  });
});

describe('surface-site validation', () => {
  const { point } = site;
  const bad = (p: Record<string, unknown>) => ({ ...site, point: { ...point, ...p } });
  it.each([
    ['no hit/datum metadata', bad({ hit: undefined })],
    ['a latitude beyond the pole', bad({ latDeg: 91 })],
    ['a malformed datum', bad({ hit: { heightKm: 0, datum: { referenceShape: { kind: 'ellipsoid', radiiKm: [1, 2] } } } })],
    ['no frame', bad({ frame: undefined })],
    ['an inertial frame', bad({ frame: 'ECLIPJ2000' })],
    ['an inertial frame alias', bad({ frame: 'j2000' })],
    ['a zero position', bad({ bodyFixedPositionKm: [0, 0, 0] })],
  ])('rejects a site with %s, in links and searches alike', (_why, value) => {
    expect(() => validateEventLinkState(link({ site: value, relation: '<', distanceKm: 250 }))).toThrow(/site/);
    expect(() => validateProfileLinkState({ version: 1, profiles: [{ profile: { quantity: 'site-elevation', bodies: { observer: 'Rock', target: 'Craft' }, site: value }, label: 'x', enabled: true, visible: true }] })).toThrow(/site/);
    const fault = builtinEventKinds().get('site-range')!.validate!({ id: 'q', kind: 'site-range', bodies: { target: 'Craft' }, window: { start: 0, end: 1 }, step: 1, abcorr: 'NONE', params: { site: value, relation: '<', distanceKm: 1 } } as never);
    expect(fault).toMatchObject({ code: 'invalid-params' });
  });

  it('stores the parsed contract fields, not the link\'s raw object', () => {
    const stored = validateEventLinkState(link({ site: { ...site, extra: 1, point: { ...point, junk: true } }, relation: '<', distanceKm: 250 })).queries[0].query.params!.site;
    expect(stored).toEqual(site);
  });
});

describe('site-elevation timeline profile', () => {
  const spec = profileQuantity('site-elevation')!;
  const bodies = { observer: 'Rock', target: 'Craft' };
  const pos = (name: string, et: number) => u.absolutePositionOf(name, et);

  it('samples the Point Probe elevation, and is a gap without a site', () => {
    const at = 400;
    const g = surfacePointTargetGeometry(u, site, 'Craft', at);
    expect(g.available && quantityAt('site-elevation', bodies, at, pos, { universe: u, site })).toBe(g.available && g.elevationDeg);
    expect(quantityAt('site-elevation', bodies, at, pos)).toBeNull();
    const series = sampleProfile(spec, bodies, { start: 0, end: 6283 }, 33, pos, undefined, { universe: u, site });
    expect(Math.max(...series.values.map(v => v ?? -Infinity))).toBeCloseTo(90, 3);
    expect(spec).toMatchObject({ site: true, symmetric: true, unit: '°' });
  });

  it('gives each physical site its own profile identity and label', () => {
    const mars = new Body({ name: 'Mars', radii: [100, 100, 100], trajectory: new FixedPointTrajectory([0, 0, 0]), rotation: new FixedRotation([1, 0, 0, 0], 'ECLIPJ2000') });
    const onMars = surfaceSiteFromCoordinates(mars, 0, 0, 0)!;
    const raised = surfaceSiteFromCoordinates(u.getBody('Rock')!, 0, 0, 2)!;
    const ids = [site, onMars, raised].map(x => siteProfileId(x, 'Sun'));
    expect(new Set(ids).size).toBe(3);
    expect(siteProfileId(site, 'Sun')).toBe(siteProfileId(structuredClone(site), 'Sun'));
    expect(siteProfileId(site, 'Sun')).not.toBe(siteProfileId(site, 'Craft'));
    expect(ids.every(id => /^[a-zA-Z0-9_-]{1,100}$/.test(id))).toBe(true);
    expect(siteProfileLabel(onMars, 'Sun')).toBe('Sun elevation · Mars 0.000°N 0.000°E');
  });

  it('shares a site profile only with its site', () => {
    const profile = { quantity: 'site-elevation', bodies, site };
    expect(validateProfileLinkState({ version: 1, profiles: [{ profile, label: 'Craft elevation', enabled: true, visible: true }] }).profiles[0].profile.site).toEqual(site);
    expect(() => validateProfileLinkState({ version: 1, profiles: [{ profile: { quantity: 'site-elevation', bodies }, label: 'x', enabled: true, visible: true }] })).toThrow(/site/);
  });
});

describe('streamed catalogs', () => {
  it('refuses site analysis with the reason when a streamed catalog has no manifest to read it from, rather than using the playback slice', () => {
    expect(siteAnalysisUnsupported(['Rock', 'Craft'])).toBeNull();
    const prior = vs.kernelBuffer;
    vs.kernelBuffer = {} as typeof vs.kernelBuffer;
    try {
      expect(siteAnalysisUnsupported(['Rock', 'Craft'])).toMatch(/no kernel manifest.*playback time.*Point Probe/);
    } finally { vs.kernelBuffer = prior; }
  });
});
