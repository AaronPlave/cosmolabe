/**
 * A search that found events but could not examine its whole window keeps
 * that fact with its results (#471 review): switching to another search and
 * back still says the list is incomplete and why.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { surfaceSiteFromCoordinates, Body, FixedPointTrajectory, FixedRotation, Universe, type GeometryEvent } from '@cosmolabe/core';
import { analysis, createConfiguredEventQuery, eventResultCompleteness, setEventResults } from '../analysis.svelte';
import { ef, openConfiguredQuery, resetForScene } from '../event-finder.svelte';

const u = new Universe();
u.addBody(new Body({ name: 'Rock', radii: [100, 100, 100], trajectory: new FixedPointTrajectory([0, 0, 0]), rotation: new FixedRotation([1, 0, 0, 0], 'ECLIPJ2000') }));
const site = surfaceSiteFromCoordinates(u.getBody('Rock')!, 0, 0, 0, 'Pad')!;

afterEach(() => { resetForScene(); analysis.items = []; analysis.eventResults = {}; analysis.eventResultRuns = {}; });

describe('searched-window completeness', () => {
  it('survives switching to another search and back', () => {
    const passes = createConfiguredEventQuery({ kind: 'site-closest-approach', bodies: { target: 'Craft' }, window: { start: 0, end: 1000 }, step: 10, params: { site } }, 'Passes', 'explicit');
    const other = createConfiguredEventQuery({ kind: 'closest-approach', bodies: { observer: 'Rock', target: 'Craft' }, window: { start: 0, end: 1000 }, step: 10 }, 'Other', 'explicit');
    const event: GeometryEvent = { id: `${passes.id}:0`, queryId: passes.id, kind: 'site-closest-approach', temporality: 'instant', et: 100, bodies: { observer: 'Rock', target: 'Craft' }, label: 'pass' };
    setEventResults(passes.id, [event], true, [{ code: 'unavailable', message: 'Not searched ET 400.0–600.0: no SPK data', window: { start: 400, end: 600 }, cause: new Error('x') }]);
    setEventResults(other.id, [], true);

    openConfiguredQuery(other.id);
    expect(eventResultCompleteness(other.id)).toEqual({ complete: true, gaps: [] });
    openConfiguredQuery(passes.id);
    expect(ef.hint).toBeNull();
    expect(eventResultCompleteness(passes.id)).toEqual({ complete: false, gaps: [{ code: 'unavailable', message: 'Not searched ET 400.0–600.0: no SPK data', window: { start: 400, end: 600 } }] });
  });

  it('an unfinished run claims nothing about completeness', () => {
    const q = createConfiguredEventQuery({ kind: 'site-closest-approach', bodies: { target: 'Craft' }, window: { start: 0, end: 1000 }, step: 10, params: { site } }, 'Passes', 'explicit');
    setEventResults(q.id, [], false);
    expect(eventResultCompleteness(q.id)).toBeNull();
  });
});
