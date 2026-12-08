#!/usr/bin/env node
// Check the topology at every parent/child boundary of a built irregular tileset.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MeshoptDecoder } from 'meshoptimizer';
import { Box3, Triangle, Vector3 } from 'three';

const [root = 'apps/viewer/test-catalogs/data/bennu-surface-v21', control, expectedTriangles] = process.argv.slice(2);
const leafCount = expectedTriangles ? Number(expectedTriangles)
  : JSON.parse(readFileSync(join(root, 'surface-product.json'))).mesh.sourceTriangleCount;
const tileset = JSON.parse(readFileSync(join(root, 'tileset.json')));
await MeshoptDecoder.ready;
const vertices = new Map();
let checked = 0;
let leafPlates = 0;
let minimumSurfaceRadiusMeters = Infinity, maximumSurfaceRadiusMeters = 0;
const origin = new Vector3(), closest = new Vector3(), triangle = new Triangle();
const triangleBox = new Box3();

let maximumDisplacementMeters = 0, maximumNormalDegrees = 0, geometryBytes = 0, wireBytes = 0;
let radialSamples = 0;
const radialPages = tileset.extras?.radialPageBounds?.limitsCm;
function checkRadialBounds(point) {
  // Restore body-fixed Z-up from glTF Y-up, then use the shader's face chart.
  const x = point.x, y = -point.z, z = point.y;
  const ax = Math.abs(x), ay = Math.abs(y), az = Math.abs(z);
  let face, u, v;
  if (ax >= ay && ax >= az) {
    face = x >= 0 ? 'px' : 'nx'; u = (x >= 0 ? -z : z) / ax; v = y / ax;
  } else if (ay >= az) {
    face = y >= 0 ? 'py' : 'ny'; u = x / ay; v = (y >= 0 ? -z : z) / ay;
  } else {
    face = z >= 0 ? 'pz' : 'nz'; u = (z >= 0 ? x : -x) / az; v = y / az;
  }
  const radiusCm = 100 * point.length();
  for (const [level, limits] of radialPages[face].entries()) {
    const size = 2 ** level;
    const cell = c => Math.min(size - 1, Math.floor(size * (1 + c) / 2));
    const i = 2 * (cell(v) * size + cell(u));
    assert.ok(limits[i] <= radiusCm && limits[i + 1] >= radiusCm,
      `Decoded point outside page bounds on ${face}/${level} at ${[u, v, radiusCm]}`);
  }
  radialSamples++;
}

function decode(directory, path) {
  const file = readFileSync(join(directory, path));
  const size = file.readUInt32LE(12);
  const doc = JSON.parse(file.subarray(20, 20 + size));
  const mesh = doc.meshes[0].primitives[0];
  function read(index) {
    const accessor = doc.accessors[index];
    const view = doc.bufferViews[accessor.bufferView].extensions.EXT_meshopt_compression;
    const data = new Uint8Array(view.count * view.byteStride);
    const start = 28 + size + view.byteOffset;
    MeshoptDecoder.decodeGltfBuffer(data, view.count, view.byteStride,
      file.subarray(start, start + view.byteLength), view.mode);
    const ArrayType = { 5120: Int8Array, 5122: Int16Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array }[accessor.componentType];
    const raw = new ArrayType(data.buffer);
    if (accessor.type === 'SCALAR') return raw;
    const stride = view.byteStride / raw.BYTES_PER_ELEMENT;
    const scale = accessor.normalized ? 1 / 127 : index === mesh.attributes.POSITION ? doc.nodes[0].scale?.[0] ?? 1 : 1;
    const decoded = new Float64Array(3 * accessor.count);
    for (let i = 0; i < accessor.count; i++) for (let j = 0; j < 3; j++) decoded[3 * i + j] = raw[stride * i + j] * scale;
    return decoded;
  }
  return {
    position: read(mesh.attributes.POSITION), normal: read(mesh.attributes.NORMAL), indices: read(mesh.indices),
    fileBytes: file.byteLength, bufferBytes: doc.buffers[1].byteLength,
  };
}

function getBoundary(tile, leaf) {
  const path = tile.content.uri;
  const { position, normal, indices, fileBytes, bufferBytes } = decode(root, path);
  wireBytes += fileBytes;
  geometryBytes += bufferBytes;
  const reference = control ? decode(control, path) : null;
  if (reference) assert.deepEqual(indices, reference.indices, path);
  if (leaf) leafPlates += indices.length / 3;
  const local = new Uint32Array(position.length / 3);
  const box = tile.boundingVolume.box;
  for (let i = 0; i < local.length; i++) {
    const x = position[3 * i], y = position[3 * i + 1], z = position[3 * i + 2];
    assert.ok(Math.abs(x - box[0]) <= box[3] && Math.abs(-z - box[1]) <= box[7] && Math.abs(y - box[2]) <= box[11], path);
    if (reference) {
      const j = 3 * i, a = normal[j], b = normal[j + 1], c = normal[j + 2];
      const u = reference.normal[j], v = reference.normal[j + 1], w = reference.normal[j + 2];
      const length = Math.hypot(a, b, c) * Math.hypot(u, v, w);
      if (length) maximumNormalDegrees = Math.max(maximumNormalDegrees,
        Math.acos(Math.min(1, (a * u + b * v + c * w) / length)) * 180 / Math.PI);
      maximumDisplacementMeters = Math.max(maximumDisplacementMeters,
        Math.hypot(x - reference.position[j], y - reference.position[j + 1], z - reference.position[j + 2]));
    }
    maximumSurfaceRadiusMeters = Math.max(maximumSurfaceRadiusMeters, Math.hypot(x, y, z));
    const key = `${x},${y},${z}`;
    if (!vertices.has(key)) vertices.set(key, vertices.size);
    local[i] = vertices.get(key);
  }
  const border = new Set();
  function toggle(a, b) {
    // Exactly the same decoded positions must meet at the internal seam.
    if (a === b) return;
    const edge = Math.min(a, b) * 2 ** 26 + Math.max(a, b);
    if (!border.delete(edge)) border.add(edge);
  }
  for (let i = 0; i < indices.length; i += 3) {
    triangle.a.fromArray(position, 3 * indices[i]);
    triangle.b.fromArray(position, 3 * indices[i + 1]);
    triangle.c.fromArray(position, 3 * indices[i + 2]);
    if (radialPages && i % 51 === 0) {
      checkRadialBounds(triangle.a);
      checkRadialBounds(triangle.b);
      checkRadialBounds(triangle.c);
      checkRadialBounds(triangle.getMidpoint(closest));
    }
    const distance = triangle.closestPointToPoint(origin, closest).length();
    // A sub-centimetre plate can collapse on the lattice. The box gives a
    // lower bound even when the triangle projection has a zero denominator.
    minimumSurfaceRadiusMeters = Math.min(minimumSurfaceRadiusMeters, Number.isFinite(distance)
      ? distance : triangleBox.makeEmpty().expandByPoint(triangle.a).expandByPoint(triangle.b).expandByPoint(triangle.c).distanceToPoint(origin));
    const a = local[indices[i]], b = local[indices[i + 1]], c = local[indices[i + 2]];
    toggle(a, b);
    toggle(b, c);
    toggle(c, a);
  }
  assert.ok(vertices.size < 2 ** 26);
  return border;
}

function visit(tile) {
  const kids = tile.children ?? [];
  const border = getBoundary(tile, kids.length === 0);
  if (kids.length) {
    const combined = new Set();
    for (const child of kids) {
      for (const edge of visit(child)) {
        if (!combined.delete(edge)) combined.add(edge);
      }
    }
    assert.equal(border.size, combined.size, tile.content.uri);
    for (const edge of border) assert.ok(combined.has(edge), tile.content.uri);
  }
  checked++;
  return border;
}

const exterior = visit(tileset.root);
assert.equal(leafPlates, leafCount);
assert.equal(exterior.size, 0);
if (control) {
  assert.ok(maximumDisplacementMeters > 0 && maximumDisplacementMeters <= Math.sqrt(3) * 0.005 + 1e-9);
  assert.ok(maximumNormalDegrees > 0 && maximumNormalDegrees < 0.5);
}
const catalog = JSON.parse(readFileSync(new URL('../apps/viewer/test-catalogs/base/near-earth-asteroids.json', import.meta.url)));
const { interiorRadiusMeters, outerRadiusMeters } = catalog.items.find(item => item.name === 'Bennu').geometry.refinement;
assert.ok(interiorRadiusMeters < minimumSurfaceRadiusMeters);
if (outerRadiusMeters !== undefined) assert.ok(maximumSurfaceRadiusMeters < outerRadiusMeters);
console.log({ tiles: checked, leafPlates, sourceBoundaryEdges: exterior.size, minimumSurfaceRadiusMeters, maximumSurfaceRadiusMeters, interiorRadiusMeters, outerRadiusMeters,
  maximumDisplacementMeters, maximumNormalDegrees, geometryBytes, wireBytes, radialSamples });
