#!/usr/bin/env node
// Regenerate the small visual meshes after fetching the pinned mission DSKs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync, gzipSync } from 'node:zlib';
import { createSpiceBindings } from 'cspice-wasm';
import { MeshoptSimplifier } from 'meshoptimizer';
import { BufferAttribute, BufferGeometry, Mesh, MeshStandardMaterial } from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';

// GLTFExporter uses FileReader for the final binary chunks.
globalThis.FileReader = class {
  async readAsArrayBuffer(blob) {
    this.result = await blob.arrayBuffer();
    this.onloadend();
  }
};

const root = new URL('../apps/viewer/test-catalogs/', import.meta.url);
const catalogUrl = new URL('base/near-earth-asteroids.json', root);
const catalog = JSON.parse(readFileSync(catalogUrl));
const spice = await createSpiceBindings();
spice.furnsh('hyb2_ryugu_v01.tf', readFileSync(new URL('kernels/near-earth-surfaces/hyb2_ryugu_v01.tf', root)));
await MeshoptSimplifier.ready;

for (const name of ['Bennu', 'Ryugu']) {
  const body = catalog.items.find(item => item.name === name);
  const source = new URL(body.geometry.source, catalogUrl);
  const packed = readFileSync(source);
  const shape = spice.readDsk(source.pathname.split('/').at(-1).replace(/\.gz$/, ''), gunzipSync(packed));
  assert.equal(shape.centerId, body.naifId);
  assert.equal(shape.frame, body.rotationModel.bodyFrame);
  const native = Float32Array.from(shape.vertices);
  const [indices] = MeshoptSimplifier.simplify(Uint32Array.from(shape.plates), native, 3, 1100 * 3, 0.04, ['Permissive']);
  const [remap, count] = MeshoptSimplifier.compactMesh(indices);
  const positions = new Float32Array(count * 3);
  for (let i = 0; i < remap.length; i++) {
    if (remap[i] >= count) continue;
    // Export native Cartesian km as glTF Y-up metres. Keep the original origin.
    const x = native[i * 3], y = native[i * 3 + 1], z = native[i * 3 + 2];
    positions.set([x * 1000, z * 1000, -y * 1000], remap[i] * 3);
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(positions, 3));
  geometry.setIndex(new BufferAttribute(Uint16Array.from(indices), 1));
  geometry.computeVertexNormals();
  const mesh = new Mesh(geometry, new MeshStandardMaterial({ color: 0x777777, metalness: 0, roughness: 1 }));
  const sourceSha256 = createHash('sha256').update(packed).digest('hex');
  mesh.userData = { bodyFixedFrame: shape.frame, source: source.pathname.split('/').at(-1), sourceSha256 };
  const glb = Buffer.from(await new GLTFExporter().parseAsync(mesh, { binary: true }));
  writeFileSync(new URL(body.geometry.visualProxy, catalogUrl), glb);
  console.log(name, { frame: shape.frame, sourceSha256, plates: indices.length / 3,
    bytes: glb.length, gzipBytes: gzipSync(glb).length });
}
