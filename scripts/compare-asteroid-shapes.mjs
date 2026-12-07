#!/usr/bin/env node
// Compare the delivered DSKs against the finer products fetched with --references.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createSpiceBindings } from 'cspice-wasm';
import { BufferAttribute, BufferGeometry, DoubleSide, Ray, Vector3 } from 'three';
import { MeshBVH } from 'three-mesh-bvh';

const dir = 'apps/viewer/test-catalogs/kernels/near-earth-surfaces';
const cache = process.env.NEAR_EARTH_SURFACE_CACHE ?? '.cache/near-earth-surfaces';
const spice = await createSpiceBindings();
spice.furnsh('hyb2_ryugu_v01.tf', readFileSync(join(dir, 'hyb2_ryugu_v01.tf')));

function buildTree(shape) {
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(Float32Array.from(shape.vertices), 3));
  geometry.setIndex(new BufferAttribute(shape.plates, 1));
  return new MeshBVH(geometry, { indirect: true });
}

function summarize(samples) {
  const sorted = samples.sort((a, b) => a - b);
  return { median: sorted[sorted.length / 2], p95: sorted[Math.floor(0.95 * sorted.length)], max: sorted.at(-1) };
}

for (const [body, file] of [
  ['bennu', 'bennu_g_03250mm_alt_obj_0000n00000_v020.bds'],
  ['ryugu', 'ryugu_shape_sfm_200k_v20200815.bds'],
]) {
  const baseline = spice.readDsk(file, gunzipSync(readFileSync(join(dir, `${file}.gz`))));
  const reference = spice.readDsk(`${body}-reference.bds`, readFileSync(join(cache, `${body}-reference.bds`)));
  assert.equal(baseline.frame, reference.frame);
  assert.equal(baseline.centerId, reference.centerId);
  const coarse = buildTree(baseline);
  const fine = buildTree(reference);
  const radial = [];
  const nearest = [];
  const ray = new Ray(new Vector3(), new Vector3());
  const sampleCount = 16384;
  for (let i = 0; i < sampleCount; i++) {
    const z = 2 * (i + 0.5) / sampleCount - 1;
    const lon = Math.PI * (3 - Math.sqrt(5)) * i;
    const r = Math.sqrt(1 - z * z);
    ray.direction.set(r * Math.cos(lon), r * Math.sin(lon), z);
    const low = coarse.raycastFirst(ray, DoubleSide);
    const high = fine.raycastFirst(ray, DoubleSide);
    assert.ok(low && high, `${body} is missing a radial hit at sample ${i}`);
    radial.push(1000 * Math.abs(high.distance - low.distance));
    nearest.push(1000 * Math.max(coarse.closestPointToPoint(high.point).distance, fine.closestPointToPoint(low.point).distance));
  }
  console.log(body, { frame: baseline.frame, baselinePlates: baseline.plates.length / 3,
    referencePlates: reference.plates.length / 3, metres: { radial: summarize(radial), nearest: summarize(nearest) } });
}
