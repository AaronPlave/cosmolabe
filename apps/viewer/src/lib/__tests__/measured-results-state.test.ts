import { describe, expect, it } from 'vitest';
import { analysis, immutableResults, setEventResults } from '../analysis.svelte';

describe('measured results are kept as plain records, not deep reactive state (#338)', () => {
  it('stores the same result objects under their own prototype, which Svelte does not proxy', () => {
    const measured = { id: 'a', queryId: 'q', kind: 'trajectory-extremum', temporality: 'instant', et: 1, bodies: {}, trajectoryAnalysis: { location: { positionKm: [1, 2, 3] } } };
    const ordinary = { id: 'b', queryId: 'q', kind: 'occultation', temporality: 'instant', et: 2, bodies: {} };
    setEventResults('q', [measured, ordinary] as never);
    expect(analysis.eventResults.q[0]).toBe(measured);
    expect(analysis.eventResults.q[0].trajectoryAnalysis).toBe(measured.trajectoryAnalysis);
    expect(Object.getPrototypeOf(measured)).not.toBe(Object.prototype);
    // Other kinds keep a plain prototype.
    expect(Object.getPrototypeOf(ordinary)).toBe(Object.prototype);
    // Same fields, JSON and spreads unchanged.
    expect(JSON.parse(JSON.stringify(measured))).toEqual({ ...measured });
    expect(immutableResults([measured])[0]).toBe(measured);
    // The stored list is not deep state either: no per-index sources to outlive it.
    const stored = analysis.eventResults.q;
    expect(Array.isArray(stored)).toBe(true);
    expect(Object.getPrototypeOf(stored)).not.toBe(Array.prototype);
    expect(stored.map(e => e.id)).toEqual(['a', 'b']);
    expect(Object.getPrototypeOf(stored.slice(0, 1))).toBe(Array.prototype);
    expect(JSON.parse(JSON.stringify(stored))).toHaveLength(2);
    // A list with no measured results stays ordinary state.
    expect(Object.getPrototypeOf(immutableResults([ordinary]))).toBe(Array.prototype);
  });
});
