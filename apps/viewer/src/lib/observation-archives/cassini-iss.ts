import { archiveTimeToEt, type ObservationImageProduct, type ObservationCoverage, type ObservationIllumination } from '@cosmolabe/core';
import type { ArchiveObservation } from '@cosmolabe/interop';
import type { UniverseRenderer } from '@cosmolabe/three';
import type { ObservationArchiveAvailability, ObservationArchiveDetails, ObservationArchiveProvider } from '../../embed-api';
import { cassiniVicarLabelSize, cassiniVicarLayout, decodeCassiniVicar, MAX_VICAR_LABEL_BYTES } from '../cassini-vicar';
import { archiveEpoch, normalizeArchiveRecord } from '../observation-archives';
import { acquisitionFootprint, acquisitionGeometry, acquisitionPose, withAcquisitionGeometry, type AcquisitionGeometryRequest } from '../observation-geometry';
import { getSpice } from '../loader';
import { opusArchive } from './opus';

const opusProvider = opusArchive({ instrument: 'Cassini ISS', campaignColumn: 'CASSINIobsname', detectorColumn: 'COISScamera',
  productId: /^co-iss-[nw]\d+$/i, calibratedProductType: 'coiss_calib', calibratedFile: /\.IMG$/i, surfaceColumns: true });

const targets = ['Mimas', 'Enceladus', 'Tethys', 'Dione', 'Rhea', 'Titan', 'Hyperion', 'Iapetus', 'Phoebe', 'Saturn'];
const cameras = {
  'Narrow Angle': { sensor: 'ISS NAC', instrumentFrame: 'CASSINI_ISS_NAC', id: -82360 },
  'Wide Angle': { sensor: 'ISS WAC', instrumentFrame: 'CASSINI_ISS_WAC', id: -82361 },
} as const;

const acquisition = (instrumentFrame: string): AcquisitionGeometryRequest['acquisition'] =>
  ({ source: 'spice', observer: 'CASSINI', instrumentFrame, cameraToInstrument: [0, 0, 0, 1], abcorr: 'LT+S' });

const MAX_VICAR_BYTES = 5 * 1024 * 1024;

async function calibratedPixels(url: string, signal: AbortSignal) {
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
  return decodeCassiniVicar(buffer.buffer.slice(0, length), 1024);
}

async function fullDetectorEpoch(url: string, signal: AbortSignal): Promise<string | undefined> {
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
  const label = new TextDecoder('ascii').decode(bytes.subarray(0, labelSize));
  if (!/\bINSTRUMENT_MODE_ID\s*=\s*'FULL'/.test(label) ||
      !/\bSHUTTER_STATE_ID\s*=\s*'ENABLED'/.test(label)) {
    throw new Error('Projection requires a shutter-enabled 1024 × 1024 full-detector NAC exposure.');
  }
  const { minimumBytes } = cassiniVicarLayout(bytes, 1024);
  const size = Number(response.status === 206 ? response.headers.get('content-range')?.split('/')[1]
    : response.headers.get('content-length') ?? undefined);
  if (minimumBytes > MAX_VICAR_BYTES || size > MAX_VICAR_BYTES) throw new Error('Calibrated VICAR pixels exceed the download limit.');
  if (Number.isFinite(size) && minimumBytes > size) throw new Error('Calibrated VICAR pixels are truncated.');
  return /\bIMAGE_MID_TIME\s*=\s*'([^']+)'/.exec(label)?.[1];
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
    const request = { acquisition: acquisition(camera.instrumentFrame), target: body.body.name, frame: body.bodyFixedFrame, et, attitudeStructureId: -82000 };
    return { camera, radii: body.body.radii, request };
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
      if (!query.replayOnly || query.product) return opusProvider.search(query, signal);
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
        const batch = await opusProvider.search({ ...query, start, end, offset }, signal);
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
      let product = false;
      let retryInspection = details.calibratedLookupFailed ?? false;
      let failure: string | undefined = details.calibratedLookupFailed ? 'Calibrated product lookup failed. Retry the product check.'
        : !details.calibratedUrl ? 'OPUS lists no calibrated VICAR pixels for this acquisition.'
        : record.detector !== 'Narrow Angle' ? 'Wide-angle camera calibration is unavailable for surface projection.' : undefined;
      if (record.detector === 'Narrow Angle' && details.calibratedUrl && /\.IMG$/i.test(new URL(details.calibratedUrl).pathname) && result.availability.surface !== 'none') {
        try {
          const midTime = await fullDetectorEpoch(details.calibratedUrl, signal);
          if (midTime) {
            // VICAR uses the PDS UTC ordinal form, e.g. YYYY-DDDThh:mm:ss.sss.
            const epoch = archiveEpoch(renderer, midTime);
            const group = normalizeArchiveRecord(renderer, record, details).groups[0]!;
            if (epoch < group.startEt || epoch > group.endEt) throw new Error('Label midpoint falls outside the archive exposure window.');
            request.et = epoch;
          }
          product = true;
        } catch (error) {
          signal.throwIfAborted();
          failure = error instanceof Error ? error.message : String(error);
          retryInspection ||= /fetch|readable detector label/i.test(failure);
        }
      }
      if (result.availability.surface === 'none' && result.availability.replay === 'none') return result;
      try {
        signal.throwIfAborted();
        const geometry = await withAcquisitionGeometry(renderer, request, signal, (pool, attitude) => {
          const pose = acquisitionPose(pool, request);
          if (attitude?.quality === 'predicted') {
            throw new Error('The selected instrument pointing is predicted for this acquisition.');
          }
          if (pose.status !== 'resolved') {
            const reason = pose.reason === 'missing-attitude' ? 'Cassini instrument pointing is missing at this acquisition time.'
              : pose.reason === 'missing-geometry' ? `Cassini’s position relative to ${request.target} is missing at this acquisition time.`
                : pose.reason === 'missing-frame' ? `The body-fixed frame for ${request.target} is missing at this acquisition time.` : pose.message;
            throw new Error(reason, { cause: pose.message });
          }
          let footprint: ReturnType<typeof acquisitionFootprint> | undefined;
          try { if (!saturn(record)) footprint = acquisitionFootprint(pool, request, found.camera.id, found.radii); }
          catch (error) { failure ??= error instanceof Error ? error.message : String(error); }
          return { pose: pose.pose, footprint, attitude };
        });
        const image: ObservationImageProduct | undefined = product && geometry.footprint?.intersects && details.calibratedUrl ? {
          url: details.calibratedUrl, productId: record.id, provenance: 'observed',
          camera: { widthPx: 1024, heightPx: 1024, focalLengthPx: [2003.44 / 0.012, 2003.44 / 0.012], principalPointPx: [512, 512],
            calibrationSource: 'NAIF CAS ISS NAC INS-82360, full-detector pinhole approximation' },
          acquisition: { source: 'explicit', positionKm: geometry.pose.positionKm, cameraToTarget: geometry.pose.cameraToTarget,
            correction: geometry.pose.correction, targetEpochEt: geometry.pose.targetEpochEt, frame: request.frame,
            derivation: `Acquisition-time scene SPICE, Cassini ISS NAC IK, LT+S${sourceRevision ? ` · ${sourceRevision}` : ''}${geometry.attitude ? ` · ${geometry.attitude.name} (${geometry.attitude.quality})` : ''}` },
        } : undefined;
        verified.set(result, { request, product: image, footprint: geometry.footprint });
        const replay = resident(request) ? 'resident'
          : replayWindow(request.et) && acquisitionGeometry(renderer) ? 'on-demand' : 'none';
        result.availability = { surface: image ? 'image' : geometry.footprint?.coverage.kind === 'footprint' ? 'footprint' : 'none', replay,
          projectionReason: saturn(record) ? saturnProjection : !image
            ? failure ?? (geometry.footprint?.intersects === false ? 'The instrument field of view has no surface intercept.'
              : 'Surface intersection could not be determined.') : undefined,
          retryInspection };
      } catch (error) {
        signal.throwIfAborted();
        const reason = error instanceof Error ? error.message : String(error);
        result.availability = { surface: 'none', replay: 'none', projectionReason: failure ?? reason, replayReason: reason,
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
        image: product ? { kind: 'loader', load: signal => calibratedPixels(product.url, signal) } : undefined,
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
