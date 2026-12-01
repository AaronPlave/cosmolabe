// Host extensions (a host's tool and actions in native chrome), selection
// without inspection, and a selected activity's whole hierarchy as context.
import { describe, expect, it } from 'vitest';
import type { MissionActivity } from '@cosmolabe/core';
import { actionsFor, featureTarget, hostExt, onHostAction, runHostAction, surfacePointTarget } from '../host-extension.svelte';
import { isToolAvailable } from '../shell.svelte';
import { bodyInspected, eventInspected, inspection } from '../inspection.svelte';
import { workspace } from '../workspace.svelte';
import { selectBody } from '../viewer-state.svelte';
import { activityHierarchy, ef, setSelection } from '../event-finder.svelte';

describe('host extensions', () => {
  it('offers the host tool only while the host supplies one', () => {
    hostExt.tool = null;
    expect(isToolAvailable('host')).toBe(false);
    hostExt.tool = { label: 'Mission planning', sections: [] };
    expect(isToolAvailable('host')).toBe(true);
    hostExt.tool = null;
  });

  it('gives surface points planetocentric, east, [-180, 180) from the body-fixed position', () => {
    const t = surfacePointTarget({
      bodyName: 'Moon', frame: 'MOON_ME', bodyFixedPositionKm: [-1, -1e-9, -1737], latDeg: -89.9, lonDeg: 0, latitudeKind: 'geodetic',
    } as never);
    expect(t.kind).toBe('surface-point');
    expect(t.lonDeg).toBeCloseTo(-180, 6);
    expect(t.lonDeg).toBeGreaterThanOrEqual(-180);
    expect(t.latDeg).toBeCloseTo(-89.967, 3);
    expect(t.frame).toBe('MOON_ME');
  });

  it('gives shapes as GeoJSON [lon, lat] with the layer frame and datum', () => {
    const t = featureTarget(
      { id: 'l', body: 'Moon', frame: 'MOON_ME_DE421', datum: { referenceShape: { kind: 'sphere', radiusKm: 1737.4 } } } as never,
      { id: 'f', properties: { name: 'Floor' }, geometry: { type: 'Polygon', coordinates: [[{ latDeg: -89.7, lonDeg: 10 }, { latDeg: -89.8, lonDeg: 20, heightKm: -1 }]] } } as never,
    );
    expect(t.geometry).toEqual({ type: 'Polygon', coordinates: [[[10, -89.7], [20, -89.8, -1]]] });
    expect(t.frame).toBe('MOON_ME_DE421');
    expect(t.datum).toEqual({ kind: 'sphere', radiusKm: 1737.4 });
  });

  it('matches actions by target kind, body and geometry, and calls listeners back', () => {
    hostExt.contextActions = [
      { id: 'dest', label: 'Use as destination', on: 'surface-point', body: 'Moon' },
      { id: 'region', label: 'Use as survey region', on: 'feature', geometry: ['Polygon'] },
    ];
    const point = { kind: 'surface-point', body: 'Moon', frame: null, latDeg: 0, lonDeg: 0, bodyFixedKm: [1, 0, 0] } as const;
    expect(actionsFor(point).map((a) => a.id)).toEqual(['dest']);
    expect(actionsFor({ ...point, body: 'Mars' })).toEqual([]);
    const feature = (type: string) => ({ kind: 'feature', body: 'Moon', frame: 'MOON_ME', layerId: 'l', featureId: 'f', name: 'n',
      geometry: { type, coordinates: [] }, datum: { kind: 'sphere', radiusKm: 1737.4 }, properties: {} }) as const;
    expect(actionsFor(feature('Polygon')).map((a) => a.id)).toEqual(['region']);
    expect(actionsFor(feature('LineString'))).toEqual([]);
    const seen: string[] = [];
    const off = onHostAction((e) => seen.push(e.action));
    runHostAction('dest', point);
    off();
    runHostAction('dest', point);
    expect(seen).toEqual(['dest']);
    hostExt.contextActions = [];
  });
});

describe('selection without inspection', () => {
  it('a body is inspected when selected again, or always with autoInspect', () => {
    workspace.ui.autoInspect = false;
    selectBody('Polaris-A');
    expect(bodyInspected('Polaris-A')).toBe(false);
    selectBody('Polaris-A');
    expect(bodyInspected('Polaris-A')).toBe(true);
    selectBody('Moon');
    expect(bodyInspected('Moon')).toBe(false);
    workspace.ui.autoInspect = true;
    expect(bodyInspected('Moon')).toBe(true);
    selectBody(null);
  });

  it('an event is inspected when selected again', () => {
    workspace.ui.autoInspect = false;
    const e = { id: 'a1', queryId: 'activity:x' };
    setSelection(e);
    expect(ef.selectedId).toBe('a1');
    expect(eventInspected(e)).toBe(false);
    setSelection(e);
    expect(eventInspected(e)).toBe(true);
    setSelection({ id: 'a2', queryId: 'activity:x' });
    expect(inspection.event).toBeNull();
    setSelection(null);
    workspace.ui.autoInspect = true;
  });
});

describe('activityHierarchy', () => {
  const act = (id: string, start: number, parent?: string, enabled?: boolean) =>
    ({ id, start, end: start + 1, parent, enabled, vehicle: 'V' }) as unknown as MissionActivity;
  const survey = act('survey', 0);
  const frames = Array.from({ length: 68 }, (_, i) => act(`frame${i}`, i, 'survey'));
  const all = [act('hop', -10), survey, ...frames, act('other', 100), act('off', 5, 'survey', false)];

  it('selecting the parent gives all its children, unbounded, without disabled ones', () => {
    const h = activityHierarchy(survey, all);
    expect(h[0]).toBe(survey);
    expect(h).toHaveLength(69);
    expect(h.some((a) => a.id === 'off' || a.id === 'other')).toBe(false);
  });

  it('selecting a child keeps the parent and every sibling', () => {
    const h = activityHierarchy(frames[40], all);
    expect(h[0]).toBe(frames[40]);
    expect(h).toHaveLength(69);
    expect(h).toContain(survey);
  });

  it('an activity with no hierarchy is alone; parent cycles terminate', () => {
    expect(activityHierarchy(all[0], all)).toEqual([all[0]]);
    const a = act('a', 0, 'b'), b = act('b', 1, 'a');
    expect(activityHierarchy(a, [a, b]).map((x) => x.id).sort()).toEqual(['a', 'b']);
  });
});
