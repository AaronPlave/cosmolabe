import { archiveTimeToEt, etToDate, resolveSurfaceMethod } from '@cosmolabe/core';
import { ode, ODE_API, type ArchiveObservation, type FetchLike } from '@cosmolabe/interop';
import type { ObservationArchiveAvailability, ObservationArchiveDetails, ObservationArchiveProvider, ObservationArchiveQuery } from '../../embed-api';
import type { UniverseRenderer } from '@cosmolabe/three';
import { ARCHIVE_PAGE_SIZE, archiveEpoch, https, normalizeArchiveRecord } from '../observation-archives';
import { NO_NATIVE_ROUTE_MESSAGE, type NativeAttitude } from '../native-attitude';
import { acquisitionGeometry, acquisitionPose, querySceneAcquisitionGeometry, type AcquisitionGeometryRequest } from '../observation-geometry';

const angleSlugs = { incidence: 'inangle', emission: 'emangle', phase: 'phangle' } as const;

/**
 * Lunar ODE's PDS4 calibrated LROC product types. ODE names a product
 * `<camera>.m<clock><side or mode>c`, so an ID alone says which type holds it:
 * a search or preview under any other type finds nothing.
 */
const PRODUCT_TYPES = [
  { pt: 'CDRNAC4', camera: 'NAC', label: 'NAC', modes: 'lr' },
  { pt: 'CDRWAC4', camera: 'WAC', label: 'WAC color', modes: 'c' },
  { pt: 'CDRWAM4', camera: 'WAC', label: 'WAC mono', modes: 'm' },
  { pt: 'CDRWAU4', camera: 'WAC', label: 'WAC UV', modes: 'u' },
  { pt: 'CDRWAV4', camera: 'WAC', label: 'WAC VIS', modes: 'v' },
] as const;
type ProductType = typeof PRODUCT_TYPES[number];

export function lrocProductType(productId: string): ProductType | undefined {
  const [, camera, mode] = /^(nac|wac)\.m\d+([a-z])c$/i.exec(productId.trim()) ?? [];
  return camera && mode ? PRODUCT_TYPES.find(t => t.camera === camera.toUpperCase() && t.modes.includes(mode.toLowerCase())) : undefined;
}

async function odePhoto(productId: string, size: 'thumbnail' | 'browse', signal: AbortSignal) {
  const type = lrocProductType(productId);
  if (!type) return;
  const url = new URL(ODE_API);
  url.search = new URLSearchParams({
    // ODE scales a whole strip to a 32 px tall thumbnail, which leaves a WAC
    // strip 1-8 px wide. Its browse image is small and holds a usable patch.
    query: type.camera === 'WAC' ? 'browse' : size, target: 'moon', pdsid: productId, ihid: 'LRO', iid: 'LROC', pt: type.pt,
  }).toString();
  const response = await fetch(url, { method: 'HEAD', signal });
  if (!response.ok) throw new Error(`Lunar ODE returned HTTP ${response.status}`);
  return response.headers.get('content-type')?.startsWith('image/') ? url.href : undefined;
}

/** One product type's place in a merged search: records fetched but not yet shown, then where to fetch from. */
interface TypeCursor { type: ProductType; waiting: readonly ArchiveObservation[]; fetched: number; done: boolean }

/** ODE orders by observation time, which it sets midway between start and stop. */
const observationTime = (record: ArchiveObservation) => {
  const start = Date.parse(record.startTime);
  return record.stopTime ? (start + Date.parse(record.stopTime)) / 2 : start;
};

/**
 * ODE answers one product type per query, so several types are merged here in
 * its own time order. A page starts where each type's previous page left off:
 * those cursors are kept by page offset for the latest query, and an offset
 * that was never visited is reached by walking to it from the nearest one that was.
 */
function mergedSearch(fetchPage: (type: ProductType, q: ObservationArchiveQuery, offset: number, signal: AbortSignal) => Promise<ArchiveObservation[]>) {
  let key = '';
  let pages = new Map<number, readonly TypeCursor[]>();

  async function page(cursors: readonly TypeCursor[], q: ObservationArchiveQuery, signal: AbortSignal) {
    const next = await Promise.all(cursors.map(async (cursor) => {
      // A full page could come from one type, so each needs a page in hand unless it has run out.
      if (cursor.done || cursor.waiting.length >= ARCHIVE_PAGE_SIZE) return { ...cursor };
      const more = await fetchPage(cursor.type, q, cursor.fetched, signal);
      return { ...cursor, waiting: [...cursor.waiting, ...more], fetched: cursor.fetched + more.length, done: more.length < ARCHIVE_PAGE_SIZE };
    }));
    const records: ArchiveObservation[] = [];
    while (records.length < ARCHIVE_PAGE_SIZE) {
      const heads = next.filter(cursor => cursor.waiting.length);
      if (!heads.length) break;
      const first = heads.reduce((a, b) => observationTime(b.waiting[0]!) < observationTime(a.waiting[0]!) ? b : a);
      records.push(first.waiting[0]!);
      first.waiting = first.waiting.slice(1);
    }
    return { records, next, more: next.some(cursor => cursor.waiting.length > 0 || !cursor.done) };
  }

  return async (types: readonly ProductType[], q: ObservationArchiveQuery, signal: AbortSignal) => {
    const queryKey = JSON.stringify([types.map(t => t.pt), { ...q, offset: 0 }]);
    if (queryKey !== key) {
      key = queryKey;
      pages = new Map([[0, types.map(type => ({ type, waiting: [], fetched: 0, done: false }))]]);
    }
    const visited = pages; // a newer query replaces the map; this one keeps its own
    let offset = Math.max(...[...visited.keys()].filter(at => at <= q.offset));
    for (;;) {
      const result = await page(visited.get(offset)!, q, signal);
      signal.throwIfAborted();
      const end = offset + result.records.length;
      if (result.more) visited.set(end, result.next);
      if (offset === q.offset) return { records: result.records, total: null, more: result.more, nextOffset: end };
      if (!result.more || end > q.offset) {
        // Past the end, or between pages: nothing, or the rest of the page that holds it.
        const records = result.records.slice(q.offset - offset);
        return { records, total: null, more: result.more, nextOffset: end };
      }
      offset = end;
    }
  };
}

async function odeSearch(type: ProductType, q: ObservationArchiveQuery, offset: number, signal: AbortSignal): Promise<ArchiveObservation[]> {
  const params: Record<string, string> = { target: 'moon', ihid: 'LRO', iid: 'LROC', pt: type.pt, results: 'opmf', order: 'oba' };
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
  const records = await ode.search({ params, limit: ARCHIVE_PAGE_SIZE, offset: offset + 1 }, fetchWithSignal);
  return records.map(record => ({ ...record, detector: type.label }));
}

function odeProvider(): ObservationArchiveProvider {
  const searchMerged = mergedSearch(odeSearch);
  return {
    // The ID predates WAC support; catalogs and saved scenes refer to it.
    id: 'ode:lro-lroc-nac', name: 'LROC', archiveName: 'Lunar ODE', targets: ['Moon'], detectors: ['NAC', 'WAC'],
    defaults: { target: 'Moon' }, supportsRegionBounds: true, supportsContainment: true, illuminationFilters: ['incidence', 'emission', 'phase'],
    photo: { matches: id => !!lrocProductType(id), resolve: odePhoto },
    async search(q, signal) {
      const family = /^(nac|wac)\./i.exec(q.product?.trim() ?? '')?.[1]?.toUpperCase();
      const exact = q.product ? lrocProductType(q.product) : undefined;
      const selected = PRODUCT_TYPES.filter(t => !q.detector || t.camera === q.detector);
      const types = selected.filter(t => exact ? t === exact : !family || t.camera === family);
      if (!types.length) {
        return { records: [], total: null, more: false,
          status: family ? `${q.product} is a ${family} product. Select ${family} or All LROC to find it.` : undefined };
      }
      if (types.length > 1) return searchMerged(types, q, signal);
      const records = await odeSearch(types[0]!, q, q.offset, signal);
      return { records, total: null, more: records.length === ARCHIVE_PAGE_SIZE };
    },
    async inspect(record, signal) {
      return {
        sourceUrl: https(record.sourceUrl),
        previewUrl: https(record.browseUrl) ?? await odePhoto(record.id, 'browse', signal),
      };
    },
  };
}

/** The live camera that stands for a product, and what its details must say about it. */
interface LiveCamera { sensor: string; instrumentFrame: string; span: 'exposure' | 'sequence'; notProjected: string }
const nac = (sensor: string, instrumentFrame: string): LiveCamera =>
  ({ sensor, instrumentFrame, span: 'exposure', notProjected: 'NAC strip projection is not implemented.' });
const NAC_LEFT = nac('LROC NAC Left', 'LRO_LROCNACL');
const NAC_RIGHT = nac('LROC NAC Right', 'LRO_LROCNACR');
// The scene's one WAC sensor is the visible camera. The ultraviolet camera is
// mounted about 0.1 degrees from it (LRO FK), so it stands in for that too.
const wac = (note = ''): LiveCamera => ({ sensor: 'LROC WAC', instrumentFrame: 'LRO_LROCWAC_VIS', span: 'sequence',
  notProjected: 'WAC framelet projection is not implemented. The product is a strip built from a sequence of framelets; ' +
    `the live view shows the visible camera’s full field of view at one instant, not that strip.${note}` });
const WAC_VISIBLE = wac();
const WAC_ULTRAVIOLET = wac(' This product is from the ultraviolet camera, which the scene does not model separately.');

function liveCamera(productId: string): LiveCamera | undefined {
  const type = lrocProductType(productId);
  if (!type) return;
  if (type.camera === 'WAC') return type.pt === 'CDRWAU4' ? WAC_ULTRAVIOLET : WAC_VISIBLE;
  return /lc$/i.test(productId.trim()) ? NAC_LEFT : NAC_RIGHT;
}
const FRAME = 'MOON_ME_DE421';
const LRO_ID = -85;
/** Epochs across the exposure at which spacecraft and camera pose are sampled (not a continuity check). */
const INTERVAL_SAMPLES = 5;
/** Archive pages read for one page of replay-covered results. */
const REPLAY_BATCHES = 4;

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
   * The exposure interval and a request for the camera that took it; undefined
   * outside this scene. An exposure whose stop time the archive leaves out is
   * known only at its start (`durationKnown` false): never a verified full exposure.
   */
  function locate(record: ArchiveObservation) {
    const camera = liveCamera(record.id);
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
    const mid = (start + stop) / 2;
    const epochs = durationKnown ? Array.from({ length: INTERVAL_SAMPLES }, (_, i) =>
      i * 2 === INTERVAL_SAMPLES - 1 ? mid : start + (stop - start) * i / (INTERVAL_SAMPLES - 1)) : [start];
    const frames = [camera.instrumentFrame, FRAME];
    // Mid-exposure stands for the product. A WAC sequence runs for up to 15
    // minutes, so when its middle is not covered another sampled epoch may be.
    const replayEpochs = camera.span === 'sequence' && durationKnown
      ? [...epochs].sort((a, b) => Math.abs(a - mid) - Math.abs(b - mid)) : [mid];
    return { camera, start, stop, mid, durationKnown, epochs, frames, request, replayEpochs };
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
    // Live replay needs one representative pose only; coverage across the exposure is reported, not required.
    const replayEt = found?.replayEpochs.find(et => inScene(et, found.frames));
    const replayable = !!found && replayEt !== undefined;
    return {
      surface: frameMatches && record.footprint?.length ? 'footprint' : 'none',
      replay: !replayable ? 'none' : acquisitionGeometry(renderer) ? 'unverified' : resident(found.request(replayEt)) ? 'resident' : 'none',
      projectionReason: liveCamera(record.id)?.notProjected,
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

  /** The first of the replay epochs whose published pose resolves; otherwise the preferred epoch's failure. */
  async function replayPose(found: Found, signal: AbortSignal) {
    let failure: unknown;
    for (const et of found.replayEpochs) {
      if (!inScene(et, found.frames)) continue;
      try {
        return { et, ...await publishedPose(found, et, signal) };
      } catch (error) {
        signal.throwIfAborted();
        failure ??= error;
      }
    }
    throw failure;
  }

  /**
   * What an inspection establishes, kept apart because they answer different
   * questions (#486 review):
   *
   * 1. the mid-exposure pose from the published geometry (for a WAC sequence,
   *    the covered sampled epoch nearest its middle), which is all live replay needs -- its failure alone makes replay unavailable, and its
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
  async function exposureDetails(found: Found, replayed: { et: number; pose: Pose }, signal: AbortSignal): Promise<string[]> {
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
        lines.push(holes.length ? `${basis} over the ${found.camera.span}: ${holes.join('; ')}.`
          : `${basis}: position and ${found.camera.instrumentFrame} pointing are continuous over the ${found.camera.span}.`);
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
    const compared = sampled.length ? sampled : [replayed];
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

  const archive = odeProvider();
  const verified = new WeakMap<ObservationArchiveDetails, { request: AcquisitionGeometryRequest; notes: string }>();

  return {
    ...archive, availability, supportsReplay: true,
    /**
     * With `replayOnly`, only products this scene has LRO position and camera attitude for, by the same check as
     * their row's replay label. A product asked for by ID is always returned.
     */
    async search(query, signal) {
      if (!query.replayOnly || query.product) return archive.search(query, signal);
      const { minEt, maxEt } = renderer.timeController, indexed = acquisitionGeometry(renderer)?.indexedWindow;
      // ODE dates a product midway through it, and a covered WAC sequence can have its middle outside the window.
      const from = Math.max(minEt, indexed?.start ?? -Infinity) - 900, to = Math.min(maxEt, indexed?.end ?? Infinity) + 900;
      const utc = (et: number) => etToDate(et).toISOString().slice(0, 19);
      const parse = (time: string) => archiveEpoch(renderer, time);
      const start = Number.isFinite(from) && !(query.start && parse(query.start) >= from) ? utc(from) : query.start;
      const end = Number.isFinite(to) && !(query.end && parse(query.end) <= to) ? utc(to) : query.end;
      if (start && end && parse(start) > parse(end)) return { records: [], total: 0, more: false };
      const records: ArchiveObservation[] = [];
      let offset = query.offset, more = true, status: string | undefined;
      for (let i = 0; i < REPLAY_BATCHES && more && records.length < ARCHIVE_PAGE_SIZE / 2; i++) {
        const batch = await archive.search({ ...query, start, end, offset }, signal);
        records.push(...batch.records.filter(record => availability(record).replay !== 'none'));
        status = batch.status;
        more = batch.more && batch.records.length > 0;
        offset = batch.nextOffset ?? offset + batch.records.length;
      }
      return { records, total: null, more, nextOffset: offset,
        status: status ?? (more ? 'Showing products the scene has geometry for, from the results checked so far.' : undefined) };
    },
    async inspect(record, signal) {
      const details = await archive.inspect(record, signal);
      const result: ObservationArchiveDetails = { ...details, availability: availability(record),
        geometrySourceRevision: acquisitionGeometry(renderer)?.sourceRevision };
      const found = locate(record);
      if (!found || result.availability!.replay === 'none') return result;
      const { span, notProjected } = found.camera;
      try {
        const replayed = await replayPose(found, signal);
        const request = found.request(replayed.et);
        const at = replayed.et === found.mid ? `at mid-${span}`
          : `at the covered sample nearest mid-${span} (+${seconds(replayed.et - found.start)})`;
        const head = `${notProjected} Replay pose ${at}${replayed.attitude ? ` from ${replayed.attitude}` : ''}.`;
        verified.set(result, { request, notes: head });
        result.availability = { ...result.availability!, projectionReason: `${head} Checking the rest of the ${span}…`,
          replay: resident(request) ? 'resident' : acquisitionGeometry(renderer) ? 'on-demand' : 'none' };
        let running: Promise<string> | undefined;
        result.refine = (refineSignal) => {
          running ??= exposureDetails(found, replayed, refineSignal).then((lines) => {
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
        result.availability = { ...result.availability!, replay: 'none', replayReason: reason, projectionReason: `${notProjected} ${reason}`, retryInspection: /Retry/.test(reason) };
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
