import { archiveTimeToEt, mat3Mul, mat3ToQuat, quatToMat3, type ObservationImageProduct, type ObservationCoverage, type ObservationIllumination } from '@cosmolabe/core';
import type { ArchiveObservation } from '@cosmolabe/interop';
import type { UniverseRenderer } from '@cosmolabe/three';
import type { ObservationArchiveAvailability, ObservationArchiveDetails, ObservationArchiveProvider } from '../../embed-api';
import { cassiniVicarLabelSize, cassiniVicarLayout, decodeCassiniVicar, MAX_VICAR_LABEL_BYTES } from '../cassini-vicar';
import { archiveEpoch, normalizeArchiveRecord } from '../observation-archives';
import { acquisitionGeometry, acquisitionPose, querySceneAcquisitionGeometry, type AcquisitionGeometryRequest } from '../observation-geometry';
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

const MAX_VICAR_BYTES = 5 * 1024 * 1024;

type Quaternion = [number, number, number, number];
/** USGS bundle-adjusted Enceladus pointing, as camera-frame corrections (scripts/build-cassini-enceladus-pointing.py). */
const enceladusPointing = Object.values(import.meta.glob<Record<string, Quaternion>>(
  './cassini-iss-enceladus-pointing.json', { import: 'corrections' }))[0]!;
const refinedPointing = async (target: string, productId: string) =>
  target.toLowerCase() === 'enceladus' ? (await enceladusPointing())[productId.toLowerCase()] : undefined;

/** Concise statement of what the drawn registration rests on. Not an accuracy claim. */
function registrationNotes(target: string, relief: boolean, refined: boolean) {
  return [
    'Detector: USGS ISS calibration (focal length, lens distortion).',
    refined ? 'Pointing: USGS bundle-adjusted (2019 Enceladus control network).'
      : 'Pointing: reconstructed Cassini attitude, not ground-controlled; close-range images can be offset by tens of pixels or more.',
    relief ? `Surface: ${target} relief at kilometre scale; finer terrain is not modelled.`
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
  return decodeCassiniVicar(buffer.buffer.slice(0, length), sizePx);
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

export function cassiniIssProvider(renderer: UniverseRenderer): ObservationArchiveProvider | undefined {
  const sensors = renderer.getSensorNames();
  const detectorNames = (Object.keys(cameras) as (keyof typeof cameras)[]).filter(key => sensors.includes(cameras[key].sensor));
  const compatible = targets.filter(name => renderer.getBodyMesh(name));
  if (!detectorNames.length || !compatible.length) return;
  const verified = new WeakMap<ObservationArchiveDetails, { request: AcquisitionGeometryRequest; product?: ObservationImageProduct; footprint?: { coverage: ObservationCoverage; illumination?: ObservationIllumination } }>();

  function locate(record: ArchiveObservation) {
    const camera = cameras[record.detector as keyof typeof cameras];
    const mesh = compatible.find(name => name.toLowerCase() === record.target?.toLowerCase());
    const body = mesh && renderer.getBodyMesh(mesh);
    if (!camera || !sensors.includes(camera.sensor) || !body || !body.bodyFixedFrame || !body.body.radii) return;
    const toEt = (time: string) => archiveTimeToEt(time, record.timeSystem, token => archiveEpoch(renderer, token, record.timeSystem));
    const start = toEt(record.startTime);
    const stop = record.stopTime ? toEt(record.stopTime) : start;
    const et = (start + stop) / 2;
    const request = { acquisition: acquisition(camera.instrumentFrame), target: body.body.name, frame: body.bodyFixedFrame, et, attitudeStructureId: -82000, sensor: camera.sensor };
    return { camera, radii: body.body.radii, relief: !!body.body.geometryData?.displacementMap, request };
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
  const saturnProjection = 'Saturn clouds and rings are outside the solid-surface projection supported by this integration.';

  function availability(record: ArchiveObservation): ObservationArchiveAvailability {
    try {
      const found = locate(record);
      if (!found) return { surface: 'none', replay: 'none', message: 'This scene lacks the target frame or instrument.',
        projectionReason: saturn(record) ? saturnProjection : undefined };
      const { request } = found;
      const stream = acquisitionGeometry(renderer);
      const pool = renderer.getContext().universe.spiceInstance;
      const available = stream ? resident(request) : !!pool && acquisitionPose(pool, request).status === 'resolved';
      return {
        surface: !saturn(record) && (available || stream) ? 'unverified' : 'none',
        projectionReason: saturn(record) ? saturnProjection : undefined,
        replay: replayWindow(request.et) ? stream ? 'unverified' : available ? 'resident' : 'none' : 'none',
        ...(!available && !stream ? { message: 'This scene has no position or attitude at the acquisition time.' } : {}),
      };
    } catch { return { surface: 'none', replay: 'none', message: 'The acquisition epoch could not be resolved.' }; }
  }

  return {
    ...opusProvider, id: 'opus:cassini-iss', name: 'Cassini ISS', archiveName: 'OPUS', resolutionLabel: 'at body center',
    supportsRegionBounds: true, detectors: detectorNames, targets: compatible, defaults: { target: compatible[0]! },
    supportsReplay: true, defaultReplayOnly: target => target !== 'Saturn', supportsResolutionSort: true, supportsResolutionFilter: true, availability,
    async search(query, signal) {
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
      const details = saturn(record) ? {
        previewUrl: await opusProvider.photo!.resolve(record.id, 'browse', signal),
        sourceUrl: `https://opus.pds-rings.seti.org/opus/#/view=detail&detail=${encodeURIComponent(record.id)}`,
      } : await opusProvider.inspect(record, signal);
      const sourceRevision = acquisitionGeometry(renderer)?.sourceRevision;
      const result: ObservationArchiveDetails = { ...details, availability: availability(record), geometrySourceRevision: sourceRevision };
      const found = locate(record);
      if (!found || !result.availability) return result;
      const { request } = found;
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
          const group = normalizeArchiveRecord(renderer, record, details).groups[0]!;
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
        const geometry = await querySceneAcquisitionGeometry(renderer, {
          request, instrument: saturn(record) ? undefined : { id: found.camera.id, radii: found.radii, camera },
        }, signal);
        signal.throwIfAborted();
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
        failure ??= geometry.footprintError;
        const refined = camera && await refinedPointing(request.target, record.id);
        signal.throwIfAborted();
        const cameraToTarget = refined ? mat3ToQuat(mat3Mul(quatToMat3(pose.pose.cameraToTarget), quatToMat3(refined))) : pose.pose.cameraToTarget;
        const pointing = refined ? 'USGS 2019 Enceladus bundle adjustment' : geometry.attitude ? `${geometry.attitude.name} (${geometry.attitude.quality})` : '';
        const image: ObservationImageProduct | undefined = camera && geometry.footprint?.intersects && details.calibratedUrl ? {
          url: details.calibratedUrl, productId: record.id, provenance: 'observed',
          camera,
          acquisition: { source: 'explicit', positionKm: pose.pose.positionKm, cameraToTarget,
            correction: pose.pose.correction, targetEpochEt: pose.pose.targetEpochEt, frame: request.frame,
            derivation: `Acquisition-time scene SPICE, ${request.acquisition.instrumentFrame}, USGS ISS detector orientation, LT+S${sourceRevision ? ` · ${sourceRevision}` : ''}${pointing ? ` · ${pointing}` : ''}` },
        } : undefined;
        verified.set(result, { request, product: image, footprint: geometry.footprint });
        if (image) result.registration = registrationNotes(request.target, found.relief, !!refined);
        const replay = resident(request) ? 'resident'
          : replayWindow(request.et) && acquisitionGeometry(renderer) ? 'on-demand' : 'none';
        result.availability = { ...result.availability, surface: image ? 'image' : geometry.footprint?.coverage.kind === 'footprint' ? 'footprint' : 'none', replay,
          projectionReason: saturn(record) ? saturnProjection : !image
            ? failure ?? (geometry.footprint?.intersects === false ? 'The instrument field of view has no surface intercept.'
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
      const footprint = details && verified.get(details)?.footprint;
      return footprint ? { ...normalizeArchiveRecord(renderer, record, details), ...footprint } : null;
    },
    async load(record, details) {
      const match = verified.get(details);
      const found = locate(record);
      let observation = normalizeArchiveRecord(renderer, record, details, match ? found?.camera.sensor : undefined);
      const product = match?.product;
      if (match?.footprint) observation = { ...observation, ...match.footprint };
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
