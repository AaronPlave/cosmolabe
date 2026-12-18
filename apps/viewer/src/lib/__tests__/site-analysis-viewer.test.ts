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

const u = new Universe();
u.addBody(new Body({ name: 'Rock', radii: [100, 100, 100], trajectory: new FixedPointTrajectory([0, 0, 0]), rotation: new FixedRotation([1, 0, 0, 0], 'ECLIPJ2000') }));
u.addBody(new Body({ name: 'Craft', trajectory: { stateAt: (et: number) => ({ position: [300 * Math.cos(et / 1000), 300 * Math.sin(et / 1000), 0], velocity: [0, 0, 0] }) } }));
const site = surfaceSiteFromCoordinates(u.getBody('Rock')!, 0, 0, 0, 'Pad')!;

describe('surface-site queries through the viewer boundaries', () => {
  const link = (params: Record<string, unknown>): EventLinkState => ({ version: 1, current: 0, queries: [{
    query: { id: 'q', kind: 'site-range', bodies: { target: 'Craft' }, window: { start: 0, end: 100 }, step: 10, abcorr: 'NONE', params },
    label: 'Pad range', enabled: true, visible: true, windowMode: 'explicit', searched: true,
  }] });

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

  it('shares a site profile only with its site', () => {
    const profile = { quantity: 'site-elevation', bodies, site };
    expect(validateProfileLinkState({ version: 1, profiles: [{ profile, label: 'Craft elevation', enabled: true, visible: true }] }).profiles[0].profile.site).toEqual(site);
    expect(() => validateProfileLinkState({ version: 1, profiles: [{ profile: { quantity: 'site-elevation', bodies }, label: 'x', enabled: true, visible: true }] })).toThrow(/site/);
  });
});
