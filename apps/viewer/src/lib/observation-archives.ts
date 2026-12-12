import { archiveToObservation, catalogTimeParser, computeFootprint, resolveSpiceAcquisitionPose, type Observation, type LonLat } from '@cosmolabe/core';
import { opus, ode, OPUS_API, ODE_API, type ArchiveObservation, type FetchLike } from '@cosmolabe/interop';
import type { ObservationArchiveProvider, ObservationArchiveQuery } from '../embed-api';
import type { ProjectionImageSource, UniverseRenderer } from '@cosmolabe/three';
import { withObservationSpice } from './loader';
import { decodeCassiniVicar } from './cassini-vicar';

export const ARCHIVE_PAGE_SIZE = 24;
export const ARCHIVE_LOAD_LIMIT = 12;
const SUPPORTED_ISS_RESOLUTION = new Set(['Mimas', 'Enceladus', 'Tethys', 'Dione', 'Rhea', 'Titan', 'Hyperion', 'Iapetus', 'Phoebe']);

// Verified against the named reconstructed kernels from NAIF. USGS permits
// browser reads. Serve the same files from a flat mirror via the build option.
const CASSINI_KERNELS = [
  { folder: 'spk', file: '200128RU_SCPSE_07236_07262.bsp', sha256: '0d1103fcf8f989803f2e9ad2ed5a879e38d877c0652008f4ceba00373dd1e516' },
  { folder: 'ck', file: '07252_07257ra.bc', sha256: 'bbaeae9c66b2593fbd6801dd7975e302707e3534dcd49d3159b3f8ad4b7b70b0' },
];
const USGS_CASSINI_KERNEL_BASE = 'https://asc-isisdata.s3.us-west-2.amazonaws.com/usgs_data/cassini/kernels/';

function https(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  try { const url = new URL(value); if (url.protocol === 'https:') return url.href; } catch { /* no valid link */ }
}

async function json<T>(url: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`Archive returned HTTP ${response.status}`);
  return response.json() as Promise<T>;
}

const opusProvider: ObservationArchiveProvider = {
  id: 'opus', name: 'OPUS · Cassini ISS', targets: [...SUPPORTED_ISS_RESOLUTION], detectors: ['Narrow Angle', 'Wide Angle'],
  supportsRegionBounds: true,
  defaults: { target: 'Iapetus', start: '2007-09-10T00:00', end: '2007-09-11T00:00' },
  async search(q, signal) {
    const params: Record<string, string> = {
      instrument: 'Cassini ISS', observationtype: 'Image', target: q.target,
      'qtype-time': 'any', 'unit-time': 'ymdhms',
      order: 'time1,opusid',
    };
    if (q.product) params.opusid = q.product;
    if (q.detector) params.COISScamera = q.detector;
    if (q.start) params.time1 = q.start;
    if (q.end) params.time2 = q.end;
    if (q.region) {
      const prefix = `SURFACEGEO${q.target.toLowerCase()}`;
      const lat = `${prefix}_planetocentriclatitude`, lon = `${prefix}_IAUeastlongitude`;
      params.surfacegeometrytargetname = q.target;
      params[`${lat}1`] = String(q.region.south);
      params[`${lat}2`] = String(q.region.north);
      params[`qtype-${lat}`] = 'any';
      params[`${lon}1`] = String(q.region.west);
      params[`${lon}2`] = String(q.region.east);
      params[`qtype-${lon}`] = 'any';
    }
    const resolutionColumn = SUPPORTED_ISS_RESOLUTION.has(q.target) ? `SURFACEGEO${q.target.toLowerCase()}_centerresolution1` : undefined;
    let total: number | null = null;
    const query = {
      params, limit: ARCHIVE_PAGE_SIZE, startObs: q.offset + 1,
      campaignColumn: 'CASSINIobsname', detectorColumn: 'COISScamera', resolutionColumn,
    };
    const records = await opus.search(query, async url => {
      const res = await fetch(url, { signal });
      return {
        ok: res.ok, status: res.status,
        async json() {
          const body = await res.json();
          if (Number.isSafeInteger(body.available) && body.available >= 0) total = body.available;
          return body;
        },
      };
    });
    const thumbnails = new Map<string, string>();
    if (records.length) {
      const url = opus.url(query).replace('/data.json?', '/images/thumb.json?');
      try {
        const preview = await json<{ data?: { opus_id: string; url?: string }[] }>(url, signal);
        for (const item of preview.data ?? []) {
          const link = https(item.url);
          if (link) thumbnails.set(item.opus_id, link);
        }
      } catch { signal.throwIfAborted(); }
    }
    return { records, thumbnails, total, more: total === null ? records.length === ARCHIVE_PAGE_SIZE : q.offset + records.length < total };
  },
  async inspect(record, signal) {
    const id = encodeURIComponent(record.id);
    const [preview, files] = await Promise.all([
      json<{ data?: { opus_id: string; url?: string }[] }>(`${OPUS_API}/image/med/${id}.json`, signal),
      json<{ data?: Record<string, { coiss_calib?: string[] }> }>(`${OPUS_API}/files/${id}.json?types=coiss_calib`, signal),
    ]);
    return {
      previewUrl: https(preview.data?.find(image => image.opus_id === record.id)?.url),
      sourceUrl: `https://opus.pds-rings.seti.org/opus/#/view=detail&detail=${id}`,
      calibratedUrl: https(files.data?.[record.id]?.coiss_calib?.find(url => /\.IMG$/i.test(url))),
    };
  },
};

const odeProvider: ObservationArchiveProvider = {
  id: 'ode', name: 'ODE · LRO LROC NAC', targets: ['Moon'],
  defaults: { target: 'Moon', region: { west: 0, east: 1, south: -89.95, north: -89.5 } },
  needsRegion: true,
  async search(q, signal) {
    const { west, east, south, north } = q.region!;
    const params: Record<string, string> = { target: 'moon', ihid: 'LRO', iid: 'LROC', pt: 'CDRNAC4', results: 'opmf', loc: q.spatialMatch === 'inside' ? 'o' : 'f', order: 'oba',
      westernlon: String(west), easternlon: String(east), minlat: String(south), maxlat: String(north) };
    if (q.start) params.minobtime = q.start;
    if (q.end) params.maxobtime = q.end;
    if (q.product) params.pdsid = q.product;
    const fetchWithSignal: FetchLike = url => fetch(url, { signal });
    const records = await ode.search({ params, limit: ARCHIVE_PAGE_SIZE, offset: q.offset + 1 }, fetchWithSignal);
    return { records, total: null, more: records.length === ARCHIVE_PAGE_SIZE };
  },
  async inspect(record, signal) {
    const url = new URL(ODE_API);
    url.search = new URLSearchParams({ query: 'browse', target: 'moon', pdsid: record.id, ihid: 'LRO', iid: 'LROC', pt: 'CDRNAC4' }).toString();
    const preview = await fetch(url, { method: 'HEAD', signal });
    return {
      sourceUrl: https(record.sourceUrl),
      previewUrl: https(record.browseUrl) ?? (preview.ok && preview.headers.get('content-type')?.startsWith('image/') ? url.href : undefined),
    };
  },
};

export function defaultObservationProviders(renderer: UniverseRenderer | null): readonly ObservationArchiveProvider[] {
  if (!renderer) return [];
  return [
    ...(renderer.getSensorNames().includes('ISS NAC') && renderer.getBodyMesh('Iapetus') ? [opusProvider] : []),
    ...(renderer.getBodyMesh('Moon') ? [odeProvider] : []),
  ];
}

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

export interface ArchiveDetails {
  previewUrl?: string;
  sourceUrl?: string;
  calibratedUrl?: string;
}

export async function materializeArchiveRecord(
  provider: ObservationArchiveProvider,
  record: ArchiveObservation,
  details: ArchiveDetails,
  renderer: UniverseRenderer,
  signal: AbortSignal,
): Promise<{ observation: Observation; image?: ProjectionImageSource }> {
  if (provider.load) return provider.load(record, details, signal);
  const context = renderer.getContext();
  const spice = context.universe.spiceInstance;
  const target = context.universe.getAllBodies().find(body => body.name.toUpperCase() === record.target?.toUpperCase())?.name;
  if (!target) throw new Error('This product targets a body outside the scene.');
  const sensor = provider.id === 'opus' && record.detector === 'Narrow Angle' && renderer.getSensorNames().includes('ISS NAC')
    ? 'ISS NAC' : undefined;

  // UTC can be browsed with the shared leap-second-aware JS calendar reader.
  // Other time systems require the scene's SPICE time conversion.
  if (!spice && record.timeSystem.toUpperCase() !== 'UTC') throw new Error('SPICE is required for this archive time system.');
  const parseUtc = catalogTimeParser();
  const input = archiveToObservation({ ...record, target }, spice ? s => spice.str2et(s) : s => parseUtc(s.replace(/ UTC$/, '').replace(' ', 'T')), {
    sensor, allowUnavailableCoverage: true,
  });
  const group = input.groups[0]!;
  const url = details.calibratedUrl;
  let image: ProjectionImageSource | undefined;
  let product: typeof group.image;
  let coverage: Observation['coverage'] = provider.id === 'ode' && input.coverage.kind === 'footprint'
    ? { ...input.coverage, frame: 'MOON_ME_DE421' } : input.coverage;
  let illumination = input.illumination;
  let projectionNote: string | undefined;
  let acquisitionEt = group.startEt + (group.endEt - group.startEt) / 2;
  if (url && sensor) {
    // Confirm the full detector from the product label before attaching a full
    // detector camera. Fetch the actual image only when the projector admits it.
    try {
      const response = await fetch(url, { headers: { Range: 'bytes=0-4095' }, signal });
      if (response.status === 206 && Number(response.headers.get('content-length')) === 4096) {
        const header = new TextDecoder('ascii').decode(await response.arrayBuffer());
        if (/\bINSTRUMENT_MODE_ID='FULL'/.test(header) && /\bNS=1024\b/.test(header) && /\bNL=1024\b/.test(header) &&
            /\bSHUTTER_STATE_ID='ENABLED'/.test(header)) {
          const midTime = /\bIMAGE_MID_TIME='([^']+)'/.exec(header)?.[1];
          if (midTime && spice) acquisitionEt = spice.str2et(midTime);
          product = {
            url, productId: record.id, provenance: 'observed',
            camera: { widthPx: 1024, heightPx: 1024, focalLengthPx: [2003.44 / 0.012, 2003.44 / 0.012], principalPointPx: [512, 512],
              calibrationSource: 'NAIF cas_iss_v10.ti INS-82360; full detector pinhole approximation (uncorrected distortion)' },
            acquisition: { source: 'spice', observer: 'CASSINI', instrumentFrame: 'CASSINI_ISS_NAC', cameraToInstrument: [0, 0, 0, 1], abcorr: 'LT+S' },
          };
          image = { kind: 'loader', load: signal => calibratedPixels(url, signal) };
        }
      } else {
        await response.body?.cancel();
      }
    } catch (error) {
      signal.throwIfAborted();
      projectionNote = error instanceof Error ? error.message : String(error);
    }
  }
  const archiveKernelBase = import.meta.env.VITE_CASSINI_ARCHIVE_KERNEL_BASE_URL as string | undefined;
  if (product?.acquisition.source === 'spice' && target === 'Iapetus' &&
      record.startTime.slice(0, 10) === '2007-09-10') {
    const kernels = CASSINI_KERNELS.map(kernel => ({
      sha256: kernel.sha256,
      url: archiveKernelBase
        ? new URL(kernel.file, new URL(archiveKernelBase.replace(/\/?$/, '/'), document.baseURI)).href
        : new URL(`${kernel.folder}/${kernel.file}`, USGS_CASSINI_KERNEL_BASE).href,
    }));
    const mesh = renderer.getBodyMesh(target);
    const frame = mesh?.bodyFixedFrame;
    if (frame) {
      const acquisition = product.acquisition;
      try {
        const resolved = await withObservationSpice(kernels, signal, scoped => {
          const pose = resolveSpiceAcquisitionPose(scoped, {
            observer: acquisition.observer, target, fixref: frame, instrumentFrame: acquisition.instrumentFrame,
            et: acquisitionEt, abcorr: 'LT+S', cameraToInstrument: [0, 0, 0, 1],
          });
          if (pose.status !== 'resolved') throw new Error(pose.message);
          const footprint = computeFootprint(scoped, {
            instrumentId: -82360, observer: acquisition.observer, target, fixref: frame, et: acquisitionEt,
            abcorr: 'LT+S', radii: mesh.body.radii,
          });
          return { pose: pose.pose, footprint };
        });
        const { pose, footprint } = resolved;
        illumination = footprint.illumination;
        product = { ...product, acquisition: {
          source: 'explicit', positionKm: pose.positionKm, cameraToTarget: pose.cameraToTarget,
          correction: pose.correction, targetEpochEt: pose.targetEpochEt, frame,
          derivation: `Acquisition-time NAIF SPICE, ${CASSINI_KERNELS.map(kernel => kernel.file).join(', ')}; Cassini ISS NAC IK, LT+S`,
        } };
        const boundary = footprint.contour ?? (footprint.complete ? footprint.boundary : []);
        if (boundary.length >= 3 && boundary.every(point => point !== null)) {
          const lonLat = ([x, y, z]: readonly [number, number, number]): LonLat =>
            [Math.atan2(y, x) * 180 / Math.PI, Math.atan2(z, Math.hypot(x, y)) * 180 / Math.PI];
          const points = boundary.filter(point => point !== null);
          const aim = footprint.boresight ?? footprint.interior;
          const focus = aim && {
            lonLat: lonLat(aim),
            rangeKm: Math.max(1, 4 * points.reduce((span, point) =>
              Math.max(span, Math.hypot(point[0] - aim[0], point[1] - aim[1], point[2] - aim[2])), 0)),
          };
          coverage = { kind: 'footprint', frame, polygonLonLat: [points.map(lonLat)], ...(focus ? { focus } : {}) };
        } else {
          coverage = { kind: 'unavailable' };
        }
      } catch (error) {
        signal.throwIfAborted();
        projectionNote = error instanceof Error ? error.message : String(error);
      }
    }
  }
  const observation: Observation = {
    ...input, coverage, illumination, sourceUrl: https(details.sourceUrl), projectionNote,
    groups: [{
      ...group, recordId: record.id, intendedTarget: target, previewImage: https(details.previewUrl),
      ...(provider.id === 'ode' ? {} : { exposureEt: acquisitionEt }), provenance: 'observed',
      image: product,
    }],
  };
  return { observation, image };
}

export function validateArchiveQuery(provider: ObservationArchiveProvider, q: ObservationArchiveQuery) {
  if (!provider.targets.includes(q.target)) throw new Error('Select an archive target.');
  if (!provider.needsRegion && (!q.start || !q.end) && !q.product) throw new Error('Enter a UTC interval or a product ID.');
  if (q.start && q.end && q.start >= q.end) throw new Error('End UTC must be later than start UTC.');
  if (provider.needsRegion || q.region) {
    const r = q.region;
    if (!r || ![r.west, r.east, r.south, r.north].every(Number.isFinite) ||
      r.west < 0 || r.east > 360 || r.west >= r.east || r.east - r.west > 20 ||
      r.south < -90 || r.north > 90 || r.south >= r.north || r.north - r.south > 20) {
      throw new Error('Enter a non-wrapping region up to 20° across, with east longitude from 0° to 360°.');
    }
  }
}
