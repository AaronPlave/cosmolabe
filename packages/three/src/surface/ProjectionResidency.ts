import type { ImageProjection } from '@cosmolabe/core';

/**
 * Image residency for acquisition-time projections (#150): loading,
 * cancellation, a byte budget and predictable eviction. No WebGL here — the
 * layer turns a resident image into a texture — so every rule is testable in
 * Node. Independent of map-imagery and terrain caches: nothing is shared.
 *
 * Rules, in order:
 *  - An image loads only while its projection is **active**: enabled by the
 *    host *and* inside its simulation-time display window (the layer decides).
 *    Deactivating one does not cancel a load under way; removing one does.
 *  - The calibrated detector size fixes an image's bytes before it is fetched,
 *    so admission is decided first: a load starts only if its bytes fit beside
 *    resident images and other loads in flight, after evicting inactive,
 *    unpinned images least recently shown first. That bounds concurrent
 *    fetch/decode work by the same budget. An active image is never evicted to
 *    make room; a newcomer that cannot fit is `unavailable: budget` and is
 *    retried whenever budget frees (removal, deactivation, unpinning).
 *  - An evicted projection keeps its descriptor and reloads when active again.
 *  - A decoded image whose size differs from the calibrated detector is
 *    refused (`calibration-mismatch`), never stretched to fit.
 *  - Ownership: an `owned` host image is closed exactly once (on refusal or
 *    removal); a borrowed one is never closed; a decoded image is closed when
 *    evicted, refused, cancelled or removed.
 *
 * Memory: `residentBytes` counts decoded images (CPU side). The layer keeps a
 * GPU copy only for projections it is drawing, so GPU texture memory is
 * bounded separately by `maxDrawnProjections` (see the layer's metrics).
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
  /** Enabled and inside its display window: wanted on screen now. */
  active: boolean;
  pinned: boolean;
  /** Monotonic counter of the last time it was wanted on screen. */
  lastShown: number;
  /** Bumped when the image is replaced or evicted, so the GPU side re-uploads. */
  generation: number;
  controller: AbortController | null;
  /** An owned host image has been closed (exactly once). */
  ownedClosed: boolean;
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

  /** Decoded image bytes resident now (excludes loads in flight). */
  get residentBytes(): number {
    let n = 0;
    for (const e of this.entries.values()) n += e.bytes;
    return n;
  }
  /** Resident bytes plus the calibrated bytes of loads in flight. */
  get committedBytes(): number {
    let n = 0;
    for (const e of this.entries.values()) n += e.state === 'loading' ? expectedBytes(e) : e.bytes;
    return n;
  }
  get size(): number { return this.entries.size; }
  get(id: string): ResidencyEntry | undefined { return this.entries.get(id); }
  values(): IterableIterator<ResidencyEntry> { return this.entries.values(); }

  add(projection: ImageProjection, source: ProjectionImageSource, options: { active?: boolean; pinned?: boolean } = {}): ResidencyEntry {
    if (this.entries.has(projection.id)) throw new Error(`Projection "${projection.id}" already exists; remove it before replacing`);
    if (this.entries.size >= this.maxProjections) throw new Error(`At most ${this.maxProjections} projections can be held at once`);
    const entry: ResidencyEntry = {
      projection, source, state: 'idle', image: null, bytes: 0,
      active: options.active ?? true, pinned: options.pinned ?? false,
      lastShown: 0, generation: 0, controller: null, ownedClosed: false,
    };
    this.entries.set(projection.id, entry);
    if (entry.active) this.want(entry);
    return entry;
  }

  /** Remove and release: cancels an in-flight load, closes an owned or decoded image. */
  remove(id: string): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    entry.controller?.abort();
    entry.controller = null;
    this.release(entry);
    this.closeOwned(entry);
    this.entries.delete(id);
    this.retryBudget();
    return true;
  }

  setActive(id: string, active: boolean): void {
    const entry = this.require(id);
    if (entry.active === active) return;
    entry.active = active;
    if (active) this.want(entry);
    else this.retryBudget();
  }

  setPinned(id: string, pinned: boolean): void {
    const entry = this.require(id);
    if (entry.pinned === pinned) return;
    entry.pinned = pinned;
    if (!pinned) this.retryBudget();
  }

  /** The layer marks what it drew this frame: the LRU order. */
  touch(id: string): void {
    const entry = this.entries.get(id);
    if (entry) entry.lastShown = ++this.clock;
  }

  /** Load (or reload) an active entry. Idempotent while loading or ready. */
  private want(entry: ResidencyEntry): void {
    entry.lastShown = ++this.clock;
    if (entry.state === 'loading' || entry.state === 'ready') return;
    if (entry.state === 'unavailable' && entry.reason !== 'budget') return;
    const bytes = expectedBytes(entry);
    if (!this.makeRoom(bytes, entry)) { this.refuseBudget(entry, bytes); return; }
    const s = entry.source;
    // Host pixels: nothing to fetch, admit now (bytes are already reserved by makeRoom).
    if (s.kind === 'image') { this.admit(entry, s.image); return; }
    const controller = new AbortController();
    entry.controller = controller;
    entry.state = 'loading';
    entry.reason = undefined; entry.message = undefined;
    this.onChange(entry.projection.id);
    const load = s.kind === 'url' ? this.fetchImage(s.url, controller.signal, s.credentials) : s.load(controller.signal);
    load.then((image) => {
      if (controller.signal.aborted || this.entries.get(entry.projection.id) !== entry) { image.close?.(); return; }
      entry.controller = null;
      this.admit(entry, image);
    }, (err: unknown) => {
      if (this.entries.get(entry.projection.id) !== entry || controller.signal.aborted) return;
      entry.controller = null;
      entry.state = 'unavailable';
      entry.reason = 'image-failed';
      entry.message = err instanceof Error ? err.message : String(err);
      this.onChange(entry.projection.id);
      this.retryBudget(); // its reservation is free
    });
  }

  /** Room was reserved before loading; the image only has to match the calibration. */
  private admit(entry: ResidencyEntry, image: ProjectionImage): void {
    const camera = entry.projection.camera;
    if (image.width !== camera.widthPx || image.height !== camera.heightPx) {
      if (entry.source.kind === 'image') this.closeOwned(entry);
      else image.close?.();
      entry.state = 'unavailable';
      entry.reason = 'calibration-mismatch';
      entry.message = `Image is ${image.width}×${image.height}; the camera model is calibrated for ${camera.widthPx}×${camera.heightPx}.`;
      this.onChange(entry.projection.id);
      this.retryBudget();
      return;
    }
    entry.image = image;
    entry.bytes = expectedBytes(entry);
    entry.state = 'ready';
    entry.reason = undefined; entry.message = undefined;
    entry.generation++;
    this.onChange(entry.projection.id);
  }

  private refuseBudget(entry: ResidencyEntry, bytes: number): void {
    entry.state = 'unavailable';
    entry.reason = 'budget';
    entry.message = `Needs ${bytes} bytes; ${this.maxResidentBytes - this.committedBytes} of ${this.maxResidentBytes} free after evicting inactive, unpinned projections.`;
    this.onChange(entry.projection.id);
  }

  /** Make `bytes` fit beside resident images and loads in flight; evict only if that suffices. */
  private makeRoom(bytes: number, newcomer: ResidencyEntry): boolean {
    if (bytes > this.maxResidentBytes) return false;
    let free = this.maxResidentBytes - this.committedBytes;
    if (free >= bytes) return true;
    const evictable = [...this.entries.values()]
      .filter(e => e !== newcomer && e.bytes > 0 && !e.active && !e.pinned)
      .sort((a, b) => a.lastShown - b.lastShown);
    const reclaimable = evictable.reduce((n, e) => n + e.bytes, 0);
    if (free + reclaimable < bytes) return false;
    for (const e of evictable) {
      if (free >= bytes) break;
      free += e.bytes;
      this.release(e);
      e.state = 'evicted';
      this.onChange(e.projection.id);
    }
    return true;
  }

  /** Budget freed: give active budget-refused entries another chance, oldest want first. */
  private retryBudget(): void {
    const waiting = [...this.entries.values()].filter(e => e.active && e.state === 'unavailable' && e.reason === 'budget')
      .sort((a, b) => a.lastShown - b.lastShown);
    for (const e of waiting) {
      e.state = 'idle';
      this.want(e);
    }
  }

  /** Drop the resident pixels. Host images stay with the source (closed only by `closeOwned`). */
  private release(entry: ResidencyEntry): void {
    if (entry.image && entry.source.kind !== 'image') entry.image.close?.();
    entry.image = null;
    entry.bytes = 0;
    entry.generation++;
  }

  private closeOwned(entry: ResidencyEntry): void {
    const s = entry.source;
    if (s.kind !== 'image' || !s.owned || entry.ownedClosed) return;
    entry.ownedClosed = true;
    s.image.close?.();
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

function expectedBytes(entry: ResidencyEntry): number {
  return projectionImageBytes(entry.projection.camera.widthPx, entry.projection.camera.heightPx);
}
