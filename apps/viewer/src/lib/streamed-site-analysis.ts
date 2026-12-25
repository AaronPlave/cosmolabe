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
import { sampledSiteAnalysis, sampledSiteGeometry, siteSampleFrame, type SiteSampleSource, type SurfacePointEndpoint, type Universe } from '@cosmolabe/core';
import type { GeometrySearch } from '@cosmolabe/three';
import type { KernelWindow } from './geometry-kernels';
import type { AttitudeScope, StreamedAnalysisPlan, StreamedScope } from './streamed-analysis';
import { fixedTkRelation, frameAttitudeStructures, manifestFramePool } from './frame-dependencies';
import { gunzip } from './kernel-streaming';
import { overBudget, type StreamedSiteProfile } from './streamed-profiles';

export const STREAMED_SITE_SOURCE_LABEL = 'the mission kernel manifest';

/** A served text kernel, decoded when it is a prepared `.gz`. */
async function fetchKernelText(url: string): Promise<string> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  let bytes: Uint8Array = new Uint8Array(await response.arrayBuffer());
  if (url.endsWith('.gz') && bytes[0] === 0x1f && bytes[1] === 0x8b) bytes = await gunzip(bytes);
  return new TextDecoder().decode(bytes);
}

/**
 * The attitude kernels a site frame's orientation needs from the manifest:
 * the CK structures its frame kernels define it through, or none.
 */
export async function siteFrameAttitude(plan: StreamedAnalysisPlan, frame: string | null,
  fetchText: (url: string) => Promise<string> = fetchKernelText): Promise<AttitudeScope | { unsupported: string }> {
  if (!frame) return false;
  const pool = await manifestFramePool(plan.manifest, plan.manifestUrl, fetchText);
  const needed = frameAttitudeStructures(pool, frame);
  if ('unsupported' in needed) return needed;
  return needed.structures.length ? { structures: needed.structures } : false;
}

/** The SPICE frames a site's geometry and its frame check read: the site's own and its body's. */
function siteSpiceFrames(universe: Universe, site: SurfacePointEndpoint): { site: string | null; body: string | null } {
  const own = siteSampleFrame(universe, site);
  const body = siteSampleFrame(universe, { ...site, point: { ...site.point, frame: undefined } });
  return { site: 'unavailable' in own ? null : own.spiceFrame, body: 'unavailable' in body ? null : body.spiceFrame };
}

/**
 * The attitude kernels a streamed site analysis needs: those of the site's
 * frame and of its body's frame together, since the frame check compares
 * both (#471 review).
 */
export async function siteAnalysisAttitude(plan: StreamedAnalysisPlan, universe: Universe, site: SurfacePointEndpoint,
  fetchText: (url: string) => Promise<string> = fetchKernelText): Promise<AttitudeScope | { unsupported: string }> {
  const frames = siteSpiceFrames(universe, site);
  const structures = new Set<number>();
  for (const frame of new Set([frames.site, frames.body])) {
    const a = await siteFrameAttitude(plan, frame, fetchText);
    if (typeof a === 'object' && 'unsupported' in a) return a;
    if (a === true) return true;
    if (a) for (const id of a.structures) structures.add(id);
  }
  return structures.size ? { structures: [...structures] } : false;
}

/** Whether the manifest's frame kernels fix the site's frame to its body's by TK frames alone. */
export async function siteFrameStructurallyFixed(plan: StreamedAnalysisPlan, universe: Universe, site: SurfacePointEndpoint,
  fetchText: (url: string) => Promise<string> = fetchKernelText): Promise<boolean> {
  const frames = siteSpiceFrames(universe, site);
  if (!frames.site || !frames.body) return false;
  return fixedTkRelation(await manifestFramePool(plan.manifest, plan.manifestUrl, fetchText), frames.site, frames.body);
}

export function streamedSiteSource(
  plan: StreamedAnalysisPlan,
  search: (scope: StreamedScope) => GeometrySearch,
  window: KernelWindow,
  spiceName: (body: string) => string | null,
  /**
   * The attitude kernels the site frame's rotations need ({@link siteFrameAttitude}),
   * resolved when rotations are first read; positions never take any.
   */
  attitude: AttitudeScope | Promise<AttitudeScope | { unsupported: string }> = false,
): { source: SiteSampleSource; cancel(): void; readonly cancelled: boolean; readonly chunks: number } {
  // A stretch no split brings under budget stays one chunk, refused with the
  // budget's reason when it is read (overBudget); the rest is still read.
  const planned = (a: AttitudeScope) => plan.chunks(window, a, undefined, 0, false);
  const chunks = planned(false);
  let rotationChunks = chunks;
  let rotationAttitude: AttitudeScope = false;
  let resolved: Promise<void> | null = null;
  const resolveAttitude = () => resolved ??= (async () => {
    const a = await attitude;
    if (typeof a === 'object' && 'unsupported' in a) throw new Error(a.unsupported);
    rotationAttitude = a;
    if (a) rotationChunks = planned(a);
  })();
  let cancelled = false;
  let active: GeometrySearch | null = null;
  const chunkOf = (list: typeof chunks, et: number) => {
    const i = list.findIndex((c, k) => et >= c.start && (et < c.end || (k === list.length - 1 && et <= c.end)));
    return i >= 0 ? i : et < window.start ? 0 : list.length - 1;
  };

  // One worker request at a time, in call order.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn);
    queue = next.catch(() => {});
    return next;
  };

  /** `width` numbers per epoch from `read`, each epoch read with its own chunk's working set. */
  const byChunk = (ets: readonly number[], width: number, read: (s: GeometrySearch, ets: number[]) => Promise<Float64Array>, scoped: AttitudeScope = false) => serial(async () => {
    const list = scoped ? rotationChunks : chunks;
    const out = new Float64Array(ets.length * width).fill(NaN);
    const groups = new Map<number, number[]>();
    ets.forEach((et, i) => { const c = chunkOf(list, et); groups.set(c, [...groups.get(c) ?? [], i]); });
    for (const [c, indices] of [...groups].sort((a, b) => a[0] - b[0])) {
      if (cancelled) throw new Error('Geometry search cancelled');
      const chunk = list[c];
      // Exactly the scope the chunk was budgeted for (the plan pads it itself).
      const over = overBudget(plan, chunk, scoped);
      if (over) throw new Error(over);
      const s = search(plan.scope(chunk, scoped));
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
    positions: async (target, observer, ets) => {
      const t = name(target), o = name(observer);
      // Read with the same working sets as the rotations (a superset when the
      // site frame needs a CK), so one batch loads each working set once.
      await resolveAttitude();
      return byChunk(ets, 3, async (s, part) => {
        const states = await s.states(t, o, part);
        const pos = new Float64Array(part.length * 3);
        for (let i = 0; i < part.length; i++) pos.set(states.subarray(i * 6, i * 6 + 3), i * 3);
        return pos;
      }, rotationAttitude);
    },
    // Refinement stays in one working set at a time.
    locality: (et) => chunkOf(rotationAttitude ? rotationChunks : chunks, et),
    rotations: async (frame, ets) => {
      await resolveAttitude();
      return byChunk(ets, 9, (s, part) => s.rotations('J2000', frame, part), rotationAttitude);
    },
  };

  return {
    source,
    get chunks() { return Math.max(chunks.length, rotationChunks.length); },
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
export function streamedSiteElevation(universe: Universe, site: SurfacePointEndpoint, target: string, plan?: StreamedAnalysisPlan): StreamedSiteProfile | { unavailable: string } {
  const frame = siteSampleFrame(universe, site);
  if ('unavailable' in frame) return frame;
  return {
    rotationFrame: frame.spiceFrame,
    ...(plan && frame.spiceFrame ? { attitude: siteFrameAttitude(plan, frame.spiceFrame).catch((e) => ({ unsupported: e instanceof Error ? e.message : String(e) })) } : {}),
    value: (et, state, rotation) => {
      const g = sampledSiteGeometry(universe, site, target, et, state, rotation, STREAMED_SITE_SOURCE_LABEL);
      return g.available ? g.elevationDeg : null;
    },
  };
}

/**
 * Why `site` cannot be placed on its body over `window` in a streamed catalog
 * (its frame does not turn with the body), read in the analysis worker from
 * the manifest like the profile itself; undefined when it can, or when no
 * epoch could be compared (a coverage gap is not a reason).
 */
/**
 * Whether the site's own frame is its body's frame, which needs no check
 * (#471 review): a profile can then plot at once.
 */
export function siteFrameIsBodyFrame(universe: Universe, site: SurfacePointEndpoint): boolean {
  if (!site.point.frame) return true;
  const frames = siteSpiceFrames(universe, site);
  return !!frames.site && !!frames.body && frames.site.toUpperCase() === frames.body.toUpperCase();
}

export async function streamedSiteFrameProblem(
  universe: Universe, site: SurfacePointEndpoint, plan: StreamedAnalysisPlan,
  search: (scope: StreamedScope) => GeometrySearch, window: KernelWindow, spiceName: (body: string) => string | null,
  fetchText: (url: string) => Promise<string> = fetchKernelText,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    // A frame fixed to the body by its definitions needs no sampling.
    if (siteFrameIsBodyFrame(universe, site)) return undefined;
    const fixed = await siteFrameStructurallyFixed(plan, universe, site, fetchText);
    if (fixed) return undefined;
    if (signal?.aborted) return undefined;
    const run = streamedSiteSource(plan, search, window, spiceName, siteAnalysisAttitude(plan, universe, site, fetchText));
    const stop = () => run.cancel();
    signal?.addEventListener('abort', stop, { once: true });
    try {
      return await sampledSiteAnalysis(universe, run.source).checkSiteFrame?.(site, window, false);
    } finally {
      signal?.removeEventListener('abort', stop);
    }
  } catch (e) {
    // A check that could not run proves nothing: say so rather than pass the site.
    return `Whether the site's frame belongs to ${site.point.bodyName} could not be checked: ${e instanceof Error ? e.message : String(e)}`;
  }
}
