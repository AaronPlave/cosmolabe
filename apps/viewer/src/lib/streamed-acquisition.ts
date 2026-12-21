import type { HeritageSpice } from '@cosmolabe/frames';
import { acquisitionAttitudeSource, acquisitionPose, type AcquisitionGeometryQuery, type GeometrySearchWorker, type UniverseRenderer } from '@cosmolabe/three';
import type { KernelStreaming } from './kernel-streaming';
import type { SceneAcquisitionGeometry } from './observation-geometry';
import { mergeIntervals, type StreamedAnalysisPlan } from './streamed-analysis';
import { hasNativeSource, nativeAttitude, NativeAttitudeCache, type PublishedKernel } from './native-attitude';

export function streamedAcquisitionGeometry(
  renderer: UniverseRenderer, stream: KernelStreaming, plan: StreamedAnalysisPlan, worker: GeometrySearchWorker,
): SceneAcquisitionGeometry {
  const clock = renderer.timeController;
  const ck = stream.manifest.kernels.filter(k => k.kind === 'CK');
  const pointing = mergeIntervals(ck.flatMap(k => (k.coverage ?? []).map(([start, end]) => ({ start, end }))));
  const positionSpan = plan.span;
  const indexedAt = (et: number) => (!pointing.length || pointing.some(w => et >= w.start && et <= w.end)) &&
    (!positionSpan || et >= positionSpan.start && et <= positionSpan.end);
  const qualities = Object.fromEntries(ck.map((k) => {
    // A manifest may say what each CK is; otherwise NAIF's Cassini CK naming
    // convention marks reconstruction with r and predict with p.
    const declared = (k as { quality?: string }).quality;
    if (declared === 'reconstructed' || declared === 'predicted') return [k.name, declared] as const;
    const type = stream.manifest.catalog === 'cassini-mission.json' ? /^\d{5}_\d{5}([rp])/i.exec(k.name)?.[1]?.toLowerCase() : undefined;
    return [k.name, type === 'r' ? 'reconstructed' : type === 'p' ? 'predicted' : 'unknown'] as const;
  }));
  // Bounded and tied to the scene: dropped with it, and a download nobody is
  // waiting for any more is aborted rather than left running.
  const natives = new NativeAttitudeCache(stream.signal);

  return {
    sourceRevision: stream.config.manifestUrl,
    async nativeAttitude(start, end, frames, signal) {
      signal.throwIfAborted();
      const route = stream.config.nativeArchive;
      const consumer = stream.structuresFor(frames);
      if (!consumer) return;
      // Native segments only for the structures published as thinned over the interval.
      const thinned = new Set((stream.manifest.kernels as readonly PublishedKernel[])
        .filter(k => hasNativeSource(k) && (k.coverage ?? []).some(([s, e]) => e >= start && s <= end))
        .flatMap(k => k.ck?.map(c => c.id) ?? []).filter(id => consumer.has(id)));
      if (!thinned.size) return;
      if (!route) throw new Error('This scene has no Range-capable archive mirror configured.');
      const key = `${start}|${end}|${[...consumer].sort().join(',')}`;
      return natives.get(key, shared => nativeAttitude({ manifest: stream.manifest, manifestUrl: stream.config.manifestUrl, start, end,
        structures: thinned, consumer, route, base: stream.config.manifestUrl, signal: shared, maxBytes: plan.budgetBytes }), signal);
    },
    get nativeCache() {
      return { entries: natives.size, heldBytes: natives.heldBytes, pending: natives.pending };
    },
    get indexedWindow() {
      return pointing.length ? {
        start: Math.max(clock.minEt, pointing[0]!.start, positionSpan?.start ?? -Infinity),
        end: Math.min(clock.maxEt, pointing.at(-1)!.end, positionSpan?.end ?? Infinity),
      } : undefined;
    },
    indexedAt,
    liveReady: (et, frames) => !stream.signal.aborted && (frames
      ? stream.isReady(et) && stream.attitudeReadiness(et, frames) === 'ready'
      : stream.residency.readiness(et).status === 'ready'),
    async queryGeometry(query: AcquisitionGeometryQuery, callerSignal, pool) {
      const signal = AbortSignal.any([callerSignal, stream.signal]);
      signal.throwIfAborted();
      const window = { start: query.request.et, end: query.request.et };
      const maxKernelBytes = plan.budgetBytes;
      // Only the CKs the instrument's frame chain needs (null: every CK).
      const structures = stream.structuresFor([query.request.acquisition.instrumentFrame, query.request.frame]);
      const scope = plan.scope(window, structures ?? true, pool);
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
      }, [request.acquisition.instrumentFrame, request.frame]);
    },
  };
}
