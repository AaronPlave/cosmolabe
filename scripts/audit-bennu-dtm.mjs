#!/usr/bin/env node
// Compare the native PDS triangular surfaces without reprojecting their grids.
// Usage: node scripts/audit-bennu-dtm.mjs ORIGINAL_V21.glb LOCAL_DTM.obj ...
import assert from 'node:assert/strict';
import { createReadStream, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { createInterface } from 'node:readline';
import { BufferAttribute, BufferGeometry, DoubleSide, Ray, Vector3 } from 'three';
import { MeshBVH } from 'three-mesh-bvh';

const [original, ...products] = process.argv.slice(2);
assert.ok(original && products.length);
function sourceGeometry(path) {
  const data = readFileSync(path);
  const jsonBytes = data.readUInt32LE(12);
  const gltf = JSON.parse(data.subarray(20, 20 + jsonBytes));
  const primitive = gltf.meshes[0].primitives[0];
  function read(index, ArrayType, componentType, dimensions) {
    const accessor = gltf.accessors[index], view = gltf.bufferViews[accessor.bufferView];
    assert.equal(accessor.componentType, componentType);
    assert.ok(!view.byteStride && !accessor.sparse && view.buffer === 0);
    return new ArrayType(data.buffer, data.byteOffset + 28 + jsonBytes + (view.byteOffset ?? 0)
      + (accessor.byteOffset ?? 0), accessor.count * dimensions);
  }
  const xyz = read(primitive.attributes.POSITION, Float32Array, 5126, 3);
  const indices = read(primitive.indices, Uint32Array, 5125, 1);
  assert.equal(indices.length / 3, 17_866_836);
  return geometry(xyz, indices);
}

async function nativeGeometry(path) {
  const xyz = [], indices = [];
  const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.startsWith('v ') && !line.startsWith('f ')) continue;
    const [kind, ...columns] = line.trim().split(/\s+/);
    const values = columns.map(Number);
    assert.ok(values.length === 3 && values.every(Number.isFinite), 'Expected native Cartesian OBJ and triangular facets');
    if (kind === 'v') xyz.push(...values);
    else indices.push(...values.map(index => index - 1));
  }
  assert.ok(xyz.length && indices.length);
  return geometry(Float32Array.from(xyz), Uint32Array.from(indices));
}

function geometry(xyz, indices) {
  return new BufferGeometry().setAttribute('position', new BufferAttribute(xyz, 3)).setIndex(new BufferAttribute(indices, 1));
}

const global = new MeshBVH(sourceGeometry(original), { indirect: true, strategy: 0 });
const locals = [];
for (const path of products) {
  const mesh = await nativeGeometry(path);
  locals.push({ name: basename(path), mesh, tree: new MeshBVH(mesh, { indirect: true }) });
}

const ray = new Ray(), direction = new Vector3();
function compare({ mesh, tree }, other) {
  const vertices = mesh.getAttribute('position');
  const discrepancies = [];
  const samples = 8192;
  for (let i = 0; i < samples; i++) {
    direction.fromBufferAttribute(vertices, Math.floor((i + 0.5) * vertices.count / samples)).normalize();
    ray.origin.copy(direction).multiplyScalar(0.35);
    ray.direction.copy(direction).negate();
    const a = tree.raycastFirst(ray, DoubleSide, 0, 0.2);
    const b = other.raycastFirst(ray, DoubleSide, 0, 0.2);
    if (a && b) discrepancies.push(Math.abs(a.distance - b.distance) * 1000);
  }
  discrepancies.sort((a, b) => a - b);
  return { samples, overlap: discrepancies.length, medianMeters: discrepancies[Math.floor(discrepancies.length / 2)],
    p95Meters: discrepancies[Math.floor(discrepancies.length * 0.95)], maxMeters: discrepancies.at(-1) };
}

for (let i = 0; i < locals.length; i++) {
  const tile = locals[i];
  console.log(tile.name, 'vs global', compare(tile, global));
  for (const other of locals.slice(0, i)) console.log(tile.name, 'vs', other.name, compare(tile, other.tree));
}
