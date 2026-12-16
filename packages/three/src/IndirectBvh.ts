import type * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';

export type IndirectBvhRequest = { id: number; position: Float32Array; index: Uint16Array | Uint32Array };
type Serialized = Parameters<typeof MeshBVH.deserialize>[0];

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, (serialized: Serialized | null) => void>();

function startWorker(): Worker {
  const started = new Worker(new URL('./IndirectBvh.worker.js', import.meta.url), { type: 'module' });
  started.onmessage = ({ data }: MessageEvent<{ id: number; serialized: Serialized }>) => {
    pending.get(data.id)?.(data.serialized);
    pending.delete(data.id);
    // Stop when idle: a disposed viewer must leave no worker running.
    if (!pending.size && worker === started) {
      worker = null;
      started.terminate();
    }
  };
  started.onerror = () => {
    for (const resolve of pending.values()) resolve(null);
    pending.clear();
    worker = null;
    started.terminate();
  };
  return started;
}

/**
 * An indirect BVH (source plate order kept) for an indexed geometry, built in
 * a worker so a cold shape load does not stall the frame. Without workers it
 * is built here, synchronously; if the worker fails, here once it has.
 */
export function buildIndirectBvh(geometry: THREE.BufferGeometry): MeshBVH | Promise<MeshBVH> {
  const local = () => new MeshBVH(geometry, { indirect: true });
  const index = geometry.getIndex();
  if (typeof Worker === 'undefined' || !index) return local();
  try {
    worker ??= startWorker();
  } catch {
    return local();
  }
  return buildInWorker(worker, geometry, index, local);
}

async function buildInWorker(started: Worker, geometry: THREE.BufferGeometry, index: THREE.BufferAttribute,
  local: () => MeshBVH): Promise<MeshBVH> {
  const id = nextId++;
  const attribute = geometry.getAttribute('position');
  // Local coordinates as BufferAttribute.getX reads them (normalized, interleaved).
  const position = new Float32Array(attribute.count * 3);
  for (let i = 0; i < attribute.count; i++) {
    position[3 * i] = attribute.getX(i);
    position[3 * i + 1] = attribute.getY(i);
    position[3 * i + 2] = attribute.getZ(i);
  }
  const indices = index.array.slice() as Uint16Array | Uint32Array;
  const serialized = await new Promise<Serialized | null>(resolve => {
    pending.set(id, resolve);
    started.postMessage({ id, position, index: indices } satisfies IndirectBvhRequest, [position.buffer, indices.buffer]);
  });
  return serialized ? MeshBVH.deserialize(serialized, geometry, { setIndex: false }) : local();
}
