import { describe, expect, it } from 'vitest';
import { retainedByProperty } from '../lib/heap-retainers.mjs';

// A tiny snapshot in V8's flat layout: root → window →(cache)→ map →(elem 0)→ result,
// plus a result held only weakly.
function snapshot() {
  const strings = ['(root)', 'Window', 'Map', 'Object', 'cache', 'trajectoryAnalysis', 'x'];
  const node_fields = ['type', 'name', 'id', 'self_size', 'edge_count'];
  const edge_fields = ['type', 'name_or_index', 'to_node'];
  const node_types = [['hidden', 'object', 'synthetic']];
  const edge_types = [['context', 'element', 'property', 'internal', 'hidden', 'shortcut', 'weak']];
  const N = node_fields.length;
  // nodes: 0 root, 1 window, 2 map, 3 result, 4 weak-only result, 5 analysis payload
  const nodes = [
    2, 0, 1, 0, 2,
    1, 1, 2, 0, 1,
    1, 2, 3, 0, 1,
    1, 3, 4, 0, 1,
    1, 3, 5, 0, 1,
    1, 3, 6, 0, 0,
  ];
  const P = 2, E = 1, W = 6;
  const edges = [
    P, 1, 1 * N, W, 6, 4 * N, // root → window, root ⇢ weak result
    P, 4, 2 * N,              // window.cache → map
    E, 0, 3 * N,              // map[0] → result
    P, 5, 5 * N,              // result.trajectoryAnalysis
    P, 5, 5 * N,              // weak result.trajectoryAnalysis
  ];
  return { snapshot: { meta: { node_fields, edge_fields, node_types, edge_types } }, nodes, edges, strings };
}

describe('retainedByProperty', () => {
  it('counts objects with the property and names the strong path to each', () => {
    const r = retainedByProperty(snapshot(), ['trajectoryAnalysis'], { paths: 2 });
    expect(r.count).toBe(2);
    expect(r.held).toBe(1);
    expect(r.paths).toEqual([['Window → object Window', 'cache → object Map', '[0] → object Object']]);
  });
  it('does not follow references it is told to ignore', () => {
    const r = retainedByProperty(snapshot(), ['trajectoryAnalysis'], { ignore: ['cache'] });
    expect(r.count).toBe(2);
    expect(r.held).toBe(0);
    expect(r.paths).toEqual([['(unreachable: garbage awaiting collection)'], ['(unreachable: garbage awaiting collection)']]);
  });
  it('reports none when nothing holds the property', () => {
    expect(retainedByProperty(snapshot(), ['trajectoryInterval'])).toEqual({ count: 0, held: 0, paths: [] });
  });
});
