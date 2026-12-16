import { IrregularTileAssets } from './IrregularTileAssets.js';
import { normalizedRay, type PhysicalSurfaceMetadata, type SurfaceHit, type SurfaceQueryOptions, type SurfaceRay } from './PhysicalSurface.js';

export type IrregularQueryFailure = 'accuracy' | 'budget' | 'asset-error' | 'unsupported';
export type IrregularQueryResult =
  | { kind: 'hits' | 'miss'; hits: SurfaceHit[]; metadata: PhysicalSurfaceMetadata; meshDeviationBoundKm: number }
  | { kind: 'unavailable'; reason: IrregularQueryFailure; metadata: PhysicalSurfaceMetadata };

export type IrregularWorkerInput = {
  kind: 'query'; id: number; url: string; version: string; quantizationMeters: number;
  ray: SurfaceRay; direction: ReturnType<typeof normalizedRay>; allHits: boolean;
} | { kind: 'cancel'; id: number }
  | { kind: 'asset'; key: number; bytes?: ArrayBuffer };
export type IrregularWorkerOutput =
  | { kind: 'read'; id: number; key: number; url: string }
  | { kind: 'result'; id: number; hits?: Omit<SurfaceHit, 'metadata' | 'accuracy' | 'detail' | 'kind'>[];
    reason?: IrregularQueryFailure; residency?: { bytes: number; leaves: number; decodes: number } };

export interface IrregularPhysicalProduct {
  /** Immutable tileset identity. Finest pages retain the canonical triangle topology. */
  version: string;
  /** Independent XYZ rounding step of the published GLBs, in metres. */
  quantizationMeters: number;
}

/** A bounded asynchronous query client for one versioned body-fixed mesh. */
export class IrregularSurfaceQuery {
  private worker: Worker | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, {
    controller: AbortController; resolve: (result: IrregularQueryResult) => void; reject: (reason: unknown) => void;
  }>();
  private readonly url: string;
  /** Bound on the finest pages' displacement from the source triangles. */
  readonly deviationKm: number;
  residency: { bytes: number; leaves: number; decodes: number } | null = null;

  constructor(url: string, private readonly product: IrregularPhysicalProduct,
    readonly metadata: PhysicalSurfaceMetadata, private readonly assets: IrregularTileAssets) {
    this.url = new URL(url, globalThis.location?.href ?? 'http://localhost/').href;
    // The unchanged leaf topology gives a barycentric displacement bound.
    // Include Float32 round-off in the metre-space packer and the worker BVH.
    const rounding = 2 * 32768 * product.quantizationMeters * 2 ** -23;
    this.deviationKm = Math.sqrt(3) * (product.quantizationMeters / 2 + rounding) / 1000;
  }

  async intersect(ray: SurfaceRay, options: SurfaceQueryOptions & { allHits?: boolean }, signal: AbortSignal): Promise<IrregularQueryResult> {
    signal.throwIfAborted();
    const direction = normalizedRay(ray, options);
    if (options.maxMeshErrorKm < this.deviationKm) return this.unavailable('accuracy');
    if (this.pending.size >= 4) return this.unavailable('budget');
    if (typeof Worker === 'undefined') return this.unavailable('unsupported');
    let worker: Worker;
    try {
      worker = this.worker ??= this.startWorker();
    } catch {
      return this.unavailable('unsupported');
    }
    const id = this.nextId++;
    const controller = new AbortController();
    const cancel = () => {
      controller.abort();
      this.pending.get(id)?.reject(signal.reason);
      this.pending.delete(id);
      worker.postMessage({ kind: 'cancel', id } satisfies IrregularWorkerInput);
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      return await new Promise<IrregularQueryResult>((resolve, reject) => {
        this.pending.set(id, { controller, resolve, reject });
        worker.postMessage({
          kind: 'query', id, url: this.url, version: this.product.version,
          quantizationMeters: this.product.quantizationMeters, ray, direction, allHits: options.allHits === true,
        } satisfies IrregularWorkerInput);
      });
    } finally {
      this.pending.delete(id);
      controller.abort();
      signal.removeEventListener('abort', cancel);
    }
  }

  private unavailable(reason: IrregularQueryFailure): IrregularQueryResult {
    return { kind: 'unavailable', reason, metadata: this.metadata };
  }

  private startWorker(): Worker {
    const worker = new Worker(new URL('./IrregularQuery.worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = async ({ data }: MessageEvent<IrregularWorkerOutput>) => {
      const pending = this.pending.get(data.id);
      if (!pending) return;
      if (data.kind === 'read') {
        const signal = pending.controller.signal;
        let bytes: ArrayBuffer | undefined;
        try {
          bytes = (await this.assets.read(data.url, signal)).slice(0);
        } catch {
          // The worker distinguishes a missing asset from a geometric miss.
        }
        if (!signal.aborted) worker.postMessage({ kind: 'asset', key: data.key, bytes } satisfies IrregularWorkerInput, bytes ? [bytes] : []);
        return;
      }
      if (data.residency) this.residency = data.residency;
      if (data.reason) {
        pending.resolve(this.unavailable(data.reason));
      } else {
        const metadata = { ...this.metadata, coverage: 'complete-ray' as const };
        const hits: SurfaceHit[] = (data.hits ?? []).map(hit => ({ ...hit, kind: 'hit', detail: 'sufficient',
          metadata, accuracy: { meshDeviationBoundKm: this.deviationKm } }));
        pending.resolve({ kind: hits.length ? 'hits' : 'miss', hits, metadata, meshDeviationBoundKm: this.deviationKm });
      }
    };
    worker.onerror = () => {
      for (const query of this.pending.values()) query.resolve(this.unavailable('asset-error'));
      this.worker = null;
      this.residency = null;
      worker.terminate();
    };
    return worker;
  }

  dispose(): void {
    for (const query of this.pending.values()) {
      query.reject(new DOMException('Surface query source disposed', 'AbortError'));
      query.controller.abort();
    }
    this.pending.clear();
    this.worker?.terminate();
    this.worker = null;
    this.residency = null;
  }
}
