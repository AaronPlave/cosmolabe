/**
 * Event Finder families (#471 review): six user-facing questions over the
 * registered kinds, with the Distance controls mapping onto the four existing
 * distance kinds and reconstructing from a configured query.
 */
import { describe, expect, it } from 'vitest';
import { builtinEventKinds } from '@cosmolabe/core';
import { DISTANCE_FINDS, distanceKind, distanceMode, familyDefaultKind, familyOfKind, unfamiliarKinds, type DistanceFrom } from '../event-families';

describe('event families', () => {
  it('covers every registered kind with one of six families', () => {
    const kinds = builtinEventKinds().list();
    const families = ['distance', 'horizon', 'occultation', 'separation', 'phase', 'altitude'] as const;
    expect(unfamiliarKinds(kinds)).toEqual([]);
    expect(new Set(kinds.map(k => familyOfKind(k.kind)))).toEqual(new Set(families));
    for (const f of families) expect(familyOfKind(familyDefaultKind(f))).toBe(f);
  });

  it('maps every supported From × Find to one distance kind and back', () => {
    const registry = builtinEventKinds();
    for (const from of ['body', 'site'] as DistanceFrom[]) {
      for (const { value: find, site } of DISTANCE_FINDS) {
        const chosen = distanceKind(from, find);
        if (from === 'site' && !site) { expect(chosen).toMatchObject({ unavailable: expect.stringMatching(/body pairs/) }); continue; }
        if ('unavailable' in chosen) throw new Error(chosen.unavailable);
        const kind = registry.get(chosen.kind)!;
        // The mode parameters are values the kind itself accepts.
        for (const [key, value] of Object.entries(chosen.params)) {
          const spec = kind.params!.find(p => p.key === key)!;
          expect(spec.kind === 'choice' && spec.options.some(o => o.value === value)).toBe(true);
        }
        expect(distanceMode(chosen.kind, chosen.params)).toEqual({ from, find });
      }
    }
  });

  it('reconstructs the controls of existing queries, legacy and site', () => {
    expect(distanceMode('closest-approach', {})).toEqual({ from: 'body', find: 'closest' });
    expect(distanceMode('closest-approach', { extremum: 'maximum' })).toEqual({ from: 'body', find: 'farthest' });
    expect(distanceMode('distance-range', { relation: '=' })).toEqual({ from: 'body', find: 'exactly' });
    expect(distanceMode('site-range', { relation: '>', metric: 'ground-track' })).toEqual({ from: 'site', find: 'beyond' });
    expect(distanceMode('site-range', { relation: '=' })).toEqual({ from: 'site', find: 'exactly' });
    expect(distanceMode('site-closest-approach', { extremum: 'minimum' })).toEqual({ from: 'site', find: 'closest' });
    expect(distanceMode('site-horizon', {})).toBeNull();
    expect(distanceMode('occultation', {})).toBeNull();
  });
});
