#!/usr/bin/env node
// Check the topology at every parent/child boundary of a built irregular tileset.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MeshoptDecoder } from 'meshoptimizer';
import { Triangle, Vector3 } from 'three';

const root = process.argv[2] ?? 'apps/viewer/test-catalogs/data/bennu-surface';
const spec = JSON.parse(readFileSync(join(root, 'surface-product.json')));
const tileset = JSON.parse(readFileSync(join(root, 'tileset.json')));
await MeshoptDecoder.ready;
const vertices = new Map();
let checked = 0;
let leafPlates = 0;
let minimumSurfaceRadiusMeters = Infinity, maximumSurfaceRadiusMeters = 0;
const origin = new Vector3(), closest = new Vector3(), triangle = new Triangle();

function getBoundary(path, leaf) {
  const file = readFileSync(join(root, path));
  const size = file.readUInt32LE(12);
  const doc = JSON.parse(file.subarray(20, 20 + size));
  const mesh = doc.meshes[0].primitives[0];
  function read(index, ArrayType) {
    const accessor = doc.accessors[index];
    const view = doc.bufferViews[accessor.bufferView].extensions.EXT_meshopt_compression;
    const data = new Uint8Array(view.count * view.byteStride);
    const start = 28 + size + view.byteOffset;
    MeshoptDecoder.decodeGltfBuffer(data, view.count, view.byteStride,
      file.subarray(start, start + view.byteLength), view.mode);
    return new ArrayType(data.buffer);
  }
  const position = read(mesh.attributes.POSITION, Float32Array);
  const indices = read(mesh.indices, doc.accessors[mesh.indices].componentType === 5123 ? Uint16Array : Uint32Array);
  if (leaf) leafPlates += indices.length / 3;
  const local = new Uint32Array(position.length / 3);
  for (let i = 0; i < local.length; i++) {
    const x = position[3 * i], y = position[3 * i + 1], z = position[3 * i + 2];
    maximumSurfaceRadiusMeters = Math.max(maximumSurfaceRadiusMeters, Math.hypot(x, y, z));
    const key = `${x},${y},${z}`;
    if (!vertices.has(key)) vertices.set(key, vertices.size);
    local[i] = vertices.get(key);
  }
  const border = new Set();
  function toggle(a, b) {
    // Exactly the same Float32 positions must meet at the internal seam.
    if (a === b) return;
    const edge = Math.min(a, b) * 2 ** 26 + Math.max(a, b);
    if (!border.delete(edge)) border.add(edge);
  }
  for (let i = 0; i < indices.length; i += 3) {
    triangle.a.fromArray(position, 3 * indices[i]);
    triangle.b.fromArray(position, 3 * indices[i + 1]);
    triangle.c.fromArray(position, 3 * indices[i + 2]);
    triangle.closestPointToPoint(origin, closest);
    minimumSurfaceRadiusMeters = Math.min(minimumSurfaceRadiusMeters, closest.length());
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
  const border = getBoundary(tile.content.uri, kids.length === 0);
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
assert.equal(leafPlates, spec.mesh.sourceTriangleCount);
assert.equal(exterior.size, 0);
const catalog = JSON.parse(readFileSync(new URL('../apps/viewer/test-catalogs/base/near-earth-asteroids.json', import.meta.url)));
const { interiorRadiusMeters, outerRadiusMeters } = catalog.items.find(item => item.name === 'Bennu').geometry.refinement;
assert.ok(interiorRadiusMeters < minimumSurfaceRadiusMeters);
if (outerRadiusMeters !== undefined) assert.ok(maximumSurfaceRadiusMeters < outerRadiusMeters);
console.log({ tiles: checked, leafPlates, sourceBoundaryEdges: exterior.size, minimumSurfaceRadiusMeters, maximumSurfaceRadiusMeters, interiorRadiusMeters, outerRadiusMeters });
