import { archiveTimeToEt, resolveSurfaceMethod, mat3Mul, mat3ToQuat, mat3Vec, quatToMat3, type ObservationImageProduct, type ObservationCoverage, type ObservationIllumination } from '@cosmolabe/core';
import type { ArchiveObservation } from '@cosmolabe/interop';
import type { UniverseRenderer } from '@cosmolabe/three';
import type { ObservationArchiveAvailability, ObservationArchiveDetails, ObservationArchiveProvider } from '../../embed-api';
import { cassiniVicarLabelSize, cassiniVicarLayout, decodeCassiniVicarInWorker, MAX_VICAR_LABEL_BYTES } from '../cassini-vicar';
import { archiveEpoch, normalizeArchiveRecord } from '../observation-archives';
import { acquisitionGeometry, acquisitionPose, querySceneAcquisitionGeometry, type AcquisitionGeometryRequest } from '../observation-geometry';
import type { ObservationProviderOptions } from './builtins';
import { getSpice } from '../loader';
import { cassiniIssCalibration } from './cassini-iss-calibration';
import { opusArchive } from './opus';

const opusProvider = opusArchive({ instrument: 'Cassini ISS', campaignColumn: 'CASSINIobsname', detectorColumn: 'COISScamera',
  productId: /^co-iss-[nw]\d+$/i, calibratedProductType: 'coiss_calib', calibratedFile: /\.IMG$/i, surfaceColumns: true });

const targets = ['Mimas', 'Enceladus', 'Tethys', 'Dione', 'Rhea', 'Titan', 'Hyperion', 'Iapetus', 'Phoebe', 'Saturn'];
const cameras = {
  'Narrow Angle': { sensor: 'ISS NAC', instrumentFrame: 'CASSINI_ISS_NAC', id: -82360, labelId: 'ISSNA' },
  'Wide Angle': { sensor: 'ISS WAC', instrumentFrame: 'CASSINI_ISS_WAC', id: -82361, labelId: 'ISSWA' },
} as const;

const acquisition = (instrumentFrame: string): AcquisitionGeometryRequest['acquisition'] =>
  // USGS ISS addenda define detector +sample/+line as −X/−Y in the NAIF frames.
  ({ source: 'spice', observer: 'CASSINI', instrumentFrame, cameraToInstrument: [0, 0, 0, 1], abcorr: 'LT+S' });

/** Most bodies whose geometry is solved to place one product. */
const MAX_SURFACE_CANDIDATES = 4;
const MAX_VICAR_BYTES = 5 * 1024 * 1024;

type Vec3 = [number, number, number];
interface RefinedKernel { name: string; url: string; kind: string; bytes: number; sha256: string; coverage?: [number, number][] }
/** A refined-pointing source manifest (scripts/build-usgs-enceladus-pointing.py). */
interface RefinedSource {
  url: string; name: string; target: string; frame: string; observer: string; attitudeStructureId: number;
  replacesSceneKinds: string[]; kernels: RefinedKernel[];
}

async function fetchRefinedSource(url: string, signal: AbortSignal): Promise<RefinedSource> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const json = await response.json() as Partial<RefinedSource> & { schema?: string };
  if (json.schema !== 'cosmolabe.refined-pointing/1' || typeof json.target !== 'string' || typeof json.frame !== 'string' ||
      typeof json.observer !== 'string' || typeof json.attitudeStructureId !== 'number' || !Array.isArray(json.kernels) ||
      !json.kernels.every(k => typeof k?.name === 'string' && typeof k.url === 'string' && typeof k.sha256 === 'string' && Number.isFinite(k.bytes))) {
    throw new Error('unrecognized source manifest');
  }
  return { ...json as RefinedSource, url, replacesSceneKinds: json.replacesSceneKinds ?? [],
    kernels: json.kernels.map(k => ({ ...k, url: new URL(k.url, url).href })) };
}

/** Boresight intercept with the reference ellipsoid, or the ray's closest approach to the centre off the limb. */
function boresightPoint(origin: Vec3, d: Vec3, radii: readonly [number, number, number]): Vec3 {
  const a = d.reduce((sum, v, i) => sum + (v / radii[i]!) ** 2, 0);
  const b = d.reduce((sum, v, i) => sum + v * origin[i]! / radii[i]! ** 2, 0);
  const c = origin.reduce((sum, v, i) => sum + (v / radii[i]!) ** 2, 0) - 1;
  const disc = b * b - a * c;
  const t = disc > 0 ? (-b - Math.sqrt(disc)) / a : -origin.reduce((sum, v, i) => sum + v * d[i]!, 0);
  return [origin[0] + t * d[0], origin[1] + t * d[1], origin[2] + t * d[2]];
}

/**
 * The refined camera attitude, seen from the scene's spacecraft position: turned about the camera
 * so its boresight reaches the body-fixed point the refined solution aims at. The twist is the solution's.
 */
export function reaimRefinedPointing(refined: { positionKm: readonly number[]; cameraToTarget: readonly number[] },
  scenePositionKm: readonly number[], radii: readonly [number, number, number]) {
  const attitude = quatToMat3([...refined.cameraToTarget] as [number, number, number, number]);
  const from = [...refined.positionKm] as Vec3;
  const target = boresightPoint(from, mat3Vec(attitude, [0, 0, 1]) as Vec3, radii);
  const unit = (v: Vec3) => { const n = Math.hypot(...v); return v.map(x => x / n) as Vec3; };
  const a = unit([target[0] - from[0], target[1] - from[1], target[2] - from[2]]);
  const b = unit([target[0] - scenePositionKm[0]!, target[1] - scenePositionKm[1]!, target[2] - scenePositionKm[2]!]);
  const cross: Vec3 = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const w = 1 + a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const n = Math.hypot(w, ...cross);
  const align = quatToMat3([w / n, cross[0] / n, cross[1] / n, cross[2] / n]);
  return mat3ToQuat(mat3Mul(align, attitude));
}

/** Concise statement of what the drawn registration rests on. Not an accuracy claim. */
/** What the drape lands on: a shape model (with its product name), a relief texture, or the ellipsoid. */
type RegistrationSurface = { kind: 'shape'; source?: string } | { kind: 'relief' | 'ellipsoid' };

function registrationNotes(target: string, surface: RegistrationSurface, refined: string | undefined, refinedFailure?: string) {
  return [
    'Detector: USGS ISS calibration (focal length, lens distortion).',
    refined ? `Pointing: bundle-adjusted (${refined}), solved from its published kernels. Its body frame is taken as the scene’s; their rotation models differ by up to 0.4°.`
      : `Pointing: reconstructed Cassini attitude, not ground-controlled; images can be offset by tens of pixels, much of the width of a small or distant body.${
        refinedFailure ? ` Refined pointing could not be loaded (${refinedFailure}).` : ''}`,
    surface.kind === 'shape' ? `Surface: ${target} shape model${surface.source ? ` (${surface.source})` : ''}; terrain finer than its resolution is not modelled.`
      : surface.kind === 'relief' ? `Surface: ${target} relief at kilometre scale; finer terrain is not modelled.`
      : `Surface: ${target} reference ellipsoid; topography is not modelled.`,
    ...target === 'Iapetus' ? ['Iapetus’s equatorial ridge (up to ~20 km high) is missing: no public Iapetus topography exists.'] : [],
    `Compare exposure omits lens distortion (under 1 NAC pixel, up to ~3 WAC pixels at the corners).${refined ? ' Live replay uses reconstructed pointing.' : ''}`,
  ];
}

async function calibratedPixels(url: string, sizePx: number, signal: AbortSignal) {
  const response = await fetch(url, { signal });
  const size = Number(response.headers.get('content-length'));
  if (!response.ok || !response.body || size > MAX_VICAR_BYTES) {
    await response.body?.cancel();
    throw new Error(!response.ok ? `Calibrated pixels could not be fetched (HTTP ${response.status}).`
      : 'Calibrated pixels exceed the download limit or have no response body.');
  }
  const reader = response.body.getReader();
  const buffer = new Uint8Array(MAX_VICAR_BYTES);
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (length + value.byteLength > buffer.byteLength) throw new Error('Calibrated product exceeds the download limit');
      buffer.set(value, length);
      length += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  signal.throwIfAborted();
  return decodeCassiniVicarInWorker(buffer.buffer.slice(0, length), sizePx, signal);
}

async function calibratedDetector(url: string, labelId: 'ISSNA' | 'ISSWA', signal: AbortSignal) {
  const response = await fetch(url, { headers: { Range: `bytes=0-${MAX_VICAR_LABEL_BYTES - 1}` }, signal });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`The calibrated detector label could not be fetched (HTTP ${response.status}). Retry the product check.`);
  }
  const reader = response.body.getReader();
  const header = new Uint8Array(MAX_VICAR_LABEL_BYTES);
  let length = 0;
  let labelSize: number | undefined;
  try {
    while (length < (labelSize ?? header.byteLength)) {
      const { value, done } = await reader.read();
      if (done) break;
      const part = value.subarray(0, header.byteLength - length);
      header.set(part, length);
      length += part.byteLength;
      if (length >= 64) labelSize ??= cassiniVicarLabelSize(header);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const bytes = header.subarray(0, length);
  if (labelSize === undefined || labelSize > length) throw new Error('The VICAR detector label is truncated.');
  const label = new TextDecoder('ascii').decode(bytes.subarray(0, labelSize));
  const detector = cassiniIssCalibration(label, labelId);
  const { minimumBytes } = cassiniVicarLayout(bytes, detector.camera.widthPx);
  const size = Number(response.status === 206 ? response.headers.get('content-range')?.split('/')[1]
    : response.headers.get('content-length') ?? undefined);
  if (minimumBytes > MAX_VICAR_BYTES || size > MAX_VICAR_BYTES) throw new Error('Calibrated VICAR pixels exceed the download limit.');
  if (Number.isFinite(size) && minimumBytes > size) throw new Error('Calibrated VICAR pixels are truncated.');
  return detector;
}

export function cassiniIssProvider(renderer: UniverseRenderer, options: ObservationProviderOptions = {}): ObservationArchiveProvider | undefined {
  const sensors = renderer.getSensorNames();
  const detectorNames = (Object.keys(cameras) as (keyof typeof cameras)[]).filter(key => sensors.includes(cameras[key].sensor));
  const compatible = targets.filter(name => renderer.getBodyMesh(name));
  if (!detectorNames.length || !compatible.length) return;
  const sources = new Map<string, Promise<RefinedSource>>();
  const refinedSource = (url: string) => {
    let source = sources.get(url);
    if (!source) {
      // Not tied to one inspection's signal: a cancelled check must not poison the cache.
      source = fetchRefinedSource(url, AbortSignal.timeout(30_000));
      sources.set(url, source);
      source.catch(() => sources.delete(url));
    }
    return source;
  };

  /**
   * Geometry from a refined solution that covers this exposure, solved in its own
   * worker scope from its own kernels. Undefined when no source covers it.
   */
  async function refinedGeometry(request: AcquisitionGeometryRequest, instrument: { id: number; radii: readonly [number, number, number]; camera: ObservationImageProduct['camera'] },
    signal: AbortSignal) {
    for (const { target, manifest } of options.refinedPointing ?? []) {
      if (target.toUpperCase() !== request.target.toUpperCase()) continue;
      const source = await refinedSource(manifest);
      signal.throwIfAborted();
      if (source.target !== request.target.toUpperCase() || source.observer !== request.acquisition.observer ||
          source.attitudeStructureId !== request.attitudeStructureId) continue;
      const covers = (k: RefinedKernel) => k.coverage?.some(([start, end]) => request.et >= start && request.et <= end);
      const ck = source.kernels.find(k => k.kind === 'CK' && covers(k));
      if (!ck) continue;
      const kernels = source.kernels.filter(k => k.kind !== 'CK' && k.kind !== 'SPK' || k === ck || k.kind === 'SPK' && covers(k))
        .map(({ name, url, bytes, sha256 }) => ({ name, url, bytes, sha256 }));
      const geometry = await querySceneAcquisitionGeometry(renderer, {
        request: { ...request, frame: source.frame }, instrument, ckQuality: { [ck.name]: 'reconstructed' },
      }, signal, { id: source.url, replacesKinds: source.replacesSceneKinds, kernels });
      // The CK's windows span whole flybys; an exposure outside the bundle has no attitude in it.
      if (geometry.pose.status !== 'resolved' || geometry.attitude?.name !== ck.name) continue;
      return { source, ck, geometry, pose: geometry.pose.pose };
    }
  }

  const verified = new WeakMap<ObservationArchiveDetails, { request: AcquisitionGeometryRequest; product?: ObservationImageProduct; footprint?: { coverage: ObservationCoverage; illumination?: ObservationIllumination; intersects: boolean } }>();

  function locate(record: ArchiveObservation) {
    const camera = cameras[record.detector as keyof typeof cameras];
    const mesh = compatible.find(name => name.toLowerCase() === record.target?.toLowerCase());
    const body = mesh && renderer.getBodyMesh(mesh);
    if (!camera || !sensors.includes(camera.sensor) || !body || !body.bodyFixedFrame || !body.body.radii) return;
    const toEt = (time: string) => archiveTimeToEt(time, record.timeSystem, token => archiveEpoch(renderer, token, record.timeSystem));
    const start = toEt(record.startTime);
    const stop = record.stopTime ? toEt(record.stopTime) : start;
    const et = (start + stop) / 2;
    const request = { acquisition: acquisition(camera.instrumentFrame), target: body.body.name, frame: body.bodyFixedFrame, et, attitudeStructureId: -82000, sensor: camera.sensor,
      surfaceMethod: resolveSurfaceMethod({}, body.body.geometryData) };
    const geometry = body.body.geometryData;
    const surface: RegistrationSurface = body.body.geometryType === 'Dsk'
      ? { kind: 'shape', source: (geometry?.refinement as { sourceVersion?: string } | undefined)?.sourceVersion }
      : { kind: geometry?.displacementMap ? 'relief' : 'ellipsoid' };
    return { camera, radii: body.body.radii, surface, request };
  }

  function replayWindow(et: number) {
    const universe = renderer.getContext().universe;
    const stream = acquisitionGeometry(renderer);
    return et >= renderer.timeController.minEt && et <= renderer.timeController.maxEt &&
      (stream ? stream.indexedAt?.(et) ?? true : universe.getBody('Cassini')?.existsAt(et) === true);
  }

  function resident(request: AcquisitionGeometryRequest) {
    const pool = renderer.getContext().universe.spiceInstance;
    return !!pool && (acquisitionGeometry(renderer)?.liveReady?.(request.et) ?? true) && replayWindow(request.et) && acquisitionPose(pool, request).status === 'resolved';
  }

  function searchWindow() {
    const pool = getSpice();
    if (!pool || acquisitionGeometry(renderer)) return acquisitionGeometry(renderer)?.indexedWindow;
    try {
      const observerCoverage = pool.spkcov(-82);
      // The ISS frames are fixed relative to the Cassini spacecraft bus.
      const busAttitude = pool.ckcov(-82000, { level: 'INTERVAL' });
      let start = Infinity;
      let end = -Infinity;
      for (const position of observerCoverage) {
        for (const attitude of busAttitude) {
          const from = Math.max(position.start, attitude.start, renderer.timeController.minEt);
          const to = Math.min(position.end, attitude.end, renderer.timeController.maxEt);
          if (from <= to) { start = Math.min(start, from); end = Math.max(end, to); }
        }
      }
      return { start, end };
    } catch { return undefined; }
  }

  const saturn = (record: ArchiveObservation) => record.target?.toLowerCase() === 'saturn';

  /**
   * The bodies an exposure might be drawn on: the one it was aimed at, then the others the archive
   * lists in it, largest first. Only solving the acquisition geometry says which it shows.
   */
  function surfaceCandidates(record: ArchiveObservation) {
    const names = [...new Set([record.target, ...record.surfaceTargets ?? []].flatMap(name => name ? [name.toLowerCase()] : []))]
      .filter(name => name !== 'saturn');
    const located = names.flatMap(name => {
      const found = locate({ ...record, target: name });
      return found ? [{ ...found, intended: name === record.target?.toLowerCase() }] : [];
    });
    return located.sort((a, b) => Number(b.intended) - Number(a.intended) || b.radii[0] - a.radii[0]).slice(0, MAX_SURFACE_CANDIDATES);
  }
  const saturnProjection = 'Saturn clouds and rings are outside the solid-surface projection supported by this integration.';

  function availability(record: ArchiveObservation): ObservationArchiveAvailability {
    try {
      const [candidate] = surfaceCandidates(record);
      const found = candidate ?? locate(record);
      const cloudsOnly = !candidate && saturn(record);
      if (!found) return { surface: 'none', replay: 'none', message: 'This scene lacks the target frame or instrument.',
        projectionReason: cloudsOnly ? saturnProjection : undefined };
      const { request } = found;
      const stream = acquisitionGeometry(renderer);
      const pool = renderer.getContext().universe.spiceInstance;
      const available = stream ? resident(request) : !!pool && acquisitionPose(pool, request).status === 'resolved';
      return {
        surface: !cloudsOnly && (available || stream) ? 'unverified' : 'none',
        projectionReason: cloudsOnly ? saturnProjection : undefined,
        replay: replayWindow(request.et) ? stream ? 'unverified' : available ? 'resident' : 'none' : 'none',
        ...(!available && !stream ? { message: 'This scene has no position or attitude at the acquisition time.' } : {}),
      };
    } catch { return { surface: 'none', replay: 'none', message: 'The acquisition epoch could not be resolved.' }; }
  }

  return {
    ...opusProvider, id: 'opus:cassini-iss', name: 'Cassini ISS', archiveName: 'OPUS', resolutionLabel: 'at body center',
    supportsRegionBounds: true, detectors: detectorNames, targets: compatible, defaults: { target: compatible[0]! },
    supportsReplay: true, supportsAllTargets: true, defaultReplayOnly: target => target !== 'Saturn', supportsResolutionSort: true, supportsResolutionFilter: true, availability,
    async search(query, signal) {
      // OPUS searches the time range across targets natively; each record keeps its archive target.
      if (query.allTargets) return opusProvider.search({ ...query, replayOnly: false }, signal);
      const moon = query.target.toLowerCase() !== 'saturn';
      if (query.product) {
        const results = await opusProvider.search(query, signal);
        return moon && !results.records.length ? opusProvider.search(query, signal, true) : results;
      }
      // OPUS can index a moon's surface geometry even when the observation was
      // planned with Saturn or another body as the primary archive target.
      const surfaceTarget = moon && (query.sort === 'resolution' || query.maxResolutionM !== undefined || !!query.region);
      if (!query.replayOnly) return opusProvider.search(query, signal, surfaceTarget);
      const window = searchWindow();
      if (window && window.start > window.end) return { records: [], more: false, total: 0,
        status: 'The loaded scene has no overlapping spacecraft position and attitude coverage.' };
      const pool = getSpice();
      let start = query.start;
      let end = query.end;
      if (window && pool) {
        if (!start || archiveEpoch(renderer, start) < window.start) start = pool.et2utc(window.start - 1, 'ISOC', 0);
        if (!end || archiveEpoch(renderer, end) > window.end) end = pool.et2utc(window.end + 1, 'ISOC', 0);
        if (archiveEpoch(renderer, start) > archiveEpoch(renderer, end)) return { records: [], more: false, total: 0 };
      }
      const records: ArchiveObservation[] = [];
      const thumbnails = new Map<string, string>();
      let offset = query.offset;
      let more = true;
      for (let i = 0; i < 4 && more && records.length < 12; i++) {
        const batch = await opusProvider.search({ ...query, start, end, offset }, signal, surfaceTarget);
        records.push(...batch.records.filter(record => {
          const status = availability(record).replay;
          return status === 'resident' || status === 'unverified' && !!acquisitionGeometry(renderer);
        }));
        for (const [id, url] of batch.thumbnails ?? []) thumbnails.set(id, url);
        more = batch.more && batch.records.length > 0;
        offset += batch.records.length;
      }
      return { records, thumbnails, total: null, more, nextOffset: offset,
        status: more ? acquisitionGeometry(renderer)
          ? 'Coverage is checked against the scene when you select a result.'
          : 'Showing records with replay geometry from the results checked so far.' : undefined };
    },
    async inspect(record, signal) {
      const candidates = surfaceCandidates(record);
      const details = !candidates.length && saturn(record) ? {
        previewUrl: await opusProvider.photo!.resolve(record.id, 'browse', signal),
        sourceUrl: `https://opus.pds-rings.seti.org/opus/#/view=detail&detail=${encodeURIComponent(record.id)}`,
      } : await opusProvider.inspect(record, signal);
      const sourceRevision = acquisitionGeometry(renderer)?.sourceRevision;
      const result: ObservationArchiveDetails = { ...details, availability: availability(record), geometrySourceRevision: sourceRevision };
      let found: ReturnType<typeof locate> = candidates[0] ?? locate(record);
      if (!found || !result.availability) return result;
      let { request } = found;
      let camera: ObservationImageProduct['camera'] | undefined;
      let retryInspection = details.calibratedLookupFailed ?? false;
      let failure: string | undefined = details.calibratedLookupFailed ? 'Calibrated product lookup failed. Retry the product check.'
        : !details.calibratedUrl ? 'OPUS lists no calibrated VICAR pixels for this acquisition.' : undefined;
      if (details.calibratedUrl && result.availability.surface !== 'none') {
        try {
          const detector = await calibratedDetector(details.calibratedUrl, found.camera.labelId, signal);
          // ISIS uses shutter-open ET plus half the exposure duration. The archive's
          // UTC midpoint is rounded to milliseconds and serves as a consistency check.
          const epoch = archiveEpoch(renderer, detector.startTime) + detector.exposureSeconds / 2;
          if (detector.midTime && Math.abs(archiveEpoch(renderer, detector.midTime) - epoch) > 0.002) {
            throw new Error('VICAR shutter timing disagrees with the declared image midpoint.');
          }
          const group = normalizeArchiveRecord(renderer, record, { ...details, surfaceTarget: request.target }).groups[0]!;
          if (epoch < group.startEt || epoch > group.endEt) throw new Error('Label midpoint falls outside the archive exposure window.');
          request.et = epoch;
          camera = detector.camera;
        } catch (error) {
          signal.throwIfAborted();
          failure = error instanceof Error ? error.message : String(error);
          retryInspection ||= /fetch|readable detector label/i.test(failure);
        }
      }
      if (result.availability.surface === 'none' && result.availability.replay === 'none') return result;
      try {
        signal.throwIfAborted();
        /** One body's geometry as it would be drawn: from refined pointing where a source covers the exposure. */
        const solve = async (body: NonNullable<typeof found>) => {
          const target = { ...body.request, et: request.et };
          const clouds = target.target.toLowerCase() === 'saturn';
          const geometry = await querySceneAcquisitionGeometry(renderer, {
            request: target, instrument: clouds ? undefined : { id: body.camera.id, radii: body.radii, camera },
          }, signal);
          signal.throwIfAborted();
          let refined: Awaited<ReturnType<typeof refinedGeometry>>;
          let refinedFailure: string | undefined;
          if (camera && !clouds && geometry.pose.status === 'resolved' && geometry.attitude?.quality !== 'predicted') {
            try {
              refined = await refinedGeometry(target, { id: body.camera.id, radii: body.radii, camera }, signal);
            } catch (error) {
              signal.throwIfAborted();
              refinedFailure = error instanceof Error ? error.message : String(error);
            }
          }
          // Coverage, Locate and the drawn pose all follow the selected pointing, and so does the choice of body.
          const { footprint, footprintError } = refined ? refined.geometry : geometry;
          return { body, clouds, request: target, geometry, refined, refinedFailure, footprint, footprintError };
        };
        type Solved = Awaited<ReturnType<typeof solve>>;
        // The intended body if it is in view, else the one that looks largest.
        let seen: Solved | undefined;
        let first: Solved | undefined;
        let largest = 0;
        for (const body of candidates) {
          const solved = await solve(body);
          first ??= solved;
          const { pose, attitude } = solved.geometry;
          if (pose.status !== 'resolved' || attitude?.quality === 'predicted' || !solved.footprint?.intersects) continue;
          const size = body.radii[0] / Math.hypot(...pose.pose.positionKm);
          if (size > largest) { seen = solved; largest = size; }
          if (body.intended) break;
        }
        // Nothing in view: the record stays with its own target, if the scene has it.
        const own = seen ? undefined : locate(record);
        const final = seen ?? (first && !(own && own.request.target.toLowerCase() === 'saturn') ? first : await solve(own ?? found));
        found = final.body;
        request = final.request;
        const { geometry, clouds, refined, refinedFailure, footprint } = final;
        if (seen && request.target.toLowerCase() !== record.target?.toLowerCase()) result.surfaceTarget = request.target;
        const { pose } = geometry;
        if (geometry.attitude?.quality === 'predicted') {
          throw new Error('The selected instrument pointing is predicted for this acquisition.');
        }
        if (pose.status !== 'resolved') {
          const reason = pose.reason === 'missing-attitude' ? 'Cassini instrument pointing is missing at this acquisition time.'
            : pose.reason === 'missing-geometry' ? `Cassini’s position relative to ${request.target} is missing at this acquisition time.`
              : pose.reason === 'missing-frame' ? `The body-fixed frame for ${request.target} is missing at this acquisition time.` : pose.message;
          throw new Error(reason, { cause: pose.message });
        }
        failure ??= final.footprintError;
        const cameraToTarget = refined ? reaimRefinedPointing(refined.pose, pose.pose.positionKm, found.radii) : pose.pose.cameraToTarget;
        const pointing = refined ? `${refined.source.name} (${refined.ck.name})`
          : geometry.attitude ? `${geometry.attitude.name} (${geometry.attitude.quality})` : '';
        const image: ObservationImageProduct | undefined = camera && footprint?.intersects && details.calibratedUrl ? {
          url: details.calibratedUrl, productId: record.id, provenance: 'observed',
          camera, registration: registrationNotes(request.target, found.surface, refined?.source.name, refinedFailure),
          acquisition: { source: 'explicit', positionKm: pose.pose.positionKm, cameraToTarget,
            correction: pose.pose.correction, targetEpochEt: pose.pose.targetEpochEt, frame: request.frame,
            derivation: `Acquisition-time scene SPICE, ${request.acquisition.instrumentFrame}, USGS ISS detector orientation, LT+S${sourceRevision ? ` · ${sourceRevision}` : ''}${pointing ? ` · ${pointing}` : ''}` },
        } : undefined;
        verified.set(result, { request, product: image, footprint });
        if (image) result.registration = image.registration;
        const replay = !seen && !own ? 'none' : resident(request) ? 'resident'
          : replayWindow(request.et) && acquisitionGeometry(renderer) ? 'on-demand' : 'none';
        result.availability = { ...result.availability, surface: image ? 'image' : footprint?.coverage.kind === 'footprint' ? 'footprint' : 'none', replay,
          projectionReason: clouds ? saturnProjection : !image
            ? failure ?? (footprint?.intersects === false ? !own && !seen
              ? `The archive lists ${candidates.map(c => c.request.target).join(', ')} in this exposure, but the field of view misses it.`
              : 'The instrument field of view has no surface intercept.'
              : 'Surface intersection could not be determined.') : undefined,
          retryInspection };
      } catch (error) {
        signal.throwIfAborted();
        const reason = error instanceof Error ? error.message : String(error);
        result.availability = { ...result.availability, surface: 'none', replay: 'none', projectionReason: failure ?? reason, replayReason: reason,
          message: reason, retryInspection: retryInspection || reason.includes('Retry the product check') };
      }
      return result;
    },
    previewFootprint(record, details) {
      if (!details) return null;
      const footprint = verified.get(details)?.footprint;
      // Checked geometry with nothing in view has no footprint to show, and perhaps no body to show it on.
      return footprint?.intersects && footprint.coverage.kind === 'footprint'
        ? { ...normalizeArchiveRecord(renderer, record, details), coverage: footprint.coverage, illumination: footprint.illumination } : null;
    },
    async load(record, details) {
      const match = verified.get(details);
      let observation = normalizeArchiveRecord(renderer, record, details, match?.request.sensor);
      const product = match?.product;
      if (match?.footprint) observation = { ...observation, coverage: match.footprint.coverage, illumination: match.footprint.illumination };
      const group = observation.groups[0]!;
      return {
        observation: { ...observation, groups: [{ ...group, exposureEt: match?.request.et, image: product }] },
        image: product ? { kind: 'loader', load: signal => calibratedPixels(product.url, product.camera.widthPx, signal) } : undefined,
      };
    },
    replayResident(_record, details) {
      const request = verified.get(details)?.request;
      return !!request && resident(request);
    },
    async replay(_record, details, signal) {
      const request = verified.get(details)?.request;
      if (!request || !replayWindow(request.et)) throw new Error('Live replay is unavailable at this acquisition time.');
      await acquisitionGeometry(renderer)?.prepareReplay(request, signal);
      signal.throwIfAborted();
      if (!resident(request)) {
        throw new Error('The live scene cannot supply spacecraft position and instrument attitude at this time.');
      }
    },
  };
}
