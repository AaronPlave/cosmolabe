import { archiveTimeToEt, type ObservationImageProduct, type ObservationCoverage, type ObservationIllumination } from '@cosmolabe/core';
import type { ArchiveObservation } from '@cosmolabe/interop';
import type { UniverseRenderer } from '@cosmolabe/three';
import type { ObservationArchiveAvailability, ObservationArchiveDetails, ObservationArchiveProvider } from '../../embed-api';
import { getSpice } from '../loader';
import { decodeCassiniVicar } from '../cassini-vicar';
import { archiveEpoch, normalizeArchiveRecord } from '../observation-archives';
import { acquisitionFootprint, acquisitionGeometry, acquisitionPose, withAcquisitionGeometry, type AcquisitionGeometryRequest } from '../observation-geometry';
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
  if (!response.ok || !response.body || size > MAX_VICAR_BYTES) throw new Error('Calibrated product is unavailable or too large');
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
  const response = await fetch(url, { headers: { Range: 'bytes=0-4095' }, signal });
  if (response.status !== 206 || Number(response.headers.get('content-length')) !== 4096) {
    await response.body?.cancel();
    throw new Error('The calibrated archive product did not return its detector label.');
  }
  const header = new TextDecoder('ascii').decode(await response.arrayBuffer());
  if (!/\bINSTRUMENT_MODE_ID='FULL'/.test(header) || !/\bNS=1024\b/.test(header) || !/\bNL=1024\b/.test(header) ||
      !/\bSHUTTER_STATE_ID='ENABLED'/.test(header)) throw new Error('Projection supports shutter-enabled full-detector NAC images.');
  return /\bIMAGE_MID_TIME='([^']+)'/.exec(header)?.[1];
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
    const request = { acquisition: acquisition(camera.instrumentFrame), target: body.body.name, frame: body.bodyFixedFrame, et };
    return { camera, radii: body.body.radii, request };
  }

  function replayWindow(et: number) {
    const universe = renderer.getContext().universe;
    return et >= renderer.timeController.minEt && et <= renderer.timeController.maxEt &&
      universe.getBody('Cassini')?.existsAt(et) === true;
  }

  function resident(request: AcquisitionGeometryRequest) {
    const pool = renderer.getContext().universe.spiceInstance;
    return !!pool && replayWindow(request.et) && acquisitionPose(pool, request).status === 'resolved';
  }

  function searchWindow() {
    const pool = getSpice();
    if (!pool || acquisitionGeometry(renderer)) return undefined;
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
      const pool = renderer.getContext().universe.spiceInstance;
      const available = pool && acquisitionPose(pool, request).status === 'resolved';
      const stream = acquisitionGeometry(renderer);
      return {
        surface: !saturn(record) && (available || stream) ? 'unverified' : 'none',
        projectionReason: saturn(record) ? saturnProjection : undefined,
        replay: replayWindow(request.et) ? available ? 'resident' : stream ? 'unverified' : 'none' : 'none',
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
      const bounded = window && pool ? {
        start: pool.et2utc(window.start - 1, 'ISOC', 0), end: pool.et2utc(window.end + 1, 'ISOC', 0),
      } : {};
      const records: ArchiveObservation[] = [];
      const thumbnails = new Map<string, string>();
      let offset = query.offset;
      let more = true;
      for (let i = 0; i < 4 && more && records.length < 12; i++) {
        const batch = await opusProvider.search({ ...query, ...bounded, offset }, signal);
        records.push(...batch.records.filter(record => {
          const status = availability(record).replay;
          return status === 'resident' || status === 'unverified' && !!acquisitionGeometry(renderer);
        }));
        for (const [id, url] of batch.thumbnails ?? []) thumbnails.set(id, url);
        more = batch.more;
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
      const result: ObservationArchiveDetails = { ...details, availability: availability(record) };
      const found = locate(record);
      if (!found || !result.availability) return result;
      const { request } = found;
      let product = false;
      let failure: string | undefined;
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
        }
      }
      if (result.availability.surface === 'none' && result.availability.replay === 'none') return result;
      try {
        signal.throwIfAborted();
        const geometry = await withAcquisitionGeometry(renderer, request, signal, pool => {
          const pose = acquisitionPose(pool, request);
          if (pose.status !== 'resolved') throw new Error(pose.message);
          let footprint: ReturnType<typeof acquisitionFootprint> | undefined;
          try { if (!saturn(record)) footprint = acquisitionFootprint(pool, request, found.camera.id, found.radii); }
          catch (error) { failure ??= error instanceof Error ? error.message : String(error); }
          return { pose: pose.pose, footprint };

        });
        const image: ObservationImageProduct | undefined = product && geometry.footprint?.coverage.kind === 'footprint' && details.calibratedUrl ? {
          url: details.calibratedUrl, productId: record.id, provenance: 'observed',
          camera: { widthPx: 1024, heightPx: 1024, focalLengthPx: [2003.44 / 0.012, 2003.44 / 0.012], principalPointPx: [512, 512],
            calibrationSource: 'NAIF CAS ISS NAC INS-82360, full-detector pinhole approximation' },
          acquisition: { source: 'explicit', positionKm: geometry.pose.positionKm, cameraToTarget: geometry.pose.cameraToTarget,
            correction: geometry.pose.correction, targetEpochEt: geometry.pose.targetEpochEt, frame: request.frame,
            derivation: 'Acquisition-time scene SPICE, Cassini ISS NAC IK, LT+S' },
        } : undefined;
        verified.set(result, { request, product: image, footprint: geometry.footprint });
        const replay = resident(request) ? 'resident'
          : replayWindow(request.et) && acquisitionGeometry(renderer) ? 'on-demand' : 'none';
        result.availability = { surface: image ? 'image' : geometry.footprint?.coverage.kind === 'footprint' ? 'footprint' : 'none', replay,
          projectionReason: saturn(record) ? saturnProjection : !image
            ? failure ?? 'No supported calibrated projection product was found for this acquisition.' : undefined };
      } catch (error) {
        signal.throwIfAborted();
        result.availability = { ...result.availability, surface: 'none', replay: 'none', message: error instanceof Error ? error.message : String(error) };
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
      if (!resident(request)) await acquisitionGeometry(renderer)?.prepareReplay(request, signal);
      signal.throwIfAborted();
      if (!resident(request)) {
        throw new Error('The live scene cannot supply spacecraft position and instrument attitude at this time.');
      }
    },
  };
}
