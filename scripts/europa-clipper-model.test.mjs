/** The split Europa Clipper model against the source GLB it points into (#410). Needs Git LFS. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PATHS } from './build-europa-clipper-mission.mjs';
import { MODELS, OUTPUTS, part, SOURCE } from './build-europa-clipper-model.mjs';

const glb = readFileSync(MODELS + SOURCE);
const present = glb.toString('latin1', 0, 4) === 'glTF';

/** Triangles of a document in kilometers, by node name, with the node transforms applied. */
function triangles(doc) {
  const out = {};
  const rotate = ([x, y, z, w], [a, b, c]) => {
    const t = [2 * (y * c - z * b), 2 * (z * a - x * c), 2 * (x * b - y * a)];
    return [a + w * t[0] + y * t[2] - z * t[1], b + w * t[1] + z * t[0] - x * t[2], c + w * t[2] + x * t[1] - y * t[0]];
  };
  const read = (index, size) => {
    const a = doc.accessors[index], start = doc.bufferViews[a.bufferView].byteOffset + (a.byteOffset ?? 0);
    const value = { 5123: k => glb.readUInt16LE(start + 2 * k), 5125: k => glb.readUInt32LE(start + 4 * k), 5126: k => glb.readFloatLE(start + 4 * k) }[a.componentType];
    return Array.from({ length: a.count * size }, (_, k) => value(k));
  };
  const visit = (index, chain) => {
    const node = doc.nodes[index], path = [node, ...chain];
    if (node.mesh !== undefined) for (const p of doc.meshes[node.mesh].primitives) {
      const position = read(p.attributes.POSITION, 3), order = read(p.indices, 1);
      const list = out[node.name] ??= [];
      for (let k = 0; k < order.length; k += 3) list.push([0, 1, 2].map(j => path.reduce((v, n) => {
        const scaled = v.map((x, i) => x * (n.scale?.[i] ?? 1));
        const turned = n.rotation ? rotate(n.rotation, scaled) : scaled;
        return turned.map((x, i) => x + (n.translation?.[i] ?? 0));
      }, position.slice(3 * order[k + j], 3 * order[k + j] + 3))));
    }
    node.children?.forEach(c => visit(c, path));
  };
  doc.scenes[0].nodes.forEach(n => visit(n, []));
  return out;
}
const range = (list, axis) => list.flat().reduce(([a, b], v) => [Math.min(a, v[axis]), Math.max(b, v[axis])], [Infinity, -Infinity]);

describe.skipIf(!present)('Europa Clipper model parts', () => {
  it('are what the script makes from the source model', () => {
    for (const [name, side] of Object.entries(OUTPUTS)) expect(JSON.parse(readFileSync(MODELS + name, 'utf8')), name).toEqual(JSON.parse(JSON.stringify(part(glb, side))));
  });

  it('draw every triangle of the source exactly once', () => {
    const source = JSON.parse(glb.toString('utf8', 20, 20 + glb.readUInt32LE(12)));
    const total = source.meshes.flatMap(m => m.primitives).reduce((n, p) => n + source.accessors[p.indices].count / 3, 0);
    expect(Object.values(OUTPUTS).reduce((n, side) => n + Object.values(triangles(part(glb, side))).flat().length, 0)).toBe(total);
  });

  it('put each array in its own frame: cells toward +Z, REASON on the -Y edge, true size', () => {
    for (const side of [1, -1]) {
      const t = triangles(part(glb, side)), cells = t.solar_cells;
      const area = cells.map(([a, b, c]) => { const u = b.map((x, i) => x - a[i]), v = c.map((x, i) => x - a[i]); return [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]; });
      const sum = area.reduce((s, n) => s.map((x, i) => x + n[i]), [0, 0, 0]);
      expect(sum[2] / Math.hypot(...sum)).toBeCloseTo(1, 6);
      const x = range(cells, 0).map(v => v * side * 1000).sort((a, b) => a - b);
      expect(x[0]).toBeGreaterThan(2);
      expect(x[1]).toBeCloseTo(15.235, 2);
      // Four meters across, centered on the rotation axis.
      const y = range(cells, 1).map(v => v * 1000);
      expect(y[1] - y[0]).toBeCloseTo(4.065, 2);
      expect(Math.abs(y[0] + y[1])).toBeLessThan(0.05);
      expect(range(t.reason, 1)[1] * 1000).toBeLessThan(-2);
      const z = range(t.reason, 2).map(v => v * 1000);
      expect(Math.abs(z[0] + z[1])).toBeLessThan(0.1);
    }
  });

  it('leaves the views of the mounted instruments clear of the spacecraft', () => {
    const catalog = JSON.parse(readFileSync(PATHS.catalog, 'utf8'));
    const items = catalog.items.find(i => i.name === 'Europa Clipper').items;
    const model = Object.values(triangles(part(glb, 0))).flat();
    // Each looks along +Y of the bus, or `tilt` degrees from there toward +Z: then the model is turned back by as much. Half angles in degrees, along X and Z, wide enough for either detector orientation.
    const blocked = (position, half, tilt = 0) => {
      const s = Math.sin(tilt * Math.PI / 180), c = Math.cos(tilt * Math.PI / 180), turn = ([x, y, z]) => [x, c * y + s * z, c * z - s * y];
      const bus = tilt ? model.map(t => t.map(turn)) : model, [ox, oy, oz] = turn(position);
      const reach = Math.tan(half * Math.PI / 180);
      // A triangle whose corners all lie behind the aperture or beyond one side of the view cannot be in it.
      const near = bus.filter(t => t.some(p => p[1] > oy) && [0, 2].every(k => {
        const at = k ? oz : ox, inside = sign => t.some(p => sign * (p[k] - at) < reach * Math.max(p[1] - oy, 0) + 1e-9);
        return inside(1) && inside(-1);
      }));
      let hits = 0;
      for (let i = -4; i <= 4; i++) for (let j = -4; j <= 4; j++) {
        const d = [reach * i / 4, 1, reach * j / 4];
        if (near.some(([a, b, c]) => {
          const e = b.map((x, k) => x - a[k]), f = c.map((x, k) => x - a[k]), o = [ox - a[0], oy - a[1], oz - a[2]];
          const cross = (p, q) => [p[1] * q[2] - p[2] * q[1], p[2] * q[0] - p[0] * q[2], p[0] * q[1] - p[1] * q[0]], dot = (p, q) => p[0] * q[0] + p[1] * q[1] + p[2] * q[2];
          const p = cross(d, f), det = dot(e, p), q = cross(o, e), u = dot(o, p) / det, v = dot(d, q) / det;
          return det !== 0 && u >= 0 && v >= 0 && u + v <= 1 && dot(f, q) / det > 1e-6;
        })) hits++;
      }
      return hits;
    };
    for (const [name, half, tilt] of [['EIS WAC', 24], ['E-THEMIS', 3], ['UVS airglow port', 4], ['UVS solar port', 1, 40]]) {
      const { trajectory, trajectoryFrame } = items.find(i => i.name === name);
      expect(trajectoryFrame, name).toEqual({ type: 'BodyFixed', body: 'Europa Clipper' });
      expect(blocked(trajectory.position, half, tilt), name).toBe(0);
      // The spacecraft origin is inside the bus: a camera there sees nothing else.
      expect(blocked([0, 0, 0], half, tilt), name).toBe(81);
    }
  });
});
