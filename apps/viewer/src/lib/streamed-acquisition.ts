import type { HeritageSpice } from '@cosmolabe/frames';
import { acquisitionAttitudeSource, acquisitionPose, type AcquisitionGeometryQuery, type GeometrySearchWorker, type UniverseRenderer } from '@cosmolabe/three';
import type { KernelStreaming } from './kernel-streaming';
import type { SceneAcquisitionGeometry } from './observation-geometry';
import { mergeIntervals, type StreamedAnalysisPlan } from './streamed-analysis';

export function streamedAcquisitionGeometry(
  renderer: UniverseRenderer, stream: KernelStreaming, plan: StreamedAnalysisPlan, worker: GeometrySearchWorker,
): SceneAcquisitionGeometry {
  const clock = renderer.timeController;
  const ck = stream.manifest.kernels.filter(k => k.kind === 'CK');
  const pointing = mergeIntervals(ck.flatMap(k => (k.coverage ?? []).map(([start, end]) => ({ start, end }))));
  const positionSpan = plan.span;
  const indexedAt = (et: number) => (!pointing.length || pointing.some(w => et >= w.start && et <= w.end)) &&
    (!positionSpan || et >= positionSpan.start && et <= positionSpan.end);
  const qualities = Object.fromEntries(ck.map(({ name }) => {
    // NAIF's Cassini CK naming convention marks reconstruction with r and predict with p.
    const type = stream.manifest.catalog === 'cassini-mission.json' ? /^\d{5}_\d{5}([rp])/i.exec(name)?.[1]?.toLowerCase() : undefined;
    return [name, type === 'r' ? 'reconstructed' : type === 'p' ? 'predicted' : 'unknown'] as const;
  }));

  return {
    sourceRevision: stream.config.manifestUrl,
    get indexedWindow() {
      return pointing.length ? {
        start: Math.max(clock.minEt, pointing[0]!.start, positionSpan?.start ?? -Infinity),
        end: Math.min(clock.maxEt, pointing.at(-1)!.end, positionSpan?.end ?? Infinity),
      } : undefined;
    },
    indexedAt,
    liveReady: et => !stream.signal.aborted && stream.residency.readiness(et).status === 'ready',
    async queryGeometry(query: AcquisitionGeometryQuery, callerSignal, pool) {
      const signal = AbortSignal.any([callerSignal, stream.signal]);
      signal.throwIfAborted();
      const window = { start: query.request.et, end: query.request.et };
      const maxKernelBytes = plan.budgetBytes;
      const scope = plan.scope(window, true, pool);
      if (plan.sourcesFor(scope).reduce((bytes, k) => bytes + (typeof k !== 'string' && 'bytes' in k ? k.bytes ?? 0 : 0), 0) > maxKernelBytes) {
        throw new Error('The acquisition kernel set exceeds the historical geometry memory limit.');
      }
      // Include the limit in the key so an unbounded position-only scope can
      // never be reused for an acquisition that needs its decoded size checked.
      try {
        return await worker.runScoped({ ...scope, key: `acquisition:${scope.key}`, maxKernelBytes }, signal,
          search => search.acquisition({ ...query, ckQuality: pool ? query.ckQuality : qualities }));
      } catch (cause) {
        signal.throwIfAborted();
        if (cause instanceof Error && cause.message.includes('historical geometry memory limit')) throw cause;
        throw new Error('Could not load acquisition geometry. Retry the product check.', { cause });
      }
    },
    prepareReplay(request, callerSignal) {
      const signal = AbortSignal.any([callerSignal, stream.signal]);
      return stream.prepareReplay(request.et, signal, () => {
        const live = renderer.getContext().universe.spiceInstance;
        if (!live) throw new Error('The live SPICE source is unavailable.');
        const pose = acquisitionPose(live, request);
        if (pose.status !== 'resolved') throw new Error(pose.message);
        const source = acquisitionAttitudeSource(live as HeritageSpice, request, qualities);
        if (source?.quality === 'predicted') throw new Error('Only predicted instrument pointing is available in the live scene.');
        const reason = request.sensor && renderer.instrumentReplayUnavailable(request.sensor, request.target, request.et);
        if (reason) throw new Error(reason);
      });
    },
  };
}
