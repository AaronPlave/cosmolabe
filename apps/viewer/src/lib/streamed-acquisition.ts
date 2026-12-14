import type { HeritageSpice } from '@cosmolabe/frames';
import type { UniverseRenderer } from '@cosmolabe/three';
import type { KernelStreaming } from './kernel-streaming';
import { acquisitionPose, type AcquisitionAttitudeSource, type AcquisitionGeometryRequest, type SceneAcquisitionGeometry } from './observation-geometry';
import { mergeIntervals, type StreamedAnalysisPlan } from './streamed-analysis';

export function streamedAcquisitionGeometry(
  renderer: UniverseRenderer, stream: KernelStreaming, plan: StreamedAnalysisPlan,
  createPool: () => Promise<HeritageSpice>,
): SceneAcquisitionGeometry {
  const clock = renderer.timeController;
  const ck = new Map(stream.manifest.kernels.filter(k => k.kind === 'CK').map(k => [k.name, k]));
  const pointing = mergeIntervals([...ck.values()]
    .flatMap(k => (k.coverage ?? []).map(([start, end]) => ({ start, end }))));
  const positionSpan = plan.span;
  const indexedAt = (et: number) => (!pointing.length || pointing.some(w => et >= w.start && et <= w.end)) &&
    (!positionSpan || et >= positionSpan.start && et <= positionSpan.end);
  let pool: HeritageSpice | undefined;
  let scopeKey: string | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  stream.signal.addEventListener('abort', () => {
    pool?.frames.clearAll();
    pool = undefined;
  }, { once: true });

  function attitudeSource(instance: HeritageSpice, request: AcquisitionGeometryRequest): AcquisitionAttitudeSource | undefined {
    if (request.attitudeStructureId === undefined) return;
    const id = request.attitudeStructureId;
    const names = instance.frames.furnishedNames().reverse();
    for (const name of names) {
      if (!ck.has(name)) continue;
      const coverage = instance.ckFileCoverage(name, id, { level: 'INTERVAL' });
      if (!coverage.some(w => request.et >= w.start && request.et <= w.end)) continue;
      // NAIF's Cassini CK naming convention marks reconstruction with r and predict with p.
      const type = stream.manifest.catalog === 'cassini-mission.json' ? /^\d{5}_\d{5}([rp])/i.exec(name)?.[1]?.toLowerCase() : undefined;
      return { name, quality: type === 'r' ? 'reconstructed' : type === 'p' ? 'predicted' : 'unknown' };
    }
  }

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
    withGeometry(request, callerSignal, query) {
      const signal = AbortSignal.any([callerSignal, stream.signal]);
      const next = queue.then(async () => {
        signal.throwIfAborted();
        const window = { start: request.et, end: request.et };
        const scope = plan.scope(window, true);
        const kernels = plan.kernelsFor(window, true);
        if (kernels.reduce((bytes, k) => bytes + (k.bytes ?? 0), 0) > plan.budgetBytes) {
          throw new Error('The acquisition kernel set exceeds the historical geometry memory limit.');
        }
        if (scopeKey !== scope.key) {
          const instance = pool ?? await createPool();
          signal.throwIfAborted();
          pool = instance;
          scopeKey = undefined;
          instance.frames.clearAll();
          try {
            let furnishedBytes = 0;
            for (const kernel of kernels) {
              signal.throwIfAborted();
              const bytes = await stream.fetchAcquisitionKernel(kernel, signal).catch(error => {
                signal.throwIfAborted();
                throw new Error('Could not fetch acquisition geometry. Retry the product check.', { cause: error });
              });
              signal.throwIfAborted();
              furnishedBytes += bytes.byteLength;
              if (furnishedBytes > plan.budgetBytes) throw new Error('The acquisition kernel set exceeds the historical geometry memory limit.');
              instance.frames.furnish(kernel.name, bytes);
            }
            scopeKey = scope.key;
          } catch (error) {
            if (pool === instance) instance.frames.clearAll();
            throw error;
          }
        }
        signal.throwIfAborted();
        return query(pool!, attitudeSource(pool!, request));
      });
      queue = next.catch(() => undefined);
      return next;
    },
    async prepareReplay(request, callerSignal) {
      const signal = AbortSignal.any([callerSignal, stream.signal]);
      signal.throwIfAborted();
      const { et } = request;
      clock.pause();
      await new Promise<void>((resolve, reject) => {
        const cleanUp = () => {
          stopBuffer();
          stopTime();
          stopRequest();
          signal.removeEventListener('abort', cancel);
        };
        const fail = (error: unknown) => { cleanUp(); reject(error); };
        const cancel = () => {
          fail(signal.reason);
          if (!stream.signal.aborted && clock.holding && clock.requestedEt === et) clock.setTime(clock.et);
        };
        const check = () => {
          const { status } = stream.residency.readiness(et);
          if (status === 'failed') {
            fail(new Error('Live geometry failed to load. Retry replay.'));
            if (clock.holding && clock.requestedEt === et) clock.setTime(clock.et);
          } else if (status === 'ready' && clock.et === et) {
            const live = renderer.getContext().universe.spiceInstance;
            const pose = live && acquisitionPose(live, request);
            if (pose && pose.status === 'resolved') {
              try {
                const source = attitudeSource(live as HeritageSpice, request);
                if (source?.quality === 'predicted') throw new Error('Only predicted instrument pointing is available in the live scene.');
                cleanUp();
                resolve();
              } catch (error) { fail(error); }
            } else fail(new Error(pose ? pose.message : 'The live SPICE source is unavailable.'));
          }
        };
        const stopBuffer = stream.onBufferChange(check);
        const stopTime = clock.onTimeChange(check);
        const stopRequest = clock.onRequest(at => {
          if (at !== et) fail(new DOMException('Replay was superseded by another time request.', 'AbortError'));
        });
        signal.addEventListener('abort', cancel, { once: true });
        stream.retry();
        clock.setTime(et);
        check();
      });
    },
  };
}
