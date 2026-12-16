#!/usr/bin/env node
// Convert a registered, indexed, body-fixed triangle source into 3D Tiles.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BufferAttribute, BufferGeometry } from 'three';
import { MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer';
import { buildIrregularPageBounds } from './irregular-page-bounds.mjs';

const [source, destination, version = 'ola-v20-ptm-cm-v1', ...options] = process.argv.slice(2);
if (!source || !destination || options.some(option => !['full', 'float32', 'dense-parents'].includes(option)
  && !/^lattice=\d+(\.\d+)?$/.test(option))) {
  throw new Error('Usage: node scripts/pack-irregular-mesh.mjs input.glb output-directory [version] [full] [float32] [dense-parents] [lattice=metres]');
}
const quantized = !options.includes('float32');
const denseParents = options.includes('dense-parents');
// Int16 positions on a common lattice: 1 cm fits a 327 m body such as Bennu.
// Larger bodies pass a coarser lattice, e.g. lattice=8 for Enceladus (257.7 km).
const lattice = Number(options.find(option => option.startsWith('lattice='))?.slice(8) ?? 0.01);
const positionError = quantized ? Math.sqrt(3) * lattice / 2 : 0;
const input = readFileSync(source);
assert.equal(input.toString('ascii', 0, 4), 'glTF');
const jsonLength = input.readUInt32LE(12);
const header = JSON.parse(input.subarray(20, 20 + jsonLength));
const primitive = header.meshes[0].primitives[0];

function sourceArray(index, ArrayType, type, width) {
  const accessor = header.accessors[index];
  const view = header.bufferViews[accessor.bufferView];
  assert.equal(accessor.componentType, type);
  assert.ok(!view.byteStride && !accessor.sparse && view.buffer === 0);
  return new ArrayType(input.buffer, input.byteOffset + 28 + jsonLength + (view.byteOffset ?? 0) +
    (accessor.byteOffset ?? 0), accessor.count * width);
}

// The raw SVS positions (before the glTF display-node rotation) have been
// checked against the IAU_BENNU DSK. Work in Cartesian Z-up metres throughout.
const positions = Float32Array.from(sourceArray(primitive.attributes.POSITION, Float32Array, 5126, 3), km => km * 1000);
if (quantized) for (const value of positions) {
  assert.ok(Math.abs(value) <= 32767 * lattice, 'This product does not fit the lattice');
}
const sourceIndices = sourceArray(primitive.indices, Uint32Array, 5125, 1);
const geometry = new BufferGeometry();
geometry.setAttribute('position', new BufferAttribute(positions, 3));
geometry.setIndex(new BufferAttribute(sourceIndices, 1));
geometry.computeVertexNormals();
const normals = geometry.getAttribute('normal').array;
await Promise.all([MeshoptEncoder.ready, MeshoptSimplifier.ready]);
mkdirSync(join(destination, 'mesh'), { recursive: true });

function writeGlb(name, indices, coords, normal) {
  const remap = MeshoptEncoder.reorderMesh(indices, true, true)[0];
  const points = quantized ? new Int16Array(remap.length * 4) : new Float32Array(coords.length);
  const directions = quantized ? new Int8Array(remap.length * 4) : new Float32Array(normal.length);
  const width = quantized ? 4 : 3;
  const min = [Infinity, Infinity, Infinity], max = min.map(() => -Infinity);
  for (let i = 0; i < remap.length; i++) {
    const j = remap[i] * width;
    // glTF Y-up; the 3D Tiles loader reverses this rotation for the Cartesian tileset.
    const x = coords[i * 3], y = coords[i * 3 + 2], z = -coords[i * 3 + 1];
    const n = [normal[i * 3], normal[i * 3 + 2], -normal[i * 3 + 1]];
    points.set(quantized ? [x, y, z].map(v => Math.round(v / lattice)) : [x, y, z], j);
    directions.set(quantized ? n.map(v => Math.round(v * 127)) : n, j);
    for (let axis = 0; axis < 3; axis++) {
      min[axis] = Math.min(min[axis], points[j + axis]);
      max[axis] = Math.max(max[axis], points[j + axis]);
    }
  }
  const IndexArray = remap.length <= 65535 ? Uint16Array : Uint32Array;
  const indexData = new IndexArray(indices);
  const attributeCount = remap.length;
  const chunks = [];
  let compressedOffset = 0, fallbackOffset = 0;
  function compress(data, count, stride, mode) {
    const compressed = MeshoptEncoder.encodeGltfBuffer(new Uint8Array(data.buffer), count, stride, mode);
    const view = {
      buffer: 1, byteOffset: fallbackOffset, byteLength: data.byteLength,
      extensions: { EXT_meshopt_compression: {
        buffer: 0, byteOffset: compressedOffset, byteLength: compressed.byteLength, byteStride: stride, count, mode,
      } },
    };
    const chunk = Buffer.alloc((compressed.byteLength + 3) & ~3);
    chunk.set(compressed);
    chunks.push(chunk);
    compressedOffset += chunk.length;
    fallbackOffset += (data.byteLength + 3) & ~3;
    return view;
  }
  const bufferViews = [
    compress(points, attributeCount, width * points.BYTES_PER_ELEMENT, 'ATTRIBUTES'),
    compress(directions, attributeCount, width * directions.BYTES_PER_ELEMENT, 'ATTRIBUTES'),
    compress(indexData, indexData.length, indexData.BYTES_PER_ELEMENT, 'TRIANGLES'),
  ];
  if (quantized) {
    bufferViews[0].byteStride = 8;
    bufferViews[1].byteStride = 4;
  }
  const extensions = ['EXT_meshopt_compression', ...(quantized ? ['KHR_mesh_quantization'] : [])];
  const doc = {
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, ...(quantized ? { scale: [lattice, lattice, lattice] } : {}) }],
    extensionsUsed: extensions, extensionsRequired: extensions,
    buffers: [{ byteLength: compressedOffset }, {
      byteLength: fallbackOffset, extensions: { EXT_meshopt_compression: { fallback: true } },
    }],
    bufferViews,
    accessors: [
      { bufferView: 0, componentType: quantized ? 5122 : 5126, count: attributeCount, type: 'VEC3', min, max },
      { bufferView: 1, componentType: quantized ? 5120 : 5126, count: attributeCount, type: 'VEC3', ...(quantized ? { normalized: true } : {}) },
      { bufferView: 2, componentType: IndexArray === Uint16Array ? 5123 : 5125, count: indices.length, type: 'SCALAR' },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2 }] }],
  };
  let json = JSON.stringify(doc);
  json = json.padEnd((Buffer.byteLength(json) + 3) & ~3, ' ');
  const glb = Buffer.alloc(20);
  glb.write('glTF');
  glb.writeUInt32LE(2, 4);
  glb.writeUInt32LE(28 + Buffer.byteLength(json) + compressedOffset, 8);
  glb.writeUInt32LE(Buffer.byteLength(json), 12);
  glb.write('JSON', 16);
  const bin = Buffer.alloc(8);
  bin.writeUInt32LE(compressedOffset);
  bin.write('BIN\0', 4);
  writeFileSync(join(destination, 'mesh', name + '.glb'), Buffer.concat([glb, Buffer.from(json), bin, ...chunks]));
}

function boundsFor(indices) {
  const min = [Infinity, Infinity, Infinity], max = min.map(() => -Infinity);
  for (const index of indices) {
    for (let axis = 0; axis < 3; axis++) {
      const value = positions[index * 3 + axis];
      min[axis] = Math.min(value, min[axis]);
      max[axis] = Math.max(value, max[axis]);
    }
  }
  const center = min.map((value, axis) => (value + max[axis]) / 2);
  const half = max.map((value, axis) => (value - min[axis]) / 2 + positionError + 0.001);
  return { center, box: [...center, half[0], 0, 0, 0, half[1], 0, 0, 0, half[2]] };
}

function partition(indices, center) {
  const bins = new Uint8Array(indices.length / 3);
  const count = new Uint32Array(8);
  for (let i = 0; i < bins.length; i++) {
    const a = indices[3 * i] * 3, b = indices[3 * i + 1] * 3, c = indices[3 * i + 2] * 3;
    let bin = 0;
    for (let axis = 0; axis < 3; axis++) {
      if (positions[a + axis] + positions[b + axis] + positions[c + axis] >= center[axis] * 3) bin |= 1 << axis;
    }
    bins[i] = bin;
    count[bin] += 3;
  }
  const result = Array.from(count, n => new Uint32Array(n));
  count.fill(0);
  for (let i = 0; i < bins.length; i++) {
    const bin = bins[i], offset = count[bin];
    result[bin][offset] = indices[i * 3];
    result[bin][offset + 1] = indices[i * 3 + 1];
    result[bin][offset + 2] = indices[i * 3 + 2];
    count[bin] += 3;
  }
  return result;
}

const remap = new Int32Array(positions.length / 3).fill(-1);
const radialBounds = quantized ? buildIrregularPageBounds(positions, positionError + 0.001) : null;
let tileCount = 0;
function tile(indices, name, depth) {
  const { box, center } = boundsFor(indices);
  const children = !options.includes('full') && indices.length > 72000 && depth < 8
    ? partition(indices, center).flatMap((part, i) => part.length ? [tile(part, name + i, depth + 1)] : [])
    : [];
  // Lock every exterior edge of a partition. A child and a coarser adjacent
  // tile keep the same original vertices and edges along their shared seam.
  const target = denseParents ? (depth === 0 ? 96000 : depth <= 2 ? 48000 : 24000) : (depth === 0 ? 24000 : 12000);
  // The error cap scales with the lattice (4 m at Bennu's 1 cm). A fixed 4 m
  // cap stopped Enceladus's root at 7 M of its 12.6 M source triangles.
  const [simplified, error] = children.length
    ? MeshoptSimplifier.simplify(indices, positions, 3, target, 400 * lattice,
      ['LockBorder', 'Sparse', 'ErrorAbsolute'])
    : [indices, 0];
  radialBounds?.add(simplified);
  const compact = Uint32Array.from(simplified);
  const distinct = [];
  for (let i = 0; i < compact.length; i++) {
    const original = compact[i];
    if (remap[original] === -1) {
      remap[original] = distinct.length;
      distinct.push(original);
    }
    compact[i] = remap[original];
  }
  const coords = new Float32Array(distinct.length * 3), directions = new Float32Array(coords.length);
  for (const original of distinct) {
    const from = original * 3, to = remap[original] * 3;
    coords.set(positions.subarray(from, from + 3), to);
    directions.set(normals.subarray(from, from + 3), to);
    remap[original] = -1;
  }
  writeGlb(name, compact, coords, directions);
  tileCount++;
  const geometricError = children.length
    ? Math.max(0.08, 2 * error + positionError, ...children.map(child => 1.1 * child.geometricError))
    : positionError;
  return { boundingVolume: { box }, geometricError, refine: 'REPLACE',
    content: { uri: `mesh/${name}.glb` }, ...(children.length ? { children } : {}) };
}
const root = tile(sourceIndices, 'r', 0);
writeFileSync(join(destination, 'tileset.json'), JSON.stringify({
  asset: { version: '1.1', tilesetVersion: version },
  geometricError: root.geometricError, root,
  ...(radialBounds ? { extras: { radialPageBounds: radialBounds.serialize() } } : {}),
}) + '\n');
console.log({ sourceTriangles: sourceIndices.length / 3, tileCount, rootErrorMetres: root.geometricError });
