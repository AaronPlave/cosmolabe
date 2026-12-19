/**
 * Surface-site samples for a streamed catalog (#471): target states and site
 * frame orientations read in the analysis worker from the kernel manifest's
 * own working sets, chunk by chunk, never from the playback pool. Feeds
 * `sampledSiteAnalysis`, so a site search gives the same answer wherever the
 * playhead is and whatever playback has resident.
 *
 * Each batch of epochs is split by working-set chunk (the same plan Event
 * Finder's GF searches use) and each part is read with that chunk's kernels,
 * padded as for searches. An epoch the furnished kernels cannot serve comes
 * back NaN, so a genuine coverage gap stays a gap.
 */
import { sampledSiteGeometry, siteSampleFrame, type SiteSampleSource, type SurfacePointEndpoint, type Universe } from '@cosmolabe/core';
import type { GeometrySearch } from '@cosmolabe/three';
import type { KernelWindow } from './geometry-kernels';
import type { StreamedAnalysisPlan, StreamedScope } from './streamed-analysis';
import type { StreamedSiteProfile } from './streamed-profiles';

export const STREAMED_SITE_SOURCE_LABEL = 'the mission kernel manifest';

export function streamedSiteSource(
  plan: StreamedAnalysisPlan,
  search: (scope: StreamedScope) => GeometrySearch,
  window: KernelWindow,
  spiceName: (body: string) => string | null,
): { source: SiteSampleSource; cancel(): void; readonly cancelled: boolean; readonly chunks: number } {
  const chunks = plan.chunks(window);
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

  /** `width` numbers per epoch from `read`, each epoch read with its own chunk's working set. */
  const byChunk = (ets: readonly number[], width: number, read: (s: GeometrySearch, ets: number[]) => Promise<Float64Array>) => serial(async () => {
    const out = new Float64Array(ets.length * width).fill(NaN);
    const groups = new Map<number, number[]>();
    ets.forEach((et, i) => { const c = chunkOf(et); groups.set(c, [...groups.get(c) ?? [], i]); });
    for (const [c, indices] of [...groups].sort((a, b) => a[0] - b[0])) {
      if (cancelled) throw new Error('Geometry search cancelled');
      const chunk = chunks[c];
      const s = search(plan.scope({ start: chunk.start - plan.pad, end: chunk.end + plan.pad }));
      active = s;
      try {
        const values = await read(s, indices.map(i => ets[i]));
        if (cancelled) throw new Error('Geometry search cancelled');
        indices.forEach((i, k) => out.set(values.subarray(k * width, k * width + width), i * width));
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

  const source: SiteSampleSource = {
    label: STREAMED_SITE_SOURCE_LABEL,
    positions: (target, observer, ets) => {
      const t = name(target), o = name(observer);
      return byChunk(ets, 3, async (s, part) => {
        const states = await s.states(t, o, part);
        const pos = new Float64Array(part.length * 3);
        for (let i = 0; i < part.length; i++) pos.set(states.subarray(i * 6, i * 6 + 3), i * 3);
        return pos;
      });
    },
    rotations: (frame, ets) => byChunk(ets, 9, (s, part) => s.rotations('J2000', frame, part)),
  };

  return {
    source,
    chunks: chunks.length,
    get cancelled() { return cancelled; },
    cancel() { cancelled = true; active?.cancel(); },
  };
}

/**
 * A site elevation profile sampled in the analysis worker (#471): the
 * target's geometric center elevation above the site's reference tangent
 * plane, composed exactly as the Point Probe readout and site searches
 * compose it. Null values are gaps (no state or no orientation there).
 */
export function streamedSiteElevation(universe: Universe, site: SurfacePointEndpoint, target: string): StreamedSiteProfile | { unavailable: string } {
  const frame = siteSampleFrame(universe, site);
  if ('unavailable' in frame) return frame;
  return {
    rotationFrame: frame.spiceFrame,
    value: (et, state, rotation) => {
      const g = sampledSiteGeometry(universe, site, target, et, state, rotation, STREAMED_SITE_SOURCE_LABEL);
      return g.available ? g.elevationDeg : null;
    },
  };
}
