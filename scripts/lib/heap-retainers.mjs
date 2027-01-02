// Heap-snapshot helpers for browser checks: count the objects that hold a
// given property and show what still keeps a few of them alive.
//
// A V8 heap snapshot is flat: `nodes` and `edges` are integer arrays laid out
// by `snapshot.meta.node_fields` and `edge_fields`. An edge's `to_node` is an
// offset into `nodes`; a property edge's `name_or_index` indexes `strings`.

/** Take a heap snapshot through a Chrome DevTools Protocol session. */
export async function takeHeapSnapshot(cdp) {
  const chunks = [];
  const onChunk = ({ chunk }) => chunks.push(chunk);
  cdp.on('HeapProfiler.addHeapSnapshotChunk', onChunk);
  try {
    await cdp.send('HeapProfiler.enable');
    await cdp.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false, captureNumericValue: false });
  } finally {
    cdp.off('HeapProfiler.addHeapSnapshotChunk', onChunk);
  }
  return JSON.parse(chunks.join(''));
}

function layout(snapshot) {
  const { meta } = snapshot.snapshot;
  const nf = meta.node_fields, ef = meta.edge_fields;
  return {
    nodeSize: nf.length, edgeSize: ef.length,
    nType: nf.indexOf('type'), nName: nf.indexOf('name'), nEdges: nf.indexOf('edge_count'), nSelf: nf.indexOf('self_size'),
    eType: ef.indexOf('type'), eName: ef.indexOf('name_or_index'), eTo: ef.indexOf('to_node'),
    nodeTypes: meta.node_types[nf.indexOf('type')], edgeTypes: meta.edge_types[ef.indexOf('type')],
  };
}

/**
 * Objects that own a property named in `properties`, how many there are, and
 * for up to `paths` of them the shortest chain of strong references from the
 * heap's root (weak references do not keep anything alive).
 *
 * `ignore` names references not to follow, such as a development-only
 * registry; `held` counts the objects still reachable without them, and the
 * paths are shown for those.
 */
export function retainedByProperty(snapshot, properties, { paths = 3, ignore = [] } = {}) {
  const L = layout(snapshot);
  const { nodes, edges, strings } = snapshot;
  const count = nodes.length / L.nodeSize;
  const firstEdge = new Uint32Array(count + 1);
  for (let i = 0, e = 0; i < count; i++) { firstEdge[i] = e; e += nodes[i * L.nodeSize + L.nEdges] * L.edgeSize; firstEdge[i + 1] = e; }
  const wanted = new Set(properties);
  const named = (t) => t === 'property' || t === 'internal' || t === 'shortcut' || t === 'context';
  const edgeName = (e) => {
    const t = L.edgeTypes[edges[e + L.eType]];
    return named(t) ? strings[edges[e + L.eName]] : `[${edges[e + L.eName]}]`;
  };
  const nodeName = (i) => `${L.nodeTypes[nodes[i * L.nodeSize + L.nType]]} ${strings[nodes[i * L.nodeSize + L.nName]]}`.slice(0, 80);

  const targets = [];
  for (let i = 0; i < count; i++) {
    for (let e = firstEdge[i]; e < firstEdge[i + 1]; e += L.edgeSize) {
      if (L.edgeTypes[edges[e + L.eType]] === 'property' && wanted.has(strings[edges[e + L.eName]])) { targets.push(i); break; }
    }
  }
  if (!targets.length) return { count: 0, held: 0, paths: [] };
  const skip = new Set(ignore);

  // Breadth-first from the root over strong edges: the first visit is the shortest path.
  const parentNode = new Int32Array(count).fill(-1), parentEdge = new Int32Array(count).fill(-1);
  parentNode[0] = 0;
  const queue = new Uint32Array(count); let head = 0, tail = 0; queue[tail++] = 0;
  while (head < tail) {
    const i = queue[head++];
    for (let e = firstEdge[i]; e < firstEdge[i + 1]; e += L.edgeSize) {
      const type = L.edgeTypes[edges[e + L.eType]];
      if (type === 'weak' || (skip.size && named(type) && skip.has(strings[edges[e + L.eName]]))) continue;
      const to = edges[e + L.eTo] / L.nodeSize;
      if (parentNode[to] !== -1) continue;
      parentNode[to] = i; parentEdge[to] = e; queue[tail++] = to;
    }
  }
  const held = targets.filter((t) => parentNode[t] !== -1);
  const out = [];
  for (const t of (held.length ? held : targets).slice(0, paths)) {
    if (parentNode[t] === -1) { out.push(['(unreachable: garbage awaiting collection)']); continue; }
    const chain = [];
    for (let n = t; n !== 0; n = parentNode[n]) chain.push(`${edgeName(parentEdge[n])} → ${nodeName(n)}`);
    out.push(chain.reverse().slice(-14));
  }
  return { count: targets.length, held: held.length, paths: out };
}
