import { describe, expect, it } from 'vitest';
import { eventHoverTargets, hoverTarget } from '../timeline.svelte';

describe('a result exactly at an activity edge on the collapsed strip (#338 browser evidence)', () => {
  // An activity from 0.2 to 0.6 of the window, and a Lowest result at each of its ends.
  const activity = { id: 'activity', fraction: 0.2, endFraction: 0.6 };
  it('lands the hover and click on the result, not the activity, in either order', () => {
    for (const at of [0.2, 0.6]) {
      const lowest = { id: 'lowest', fraction: at, endFraction: at };
      for (const ticks of [[lowest, activity], [activity, lowest]]) {
        expect(hoverTarget(at, 800, eventHoverTargets(ticks)).id).toBe('lowest');
      }
    }
  });
  it('still previews the activity inside it and at an edge with no result', () => {
    const targets = eventHoverTargets([activity, { id: 'lowest', fraction: 0.2, endFraction: 0.2 }]);
    expect(hoverTarget(0.4, 800, targets).id).toBe('activity');
    expect(hoverTarget(0.6, 800, targets).id).toBe('activity');
  });
});
