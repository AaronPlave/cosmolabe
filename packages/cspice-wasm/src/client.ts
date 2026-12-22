// Main-thread client for the SPICE Web Worker. Implements SpiceEngine by posting
// tagged requests and resolving responses by id.

import {
  SpiceError,
  SpiceSearchCancelled,
  type AberrationCorrection,
  type CartesianState,
  type CkPointing,
  type DskShape,
  type FovResult,
  type GeodeticPoint,
  type GfSearchReport,
  type IluminResult,
  type InterceptResult,
  type LocalSolarTime,
  type Mat3,
  type OsculatingElements,
  type PositionResult,
  type SpiceComputeEngine,
  type StateBatchArrays,
  type StateVector,
  type SubPointResult,
  type Vec3,
} from './index.js';
import { JobCancelledError, type EvalSeriesResult, type EvalSpec } from './eval-series.js';
import type { SpiceWorkerRequest, SpiceWorkerResponse } from './protocol.js';

interface Pending {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  /** Set when the caller asked for progress on a geometry search. */
  onProgress?: (fraction: number, pass: number) => void;
}

/**
 * Rebuild the error the worker threw, from the class name it sent with it.
 *
 * Without this every failure arrives as a SpiceError, and a caller cannot tell
 * a search it stopped itself from a search that went wrong -- which is the one
 * distinction cancellation exists to make. The in-process engine throws the real
 * types, so the worker path has to as well or the two are not the same API.
 *
 * An unrecognised name falls back to SpiceError: a worker built against a newer
 * version of this package must not fail to report an error at all.
 */
function reviveWorkerError(res: {
  error: string;
  shortMessage?: string;
  name?: string;
}): Error {
  switch (res.name) {
    case 'SpiceSearchCancelled':
      return new SpiceSearchCancelled(res.error);
    case 'JobCancelledError':
      return new JobCancelledError();
    default:
      return new SpiceError(res.error, res.shortMessage);
  }
}

// Omit must distribute over the request union, otherwise it collapses to the
// shared keys (method) and drops each variant's payload fields.
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export function createSpiceWorkerClient(worker: Worker): SpiceComputeEngine {
  let nextId = 1;
  const pending = new Map<number, Pending>();

  worker.addEventListener('message', (ev: MessageEvent<SpiceWorkerResponse>) => {
    const res = ev.data;
    const p = pending.get(res.id);
    if (!p) return;
    // Progress is an interim report: the request is still running, so the
    // pending entry stays put and more messages follow under the same id.
    if ('progress' in res) {
      p.onProgress?.(res.progress.fraction, res.progress.pass);
      return;
    }
    pending.delete(res.id);
    if (res.ok) p.resolve(res.result);
    else p.reject(reviveWorkerError(res));
  });

  function send<T>(req: DistributiveOmit<SpiceWorkerRequest, 'id'>): Promise<T> {
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      worker.postMessage({ ...req, id } as SpiceWorkerRequest);
    });
  }

  /**
   * A geometry-finder request carrying its caller's report.
   *
   * The callback stays on this side and the request asks the worker to post
   * progress; the cancellation flag goes over as shared memory, which is the
   * only thing that can reach a search already running in the worker.
   */
  function sendGf(
    req: DistributiveOmit<SpiceWorkerRequest, 'id'>,
    report: GfSearchReport | undefined,
  ): Promise<[number, number][]> {
    const id = nextId++;
    return new Promise<[number, number][]>((resolve, reject) => {
      pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        onProgress: report?.onProgress,
      });
      worker.postMessage({
        ...req,
        id,
        report: report && { progress: !!report.onProgress, cancelFlag: report.cancelFlag },
      } as SpiceWorkerRequest);
    });
  }

  return {
    furnsh: (name, bytes) => send<void>({ method: 'furnsh', name, bytes }),
    unload: (name) => send<void>({ method: 'unload', name }),
    kclear: () => send<void>({ method: 'kclear' }),
    ktotal: (kind = 'ALL') => send<number>({ method: 'ktotal', kind }),
    str2et: (utc) => send<number>({ method: 'str2et', utc }),
    et2utc: (et, format, precision) => send<string>({ method: 'et2utc', et, format, precision }),
    et2tdb: (et, precision) => send<string>({ method: 'et2tdb', et, precision }),
    utc2et: (utc) => send<number>({ method: 'utc2et', utc }),
    spkpos: (target, et, frame, abcorr: AberrationCorrection, observer) =>
      send<PositionResult>({ method: 'spkpos', target, et, frame, abcorr, observer }),
    spkposBatch: (target, etArray, frame, abcorr: AberrationCorrection, observer) =>
      send<Float64Array>({ method: 'spkposBatch', target, etArray, frame, abcorr, observer }),
    spkezrBatch: (target, etArray, frame, abcorr: AberrationCorrection, observer) =>
      send<StateBatchArrays>({ method: 'spkezrBatch', target, etArray, frame, abcorr, observer }),
    spkezr: (target, et, frame, abcorr: AberrationCorrection, observer) =>
      send<StateVector>({ method: 'spkezr', target, et, frame, abcorr, observer }),
    oscelt: (state, et, mu) => send<OsculatingElements>({ method: 'oscelt', state, et, mu }),
    conics: (elements, et) => send<CartesianState>({ method: 'conics', elements, et }),
    prop2b: (mu, state, dt) => send<CartesianState>({ method: 'prop2b', mu, state, dt }),
    gfoclt: (occtyp, front, fshape, fframe, back, bshape, bframe, abcorr, observer, step, start, stop, report) =>
      sendGf({
        method: 'gfoclt',
        occtyp,
        front,
        fshape,
        fframe,
        back,
        bshape,
        bframe,
        abcorr,
        observer,
        step,
        start,
        stop,
      }, report),
    gfdist: (target, abcorr, observer, relate, refval, step, start, stop, report) =>
      sendGf({
        method: 'gfdist',
        target,
        abcorr,
        observer,
        relate,
        refval,
        step,
        start,
        stop,
      }, report),
    gfsep: (targ1, shape1, frame1, targ2, shape2, frame2, abcorr, observer, relate, refval, adjust, step, start, stop, report) =>
      sendGf({
        method: 'gfsep',
        targ1,
        shape1,
        frame1,
        targ2,
        shape2,
        frame2,
        abcorr,
        observer,
        relate,
        refval,
        adjust,
        step,
        start,
        stop,
      }, report),
    gfpa: (target, illmn, abcorr, observer, relate, refval, adjust, step, start, stop, report) =>
      sendGf({ method: 'gfpa', target, illmn, abcorr, observer, relate, refval, adjust, step, start, stop }, report),
    gfposc: (target, frame, abcorr, observer, crdsys, coord, relate, refval, adjust, step, start, stop, report) =>
      sendGf({
        method: 'gfposc',
        target,
        frame,
        abcorr,
        observer,
        crdsys,
        coord,
        relate,
        refval,
        adjust,
        step,
        start,
        stop,
      }, report),
    occult: (targ1, shape1, frame1, targ2, shape2, frame2, abcorr, observer, et) =>
      send<number>({
        method: 'occult',
        targ1,
        shape1,
        frame1,
        targ2,
        shape2,
        frame2,
        abcorr,
        observer,
        et,
      }),
    getfov: (instId, room) => send<FovResult>({ method: 'getfov', instId, room }),
    bodvrd: (body, item) => send<number[]>({ method: 'bodvrd', body, item }),
    bodvcd: (bodyId, item) => send<number[]>({ method: 'bodvcd', bodyId, item }),
    pxform: (from, to, et) => send<Mat3>({ method: 'pxform', from, to, et }),
    sxform: (from, to, et) => send<number[]>({ method: 'sxform', from, to, et }),
    sincpt: (method, target, et, fixref, abcorr: AberrationCorrection, observer, dref, dvec) =>
      send<InterceptResult>({
        method: 'sincpt',
        surfaceMethod: method,
        target,
        et,
        fixref,
        abcorr,
        observer,
        dref,
        dvec,
      }),
    subpnt: (method, target, et, fixref, abcorr: AberrationCorrection, observer) =>
      send<SubPointResult>({
        method: 'subpnt',
        surfaceMethod: method,
        target,
        et,
        fixref,
        abcorr,
        observer,
      }),
    phaseq: (et, target, illuminator, observer, abcorr: AberrationCorrection) =>
      send<number>({ method: 'phaseq', et, target, illuminator, observer, abcorr }),
    ilumin: (method, target, et, fixref, abcorr: AberrationCorrection, observer, point) =>
      send<IluminResult>({
        method: 'ilumin',
        surfaceMethod: method,
        target,
        et,
        fixref,
        abcorr,
        observer,
        point,
      }),
    writeSpkType13: (name, body, center, frame, segid, degree, et, states) =>
      send<void>({ method: 'writeSpkType13', name, body, center, frame, segid, degree, et, states }),
    sce2c: (sc, et) => send<number>({ method: 'sce2c', sc, et }),
    sct2e: (sc, sclkdp) => send<number>({ method: 'sct2e', sc, sclkdp }),
    ckgp: (inst, sclkdp, tol, ref) => send<CkPointing>({ method: 'ckgp', inst, sclkdp, tol, ref }),
    writeCk03: (name, inst, ref, segid, sclkdp, quats, avvs, starts) =>
      send<void>({ method: 'writeCk03', name, inst, ref, segid, sclkdp, quats, avvs, starts }),
    twovec: (axdef, indexa, plndef, indexp) => send<Mat3>({ method: 'twovec', axdef, indexa, plndef, indexp }),
    m2q: (matrix) => send<number[]>({ method: 'm2q', matrix }),
    q2m: (quat) => send<Mat3>({ method: 'q2m', quat }),
    raxisa: (matrix) => send<{ axis: Vec3; angle: number }>({ method: 'raxisa', matrix }),
    readDsk: (name, bytes) => send<DskShape>({ method: 'readDsk', name, bytes }),
    recgeo: (rectan, re, f) => send<GeodeticPoint>({ method: 'recgeo', rectan, re, f }),
    et2lst: (et, body, lon, lstType) =>
      send<LocalSolarTime>({ method: 'et2lst', et, body, lon, lstType }),
    tkvrsn: () => send<string>({ method: 'tkvrsn' }),
    evalSeries: (spec: EvalSpec, signal?: AbortSignal): Promise<EvalSeriesResult> => {
      const id = nextId++;
      const promise = new Promise<EvalSeriesResult>((resolve, reject) => {
        pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
        worker.postMessage({ method: 'evalSeries', spec, id } as SpiceWorkerRequest);
      });
      if (signal) {
        const cancel = (): void =>
          worker.postMessage({ method: 'cancelJob', jobId: id, id: nextId++ } as SpiceWorkerRequest);
        if (signal.aborted) cancel();
        else signal.addEventListener('abort', cancel, { once: true });
      }
      return promise;
    },
  };
}
