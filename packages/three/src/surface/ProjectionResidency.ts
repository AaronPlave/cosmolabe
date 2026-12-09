import type { ImageProjection } from '@cosmolabe/core';

/**
 * Image residency for acquisition-time projections (#150): loading,
 * cancellation, a byte budget and predictable eviction. No WebGL here — the
 * layer turns a resident image into a texture — so every rule is testable in
 * Node. Independent of map-imagery and terrain caches: nothing is shared.
 *
 * Rules, in order:
 *  - An image loads only while its projection is visible. Hiding one does not
 *    cancel a load already under way; removing one does, and frees its bytes.
 *  - A decoded image larger than the remaining budget evicts resident images
 *    that are **not** visible and **not** pinned, least recently shown first.
 *    A visible image is never evicted to make room (no thrash between two
 *    visible projections); if that is not enough the newcomer is
 *    `unavailable: budget`, said so in its status, and retried when budget
 *    frees.
 *  - An evicted projection keeps its descriptor and reloads when shown again.
 *  - A decoded image whose size differs from the camera's calibrated detector
 *    is refused (`calibration-mismatch`), never stretched to fit.
 */

/** Pixels the layer can upload. `close` releases a decoded bitmap. */
export interface ProjectionImage {
  readonly width: number;
  readonly height: number;
  /** ImageBitmap, HTMLImageElement, HTMLCanvasElement, OffscreenCanvas, ImageData, or raw RGBA8 rows (top row first). */
  readonly source: unknown;
  close?(): void;
}

export type ProjectionImageSource =
  /** Fetched and decoded in the browser (`fetch` + `createImageBitmap`), with the projection's abort signal. */
  | { readonly kind: 'url'; readonly url: string; readonly credentials?: RequestCredentials }
  /** Host-supplied pixels. `owned` hands the image to the layer, which closes it on removal. */
  | { readonly kind: 'image'; readonly image: ProjectionImage; readonly owned?: boolean }
  /** Host-supplied loader: the host owns retrieval, conversion and its own cancellation via `signal`. */
  | { readonly kind: 'loader'; readonly load: (signal: AbortSignal) => Promise<ProjectionImage> };

export type ProjectionState = 'idle' | 'loading' | 'ready' | 'evicted' | 'unavailable';
export type ProjectionUnavailableReason = 'image-failed' | 'calibration-mismatch' | 'budget';

export interface ResidencyEntry {
  readonly projection: ImageProjection;
  readonly source: ProjectionImageSource;
  state: ProjectionState;
  reason?: ProjectionUnavailableReason;
  message?: string;
  image: ProjectionImage | null;
  bytes: number;
  visible: boolean;
  pinned: boolean;
  /** Monotonic counter of the last time it was wanted on screen. */
  lastShown: number;
  /** Bumped when the image is replaced or evicted, so the GPU side re-uploads. */
  generation: number;
  controller: AbortController | null;
}

export interface ResidencyOptions {
  /** Most projections held at once (descriptors, not images). Default 32. */
  maxProjections?: number;
  /** Most decoded image bytes resident at once (RGBA8, with mip chain). Default 256 MiB. */
  maxResidentBytes?: number;
  /** Replaces `fetch` + `createImageBitmap` for URL sources (tests, workers). */
  fetchImage?: (url: string, signal: AbortSignal, credentials?: RequestCredentials) => Promise<ProjectionImage>;
}

/** RGBA8 with a full mip chain (×4/3), the layer's upload format. */
export function projectionImageBytes(width: number, height: number): number {
  return Math.ceil(width * height * 4 * 4 / 3);
}

async function defaultFetchImage(url: string, signal: AbortSignal, credentials?: RequestCredentials): Promise<ProjectionImage> {
  const response = await fetch(url, { signal, credentials });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  const blob = await response.blob();
  signal.throwIfAborted();
  // No orientation or colour-space rewriting: rows stay in detector order.
  const bitmap = await createImageBitmap(blob, { imageOrientation: 'none', premultiplyAlpha: 'none', colorSpaceConversion: 'none' } as ImageBitmapOptions);
  if (signal.aborted) { bitmap.close(); signal.throwIfAborted(); }
  return { width: bitmap.width, height: bitmap.height, source: bitmap, close: () => bitmap.close() };
}

export class ProjectionResidency {
  private readonly entries = new Map<string, ResidencyEntry>();
  private clock = 0;
  readonly maxProjections: number;
  readonly maxResidentBytes: number;
  private readonly fetchImage: NonNullable<ResidencyOptions['fetchImage']>;
  /** Called whenever an entry's state changes (load finished, evicted, failed). */
  onChange: (id: string) => void = () => {};

  constructor(options: ResidencyOptions = {}) {
    this.maxProjections = options.maxProjections ?? 32;
    this.maxResidentBytes = options.maxResidentBytes ?? 256 * 1024 * 1024;
    if (!(this.maxProjections >= 1) || !(this.maxResidentBytes > 0)) throw new Error('Projection budgets must be positive');
    this.fetchImage = options.fetchImage ?? defaultFetchImage;
  }

  get residentBytes(): number {
    let n = 0;
    for (const e of this.entries.values()) n += e.bytes;
    return n;
  }
  get size(): number { return this.entries.size; }
  get(id: string): ResidencyEntry | undefined { return this.entries.get(id); }
  values(): IterableIterator<ResidencyEntry> { return this.entries.values(); }

  add(projection: ImageProjection, source: ProjectionImageSource, options: { visible?: boolean; pinned?: boolean } = {}): ResidencyEntry {
    if (this.entries.has(projection.id)) throw new Error(`Projection "${projection.id}" already exists; remove it before replacing`);
    if (this.entries.size >= this.maxProjections) throw new Error(`At most ${this.maxProjections} projections can be held at once`);
    const entry: ResidencyEntry = {
      projection, source, state: 'idle', image: null, bytes: 0,
      visible: options.visible ?? true, pinned: options.pinned ?? false,
      lastShown: 0, generation: 0, controller: null,
    };
    this.entries.set(projection.id, entry);
    if (entry.visible) this.want(entry);
    return entry;
  }

  /** Remove and release: cancels an in-flight load, closes an owned image. */
  remove(id: string): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    entry.controller?.abort();
    entry.controller = null;
    this.release(entry, true);
    this.entries.delete(id);
    this.retryBudget();
    return true;
  }

  setVisible(id: string, visible: boolean): void {
    const entry = this.require(id);
    if (entry.visible === visible) return;
    entry.visible = visible;
    if (visible) this.want(entry);
    else this.retryBudget();
  }

  setPinned(id: string, pinned: boolean): void {
    this.require(id).pinned = pinned;
  }

  /** The layer marks what it drew this frame: the LRU order. */
  touch(id: string): void {
    const entry = this.entries.get(id);
    if (entry) entry.lastShown = ++this.clock;
  }

  /** Load (or reload) a visible entry. Idempotent while loading or ready. */
  private want(entry: ResidencyEntry): void {
    entry.lastShown = ++this.clock;
    if (entry.state === 'loading' || entry.state === 'ready') return;
    if (entry.state === 'unavailable' && entry.reason !== 'budget') return;
    if (entry.image) { this.admit(entry, entry.image); return; }
    const controller = new AbortController();
    entry.controller = controller;
    entry.state = 'loading';
    entry.reason = undefined; entry.message = undefined;
    this.onChange(entry.projection.id);
    const load = (): Promise<ProjectionImage> => {
      const s = entry.source;
      if (s.kind === 'image') return Promise.resolve(s.image);
      if (s.kind === 'url') return this.fetchImage(s.url, controller.signal, s.credentials);
      return s.load(controller.signal);
    };
    load().then((image) => {
      if (controller.signal.aborted || this.entries.get(entry.projection.id) !== entry) {
        if (entry.source.kind !== 'image') image.close?.();
        return;
      }
      entry.controller = null;
      this.admit(entry, image);
    }, (err: unknown) => {
      if (this.entries.get(entry.projection.id) !== entry || controller.signal.aborted) return;
      entry.controller = null;
      entry.state = 'unavailable';
      entry.reason = 'image-failed';
      entry.message = err instanceof Error ? err.message : String(err);
      this.onChange(entry.projection.id);
    });
  }

  private admit(entry: ResidencyEntry, image: ProjectionImage): void {
    const camera = entry.projection.camera;
    if (image.width !== camera.widthPx || image.height !== camera.heightPx) {
      if (entry.source.kind !== 'image') image.close?.();
      entry.state = 'unavailable';
      entry.reason = 'calibration-mismatch';
      entry.message = `Image is ${image.width}×${image.height}; the camera model is calibrated for ${camera.widthPx}×${camera.heightPx}.`;
      this.onChange(entry.projection.id);
      return;
    }
    const bytes = projectionImageBytes(image.width, image.height);
    if (!this.makeRoom(bytes, entry)) {
      // Keep a host-supplied image (it costs us no GPU memory yet); drop a decoded one.
      if (entry.source.kind === 'image') entry.image = image;
      else image.close?.();
      entry.state = 'unavailable';
      entry.reason = 'budget';
      entry.message = `Needs ${bytes} bytes; ${this.maxResidentBytes - this.residentBytes} of ${this.maxResidentBytes} free after evicting hidden, unpinned projections.`;
      this.onChange(entry.projection.id);
      return;
    }
    entry.image = image;
    entry.bytes = bytes;
    entry.state = 'ready';
    entry.reason = undefined; entry.message = undefined;
    entry.generation++;
    this.onChange(entry.projection.id);
  }

  private makeRoom(bytes: number, newcomer: ResidencyEntry): boolean {
    if (bytes > this.maxResidentBytes) return false;
    const evictable = [...this.entries.values()]
      .filter(e => e !== newcomer && e.bytes > 0 && !e.visible && !e.pinned)
      .sort((a, b) => a.lastShown - b.lastShown);
    let free = this.maxResidentBytes - this.residentBytes;
    if (free >= bytes) return true;
    // Only evict when that is enough: never drop images for a newcomer that still won't fit.
    const reclaimable = evictable.reduce((n, e) => n + e.bytes, 0);
    if (free + reclaimable < bytes) return false;
    for (const e of evictable) {
      if (free >= bytes) break;
      free += e.bytes;
      this.release(e, false);
      e.state = 'evicted';
      this.onChange(e.projection.id);
    }
    return free >= bytes;
  }

  /** Budget freed: give visible budget-refused entries another chance, oldest want first. */
  private retryBudget(): void {
    const waiting = [...this.entries.values()].filter(e => e.visible && e.state === 'unavailable' && e.reason === 'budget')
      .sort((a, b) => a.lastShown - b.lastShown);
    for (const e of waiting) {
      e.state = 'idle';
      this.want(e);
    }
  }

  private release(entry: ResidencyEntry, removing: boolean): void {
    const hostOwned = entry.source.kind === 'image' && !entry.source.owned;
    if (entry.image && !hostOwned && (removing || entry.source.kind !== 'image')) entry.image.close?.();
    if (removing || entry.source.kind !== 'image') entry.image = null;
    entry.bytes = 0;
    entry.generation++;
  }

  private require(id: string): ResidencyEntry {
    const entry = this.entries.get(id);
    if (!entry) throw new Error(`No projection "${id}"`);
    return entry;
  }

  dispose(): void {
    for (const id of [...this.entries.keys()]) this.remove(id);
  }
}
