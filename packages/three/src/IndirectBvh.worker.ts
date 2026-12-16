// Builds an indirect BVH off the main thread (see IndirectBvh.ts).
import { BufferAttribute, BufferGeometry } from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import type { IndirectBvhRequest } from './IndirectBvh.js';

self.addEventListener('message', ({ data }: MessageEvent<IndirectBvhRequest>) => {
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(data.position, 3));
  geometry.setIndex(new BufferAttribute(data.index, 1));
  const { roots, indirectBuffer } = MeshBVH.serialize(new MeshBVH(geometry, { indirect: true }), { cloneBuffers: false });
  const transfer = [...roots, ...(indirectBuffer ? [indirectBuffer.buffer] : [])] as Transferable[];
  self.postMessage({ id: data.id, serialized: { version: 1, roots, indirectBuffer, index: null } }, { transfer });
});
