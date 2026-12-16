import { archiveTimeToEt, resolveSurfaceMethod } from '@cosmolabe/core';
import { ode, ODE_API, type ArchiveObservation, type FetchLike } from '@cosmolabe/interop';
import type { ObservationArchiveAvailability, ObservationArchiveDetails, ObservationArchiveProvider } from '../../embed-api';
import type { UniverseRenderer } from '@cosmolabe/three';
import { ARCHIVE_PAGE_SIZE, archiveEpoch, https, normalizeArchiveRecord } from '../observation-archives';
import type { NativeAttitude } from '../native-attitude';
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
const NOT_PROJECTED = 'NAC strip projection is not implemented.';
/** Epochs across the exposure at which spacecraft and camera pose are resolved. */
const INTERVAL_SAMPLES = 5;

type Pose = { positionKm: readonly number[]; cameraToTarget: readonly number[] };
/** Angle between two rotation matrices, arcseconds, from ‖A − B‖_F = 2√2 sin(θ/2) (well conditioned near zero). */
const rotationArcsec = (a: readonly number[], b: readonly number[]) =>
  2 * Math.asin(Math.min(1, Math.hypot(...a.map((v, i) => v - b[i]!)) / (2 * Math.SQRT2))) * 648_000 / Math.PI;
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

  /** The exposure interval and a request for the NAC that took it; undefined outside this scene. */
  function locate(record: ArchiveObservation) {
    const side = /([LR])[CE]$/i.exec(record.id)?.[1]?.toUpperCase() as keyof typeof NAC | undefined;
    const camera = side && NAC[side];
    if (!camera || !frameMatches || !universe.getBody('LRO') || !renderer.getSensorNames().includes(camera.sensor)) return;
    const toEt = (time: string) => archiveTimeToEt(time, record.timeSystem, token => archiveEpoch(renderer, token, record.timeSystem));
    const start = toEt(record.startTime);
    const stop = record.stopTime ? toEt(record.stopTime) : start;
    const request = (et: number): AcquisitionGeometryRequest => ({
      acquisition: { source: 'spice', observer: 'LRO', instrumentFrame: camera.instrumentFrame, cameraToInstrument: [0, 0, 0, 1], abcorr: 'LT+S' },
      target: moon.body.name, frame: FRAME, et, attitudeStructureId: -85000, sensor: camera.sensor,
      surfaceMethod: resolveSurfaceMethod({}, moon.body.geometryData),
    });
    const epochs = stop > start ? Array.from({ length: INTERVAL_SAMPLES }, (_, i) => start + (stop - start) * i / (INTERVAL_SAMPLES - 1)) : [start];
    return { camera, start, stop, epochs, request, mid: request((start + stop) / 2) };
  }

  function inScene(et: number) {
    const stream = acquisitionGeometry(renderer);
    return et >= renderer.timeController.minEt && et <= renderer.timeController.maxEt &&
      (stream ? stream.indexedAt?.(et) ?? true : universe.getBody('LRO')?.existsAt(et) === true);
  }

  function resident(request: AcquisitionGeometryRequest) {
    const pool = universe.spiceInstance;
    const frames = [request.acquisition.instrumentFrame, request.frame];
    return !!pool && inScene(request.et) && (acquisitionGeometry(renderer)?.liveReady?.(request.et, frames) ?? true)
      && acquisitionPose(pool, request).status === 'resolved';
  }

  const availability = (record: ArchiveObservation): ObservationArchiveAvailability => {
    const found = locate(record);
    const replayable = !!found && inScene(found.start) && inScene(found.stop);
    return {
      surface: frameMatches && record.footprint?.length ? 'footprint' : 'none',
      replay: !replayable ? 'none' : acquisitionGeometry(renderer) ? 'unverified' : resident(found.mid) ? 'resident' : 'none',
      projectionReason: NOT_PROJECTED,
      replayReason: replayable ? undefined : 'The scene has no LRO position and attitude over this exposure.',
      ...(!frameMatches ? { message: 'LROC footprints require the Moon mean-Earth frame.' } : {}),
    };
  };

  /**
   * Spacecraft and camera pose across the exposure, from the scene's attitude
   * and, where the scene publishes thinned attitude and can reach the archive,
   * from the archive's native attitude: a one-line summary of both.
   */
  async function intervalGeometry(found: NonNullable<ReturnType<typeof locate>>, signal: AbortSignal) {
    const solve = async (pool?: Parameters<typeof querySceneAcquisitionGeometry>[3]) => {
      const poses: Pose[] = [];
      let attitude: string | undefined;
      for (const et of found.epochs) {
        const result = await querySceneAcquisitionGeometry(renderer, { request: found.request(et) }, signal, pool);
        if (result.pose.status !== 'resolved') throw new Error(result.pose.reason === 'missing-attitude'
          ? 'LRO camera pointing is missing during this exposure.' : result.pose.message);
        if (result.attitude?.quality === 'predicted') throw new Error('Only predicted LRO pointing covers this exposure.');
        attitude ??= result.attitude?.name;
        poses.push(result.pose.pose);
      }
      return { poses, attitude };
    };
    const scene = await solve();
    const span = `${found.epochs.length} epochs over ${(found.stop - found.start).toFixed(2)} s`;
    const lines = [`Exposure pose resolved at ${span}${scene.attitude ? ` from ${scene.attitude}` : ''}.`];
    let native: NativeAttitude | undefined;
    try {
      native = await acquisitionGeometry(renderer)?.nativeAttitude?.(found.start, found.stop, [found.request(found.start).acquisition.instrumentFrame, FRAME], signal);
    } catch (error) {
      signal.throwIfAborted();
      lines.push(`Native archive attitude unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (native) {
      const exact = await solve(native.pool);
      const angle = Math.max(...exact.poses.map((p, i) => rotationArcsec(p.cameraToTarget, scene.poses[i]!.cameraToTarget)));
      const offset = Math.max(...exact.poses.map((p, i) => distanceM(p.positionKm, scene.poses[i]!.positionKm)));
      const source = native.sources.map(s => `${s.name} (${s.segments} segment${s.segments > 1 ? 's' : ''}, ${(s.bytes / 1e6).toFixed(1)} MB, sha256 ${s.sha256.slice(0, 12)})`).join(', ');
      const bound = native.sources[0]?.toleranceArcsec;
      lines.push(`Native archive attitude: ${source}. Published pointing differs by at most ${angle.toFixed(2)}″${bound ? ` (published bound ${bound}″)` : ''}; position by ${offset.toFixed(3)} m.`);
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
        const notes = `${NOT_PROJECTED} ${(await intervalGeometry(found, signal)).join(' ')}`;
        verified.set(result, { request: found.mid, notes });
        result.availability = { ...result.availability!, projectionReason: notes,
          replay: resident(found.mid) ? 'resident' : acquisitionGeometry(renderer) ? 'on-demand' : 'none' };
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
      if (!request || !inScene(request.et)) throw new Error('Live replay is unavailable at this acquisition time.');
      await acquisitionGeometry(renderer)?.prepareReplay(request, signal);
      signal.throwIfAborted();
      if (!resident(request)) throw new Error('The live scene cannot supply LRO position and camera attitude at this time.');
    },
  };
}
