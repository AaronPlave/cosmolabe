import { Box3, Triangle, Vector3 } from 'three';

// The same face order and orientation as CubeSphere and the radial shader.
const faces = ['px', 'nx', 'py', 'ny', 'pz', 'nz'];
const axes = [[1, -3, 2], [-1, 3, 2], [2, 1, -3], [-2, 1, 3], [3, 1, 2], [-3, -1, 2]];
const component = (values, i, axis) => Math.sign(axis) * values[i + Math.abs(axis) - 1];

export function buildIrregularPageBounds(positions, margin) {
  const level = 5, size = 2 ** level;
  const limits = axes.map(() => new Float64Array(size * size * 2).fill(Infinity));
  const triangle = new Triangle(), origin = new Vector3(), closest = new Vector3();
  const box = new Box3();
  // Keep the authored triangle and every emitted cut in the same envelope.
  function add(indices) {
    for (let i = 0; i < indices.length; i += 3) {
      const ia = indices[i] * 3, ib = indices[i + 1] * 3, ic = indices[i + 2] * 3;
      triangle.a.fromArray(positions, ia);
      triangle.b.fromArray(positions, ib);
      triangle.c.fromArray(positions, ic);
      const distance = triangle.closestPointToPoint(origin, closest).length();
      const minRadius = Math.max(0, (Number.isFinite(distance) ? distance
        : box.makeEmpty().expandByPoint(triangle.a).expandByPoint(triangle.b).expandByPoint(triangle.c).distanceToPoint(origin)) - margin);
      const maxRadius = Math.sqrt(Math.max(triangle.a.lengthSq(), triangle.b.lengthSq(), triangle.c.lengthSq())) + margin;
      for (let f = 0; f < axes.length; f++) {
        const [n, u, v] = axes[f];
        const na = component(positions, ia, n), nb = component(positions, ib, n), nc = component(positions, ic, n);
        if (Math.max(na, nb, nc) + margin <= 0) continue;
        const ua = component(positions, ia, u), ub = component(positions, ib, u), uc = component(positions, ic, u);
        const va = component(positions, ia, v), vb = component(positions, ib, v), vc = component(positions, ic, v);
        const pad = 2 * margin;
        if (Math.max(na - ua, nb - ub, nc - uc) < -pad || Math.max(na + ua, nb + ub, nc + uc) < -pad
          || Math.max(na - va, nb - vb, nc - vc) < -pad || Math.max(na + va, nb + vb, nc + vc) < -pad) continue;
        const minN = Math.min(na, nb, nc);
        // On a positive face, ratios of an interior point are convex
        // combinations of its vertex ratios. If a triangle crosses n=0,
        // conservatively include the whole face.
        // Cap projection at the face edge after expanding. If a vertex is
        // far outside the face, its ratio may amplify the denominator error.
        const expansion = minN > margin ? margin * (1 + Math.max(
          Math.abs(ua / na), Math.abs(ub / nb), Math.abs(uc / nc),
          Math.abs(va / na), Math.abs(vb / nb), Math.abs(vc / nc),
        )) / (minN - margin) : Infinity;
        const cell = value => Math.max(0, Math.min(size - 1, Math.floor((1 + value) * size / 2)));
        const x0 = expansion === Infinity ? 0 : cell(Math.min(ua / na, ub / nb, uc / nc) - expansion);
        const x1 = expansion === Infinity ? size - 1 : cell(Math.max(ua / na, ub / nb, uc / nc) + expansion);
        const y0 = expansion === Infinity ? 0 : cell(Math.min(va / na, vb / nb, vc / nc) - expansion);
        const y1 = expansion === Infinity ? size - 1 : cell(Math.max(va / na, vb / nb, vc / nc) + expansion);
        const face = limits[f];
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
          const pair = 2 * (y * size + x);
          face[pair] = Math.min(face[pair], minRadius);
          face[pair + 1] = Math.max(face[pair + 1] === Infinity ? 0 : face[pair + 1], maxRadius);
        }
      }
    }
  }
  function serialize() {
    const levels = Object.fromEntries(faces.map((face, f) => {
      const pyramid = [];
      pyramid[level] = Array.from(limits[f], (v, i) => !Number.isFinite(v) ? 0 :
        (i % 2 ? Math.ceil(v * 100) : Math.floor(v * 100)));
      for (let l = level - 1; l >= 0; l--) {
        const width = 2 ** l, child = pyramid[l + 1];
        const parent = pyramid[l] = [];
        for (let y = 0; y < width; y++) for (let x = 0; x < width; x++) {
          const i = 2 * (2 * y * (2 * width) + 2 * x);
          const offsets = [i, i + 2, i + 4 * width, i + 4 * width + 2];
          const min = Math.min(...offsets.filter(j => child[j + 1] > 0).map(j => child[j]));
          parent.push(Number.isFinite(min) ? min : 0, Math.max(...offsets.map(j => child[j + 1])));
        }
      }
      return [face, pyramid];
    }));
    return { version: 1, limitsCm: levels };
  }
  return { add, serialize };
}
