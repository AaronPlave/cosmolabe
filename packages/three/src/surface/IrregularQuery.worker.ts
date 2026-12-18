import { Box3, BufferAttribute, BufferGeometry, DoubleSide, Matrix4, Ray, Vector3 } from 'three';
import { MeshBVH, estimateMemoryInBytes } from 'three-mesh-bvh';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { isMesh } from '../internal/three-typeguards.js';
import type { IrregularWorkerInput, IrregularWorkerOutput } from './IrregularSurfaceQuery.js';

type Query = Extract<IrregularWorkerInput, { kind: 'query' }>;
type Output = Extract<IrregularWorkerOutput, { kind: 'result' }>;
type Node = { box: Box3; url: string; children: Node[] };
type RawNode = { boundingVolume: { box: number[] }; content: { uri: string }; children?: RawNode[] };
const meshBudget = 32 * 1024 ** 2;
type DecodedLeaf = { tree: MeshBVH; bytes: number };
const cache = new Map<string, DecodedLeaf>();
const decoding = new Map<string, Promise<DecodedLeaf>>();
const active = new Set<number>();
const reads = new Map<number, { id: number; resolve: (bytes?: ArrayBuffer) => void }>();
const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
const zUp = new Matrix4().makeRotationX(Math.PI / 2);
let readKey = 0, residentBytes = 0, decodes = 0;
let root: Node | undefined;

const reply = (message: IrregularWorkerOutput) => self.postMessage(message);
function read(id: number, url: string): Promise<ArrayBuffer> {
  const key = ++readKey;
  return new Promise<ArrayBuffer | undefined>(resolve => {
    reads.set(key, { id, resolve });
    reply({ kind: 'read', id, key, url });
  }).then(bytes => {
    if (!bytes) throw new Error('Tile data unavailable');
    return bytes;
  });
}

function parseNode(raw: RawNode, manifest: string, pad: number): Node {
  const [x, y, z, xx, xy, xz, yx, yy, yz, zx, zy, zz] = raw.boundingVolume.box;
  const url = new URL(raw.content.uri, manifest).href;
  if (new URL(url).origin !== new URL(manifest).origin || !/\/mesh\/r[0-7]*\.glb$/.test(new URL(url).pathname)
    || raw.boundingVolume.box.length !== 12 || !raw.boundingVolume.box.every(Number.isFinite)
    || xy || xz || yx || yz || zx || zy || xx < 0 || yy < 0 || zz < 0) throw new Error('Unexpected tileset bounds');
  return { box: new Box3(new Vector3(x - xx - pad, y - yy - pad, z - zz - pad),
    new Vector3(x + xx + pad, y + yy + pad, z + zz + pad)), url,
    children: raw.children?.map(child => parseNode(child, manifest, pad)) ?? [] };
}

async function leaf(id: number, url: string): Promise<MeshBVH> {
  let cached = cache.get(url);
  if (!cached) {
    const bytes = await read(id, url);
    if (!active.has(id)) throw new Error('Cancelled');
    cached = cache.get(url) ?? await (decoding.get(url) ?? decodeLeaf(url, bytes));
  }
  if (cache.delete(url)) cache.set(url, cached);
  return cached.tree;
}

function decodeLeaf(url: string, compressed: ArrayBuffer): Promise<DecodedLeaf> {
  decodes++;
  const decoded = loader.parseAsync(compressed, '').then(({ scene }) => {
    const mesh = scene.children[0];
    if (scene.children.length !== 1 || !isMesh(mesh) || !mesh.geometry.index) throw new Error('Unexpected packed leaf');
    scene.updateMatrixWorld(true);
    const transform = zUp.clone().multiply(mesh.matrixWorld);
    const positions = mesh.geometry.getAttribute('position');
    const coordinates = new Float32Array(positions.count * 3);
    const point = new Vector3();
    for (let i = 0; i < positions.count; i++) {
      point.fromBufferAttribute(positions, i).applyMatrix4(transform).toArray(coordinates, i * 3);
    }
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(coordinates, 3));
    geometry.setIndex(mesh.geometry.index);
    const tree = new MeshBVH(geometry, { indirect: true });
    const bytes = estimateMemoryInBytes(tree);
    if (bytes > meshBudget) throw new Error('Leaf exceeds query cache');
    const leaf = { tree, bytes };
    cache.set(url, leaf);
    residentBytes += bytes;
    for (const [key, page] of cache) {
      if (residentBytes <= meshBudget) break;
      cache.delete(key);
      residentBytes -= page.bytes;
    }
    return leaf;
  }).finally(() => decoding.delete(url));
  decoding.set(url, decoded);
  return decoded;
}

/** Slab intersection returns entry even when the origin is already inside the box. */
function entryDistance(ray: Ray, box: Box3, near: number, far: number): number | null {
  for (const axis of ['x', 'y', 'z'] as const) {
    const origin = ray.origin[axis], direction = ray.direction[axis];
    if (direction === 0) {
      if (origin < box.min[axis] || origin > box.max[axis]) return null;
      continue;
    }
    const d0 = (box.min[axis] - origin) / direction, d1 = (box.max[axis] - origin) / direction;
    near = Math.max(near, Math.min(d0, d1));
    far = Math.min(far, Math.max(d0, d1));
    if (near > far) return null;
  }
  return near;
}

async function intersect(query: Query): Promise<Output> {
  const { id, url, version, quantizationMeters, direction, allHits, ray: { origin, nearKm, farKm } } = query;
  if (!root) {
    const manifest = JSON.parse(new TextDecoder().decode(await read(id, url)));
    if (manifest.asset?.tilesetVersion !== version) return { kind: 'result', id, reason: 'asset-error' };
    root ??= parseNode(manifest.root, url, quantizationMeters);
  }
  const near = nearKm * 1000;
  let far = farKm * 1000;
  const ray = new Ray(new Vector3(origin.xKm, origin.yKm, origin.zKm).multiplyScalar(1000), new Vector3(...direction));
  const leaves: { url: string; entry: number }[] = [];
  const visit = (node: Node) => {
    const entry = entryDistance(ray, node.box, near, far);
    if (entry === null) return;
    if (node.children.length) for (const child of node.children) visit(child);
    else leaves.push({ url: node.url, entry });
  };
  visit(root);
  leaves.sort((a, b) => a.entry - b.entry);
  const hits: NonNullable<Output['hits']> = [];
  for (let i = 0; i < leaves.length; i++) {
    const candidate = leaves[i];
    if (!active.has(id) || candidate.entry > far) break;
    if (i >= 64) return { kind: 'result', id, reason: 'budget' };
    const tree = await leaf(id, candidate.url);
    const first = allHits ? null : tree.raycastFirst(ray, DoubleSide, near, far);
    for (const hit of allHits ? tree.raycast(ray, DoubleSide, near, far) : first ? [first] : []) {
      if (!hit.face || hit.faceIndex == null) continue;
      const { x, y, z } = hit.point;
      if (!allHits) {
        far = hit.distance;
        hits.length = 0;
      }
      hits.push({ distanceKm: hit.distance / 1000, position: { xKm: x / 1000, yKm: y / 1000, zKm: z / 1000 },
        normal: hit.face.normal.toArray(), triangleIndex: hit.faceIndex,
        tileId: candidate.url.split('/').at(-1)!.replace(/\.glb$/, '') });
      if (hits.length > 4096) return { kind: 'result', id, reason: 'budget' };
    }
  }
  hits.sort((a, b) => a.distanceKm - b.distanceKm);
  return { kind: 'result', id, hits: hits.filter((hit, i) => i === 0 || hit.distanceKm - hits[i - 1].distanceKm > 1e-9) };
}

self.addEventListener('message', ({ data }: MessageEvent<IrregularWorkerInput>) => {
  if (data.kind === 'asset') {
    const read = reads.get(data.key);
    reads.delete(data.key);
    read?.resolve(data.bytes);
  } else if (data.kind === 'cancel') {
    active.delete(data.id);
    for (const [key, read] of reads) {
      if (read.id !== data.id) continue;
      reads.delete(key);
      read.resolve();
    }
  } else {
    active.add(data.id);
    void intersect(data).catch(() => ({ kind: 'result', id: data.id, reason: 'asset-error' }) satisfies Output)
      .then(result => {
        if (active.delete(data.id)) reply({ ...result, residency: { bytes: residentBytes, leaves: cache.size, decodes } });
      });
  }
});
