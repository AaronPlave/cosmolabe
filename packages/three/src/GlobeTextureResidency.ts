/**
 * Which of a globe's maps should be resident, from how large the body is on
 * screen (#88).
 *
 * A globe's maps are sized for a close look: the shared Earth system declares
 * a 16K Moon normal map, which is 512 MiB as one uncompressed level before any
 * mipmap, decode copy or GPU residency. Loaded eagerly, it is paid for at the
 * moment a phone opens OSIRIS-REx at Bennu, where the Moon is a dot. On a
 * constrained device the maps instead come in two tiers:
 *
 * - `base` — the colour map. Worth having once the body is a disc rather than a
 *   dot.
 * - `detail` — normal, displacement and bump maps, which only change shading at
 *   a size where relief is visible.
 *
 * A tier loads once its body is in view and at least its threshold in radius,
 * and is released after the body has spent `releaseDelayMs` out of view or
 * below half that threshold. The gap between the two is the hysteresis that
 * stops a body hovering at the threshold from fetching the same map every
 * second; the delay keeps a quick turn of the camera from dropping what it
 * will look at again.
 *
 * This decides only. Fetching, decoding and freeing belong to `BodyMesh`.
 */

export type GlobeTextureTier = 'base' | 'detail';

export interface GlobeTextureResidencyOptions {
  /** Projected radius, in CSS pixels, at which the colour map loads. */
  baseAtPx?: number;
  /** Projected radius, in CSS pixels, at which relief maps load. */
  detailAtPx?: number;
  /** How long a tier may go unwanted before it is released. */
  releaseDelayMs?: number;
}

export interface GlobeTextureActions {
  load: GlobeTextureTier[];
  release: GlobeTextureTier[];
}

interface TierState {
  readonly threshold: number;
  wanted: boolean;
  resident: boolean;
  unwantedSince: number | null;
}

export class GlobeTextureResidency {
  private readonly tiers: Record<GlobeTextureTier, TierState>;
  private readonly releaseDelayMs: number;

  /** `tiers` names the tiers this globe has maps for; the others never load. */
  constructor(tiers: readonly GlobeTextureTier[], options: GlobeTextureResidencyOptions = {}) {
    const baseAt = options.baseAtPx ?? 6;
    const detailAt = Math.max(baseAt, options.detailAtPx ?? 128);
    this.releaseDelayMs = options.releaseDelayMs ?? 5000;
    const state = (threshold: number, present: boolean): TierState => ({
      threshold: present ? threshold : Infinity, wanted: false, resident: false, unwantedSince: null,
    });
    this.tiers = {
      base: state(baseAt, tiers.includes('base')),
      detail: state(detailAt, tiers.includes('detail')),
    };
  }

  /** Whether a tier is resident or loading. */
  isResident(tier: GlobeTextureTier): boolean {
    return this.tiers[tier].resident;
  }

  /**
   * Feed one frame's view of the body; returns what to load and what to free.
   * A tier is reported once on each transition, never on every frame.
   */
  update(inView: boolean, projectedRadiusPx: number, now: number): GlobeTextureActions {
    const actions: GlobeTextureActions = { load: [], release: [] };
    // Infinity is a camera inside the body: as close as it gets.
    const radius = Number.isNaN(projectedRadiusPx) ? 0 : projectedRadiusPx;
    for (const tier of ['base', 'detail'] as const) {
      const state = this.tiers[tier];
      if (!Number.isFinite(state.threshold)) continue;
      const load = inView && radius >= state.threshold;
      const keep = inView && radius >= state.threshold / 2;
      if (load) {
        state.unwantedSince = null;
        if (!state.resident) {
          state.resident = true;
          actions.load.push(tier);
        }
        continue;
      }
      if (!state.resident) continue;
      if (keep) {
        state.unwantedSince = null;
        continue;
      }
      state.unwantedSince ??= now;
      if (now - state.unwantedSince >= this.releaseDelayMs) {
        state.resident = false;
        state.unwantedSince = null;
        actions.release.push(tier);
      }
    }
    return actions;
  }

  /** Forget a tier as if never loaded, after its load failed. */
  forget(tier: GlobeTextureTier): void {
    const state = this.tiers[tier];
    state.resident = false;
    state.unwantedSince = null;
  }
}

/**
 * Admits at most `limit` jobs at a time, first come first served.
 *
 * Bounds decode and upload work across every globe in the scene, so a camera
 * cut that brings five bodies into view does not decode five large maps at
 * once. A job abandoned while queued (its body released the tier before its
 * turn) is skipped rather than run.
 */
export class LoadLimiter {
  private running = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  get active(): number { return this.running; }
  get waiting(): number { return this.queue.length; }

  /**
   * Run `job` when a slot frees. `stillWanted` is asked again at that moment;
   * a job no longer wanted resolves to `undefined` without running.
   */
  run<T>(job: () => Promise<T>, stillWanted: () => boolean = () => true): Promise<T | undefined> {
    return new Promise<T | undefined>((resolve, reject) => {
      const start = () => {
        if (!stillWanted()) { resolve(undefined); this.next(); return; }
        this.running++;
        let settled: Promise<T>;
        try {
          settled = job();
        } catch (err) {
          settled = Promise.reject(err);
        }
        // The slot is handed on before the caller hears back, so whoever waits
        // on this job finds the next one already running.
        const done = () => { this.running--; this.next(); };
        settled.then(value => { done(); resolve(value); }, (err: unknown) => { done(); reject(err); });
      };
      if (this.running < this.limit) start();
      else this.queue.push(start);
    });
  }

  private next(): void {
    while (this.running < this.limit && this.queue.length > 0) {
      const start = this.queue.shift()!;
      start();
      // A skipped job frees its slot synchronously and calls next() itself.
      if (this.running >= this.limit) return;
    }
  }
}
