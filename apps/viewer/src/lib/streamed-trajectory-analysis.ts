/**
 * Trajectory height analysis for a streamed catalog (#338): vehicle states and
 * body-fixed frame orientations read in the analysis worker from the kernel
 * manifest's own working sets, chunk by chunk, never from the playback pool.
 * The same solver (`findTrajectoryExtrema`) consumes them, so a height search
 * gives the same answer wherever the playhead is and whatever playback has
 * resident.
 *
 * This follows the surface-site pattern (#471): each batch of epochs is split
 * by working-set chunk (the plan Event Finder's GF searches use), each part is
 * read with that chunk's kernels, padded as for searches. An epoch the
 * furnished kernels cannot serve comes back NaN and becomes a gap, so a
 * genuine coverage gap stays a gap and is never bridged.
 *
 * Working sets follow the search's frame closure (#361): the bodies whose
 * states are read and the body-fixed frame they are rotated into decide which
 * attitude/frame kernels each chunk loads, the budget is planned with those
 * counted, and a window too large for the analysis memory limit is refused
 * (AnalysisBudgetError) before anything is loaded.
 */
import type { GeometrySearch } from '@cosmolabe/three';
import type { KernelWindow } from './geometry-kernels';
import type { StreamedAnalysisPlan, StreamedScope } from './streamed-analysis';
import type { SearchDependencies } from './search-frame-closure';

type Vec3 = readonly [number, number, number];
type Window = { start: number; end: number };

/** Merge sorted-or-not windows that touch or overlap. */
export function mergeWindows(list: readonly Window[]): Window[] {
  return [...list].sort((a, b) => a.start - b.start).reduce<Window[]>((out, w) => {
    const last = out.at(-1);
    if (last && w.start <= last.end) last.end = Math.max(last.end, w.end);
    else out.push({ start: w.start, end: w.end });
    return out;
  }, []);
}

/**
 * Per-object SPK windows declared in the manifest (its `spk` chain facts, #361),
 * when the manifest carries them; undefined otherwise, which means unknown,
 * never the file's merged envelope.
 */
export function manifestObjectCoverage(plan: StreamedAnalysisPlan, naifId: number): Window[] | undefined {
  let facts = false;
  const windows: Window[] = [];
  for (const k of plan.manifest.kernels) {
    const chains = (k as { spk?: readonly { body: number; windows: readonly (readonly [number, number])[] }[] }).spk;
    if (k.kind !== 'SPK') continue;
    // One SPK without chain facts (an older manifest) leaves the object's coverage unknown.
    if (!Array.isArray(chains)) return undefined;
    facts = true;
    for (const c of chains) if (c.body === naifId) windows.push(...c.windows.map(([start, end]: readonly [number, number]) => ({ start, end })));
  }
  return facts ? mergeWindows(windows) : undefined;
}

export interface StreamedTrajectoryStates {
  /** Body-fixed positions of `object` relative to `body` in `frame`, km; null where unavailable. */
  positions(object: string, ets: readonly number[], body: string, frame: string): Promise<(Vec3 | null)[]>;
  /**
   * SPK coverage of a SPICE target over this window, from each chunk's own
   * working set (each clipped to its chunk), merged. Undefined when a chunk's
   * kernels do not know the name: unknown, not empty.
   */
  coverage(spiceTarget: string): Promise<Window[] | undefined>;
  /** Worker working-set chunks the search window spans. */
  readonly chunks: number;
  cancel(): void;
  readonly cancelled: boolean;
}

export function streamedTrajectoryStates(
  plan: StreamedAnalysisPlan,
  search: (scope: StreamedScope) => GeometrySearch,
  window: KernelWindow,
  spiceName: (name: string) => string | null,
  deps: SearchDependencies | null = null,
): StreamedTrajectoryStates {
  const selection = deps ?? false;
  const chunks = plan.chunks(window, selection, undefined, plan.pad);
  let cancelled = false;
  let active: GeometrySearch | null = null;
  const chunkOf = (et: number) => {
    const i = chunks.findIndex((c, k) => et >= c.start && (et < c.end || (k === chunks.length - 1 && et <= c.end)));
    return i >= 0 ? i : et < window.start ? 0 : chunks.length - 1;
  };

  // One worker request at a time, in call order.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn);
    queue = next.catch(() => {});
    return next;
  };

  /** Each epoch read with its own chunk's working set, in the order given. */
  const byChunk = (ets: readonly number[], read: (s: GeometrySearch, part: number[]) => Promise<(Vec3 | null)[]>) => serial(async () => {
    const out: (Vec3 | null)[] = ets.map(() => null);
    const groups = new Map<number, number[]>();
    ets.forEach((et, i) => { const c = chunkOf(et); groups.set(c, [...groups.get(c) ?? [], i]); });
    for (const [c, indices] of [...groups].sort((a, b) => a[0] - b[0])) {
      if (cancelled) throw new Error('Geometry search cancelled');
      const chunk = chunks[c];
      const s = search(plan.boundedScope({ start: chunk.start - plan.pad, end: chunk.end + plan.pad }, selection));
      active = s;
      try {
        const values = await read(s, indices.map(i => ets[i]));
        if (cancelled) throw new Error('Geometry search cancelled');
        indices.forEach((i, k) => { out[i] = values[k]; });
      } finally {
        active = null;
        s.finish();
      }
    }
    return out;
  });

  const name = (body: string) => {
    const n = spiceName(body);
    if (!n) throw new Error(`${body} is not a SPICE body in this catalog, so the mission kernels cannot place it.`);
    return n;
  };

  return {
    chunks: chunks.length,
    get cancelled() { return cancelled; },
    cancel() { cancelled = true; active?.cancel(); },
    coverage(spiceTarget) {
      return serial(async () => {
        const windows: Window[] = [];
        for (const chunk of chunks) {
          if (cancelled) throw new Error('Geometry search cancelled');
          const s = search(plan.boundedScope({ start: chunk.start - plan.pad, end: chunk.end + plan.pad }, selection));
          active = s;
          try {
            const flat = await s.spkCoverage(spiceTarget);
            if (!flat) return undefined;
            for (let i = 0; i + 1 < flat.length; i += 2) {
              const start = Math.max(flat[i], chunk.start), end = Math.min(flat[i + 1], chunk.end);
              if (start <= end) windows.push({ start, end });
            }
          } finally {
            active = null;
            s.finish();
          }
        }
        return mergeWindows(windows);
      });
    },
    positions(object, ets, body, frame) {
      const target = name(object), center = name(body);
      return byChunk(ets, async (s, part) => {
        // Geometric J2000 relative states, then the body-fixed rotation at the
        // same epochs from the same working set: one frame chain, no mixing.
        const [states, rotations] = [await s.states(target, center, part), await s.rotations('J2000', frame, part)];
        return part.map((_, i) => {
          const p = states.subarray(i * 6, i * 6 + 3), m = rotations.subarray(i * 9, i * 9 + 9);
          if (![...p, ...m].every(Number.isFinite)) return null;
          return [m[0] * p[0] + m[1] * p[1] + m[2] * p[2], m[3] * p[0] + m[4] * p[1] + m[5] * p[2], m[6] * p[0] + m[7] * p[1] + m[8] * p[2]] as const;
        });
      });
    },
  };
}
