import { archiveTimeToEt, resolveSurfaceMethod } from '@cosmolabe/core';
import { ode, ODE_API, type ArchiveObservation, type FetchLike } from '@cosmolabe/interop';
import type { ObservationArchiveAvailability, ObservationArchiveDetails, ObservationArchiveProvider } from '../../embed-api';
import type { UniverseRenderer } from '@cosmolabe/three';
import { ARCHIVE_PAGE_SIZE, archiveEpoch, https, normalizeArchiveRecord } from '../observation-archives';
import { NO_NATIVE_ROUTE_MESSAGE, type NativeAttitude } from '../native-attitude';
import { acquisitionGeometry, acquisitionPose, querySceneAcquisitionGeometry, type AcquisitionGeometryRequest } from '../observation-geometry';

const angleSlugs = { incidence: 'inangle', emission: 'emangle', phase: 'phangle' } as const;

async function odePhoto(productId: string, size: 'thumbnail' | 'browse', signal: AbortSignal) {
  const url = new URL(ODE_API);
  url.search = new URLSearchParams({
    query: size, target: 'moon', pdsid: productId, ihid: 'LRO', iid: 'LROC', pt: 'CDRNAC4',
  }).toString();
  const response = await fetch(url, { method: 'HEAD', signal });
  if (!response.ok) throw new Error(`Lunar ODE returned HTTP ${response.status}`);
  return response.headers.get('content-type')?.startsWith('image/') ? url.href : undefined;
}

const odeProvider: ObservationArchiveProvider = {
  id: 'ode:lro-lroc-nac', name: 'LRO LROC NAC', archiveName: 'Lunar ODE', targets: ['Moon'],
  defaults: { target: 'Moon' }, supportsRegionBounds: true, supportsContainment: true, illuminationFilters: ['incidence', 'emission', 'phase'],
  photo: { matches: id => /^nac\.m\d+[lr]c$/i.test(id), resolve: odePhoto },
  async search(q, signal) {
    const params: Record<string, string> = { target: 'moon', ihid: 'LRO', iid: 'LROC', pt: 'CDRNAC4', results: 'opmf', order: 'oba' };
    if (q.region) Object.assign(params, { loc: q.spatialMatch === 'inside' ? 'o' : 'f',
      westernlon: String(q.region.west), easternlon: String(q.region.east), minlat: String(q.region.south), maxlat: String(q.region.north) });
    if (q.start) params.minobtime = q.start;
    if (q.end) params.maxobtime = q.end;
    if (q.product) params.pdsid = q.product;
    for (const field of Object.keys(angleSlugs) as (keyof typeof angleSlugs)[]) {
      const angle = q.illumination?.[field];
      if (angle?.min !== undefined) params['min' + angleSlugs[field]] = String(angle.min);
      if (angle?.max !== undefined) params['max' + angleSlugs[field]] = String(angle.max);
    }
    const fetchWithSignal: FetchLike = url => fetch(url, { signal });
    const records = await ode.search({ params, limit: ARCHIVE_PAGE_SIZE, offset: q.offset + 1 }, fetchWithSignal);
    return { records, total: null, more: records.length === ARCHIVE_PAGE_SIZE };
  },
  async inspect(record, signal) {
    return {
      sourceUrl: https(record.sourceUrl),
      previewUrl: https(record.browseUrl) ?? await odePhoto(record.id, 'browse', signal),
    };
  },
};

const NAC = {
  L: { sensor: 'LROC NAC Left', instrumentFrame: 'LRO_LROCNACL' },
  R: { sensor: 'LROC NAC Right', instrumentFrame: 'LRO_LROCNACR' },
} as const;
const FRAME = 'MOON_ME_DE421';
const LRO_ID = -85;
const NOT_PROJECTED = 'NAC strip projection is not implemented.';
/** Epochs across the exposure at which spacecraft and camera pose are sampled (not a continuity check). */
const INTERVAL_SAMPLES = 5;

/** `cameraToTarget` is a scalar-first unit quaternion [w, x, y, z]. */
type Pose = { positionKm: readonly number[]; cameraToTarget: readonly number[] };
/**
 * Angle between the rotations of two unit quaternions, arcseconds:
 * ‖a − s·b‖ = 2 sin(θ/4) with s = ±1 choosing the nearer of b and −b
 * (well conditioned near zero, unlike 2 acos |a·b|).
 */
export const quaternionArcsec = (a: readonly number[], b: readonly number[]) => {
  const s = a.reduce((dot, v, i) => dot + v * b[i]!, 0) < 0 ? -1 : 1;
  return 4 * Math.asin(Math.min(1, Math.hypot(...a.map((v, i) => v - s * b[i]!)) / 2)) * 648_000 / Math.PI;
};
const distanceM = (a: readonly number[], b: readonly number[]) => Math.hypot(...a.map((v, i) => v - b[i]!)) * 1000;

export function lrocProvider(renderer: UniverseRenderer): ObservationArchiveProvider | undefined {
  if (!renderer.getBodyMesh('Moon')) return;
  const normalize = (record: ArchiveObservation, details: ObservationArchiveDetails, sensor?: string) => {
    const observation = normalizeArchiveRecord(renderer, record, details, sensor);
    const coverage = observation.coverage;
    return { ...observation, coverage: coverage.kind === 'footprint'
      ? { ...coverage, frame: FRAME } : coverage };
  };
  const moon = renderer.getBodyMesh('Moon')!;
  const frameMatches = moon.bodyFixedFrame === FRAME;
  const universe = renderer.getContext().universe;

  /**
   * The exposure interval and a request for the NAC that took it; undefined
   * outside this scene. An exposure whose stop time the archive leaves out is
   * known only at its start (`durationKnown` false): never a verified full exposure.
   */
  function locate(record: ArchiveObservation) {
    const side = /([LR])[CE]$/i.exec(record.id)?.[1]?.toUpperCase() as keyof typeof NAC | undefined;
    const camera = side && NAC[side];
    if (!camera || !frameMatches || !universe.getBody('LRO') || !renderer.getSensorNames().includes(camera.sensor)) return;
    const toEt = (time: string) => archiveTimeToEt(time, record.timeSystem, token => archiveEpoch(renderer, token, record.timeSystem));
    const start = toEt(record.startTime);
    const recordedStop = record.stopTime ? toEt(record.stopTime) : undefined;
    const durationKnown = recordedStop !== undefined && recordedStop > start;
    const stop = durationKnown ? recordedStop : start;
    const request = (et: number): AcquisitionGeometryRequest => ({
      acquisition: { source: 'spice', observer: 'LRO', instrumentFrame: camera.instrumentFrame, cameraToInstrument: [0, 0, 0, 1], abcorr: 'LT+S' },
      target: moon.body.name, frame: FRAME, et, attitudeStructureId: -85000, sensor: camera.sensor,
      surfaceMethod: resolveSurfaceMethod({}, moon.body.geometryData),
    });
    const epochs = durationKnown ? Array.from({ length: INTERVAL_SAMPLES }, (_, i) => start + (stop - start) * i / (INTERVAL_SAMPLES - 1)) : [start];
    const frames = [camera.instrumentFrame, FRAME];
    return { camera, start, stop, durationKnown, epochs, frames, request, mid: request((start + stop) / 2) };
  }

  function inScene(et: number, frames?: readonly string[]) {
    const stream = acquisitionGeometry(renderer);
    return et >= renderer.timeController.minEt && et <= renderer.timeController.maxEt &&
      (stream ? stream.indexedAt?.(et, frames) ?? true : universe.getBody('LRO')?.existsAt(et) === true);
  }

  function resident(request: AcquisitionGeometryRequest) {
    const pool = universe.spiceInstance;
    const frames = [request.acquisition.instrumentFrame, request.frame];
    return !!pool && inScene(request.et, frames) && (acquisitionGeometry(renderer)?.liveReady?.(request.et, frames) ?? true)
      && acquisitionPose(pool, request).status === 'resolved';
  }

  const availability = (record: ArchiveObservation): ObservationArchiveAvailability => {
    const found = locate(record);
    // Live replay needs the mid-exposure pose only; coverage across the exposure is reported, not required.
    const replayable = !!found && inScene(found.mid.et, found.frames);
    return {
      surface: frameMatches && record.footprint?.length ? 'footprint' : 'none',
      replay: !replayable ? 'none' : acquisitionGeometry(renderer) ? 'unverified' : resident(found.mid) ? 'resident' : 'none',
      projectionReason: NOT_PROJECTED,
      replayReason: replayable ? undefined : 'The scene has no LRO position and camera attitude at this exposure.',
      ...(!frameMatches ? { message: 'LROC footprints require the Moon mean-Earth frame.' } : {}),
    };
  };

  type Found = NonNullable<ReturnType<typeof locate>>;
  const message = (error: unknown) => error instanceof Error ? error.message : String(error);
  const seconds = (s: number) => `${s.toFixed(2)} s`;

  /** The published (scene) pose at `et`; throws when it does not resolve to reconstructed pointing. */
  async function publishedPose(found: Found, et: number, signal: AbortSignal, pool?: Parameters<typeof querySceneAcquisitionGeometry>[3]) {
    const result = await querySceneAcquisitionGeometry(renderer, { request: found.request(et) }, signal, pool);
    if (result.pose.status !== 'resolved') throw new Error(result.pose.reason === 'missing-attitude'
      ? 'LRO camera pointing is missing at this time.' : result.pose.message);
    if (result.attitude?.quality === 'predicted') throw new Error('Only predicted LRO pointing covers this time.');
    return { pose: result.pose.pose as Pose, attitude: result.attitude?.name };
  }

  /**
   * What an inspection establishes, kept apart because they answer different
   * questions (#486 review):
   *
   * 1. the mid-exposure pose from the published geometry, which is all live
   *    replay needs -- its failure alone makes replay unavailable, and its
   *    success alone makes replay available, without waiting for the rest;
   * 2. poses at sampled epochs across a known exposure (samples, not a
   *    continuity guarantee: a short gap can fall between them);
   * 3. indexed continuous coverage of LRO's position and the camera's actual
   *    frame chain over the whole interval (what strip projection, #469, needs);
   * 4. an optional comparison with the archive's native attitude, at the
   *    sampled epochs. Its unavailability or failure is provenance only.
   *
   * (2)-(4) run afterwards, in {@link exposureDetails}, on the details' own
   * request: provenance, never a gate on replay.
   */
  async function exposureDetails(found: Found, mid: { pose: Pose }, signal: AbortSignal): Promise<string[]> {
    const lines: string[] = [];
    const sampled: { et: number; pose: Pose }[] = [];
    if (found.durationKnown) {
      let failure: string | undefined;
      for (const et of found.epochs) {
        try {
          sampled.push({ et, pose: (await publishedPose(found, et, signal)).pose });
        } catch (error) {
          signal.throwIfAborted();
          failure ??= message(error);
        }
      }
      const span = seconds(found.stop - found.start);
      lines.push(sampled.length === found.epochs.length
        ? `Pose resolved at ${found.epochs.length} sampled epochs over ${span}.`
        : `Pose resolved at ${sampled.length} of ${found.epochs.length} sampled epochs over ${span}: ${failure}`);
      const gaps = acquisitionGeometry(renderer)?.coverageGaps?.(found.start, found.stop, { body: LRO_ID, frames: found.frames });
      if (gaps) {
        const describe = (kind: string, list: readonly { start: number; end: number }[]) => list.length
          ? `${kind} has ${list.length} gap${list.length > 1 ? 's' : ''} (${list.map(g => `${seconds(g.end - g.start)} at +${seconds(g.start - found.start)}`).join(', ')})`
          : undefined;
        const holes = [describe('position', gaps.position), describe(`${found.camera.instrumentFrame} pointing`, gaps.pointing)].filter(Boolean);
        const basis = gaps.exact ? 'Indexed coverage' : 'Indexed file-level coverage';
        lines.push(holes.length ? `${basis} over the exposure: ${holes.join('; ')}.`
          : `${basis}: position and ${found.camera.instrumentFrame} pointing are continuous over the exposure.`);
      }
    } else {
      lines.push('The archive records no exposure end time, so geometry is checked at the start time only, not across the exposure.');
    }

    let native: NativeAttitude | undefined;
    try {
      native = await acquisitionGeometry(renderer)?.nativeAttitude?.(found.start, found.stop, found.frames, signal);
    } catch (error) {
      signal.throwIfAborted();
      lines.push(message(error) === NO_NATIVE_ROUTE_MESSAGE
        ? 'Pointing is the published display attitude; this deployment has no archive mirror for a native-precision comparison.'
        : `Native archive comparison unavailable: ${message(error)}`);
    }
    const compared = sampled.length ? sampled : [{ et: found.mid.et, pose: mid.pose }];
    if (native) {
      try {
        let angle = 0;
        let offset = 0;
        for (const { et, pose } of compared) {
          const exact = (await publishedPose(found, et, signal, native.pool)).pose;
          angle = Math.max(angle, quaternionArcsec(exact.cameraToTarget, pose.cameraToTarget));
          offset = Math.max(offset, distanceM(exact.positionKm, pose.positionKm));
        }
        const source = native.sources.map(s => `${s.name} (${s.segments} segment${s.segments > 1 ? 's' : ''}, ${(s.bytes / 1e6).toFixed(1)} MB, sha256 ${s.sha256.slice(0, 12)})`).join(', ');
        const bound = native.sources[0]?.toleranceArcsec;
        lines.push(`Native archive attitude: ${source}. Largest sampled difference over ${compared.length} epoch${compared.length > 1 ? 's' : ''}: ` +
          `pointing ${angle.toFixed(2)}″${bound ? ` (published tolerance ${bound}″)` : ''}, position ${offset.toFixed(3)} m.`);
      } catch (error) {
        signal.throwIfAborted();
        lines.push(`Native archive comparison failed: ${message(error)}`);
      }
    }
    return lines;
  }

  const verified = new WeakMap<ObservationArchiveDetails, { request: AcquisitionGeometryRequest; notes: string }>();

  return {
    ...odeProvider, availability, supportsReplay: true,
    async inspect(record, signal) {
      const details = await odeProvider.inspect(record, signal);
      const result: ObservationArchiveDetails = { ...details, availability: availability(record),
        geometrySourceRevision: acquisitionGeometry(renderer)?.sourceRevision };
      const found = locate(record);
      if (!found || result.availability!.replay === 'none') return result;
      try {
        const mid = await publishedPose(found, found.mid.et, signal);
        const head = `${NOT_PROJECTED} Replay pose at mid-exposure${mid.attitude ? ` from ${mid.attitude}` : ''}.`;
        verified.set(result, { request: found.mid, notes: head });
        result.availability = { ...result.availability!, projectionReason: `${head} Checking the rest of the exposure…`,
          replay: resident(found.mid) ? 'resident' : acquisitionGeometry(renderer) ? 'on-demand' : 'none' };
        let running: Promise<string> | undefined;
        result.refine = (refineSignal) => {
          running ??= exposureDetails(found, mid, refineSignal).then((lines) => {
            const notes = [head, ...lines].join(' ');
            result.availability = { ...result.availability!, projectionReason: notes };
            const match = verified.get(result);
            if (match) verified.set(result, { ...match, notes });
            return notes;
          }, (error: unknown) => {
            running = undefined; // cancelled or failed: a later request starts again
            throw error;
          });
          return running;
        };
      } catch (error) {
        signal.throwIfAborted();
        const reason = error instanceof Error ? error.message : String(error);
        result.availability = { ...result.availability!, replay: 'none', replayReason: reason, projectionReason: `${NOT_PROJECTED} ${reason}`, retryInspection: /Retry/.test(reason) };
      }
      return result;
    },
    previewFootprint: (record, details) => frameMatches && record.footprint?.length ? normalize(record, details ?? {}) : null,
    async load(record, details) {
      const match = verified.get(details);
      const observation = normalize(record, details, match?.request.sensor);
      return { observation: match ? { ...observation, groups: [{ ...observation.groups[0]!, exposureEt: match.request.et }] } : observation };
    },
    replayResident(_record, details) {
      const request = verified.get(details)?.request;
      return !!request && resident(request);
    },
    async replay(_record, details, signal) {
      const request = verified.get(details)?.request;
      if (!request || !inScene(request.et, [request.acquisition.instrumentFrame, request.frame])) throw new Error('Live replay is unavailable at this acquisition time.');
      await acquisitionGeometry(renderer)?.prepareReplay(request, signal);
      signal.throwIfAborted();
      if (!resident(request)) throw new Error('The live scene cannot supply LRO position and camera attitude at this time.');
    },
  };
}
