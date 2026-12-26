// Low-level marshaling over the CSPICE-WASM module. Owns pointer lifetimes and
// the per-function calling contract. Kernel bytes are written into the Emscripten
// in-memory FS and furnsh'd by path: the engine never parses kernels itself, it
// hands paths to CSPICE, satisfying "the SPICE engine never reads kernel bytes
// directly" (the bytes arrive via the PAL, are staged here, then loaded by CSPICE).

import type { CSpiceModule } from 'cspice-wasm/wasm/cspice.mjs';
import {
  SpiceError,
  SpiceSearchCancelled,
  type AberrationCorrection,
  type CartesianState,
  type DskShape,
  type DskSegmentInfo,
  type FovResult,
  type IluminResult,
  type InterceptResult,
  type OsculatingElements,
  type PositionResult,
  type StateBatchArrays,
  type StateVector,
  type SubPointResult,
  type Vec3,
} from './index.js';

const KERNEL_DIR = '/kernels';
/** sizeof(SpiceDSKDescr): 6 SpiceInt (4 bytes on wasm32) + 24 SpiceDouble. */
const DSK_DESCR_BYTES = 6 * 4 + 24 * 8;

/**
 * SPICE_GF_CNVTOL: the convergence tolerance the simplified gf*_c wrappers use.
 *
 * Those wrappers read a tolerance stashed by gfstol_c and fall back to this when
 * none was stashed. The general entry points take the tolerance as an argument
 * and that store has no public reader, so the reporting calls below pass this
 * value -- which is the same number, because gfstol_c is not in the wasm export
 * list and no caller can have stashed anything.
 */
const GF_CNVTOL = 1e-6;

/**
 * Options for the CK coverage queries, one for one with the arguments
 * `ckcov_c` takes beyond the file and the id. Every one of them is CSPICE's
 * own: nothing here is reinterpreted on the way through.
 */
/** One SPK segment descriptor, as {@link SpiceBindings.spkSegments} reads it. */
export interface SpkSegmentSummary {
  /** Kernel the segment was read from. */
  file: string;
  /** NAIF id of the body whose state the segment carries. */
  body: number;
  /** NAIF id of the body that state is relative to. */
  center: number;
  /** NAIF id of the reference frame the state is expressed in. */
  frame: number;
  /** SPK data type. */
  type: number;
  /** Coverage start, TDB seconds past J2000. */
  start: number;
  /** Coverage end, TDB seconds past J2000. */
  end: number;
}

/** One CK segment descriptor, as {@link SpiceBindings.ckSegments} reads it. */
export interface CkSegmentSummary {
  /** Kernel the segment was read from. */
  file: string;
  /** CK structure id the segment gives the orientation of (e.g. -82000). */
  inst: number;
  /** NAIF id of the frame that orientation is relative to. */
  reference: number;
  /** CK data type. */
  type: number;
  /** Whether the segment carries angular velocity. */
  angularVelocity: boolean;
}

export interface CkCoverageOptions {
  /** `needav`: count only segments that carry angular velocity. Default false. */
  needAv?: boolean;
  /**
   * `level`: 'SEGMENT' (default) reports each segment's declared span;
   * 'INTERVAL' reports the interpolation intervals inside it, which is
   * strictly the more honest answer for a segment with gaps.
   */
  level?: 'SEGMENT' | 'INTERVAL';
  /** `tol`: encoded SCLK ticks of padding on each side of a window. Default 0. */
  tol?: number;
  /**
   * `timsys`: 'TDB' (default) for ephemeris seconds past J2000, converted
   * through the clock `ckmeta_c` resolves for the id; 'SCLK' for raw ticks.
   */
  timeSystem?: 'TDB' | 'SCLK';
}

/** Cell sizes for the CK coverage queries: intervals, and ids per file. */
const CK_MAX_INTERVALS = 20000;
const CK_MAX_OBJECTS = 10000;

/**
 * How many passes over the confinement window a relational GF search makes.
 *
 * CSPICE reports progress per pass: it restarts its reporter at the head of
 * each one, so a caller that forwards the raw per-pass fraction shows a bar
 * that runs to the end and then jumps back to zero. Knowing the count up front
 * is what lets {@link SpiceBindings.gfdistReporting} and its siblings map each
 * pass into its own slice of the call and report a fraction that only ever goes
 * forward.
 *
 * The rule is CSPICE's own, from `gfevnt.c` (the `npass` assignment at lines
 * 2464-2474), reproduced rather than inferred:
 *
 *     localx = LOCMIN or LOCMAX
 *     noadjx = (ABSMIN or ABSMAX) and adjust == 0
 *     npass  = localx or noadjx ? 1 : 2
 *
 * So a local extremum, or an absolute extremum that needs no second pass to
 * apply an adjustment, searches once; `<`, `>`, `=` and an adjusted absolute
 * extremum search twice. `gfocce_c` — the occultation finder — has a single
 * reporter block and is always one pass, so it does not go through here.
 */
export function gfPassCount(relate: string, adjust: number): 1 | 2 {
  const op = relate.trim().toUpperCase();
  const localExtremum = op === 'LOCMIN' || op === 'LOCMAX';
  const unadjustedExtremum = adjust === 0 && (op === 'ABSMIN' || op === 'ABSMAX');
  return localExtremum || unadjustedExtremum ? 1 : 2;
}

/**
 * Progress reporting and interruption for one reporting geometry-finder call.
 *
 * `shouldBail` is polled from inside the running CSPICE search, so it must
 * answer from state the caller already has: it must not re-enter SPICE, and
 * (on a worker) it cannot wait for a message, because the worker cannot process
 * one while the search holds the thread. Reading a `SharedArrayBuffer` is the
 * shape that works.
 */
export interface GfReport {
  /**
   * The fraction (0..1) of *this call's* work done so far, with the 1-based
   * number of the pass it is currently in.
   *
   * The fraction spans the whole call, not the current pass: a two-pass search
   * reports 0..0.5 through its first pass and 0.5..1 through its second, so it
   * never runs to the end and starts again. See {@link gfPassCount}. The pass
   * number is passed through as CSPICE reports it, for a caller that wants to
   * say which stage is running.
   */
  onProgress?: (fraction: number, pass: number) => void;
  /** Polled during the search; returning true aborts it. */
  shouldBail?: () => boolean;
}

export class SpiceBindings {
  // The stack of active per-call allocation scopes. str() (and any scratch()
  // allocation) registers its pointer in the innermost scope, and scope() frees
  // every registered pointer in a finally when the call returns or throws, so the
  // Emscripten heap does not grow monotonically (the C strings and scratch blocks
  // each SPICE call allocates are reclaimed deterministically, leak-free).
  private readonly scopes: number[][] = [];

  constructor(private readonly mod: CSpiceModule) {
    this.scope(() => {
      // Route SPICE errors to return-mode so failures surface as typed errors
      // rather than aborting the WASM runtime.
      this.call('erract_c', this.str('SET'), 0, this.str('RETURN'));
      this.call('errprt_c', this.str('SET'), 0, this.str('NONE'));
      if (!this.mod.FS.analyzePath(KERNEL_DIR).exists) this.mod.FS.mkdir(KERNEL_DIR);
    });
  }

  /**
   * Run `fn` inside a fresh allocation scope: every pointer str()/scratch() hands
   * out while it runs is freed when fn returns or throws. Scopes nest, so a public
   * method that calls another stays balanced.
   */
  private scope<T>(fn: () => T): T {
    const allocs: number[] = [];
    this.scopes.push(allocs);
    try {
      return fn();
    } finally {
      this.scopes.pop();
      for (const ptr of allocs) this.mod._free(ptr);
    }
  }

  /** Register a heap pointer in the innermost active scope so it is freed on exit. */
  private track(ptr: number): number {
    const top = this.scopes[this.scopes.length - 1];
    if (top) top.push(ptr);
    return ptr;
  }

  /** Allocate `size` scratch bytes whose lifetime is the current call scope. */
  private scratch(size: number): number {
    return this.track(this.mod._malloc(size));
  }

  private call(name: string, ...args: number[]): number {
    const fn = this.mod[`_${name}`];
    if (!fn) throw new SpiceError(`CSPICE export _${name} is not present in the build`);
    return fn(...args);
  }

  /** Allocate a NUL-terminated C string; freed when the current scope() exits. */
  private str(s: string): number {
    const n = this.mod.lengthBytesUTF8(s) + 1;
    const ptr = this.track(this.mod._malloc(n));
    this.mod.stringToUTF8(s, ptr, n);
    return ptr;
  }

  private readDouble(ptr: number): number {
    return this.mod.getValue(ptr, 'double');
  }

  private readInt(ptr: number): number {
    return this.mod.getValue(ptr, 'i32');
  }

  /** Throw a typed SpiceError if the last SPICE call failed; reset the engine. */
  private checkFailed(): void {
    if (this.call('failed_c') === 0) return;
    this.scope(() => {
      const shortPtr = this.scratch(64);
      const longPtr = this.scratch(1841);
      this.call('getmsg_c', this.str('SHORT'), 64, shortPtr);
      this.call('getmsg_c', this.str('LONG'), 1841, longPtr);
      const short = this.mod.UTF8ToString(shortPtr);
      const long = this.mod.UTF8ToString(longPtr);
      this.call('reset_c');
      throw new SpiceError(long || short || 'SPICE call failed', short || undefined);
    });
  }

  tkvrsn(): string {
    return this.scope(() => {
      const ptr = this.call('tkvrsn_c', this.str('TOOLKIT'));
      return this.mod.UTF8ToString(ptr);
    });
  }

  furnsh(name: string, bytes: Uint8Array): void {
    this.scope(() => {
      const path = `${KERNEL_DIR}/${name}`;
      this.mod.FS.writeFile(path, bytes);
      this.call('furnsh_c', this.str(path));
      this.checkFailed();
    });
  }

  unload(name: string): void {
    this.scope(() => {
      const path = `${KERNEL_DIR}/${name}`;
      this.call('unload_c', this.str(path));
      this.checkFailed();
      if (this.mod.FS.analyzePath(path).exists) this.mod.FS.unlink(path);
    });
  }

  kclear(): void {
    this.call('kclear_c');
    this.checkFailed();
  }

  /** Delete every staged kernel file (after kclear, when nothing references them). */
  discardStagedKernels(): void {
    const dir = KERNEL_DIR;
    if (!this.mod.FS.analyzePath(dir).exists) return;
    for (const f of this.mod.FS.readdir(dir)) {
      if (f !== '.' && f !== '..') this.mod.FS.unlink(`${dir}/${f}`);
    }
  }

  ktotal(kind = 'ALL'): number {
    return this.scope(() => {
      const out = this.scratch(4);
      this.call('ktotal_c', this.str(kind), out);
      this.checkFailed();
      return this.readInt(out);
    });
  }

  str2et(utc: string): number {
    return this.scope(() => {
      const out = this.scratch(8);
      this.call('str2et_c', this.str(utc), out);
      this.checkFailed();
      return this.readDouble(out);
    });
  }

  utc2et(utc: string): number {
    return this.scope(() => {
      const out = this.scratch(8);
      this.call('utc2et_c', this.str(utc), out);
      this.checkFailed();
      return this.readDouble(out);
    });
  }

  et2utc(et: number, format: string, precision: number): string {
    return this.scope(() => {
      const len = 64;
      const out = this.scratch(len);
      this.call('et2utc_c', et, this.str(format), precision, len, out);
      this.checkFailed();
      return this.mod.UTF8ToString(out);
    });
  }

  // Ephemeris time to a TDB ISO calendar string via timout_c with a ::TDB picture, so
  // the displayed epoch can carry its actual time system rather than implying UTC.
  et2tdb(et: number, precision: number): string {
    return this.scope(() => {
      const len = 64;
      const frac = Math.max(0, Math.min(9, Math.trunc(precision)));
      const pic =
        frac > 0 ? `YYYY-MM-DDTHR:MN:SC.${'#'.repeat(frac)} ::TDB` : 'YYYY-MM-DDTHR:MN:SC ::TDB';
      const out = this.scratch(len);
      this.call('timout_c', et, this.str(pic), len, out);
      this.checkFailed();
      return this.mod.UTF8ToString(out);
    });
  }

  /** Rectangular (body-fixed km) to geodetic longitude/latitude (rad) and altitude (km). */
  recgeo(rectan: Vec3, re: number, f: number): { lon: number; lat: number; alt: number } {
    return this.scope(() => {
      const r = this.scratch(24);
      const lon = this.scratch(8);
      const lat = this.scratch(8);
      const alt = this.scratch(8);
      this.writeVec3(r, rectan);
      this.call('recgeo_c', r, re, f, lon, lat, alt);
      this.checkFailed();
      return { lon: this.readDouble(lon), lat: this.readDouble(lat), alt: this.readDouble(alt) };
    });
  }

  /** Local solar time at a body-fixed longitude (rad): hour/min/sec and formatted strings. */
  et2lst(
    et: number,
    body: number,
    lon: number,
    type: string,
  ): { hr: number; mn: number; sc: number; time: string; ampm: string } {
    return this.scope(() => {
      const len = 64;
      const hr = this.scratch(4);
      const mn = this.scratch(4);
      const sc = this.scratch(4);
      const time = this.scratch(len);
      const ampm = this.scratch(len);
      this.call('et2lst_c', et, body, lon, this.str(type), len, len, hr, mn, sc, time, ampm);
      this.checkFailed();
      return {
        hr: this.readInt(hr),
        mn: this.readInt(mn),
        sc: this.readInt(sc),
        time: this.mod.UTF8ToString(time),
        ampm: this.mod.UTF8ToString(ampm),
      };
    });
  }

  spkpos(
    target: string,
    et: number,
    frame: string,
    abcorr: AberrationCorrection,
    observer: string,
  ): PositionResult {
    return this.scope(() => {
      const pos = this.scratch(3 * 8);
      const lt = this.scratch(8);
      this.call(
        'spkpos_c',
        this.str(target),
        et,
        this.str(frame),
        this.str(abcorr),
        this.str(observer),
        pos,
        lt,
      );
      this.checkFailed();
      return {
        position: {
          x: this.readDouble(pos),
          y: this.readDouble(pos + 8),
          z: this.readDouble(pos + 16),
        },
        lightTime: this.readDouble(lt),
      };
    });
  }

  spkezr(
    target: string,
    et: number,
    frame: string,
    abcorr: AberrationCorrection,
    observer: string,
  ): StateVector {
    return this.scope(() => {
      const state = this.scratch(6 * 8);
      const lt = this.scratch(8);
      this.call(
        'spkezr_c',
        this.str(target),
        et,
        this.str(frame),
        this.str(abcorr),
        this.str(observer),
        state,
        lt,
      );
      this.checkFailed();
      return {
        position: {
          x: this.readDouble(state),
          y: this.readDouble(state + 8),
          z: this.readDouble(state + 16),
        },
        velocity: {
          x: this.readDouble(state + 24),
          y: this.readDouble(state + 32),
          z: this.readDouble(state + 40),
        },
        lightTime: this.readDouble(lt),
      };
    });
  }

  private readVec3(ptr: number): Vec3 {
    return { x: this.readDouble(ptr), y: this.readDouble(ptr + 8), z: this.readDouble(ptr + 16) };
  }

  /**
   * Batched spkpos over an epoch array: returns n*3 interleaved positions (km) in a
   * single call (one worker round-trip instead of n), reusing the string and scratch
   * allocations across the loop. (STK_PARITY_SPEC F3.)
   */
  spkposBatch(
    target: string,
    etArray: Float64Array,
    frame: string,
    abcorr: AberrationCorrection,
    observer: string,
  ): Float64Array {
    return this.scope(() => {
      const n = etArray.length;
      const out = new Float64Array(n * 3);
      const t = this.str(target);
      const f = this.str(frame);
      const a = this.str(abcorr);
      const o = this.str(observer);
      const pos = this.scratch(24);
      const lt = this.scratch(8);
      for (let k = 0; k < n; k++) {
        this.call('spkpos_c', t, etArray[k]!, f, a, o, pos, lt);
        this.checkFailed();
        out[k * 3] = this.readDouble(pos);
        out[k * 3 + 1] = this.readDouble(pos + 8);
        out[k * 3 + 2] = this.readDouble(pos + 16);
      }
      return out;
    });
  }

  spkezrBatch(
    target: string,
    etArray: Float64Array,
    frame: string,
    abcorr: AberrationCorrection,
    observer: string,
  ): StateBatchArrays {
    return this.scope(() => {
      const n = etArray.length;
      const states = new Float64Array(n * 6);
      const lightTimes = new Float64Array(n);
      const t = this.str(target);
      const f = this.str(frame);
      const a = this.str(abcorr);
      const o = this.str(observer);
      const st = this.scratch(48);
      const lt = this.scratch(8);
      for (let k = 0; k < n; k++) {
        this.call('spkezr_c', t, etArray[k]!, f, a, o, st, lt);
        this.checkFailed();
        for (let j = 0; j < 6; j++) states[k * 6 + j] = this.readDouble(st + j * 8);
        lightTimes[k] = this.readDouble(lt);
      }
      return { states, lightTimes };
    });
  }

  /** Frame name to NAIF frame id (namfrm); 0 when the name is not recognized. */
  namfrm(name: string): number {
    return this.scope(() => {
      const out = this.scratch(4);
      this.call('namfrm_c', this.str(name), out);
      this.checkFailed();
      return this.readInt(out);
    });
  }

  /**
   * A frame's own definition (frinfo): its center, its class (1 inertial,
   * 2 PCK, 3 CK, 4 TK, 5 dynamic, 6 switch) and the class's own id (for a CK
   * frame, the CK structure its attitude is read from). Null when SPICE does
   * not know the frame id. Throws if the build predates the `frinfo_c` export.
   */
  frinfo(frcode: number): { center: number; frameClass: number; classId: number } | null {
    return this.scope(() => {
      const cent = this.scratch(4);
      const frclss = this.scratch(4);
      const clssid = this.scratch(4);
      const found = this.scratch(4);
      this.call('frinfo_c', frcode, cent, frclss, clssid, found);
      this.checkFailed();
      if (this.readInt(found) === 0) return null;
      return { center: this.readInt(cent), frameClass: this.readInt(frclss), classId: this.readInt(clssid) };
    });
  }

  /** NAIF frame id to frame name (frmnam); empty string when the id is unknown. */
  frmnam(code: number): string {
    return this.scope(() => {
      const out = this.scratch(33);
      this.call('frmnam_c', code, 33, out);
      this.checkFailed();
      return this.mod.UTF8ToString(out);
    });
  }

  private writeState(ptr: number, s: CartesianState): void {
    this.mod.setValue(ptr, s.position.x, 'double');
    this.mod.setValue(ptr + 8, s.position.y, 'double');
    this.mod.setValue(ptr + 16, s.position.z, 'double');
    this.mod.setValue(ptr + 24, s.velocity.x, 'double');
    this.mod.setValue(ptr + 32, s.velocity.y, 'double');
    this.mod.setValue(ptr + 40, s.velocity.z, 'double');
  }

  private readState(ptr: number): CartesianState {
    return { position: this.readVec3(ptr), velocity: this.readVec3(ptr + 24) };
  }

  private writeVec3(ptr: number, v: Vec3): void {
    this.mod.setValue(ptr, v.x, 'double');
    this.mod.setValue(ptr + 8, v.y, 'double');
    this.mod.setValue(ptr + 16, v.z, 'double');
  }

  private readMat3(ptr: number): number[] {
    const m: number[] = [];
    for (let i = 0; i < 9; i++) m.push(this.readDouble(ptr + i * 8));
    return m;
  }

  private writeMat3(ptr: number, m: readonly number[]): void {
    for (let i = 0; i < 9; i++) this.mod.setValue(ptr + i * 8, m[i]!, 'double');
  }

  /** Two-vector attitude (twovec): the rotation whose axis `indexa` aligns with
   * `axdef` and whose axis `indexp` lies in the axdef-plndef plane (indices 1..3). */
  twovec(axdef: Vec3, indexa: number, plndef: Vec3, indexp: number): number[] {
    return this.scope(() => {
      const ax = this.scratch(24);
      const pl = this.scratch(24);
      const out = this.scratch(72);
      this.writeVec3(ax, axdef);
      this.writeVec3(pl, plndef);
      this.call('twovec_c', ax, indexa, pl, indexp, out);
      this.checkFailed();
      return this.readMat3(out);
    });
  }

  /** Rotation matrix -> SPICE quaternion [w, x, y, z] (m2q). */
  m2q(matrix: readonly number[]): number[] {
    return this.scope(() => {
      const r = this.scratch(72);
      const q = this.scratch(32);
      this.writeMat3(r, matrix);
      this.call('m2q_c', r, q);
      this.checkFailed();
      return [0, 1, 2, 3].map((i) => this.readDouble(q + i * 8));
    });
  }

  /** SPICE quaternion [w, x, y, z] -> rotation matrix (q2m). */
  q2m(quat: readonly number[]): number[] {
    return this.scope(() => {
      const q = this.scratch(32);
      const r = this.scratch(72);
      for (let i = 0; i < 4; i++) this.mod.setValue(q + i * 8, quat[i]!, 'double');
      this.call('q2m_c', q, r);
      this.checkFailed();
      return this.readMat3(r);
    });
  }

  /** Rotation axis and angle of a rotation matrix (raxisa). */
  raxisa(matrix: readonly number[]): { axis: Vec3; angle: number } {
    return this.scope(() => {
      const r = this.scratch(72);
      const axis = this.scratch(24);
      const angle = this.scratch(8);
      this.writeMat3(r, matrix);
      this.call('raxisa_c', r, axis, angle);
      this.checkFailed();
      return { axis: this.readVec3(axis), angle: this.readDouble(angle) };
    });
  }

  /** Osculating elements (RP,ECC,INC,LNODE,ARGP,M0,T0,MU) of a state about mu. */
  oscelt(state: CartesianState, et: number, mu: number): OsculatingElements {
    return this.scope(() => {
      const st = this.scratch(48);
      this.writeState(st, state);
      const elts = this.scratch(64);
      this.call('oscelt_c', st, et, mu, elts);
      this.checkFailed();
      return {
        rp: this.readDouble(elts),
        ecc: this.readDouble(elts + 8),
        inc: this.readDouble(elts + 16),
        lnode: this.readDouble(elts + 24),
        argp: this.readDouble(elts + 32),
        m0: this.readDouble(elts + 40),
        t0: this.readDouble(elts + 48),
        mu: this.readDouble(elts + 56),
      };
    });
  }

  /** Cartesian state from osculating elements, propagated to et. */
  conics(el: OsculatingElements, et: number): CartesianState {
    return this.scope(() => {
      const elts = this.scratch(64);
      const values = [el.rp, el.ecc, el.inc, el.lnode, el.argp, el.m0, el.t0, el.mu];
      values.forEach((v, i) => this.mod.setValue(elts + i * 8, v, 'double'));
      const st = this.scratch(48);
      this.call('conics_c', elts, et, st);
      this.checkFailed();
      return this.readState(st);
    });
  }

  /** Two-body propagation of a state by dt seconds about gravitational parameter mu. */
  prop2b(mu: number, state: CartesianState, dt: number): CartesianState {
    return this.scope(() => {
      const pv = this.scratch(48);
      this.writeState(pv, state);
      const out = this.scratch(48);
      this.call('prop2b_c', mu, pv, dt, out);
      this.checkFailed();
      return this.readState(out);
    });
  }

  /**
   * Write an SPK Type 13 (Hermite, unequal step) kernel for `body` about `center`
   * into the in-memory FS and furnsh it, so the propagated arc is queryable through
   * the identical spkpos/spkezr path. `states` is n*6 interleaved (x,y,z,vx,vy,vz);
   * `et` is the n epochs (strictly increasing). (STK_PARITY_SPEC PROP-6.)
   *
   * `breaks` optionally splits the samples into consecutive segments: each is
   * an index at which a new segment starts. The samples either side of a break
   * are not interpolated across, which is how a resampled ephemeris keeps a
   * discontinuity (an orbit-determination update) as a clean step. Epochs
   * increase within a segment; to leave no gap, end one segment and start the
   * next on the same epoch (SPICE uses the later segment there). Each segment
   * needs at least two samples.
   */
  writeSpkType13(
    name: string,
    body: number,
    center: number,
    frame: string,
    segid: string,
    degree: number,
    et: Float64Array,
    states: Float64Array,
    breaks: readonly number[] = [],
  ): void {
    this.scope(() => {
      const path = `${KERNEL_DIR}/${name}`;
      if (this.mod.FS.analyzePath(path).exists) this.mod.FS.unlink(path);
      const n = et.length;
      if (n < 2 || states.length !== n * 6) {
        throw new SpiceError(`writeSpkType13: need >=2 epochs and states of length 6n (n=${n})`);
      }
      const bounds = [0, ...breaks, n];
      for (let i = 1; i < bounds.length; i++) {
        if (bounds[i]! - bounds[i - 1]! < 2) {
          throw new SpiceError(`writeSpkType13: segment ${i - 1} (samples ${bounds[i - 1]}..${bounds[i]}) has fewer than 2 samples`);
        }
      }
      const handlePtr = this.scratch(4);
      this.call('spkopn_c', this.str(path), this.str(segid.slice(0, 60) || 'BESSEL'), 0, handlePtr);
      this.checkFailed();
      const handle = this.readInt(handlePtr);

      const statesPtr = this.scratch(n * 6 * 8);
      for (let i = 0; i < n * 6; i++) this.mod.setValue(statesPtr + i * 8, states[i]!, 'double');
      const epochsPtr = this.scratch(n * 8);
      for (let k = 0; k < n; k++) this.mod.setValue(epochsPtr + k * 8, et[k]!, 'double');

      const frameStr = this.str(frame);
      const segidStr = this.str(segid);
      for (let i = 1; i < bounds.length; i++) {
        const a = bounds[i - 1]!;
        const b = bounds[i]!;
        const count = b - a;
        // Hermite degree is odd and needs (degree + 1) / 2 samples in the window.
        const deg = Math.min(degree, 2 * count - 1);
        this.call(
          'spkw13_c',
          handle,
          body,
          center,
          frameStr,
          et[a]!,
          et[b - 1]!,
          segidStr,
          deg % 2 === 1 ? deg : deg - 1,
          count,
          statesPtr + a * 6 * 8,
          epochsPtr + a * 8,
        );
        this.checkFailed();
      }
      this.call('spkcls_c', handle);
      this.checkFailed();

      this.call('furnsh_c', this.str(path));
      this.checkFailed();
    });
  }

  /**
   * Write one SPK holding several Type 13 segments, each with its own body,
   * center and frame, in the order given, and furnsh it. Within a file SPICE
   * prefers the later segment wherever two cover the same body and epoch, so
   * this is how a test builds a file whose segment order decides the answer.
   */
  writeSpkSegments(
    name: string,
    segments: readonly {
      body: number;
      center: number;
      frame: string;
      segid: string;
      degree: number;
      et: Float64Array;
      states: Float64Array;
    }[],
  ): void {
    this.scope(() => {
      const path = `${KERNEL_DIR}/${name}`;
      if (this.mod.FS.analyzePath(path).exists) this.mod.FS.unlink(path);
      if (segments.length === 0) throw new SpiceError('writeSpkSegments: no segments');
      const handlePtr = this.scratch(4);
      this.call('spkopn_c', this.str(path), this.str('BESSEL'), 0, handlePtr);
      this.checkFailed();
      const handle = this.readInt(handlePtr);
      for (const g of segments) {
        const n = g.et.length;
        if (n < 2 || g.states.length !== n * 6) {
          throw new SpiceError(`writeSpkSegments: need >=2 epochs and states of length 6n (n=${n})`);
        }
        const statesPtr = this.scratch(n * 6 * 8);
        for (let i = 0; i < n * 6; i++) this.mod.setValue(statesPtr + i * 8, g.states[i]!, 'double');
        const epochsPtr = this.scratch(n * 8);
        for (let k = 0; k < n; k++) this.mod.setValue(epochsPtr + k * 8, g.et[k]!, 'double');
        const deg = Math.min(g.degree, 2 * n - 1);
        this.call(
          'spkw13_c', handle, g.body, g.center, this.str(g.frame), g.et[0]!, g.et[n - 1]!,
          this.str(g.segid), deg % 2 === 1 ? deg : deg - 1, n, statesPtr, epochsPtr,
        );
        this.checkFailed();
      }
      this.call('spkcls_c', handle);
      this.checkFailed();
      this.call('furnsh_c', this.str(path));
      this.checkFailed();
    });
  }

  /**
   * The type CSPICE recorded for a loaded kernel ('SPK', 'CK', 'PCK', 'DSK',
   * 'EK', 'TEXT', ...), as kdata_c reports it, or null when no loaded kernel
   * has that name. This is CSPICE's identification, made when the file was
   * furnished: it is the only one that is right for a legacy 'NAIF/DAF' file,
   * whose id word says DAF but not whether it is an SPK or a CK.
   */
  kernelType(name: string): string | null {
    const want = `${KERNEL_DIR}/${name}`;
    return this.scope(() => {
      const total = this.ktotal('ALL');
      const FILELEN = 512;
      const TYPLEN = 64;
      const SRCLEN = 512;
      const file = this.scratch(FILELEN);
      const filtyp = this.scratch(TYPLEN);
      const srcfil = this.scratch(SRCLEN);
      const handle = this.scratch(4);
      const found = this.scratch(4);
      for (let i = 0; i < total; i++) {
        this.call('kdata_c', i, this.str('ALL'), FILELEN, TYPLEN, SRCLEN, file, filtyp, srcfil, handle, found);
        this.checkFailed();
        if (this.readInt(found) === 0) continue;
        const path = this.mod.UTF8ToString(file, FILELEN);
        if (path === want || path === name) return this.mod.UTF8ToString(filtyp, TYPLEN).trim();
      }
      return null;
    });
  }

  /**
   * Read back the bytes of a kernel in the staging FS by its furnsh/write
   * name. Lets a generated kernel (writeSpkType13, writeCk03) be furnished
   * byte-identically into another SPICE stack, which is how the differential
   * harness feeds one synthetic fixture to both wrappers (ADR M-0002).
   */
  readKernelBytes(name: string): Uint8Array {
    const path = `${KERNEL_DIR}/${name}`;
    if (!this.mod.FS.analyzePath(path).exists) {
      throw new SpiceError(`readKernelBytes: no staged kernel named '${name}'`);
    }
    return this.mod.FS.readFile(path);
  }

  /** Format an ET with a timout picture string (timout). */
  timout(et: number, pictur: string): string {
    return this.scope(() => {
      const out = this.scratch(128);
      this.call('timout_c', et, this.str(pictur), 128, out);
      this.checkFailed();
      return this.mod.UTF8ToString(out);
    });
  }

  /** Convert an epoch between uniform time systems (unitim), e.g. TDB to TDT. */
  unitim(epoch: number, insys: string, outsys: string): number {
    return this.scope(() => {
      const result = this.call('unitim_c', epoch, this.str(insys), this.str(outsys));
      this.checkFailed();
      return result;
    });
  }

  /** Body name to NAIF id (bodn2c); null when the name is not recognized. */
  bodn2c(name: string): number | null {
    return this.scope(() => {
      const code = this.scratch(4);
      const found = this.scratch(4);
      this.call('bodn2c_c', this.str(name), code, found);
      this.checkFailed();
      return this.readInt(found) === 0 ? null : this.readInt(code);
    });
  }

  /** NAIF id to body name (bodc2n); null when the id has no name. */
  bodc2n(code: number): string | null {
    return this.scope(() => {
      const out = this.scratch(64);
      const found = this.scratch(4);
      this.call('bodc2n_c', code, 64, out, found);
      this.checkFailed();
      return this.readInt(found) === 0 ? null : this.mod.UTF8ToString(out);
    });
  }

  /** Sub-solar point on target (subslr); same result shape as subpnt. */
  subslr(
    method: string,
    target: string,
    et: number,
    fixref: string,
    abcorr: AberrationCorrection,
    observer: string,
  ): SubPointResult {
    return this.scope(() => {
      const spoint = this.scratch(24);
      const trgepc = this.scratch(8);
      const srfvec = this.scratch(24);
      this.call(
        'subslr_c',
        this.str(method),
        this.str(target),
        et,
        this.str(fixref),
        this.str(abcorr),
        this.str(observer),
        spoint,
        trgepc,
        srfvec,
      );
      this.checkFailed();
      return {
        point: this.readVec3(spoint),
        trgepc: this.readDouble(trgepc),
        srfvec: this.readVec3(srfvec),
      };
    });
  }

  /**
   * Walk the DAF segment summaries of a staged SPK.
   *
   * spkobj_c and spkcov_c are not in the WASM export allowlist, but every SPK
   * segment descriptor (ND=2, NI=6) carries the coverage window in its two
   * doubles and the target id in its first integer, so the daf* exports
   * reconstruct both queries. (The CK queries below do *not* work this way:
   * ckcov_c and ckobj_c are exported, because a CK's descriptor bounds are
   * encoded SCLK and the conversion, the interval level and the clock lookup
   * are semantics worth taking from CSPICE rather than reimplementing.)
   */
  private walkDafSummaries(
    name: string,
    visit: (start: number, end: number, ic: readonly number[]) => void,
  ): void {
    const path = `${KERNEL_DIR}/${name}`;
    if (!this.mod.FS.analyzePath(path).exists) {
      throw new SpiceError(`spk summary walk: no staged kernel named '${name}'`);
    }
    this.walkDafSummariesAt(path, visit);
  }

  /** {@link walkDafSummaries} over a path CSPICE already knows (kdata_c's). */
  private walkDafSummariesAt(
    path: string,
    visit: (start: number, end: number, ic: readonly number[]) => void,
  ): void {
    this.scope(() => {
      const handlePtr = this.scratch(4);
      this.call('dafopr_c', this.str(path), handlePtr);
      this.checkFailed();
      const handle = this.readInt(handlePtr);
      try {
        this.call('dafbfs_c', handle);
        this.checkFailed();
        const found = this.scratch(4);
        const sum = this.scratch(5 * 8); // ND doubles + NI ints packed
        const dc = this.scratch(2 * 8);
        const ic = this.scratch(6 * 4);
        for (;;) {
          this.call('daffna_c', found);
          this.checkFailed();
          if (this.readInt(found) === 0) break;
          this.call('dafgs_c', sum);
          this.checkFailed();
          this.call('dafus_c', sum, 2, 6, dc, ic);
          this.checkFailed();
          const ints: number[] = [];
          for (let i = 0; i < 6; i++) ints.push(this.readInt(ic + i * 4));
          visit(this.readDouble(dc), this.readDouble(dc + 8), ints);
        }
      } finally {
        this.call('dafcls_c', handle);
        this.checkFailed();
      }
    });
  }

  /**
   * Sort by start and merge windows that overlap or abut, the union SPICE's own
   * `wninsd_c` performs as each segment goes into a coverage cell.
   */
  private static mergeRanges(raw: [number, number][]): [number, number][] {
    raw.sort((a, b) => a[0] - b[0]);
    const merged: [number, number][] = [];
    for (const w of raw) {
      const last = merged[merged.length - 1];
      if (last && w[0] <= last[1]) last[1] = Math.max(last[1], w[1]);
      else merged.push([w[0], w[1]]);
    }
    return merged;
  }

  /** NAIF ids of every body carried by a staged SPK (spkobj equivalent). */
  spkObjects(name: string): number[] {
    const ids = new Set<number>();
    this.walkDafSummaries(name, (_start, _end, ic) => ids.add(ic[0]!));
    return [...ids].sort((a, b) => a - b);
  }

  /**
   * Coverage windows of `body` in a staged SPK (spkcov equivalent), as
   * [start, end] ET pairs sorted by start with overlapping segments merged.
   */
  spkCoverage(name: string, body: number): [number, number][] {
    const raw: [number, number][] = [];
    this.walkDafSummaries(name, (start, end, ic) => {
      if (ic[0] === body) raw.push([start, end]);
    });
    return SpiceBindings.mergeRanges(raw);
  }

  /**
   * Every segment of a staged SPK, in file order, with what `spkcov` discards:
   * the center each state is relative to and the frame it is expressed in.
   *
   * Coverage for one body id cannot say whether its state is computable, since
   * SPICE resolves a state by walking segment centers until it reaches a node
   * the other body's chain shares. This is the data that walk runs on, read
   * from the descriptors SPICE itself selects segments by (NI=6: body, center,
   * frame, type, then the two data addresses).
   */
  spkSegments(name: string): SpkSegmentSummary[] {
    const out: SpkSegmentSummary[] = [];
    this.walkDafSummaries(name, (start, end, ic) => {
      out.push({ file: name, body: ic[0]!, center: ic[1]!, frame: ic[2]!, type: ic[3]!, start, end });
    });
    return out;
  }

  /**
   * Every segment of every loaded SPK, lowest priority first.
   *
   * The order is SPICE's own: kdata_c lists SPKs in load order, and SPICE
   * searches the last-loaded file first and, within a file, the last segment
   * first. Reversing this list therefore gives the order in which SPICE would
   * consider segments for an epoch, which is what deciding the segment it
   * actually uses — and so the center it recurses to — requires.
   */
  loadedSpkSegments(): SpkSegmentSummary[] {
    const out: SpkSegmentSummary[] = [];
    for (const path of this.loadedKernelPaths('SPK')) {
      const file = path.startsWith(`${KERNEL_DIR}/`) ? path.slice(KERNEL_DIR.length + 1) : path;
      this.walkDafSummariesAt(path, (start, end, ic) => {
        out.push({ file, body: ic[0]!, center: ic[1]!, frame: ic[2]!, type: ic[3]!, start, end });
      });
    }
    return out;
  }

  /**
   * Ids of every instrument or structure a staged CK carries (ckobj_c).
   *
   * These are CK structure ids -- a spacecraft clock id times 1000 plus an
   * offset, e.g. -82000 for the Cassini bus -- not body ids, and each is a
   * valid `inst` for {@link ckCoverage}.
   */
  ckObjects(name: string): number[] {
    return this.scope(() => {
      const path = `${KERNEL_DIR}/${name}`;
      if (!this.mod.FS.analyzePath(path).exists) {
        throw new SpiceError(`ckobj: no staged kernel named '${name}'`);
      }
      const { cell } = this.makeIntCell(CK_MAX_OBJECTS);
      this.call('ckobj_c', this.str(path), cell);
      this.checkFailed();
      return this.readIntCell(cell).sort((a, b) => a - b);
    });
  }

  /**
   * Every segment of a staged CK, in file order: which structure each one
   * orients and the frame that orientation is relative to.
   *
   * `ckobj_c` says which structures a CK carries but not what they are
   * relative to, and that base frame is the next link in the frame chain
   * SPICE walks to reach an inertial frame -- so whoever has to decide which
   * kernels a frame transformation needs, without asking SPICE to perform it,
   * needs this too. A CK descriptor has the same shape as an SPK's (ND=2,
   * NI=6), read here in CK order: structure, reference, type, angular-velocity
   * flag, then the two data addresses. The two doubles are encoded SCLK and are
   * deliberately not returned; {@link ckCoverage} converts them properly.
   */
  ckSegments(name: string): CkSegmentSummary[] {
    const out: CkSegmentSummary[] = [];
    this.walkDafSummaries(name, (_start, _end, ic) => {
      out.push({ file: name, inst: ic[0]!, reference: ic[1]!, type: ic[2]!, angularVelocity: ic[3] === 1 });
    });
    return out;
  }

  /**
   * Attitude coverage of `inst` in one staged CK (ckcov_c).
   *
   * Everything the answer depends on is CSPICE's. `level` picks segment or
   * interval coverage -- the latter reads each segment's own interpolation
   * intervals, which is why it cannot be reconstructed from a DAF summary.
   * `tol` pads in encoded SCLK ticks. `needAv` drops segments without angular
   * velocity. `timeSystem` 'TDB' converts through the clock `ckmeta_c` resolves
   * for this id, honouring a `CK_<id>_SCLK` pool assignment rather than
   * assuming `id / 1000`.
   *
   * {@link ckCoverageAll} is the usual entry point; this one answers about a
   * single file, the way {@link spkCoverage} does for an SPK.
   */
  ckCoverage(
    name: string,
    inst: number,
    options: CkCoverageOptions = {},
  ): [number, number][] {
    const { needAv = false, level = 'SEGMENT', tol = 0, timeSystem = 'TDB' } = options;
    return this.scope(() => {
      const path = `${KERNEL_DIR}/${name}`;
      if (!this.mod.FS.analyzePath(path).exists) {
        throw new SpiceError(`ckcov: no staged kernel named '${name}'`);
      }
      const { cell } = this.makeWindowCell(2 * CK_MAX_INTERVALS);
      this.call(
        'ckcov_c',
        this.str(path),
        inst,
        needAv ? 1 : 0,
        this.str(level),
        tol,
        this.str(timeSystem),
        cell,
      );
      // No error is swallowed here: an id this file does not carry is simply an
      // empty window, while a bad level, a bad time system, or a clock that
      // cannot be resolved is a real failure and must surface as one.
      this.checkFailed();
      return this.readWindowCell(cell);
    });
  }

  /** Paths of the loaded kernels of `kind`, as CSPICE reports them (kdata_c). */
  private loadedKernelPaths(kind: string): string[] {
    return this.scope(() => {
      const total = this.ktotal(kind);
      const paths: string[] = [];
      const FILELEN = 512;
      const TYPLEN = 64;
      const SRCLEN = 512;
      const file = this.scratch(FILELEN);
      const filtyp = this.scratch(TYPLEN);
      const srcfil = this.scratch(SRCLEN);
      const handle = this.scratch(4);
      const found = this.scratch(4);
      for (let i = 0; i < total; i++) {
        this.call(
          'kdata_c', i, this.str(kind), FILELEN, TYPLEN, SRCLEN,
          file, filtyp, srcfil, handle, found,
        );
        this.checkFailed();
        if (this.readInt(found) === 0) continue;
        paths.push(this.mod.UTF8ToString(file, FILELEN));
      }
      return paths;
    });
  }

  /**
   * Attitude coverage of `inst` across every loaded CK, merged -- the whole
   * answer to "when do we have an orientation for this structure?".
   *
   * Which kernels are CKs is CSPICE's answer, not a filename's: the loaded set
   * is enumerated with ktotal_c/kdata_c over the 'CK' kind, so a C-kernel
   * furnished under any name is included and a non-CK named `.bc` is not.
   *
   * `ckcov_c` unions into the cell it is handed, so one cell accumulates every
   * file's contribution and SPICE performs the merge itself. Options are as
   * {@link ckCoverage}.
   */
  ckCoverageAll(
    inst: number,
    options: CkCoverageOptions = {},
  ): [number, number][] {
    const { needAv = false, level = 'SEGMENT', tol = 0, timeSystem = 'TDB' } = options;
    return this.scope(() => {
      const { cell } = this.makeWindowCell(2 * CK_MAX_INTERVALS);
      for (const path of this.loadedKernelPaths('CK')) {
        this.call(
          'ckcov_c',
          this.str(path),
          inst,
          needAv ? 1 : 0,
          this.str(level),
          tol,
          this.str(timeSystem),
          cell,
        );
        this.checkFailed();
      }
      return this.readWindowCell(cell);
    });
  }

  /**
   * The loaded C-kernels that carry `inst`, in load order, each with its own
   * coverage of it: {@link ckCoverageAll} before the union, so a caller can
   * name the file behind an attitude window (#43).
   *
   * The loaded set and the structures each file carries are CSPICE's answers
   * (kdata_c over the 'CK' kind, ckobj_c), and each window is ckcov_c's, with
   * the options of {@link ckCoverage}. A file that does not carry `inst` is
   * left out rather than reported with an empty window.
   */
  loadedCkSources(
    inst: number,
    options: CkCoverageOptions = {},
  ): { file: string; windows: [number, number][] }[] {
    const { needAv = false, level = 'SEGMENT', tol = 0, timeSystem = 'TDB' } = options;
    const out: { file: string; windows: [number, number][] }[] = [];
    for (const path of this.loadedKernelPaths('CK')) {
      const carries = this.scope(() => {
        const { cell } = this.makeIntCell(CK_MAX_OBJECTS);
        this.call('ckobj_c', this.str(path), cell);
        this.checkFailed();
        return this.readIntCell(cell).includes(inst);
      });
      if (!carries) continue;
      const windows = this.scope(() => {
        const { cell } = this.makeWindowCell(2 * CK_MAX_INTERVALS);
        this.call('ckcov_c', this.str(path), inst, needAv ? 1 : 0, this.str(level), tol, this.str(timeSystem), cell);
        this.checkFailed();
        return this.readWindowCell(cell);
      });
      const file = path.startsWith(`${KERNEL_DIR}/`) ? path.slice(KERNEL_DIR.length + 1) : path;
      out.push({ file, windows });
    }
    return out;
  }

  /** Ephemeris seconds past J2000 (ET) to continuous encoded SCLK ticks (sce2c). */
  sce2c(sc: number, et: number): number {
    return this.scope(() => {
      const out = this.scratch(8);
      this.call('sce2c_c', sc, et, out);
      this.checkFailed();
      return this.readDouble(out);
    });
  }

  /** Continuous encoded SCLK ticks to ephemeris seconds past J2000 (ET) (sct2e). */
  sct2e(sc: number, sclkdp: number): number {
    return this.scope(() => {
      const out = this.scratch(8);
      this.call('sct2e_c', sc, sclkdp, out);
      this.checkFailed();
      return this.readDouble(out);
    });
  }

  /**
   * CK pointing query (ckgp): the C-matrix (frame -> base) for instrument/structure
   * `inst` at encoded SCLK `sclkdp`, within tolerance `tol` ticks, in reference frame
   * `ref`. Returns the row-major 3x3 plus the actual SCLK and whether a record was
   * found (no record within tolerance is `found: false`, not an error).
   */
  ckgp(inst: number, sclkdp: number, tol: number, ref: string): {
    found: boolean;
    cmat: number[];
    clkout: number;
  } {
    return this.scope(() => {
      const cmat = this.scratch(72);
      const clkout = this.scratch(8);
      const found = this.scratch(4);
      this.call('ckgp_c', inst, sclkdp, tol, this.str(ref), cmat, clkout, found);
      this.checkFailed();
      return {
        found: this.readInt(found) !== 0,
        cmat: this.readMat3(cmat),
        clkout: this.readDouble(clkout),
      };
    });
  }

  /**
   * Write a CK Type 3 (discrete quaternions + angular rate, linear interpolation
   * within each interpolation interval) segment for `inst` into the in-memory FS and
   * furnsh it, so the attitude history is queryable through the identical pxform/ckgp
   * path. `sclkdp` is n encoded-SCLK tags (strictly increasing); `quats` is n*4
   * scalar-first quaternions (frame -> base, the SPICE m2q convention); `avvs`, if
   * present, is n*3 angular-rate vectors and sets the av flag; `starts` are the
   * interpolation-interval start tags (a subset of `sclkdp`, default the first tag so
   * the whole segment is one interpolation interval). (STK_PARITY_SPEC ATT-6/ATT-7.)
   */
  writeCk03(
    name: string,
    inst: number,
    ref: string,
    segid: string,
    sclkdp: Float64Array,
    quats: Float64Array,
    avvs: Float64Array | null,
    starts: Float64Array,
  ): void {
    this.scope(() => {
      const path = `${KERNEL_DIR}/${name}`;
      if (this.mod.FS.analyzePath(path).exists) this.mod.FS.unlink(path);
      const n = sclkdp.length;
      if (n < 1 || quats.length !== n * 4) {
        throw new SpiceError(`writeCk03: need >=1 record and quats of length 4n (n=${n})`);
      }
      const avflag = avvs !== null;
      if (avvs !== null && avvs.length !== n * 3) {
        throw new SpiceError(`writeCk03: avvs must be length 3n when present (n=${n})`);
      }
      const nints = starts.length;
      if (nints < 1) throw new SpiceError('writeCk03: need at least one interpolation interval start');

      const handlePtr = this.scratch(4);
      // ckopn reserves comment space (ncomch); 0 is fine for a generated segment.
      this.call('ckopn_c', this.str(path), this.str(segid.slice(0, 60) || 'BESSEL_CK'), 0, handlePtr);
      this.checkFailed();
      const handle = this.readInt(handlePtr);

      const sclkPtr = this.scratch(n * 8);
      for (let k = 0; k < n; k++) this.mod.setValue(sclkPtr + k * 8, sclkdp[k]!, 'double');
      const quatPtr = this.scratch(n * 4 * 8);
      for (let i = 0; i < n * 4; i++) this.mod.setValue(quatPtr + i * 8, quats[i]!, 'double');
      // ckw03 always reads the avvs argument; pass a zero buffer when avflag is false.
      const avPtr = this.scratch(n * 3 * 8);
      for (let i = 0; i < n * 3; i++) {
        this.mod.setValue(avPtr + i * 8, avvs !== null ? avvs[i]! : 0, 'double');
      }
      const startPtr = this.scratch(nints * 8);
      for (let k = 0; k < nints; k++) this.mod.setValue(startPtr + k * 8, starts[k]!, 'double');

      this.call(
        'ckw03_c',
        handle,
        sclkdp[0]!,
        sclkdp[n - 1]!,
        inst,
        this.str(ref),
        avflag ? 1 : 0,
        this.str(segid),
        n,
        sclkPtr,
        quatPtr,
        avPtr,
        nints,
        startPtr,
      );
      this.checkFailed();
      this.call('ckcls_c', handle);
      this.checkFailed();

      this.call('furnsh_c', this.str(path));
      this.checkFailed();
    });
  }

  // --- SpiceCell windows (geometry-finder confinement and result cells) ---------
  // A SpiceCell double window is a 9-field struct (36 bytes in wasm32) pointing at
  // a (CTRLSZ + size) double array; the first CTRLSZ=6 doubles are the control
  // area, the rest hold interval endpoints. Mirrors the SPICEDOUBLE_CELL macro.
  private static readonly CELL_CTRLSZ = 6;
  private static readonly CELL_BYTES = 36;

  /**
   * Allocate a double window cell holding up to `size` endpoints (size/2 intervals).
   * Both blocks are tracked in the active scope, so the enclosing finder call frees
   * them when it returns or throws.
   */
  private makeWindowCell(size: number): { cell: number; data: number } {
    const ctrl = SpiceBindings.CELL_CTRLSZ;
    const data = this.scratch((ctrl + size) * 8);
    for (let i = 0; i < ctrl; i++) this.mod.setValue(data + i * 8, 0, 'double'); // zero control area
    const cell = this.scratch(SpiceBindings.CELL_BYTES);
    this.mod.setValue(cell + 0, 1, 'i32'); // dtype = SPICE_DP
    this.mod.setValue(cell + 4, 0, 'i32'); // length (strings only)
    this.mod.setValue(cell + 8, size, 'i32'); // size (max elements)
    this.mod.setValue(cell + 12, 0, 'i32'); // card (current elements)
    this.mod.setValue(cell + 16, 1, 'i32'); // isSet = SPICETRUE
    this.mod.setValue(cell + 20, 0, 'i32'); // adjust
    this.mod.setValue(cell + 24, 0, 'i32'); // init (CSPICE initializes on first use)
    this.mod.setValue(cell + 28, data, 'i32'); // base
    this.mod.setValue(cell + 32, data + ctrl * 8, 'i32'); // data (first endpoint)
    return { cell, data };
  }

  /**
   * Allocate an integer cell holding up to `size` ids. Same 9-field struct as
   * the double window above, with dtype SPICE_INT and a data area of ints, so
   * the control area is CTRLSZ ints rather than CTRLSZ doubles.
   */
  private makeIntCell(size: number): { cell: number; data: number } {
    const ctrl = SpiceBindings.CELL_CTRLSZ;
    const data = this.scratch((ctrl + size) * 4);
    for (let i = 0; i < ctrl + size; i++) this.mod.setValue(data + i * 4, 0, 'i32');
    const cell = this.scratch(SpiceBindings.CELL_BYTES);
    this.mod.setValue(cell + 0, 2, 'i32'); // dtype = SPICE_INT
    this.mod.setValue(cell + 4, 0, 'i32'); // length (strings only)
    this.mod.setValue(cell + 8, size, 'i32'); // size (max elements)
    this.mod.setValue(cell + 12, 0, 'i32'); // card (current elements)
    this.mod.setValue(cell + 16, 1, 'i32'); // isSet = SPICETRUE
    this.mod.setValue(cell + 20, 0, 'i32'); // adjust
    this.mod.setValue(cell + 24, 0, 'i32'); // init (CSPICE initializes on first use)
    this.mod.setValue(cell + 28, data, 'i32'); // base
    this.mod.setValue(cell + 32, data + ctrl * 4, 'i32'); // data (first element)
    this.call('ssize_c', size, cell);
    this.checkFailed();
    return { cell, data };
  }

  /** Read an integer cell's elements: card ints from the data pointer. */
  private readIntCell(cell: number): number[] {
    const card = this.readInt(cell + 12);
    const dataPtr = this.readInt(cell + 32);
    const out: number[] = [];
    for (let i = 0; i < card; i++) out.push(this.readInt(dataPtr + i * 4));
    return out;
  }

  /** Read a window cell's intervals: card endpoints from the data pointer. */
  private readWindowCell(cell: number): [number, number][] {
    const card = this.readInt(cell + 12);
    const dataPtr = this.readInt(cell + 32);
    const out: [number, number][] = [];
    for (let i = 0; i + 1 < card; i += 2) {
      out.push([this.readDouble(dataPtr + i * 8), this.readDouble(dataPtr + (i + 1) * 8)]);
    }
    return out;
  }

  /**
   * Shared geometry-finder window scaffold: build the [start, stop] confinement window,
   * allocate a result window for up to `maxIntervals` intervals, run the caller's gfX_c
   * call against the two cells, check for a SPICE failure, and return the result intervals.
   * Every gfX binding differs only in the finder-specific call, so this owns the common
   * cnfine/result cell lifetime and the wninsd/checkFailed/readWindowCell boilerplate.
   */
  private runGfWindow(
    start: number,
    stop: number,
    maxIntervals: number,
    call: (cnfineCell: number, resultCell: number) => void,
  ): [number, number][] {
    return this.scope(() => {
      const cnfine = this.makeWindowCell(2);
      this.call('wninsd_c', start, stop, cnfine.cell);
      this.checkFailed();
      const result = this.makeWindowCell(2 * maxIntervals);
      call(cnfine.cell, result.cell);
      this.checkFailed();
      return this.readWindowCell(result.cell);
    });
  }

  /**
   * The reporting counterpart of {@link runGfWindow}.
   *
   * Installs the report's two handlers on the wasm module for the duration of
   * one call, runs the general entry point, and takes them off again. The C
   * reporter in native/gf-report.c calls them from *inside* the running CSPICE
   * search, which is the whole point: it is the only place a search can say how
   * far it has got, and the only place it can be told to stop.
   *
   * A handler that throws would unwind through wasm frames and leave CSPICE's
   * state unreadable, so both are wrapped: the throw is stashed, the search is
   * asked to stop, and the original error is re-thrown once the stack is back in
   * JavaScript.
   *
   * `passes` is how many times CSPICE will restart its reporter during this
   * call (see {@link gfPassCount}). Each pass is mapped into its own equal slice
   * of 0..1, which is what turns a sequence that would read 0..1, 0..1 into one
   * that reads 0..1 once. Equal slices because the two passes cover the same
   * confinement window; the second is usually the faster of the two, so the bar
   * tends to accelerate rather than stall.
   */
  private runReportingGfWindow(
    start: number,
    stop: number,
    maxIntervals: number,
    report: GfReport,
    passes: 1 | 2,
    call: (cnfineCell: number, resultCell: number) => void,
  ): [number, number][] {
    const mod = this.mod;
    const previousProgress = mod.onGfProgress;
    const previousBail = mod.onGfBail;
    let bailed = false;
    let handlerError: unknown = null;
    let lastPass = 1;
    let furthest = 0;

    mod.onGfProgress = (fraction: number, pass: number): void => {
      lastPass = pass;
      if (handlerError !== null || !report.onProgress) return;
      // Slice this pass's fraction into its share of the call. The clamp and
      // the running maximum are a backstop, not the mechanism: if a future
      // CSPICE ever reports a pass this build did not predict, the bar should
      // stall rather than jump backwards. gf-reporting.test.ts checks the
      // predicted counts, so a stall here is a test failure, not a quiet fudge.
      const slice = Math.min(Math.max(pass, 1), passes) - 1;
      const overall = Math.min(1, Math.max(0, (slice + Math.min(1, Math.max(0, fraction))) / passes));
      furthest = Math.max(furthest, overall);
      try {
        report.onProgress(furthest, pass);
      } catch (err) {
        handlerError = err;
      }
    };
    mod.onGfBail = (): boolean => {
      // A reporter that threw stops the search too: there is no way to finish
      // reporting on it, and running to completion would bury the error.
      if (handlerError !== null) return true;
      if (!report.shouldBail) return false;
      try {
        if (!report.shouldBail()) return false;
      } catch (err) {
        handlerError = err;
        return true;
      }
      bailed = true;
      return true;
    };

    try {
      const intervals = this.runGfWindow(start, stop, maxIntervals, call);
      if (handlerError !== null) throw handlerError;
      // CSPICE returns whatever it had found when the bail-out fired, which is a
      // partial answer to a question nobody is waiting on any more. Reject it
      // rather than pass it off as the search's result.
      if (bailed) throw new SpiceSearchCancelled();
      // The one report that means the call is finished. The C reporter stays
      // silent at the end of each pass precisely so this is the only 1.0.
      report.onProgress?.(1, lastPass);
      return intervals;
    } finally {
      mod.onGfProgress = previousProgress;
      mod.onGfBail = previousBail;
    }
  }

  /**
   * Occultation/eclipse interval finder (gfoclt): intervals over [start,stop] in
   * which `back` is occulted by `front` as seen from the observer. Returns [s,e]
   * ET-second intervals.
   */
  gfoclt(
    occtyp: string,
    front: string,
    fshape: string,
    fframe: string,
    back: string,
    bshape: string,
    bframe: string,
    abcorr: AberrationCorrection,
    observer: string,
    step: number,
    start: number,
    stop: number,
    maxIntervals = 1000,
  ): [number, number][] {
    return this.runGfWindow(start, stop, maxIntervals, (cnfineCell, resultCell) =>
      this.call(
        'gfoclt_c',
        this.str(occtyp),
        this.str(front),
        this.str(fshape),
        this.str(fframe),
        this.str(back),
        this.str(bshape),
        this.str(bframe),
        this.str(abcorr),
        this.str(observer),
        step,
        cnfineCell,
        resultCell,
      ),
    );
  }

  /**
   * Distance interval finder (gfdist): intervals over [start,stop] in which the
   * observer-to-target distance (km) satisfies `relate` (e.g. "<", ">") against
   * refval. Returns [s,e] ET-second intervals.
   */
  gfdist(
    target: string,
    abcorr: AberrationCorrection,
    observer: string,
    relate: string,
    refval: number,
    step: number,
    start: number,
    stop: number,
    maxIntervals = 1000,
  ): [number, number][] {
    return this.runGfWindow(start, stop, maxIntervals, (cnfineCell, resultCell) =>
      this.call(
        'gfdist_c',
        this.str(target),
        this.str(abcorr),
        this.str(observer),
        this.str(relate),
        refval,
        0, // adjust (used only by ABSMAX/ABSMIN/LOCMAX/LOCMIN)
        step,
        maxIntervals,
        cnfineCell,
        resultCell,
      ),
    );
  }

  /**
   * Angular-separation interval finder (gfsep): intervals over [start,stop] in which
   * the apparent angular separation (rad) between targ1 (shape1/frame1) and targ2
   * (shape2/frame2), as seen from the observer, satisfies `relate` (e.g. "<", ">",
   * "=") against refval. `shape` is "POINT" or "SPHERE"; `frame` is used only for a
   * SPHERE target (pass a non-blank frame, e.g. "J2000", but it is ignored for a
   * POINT). `adjust` applies only to the ABSMAX/ABSMIN/LOCMAX/LOCMIN relations.
   * Returns [s,e] ET-second intervals. Mirrors gfdist's relate/refval handling.
   */
  gfsep(
    targ1: string,
    shape1: string,
    frame1: string,
    targ2: string,
    shape2: string,
    frame2: string,
    abcorr: AberrationCorrection,
    observer: string,
    relate: string,
    refval: number,
    adjust: number,
    step: number,
    start: number,
    stop: number,
    maxIntervals = 1000,
  ): [number, number][] {
    return this.runGfWindow(start, stop, maxIntervals, (cnfineCell, resultCell) =>
      this.call(
        'gfsep_c',
        this.str(targ1),
        this.str(shape1),
        this.str(frame1),
        this.str(targ2),
        this.str(shape2),
        this.str(frame2),
        this.str(abcorr),
        this.str(observer),
        this.str(relate),
        refval,
        adjust,
        step,
        maxIntervals,
        cnfineCell,
        resultCell,
      ),
    );
  }

  /**
   * Coordinate interval finder on an observer-target position (gfposc): intervals
   * over [start,stop] in which a single coordinate of the observer-to-target
   * position, expressed in reference frame `frame` and coordinate system `crdsys`
   * (e.g. "LATITUDINAL", "RECTANGULAR", "RA/DEC", "SPHERICAL", "CYLINDRICAL",
   * "GEODETIC"), satisfies `relate` against refval. For topocentric az/el, use a
   * topocentric `frame` with crdsys="LATITUDINAL" and coord="LATITUDE" (elevation,
   * rad) or coord="LONGITUDE" (azimuth, rad). `adjust` applies only to the
   * ABSMAX/ABSMIN/LOCMAX/LOCMIN relations. Returns [s,e] ET-second intervals.
   */
  gfposc(
    target: string,
    frame: string,
    abcorr: AberrationCorrection,
    observer: string,
    crdsys: string,
    coord: string,
    relate: string,
    refval: number,
    adjust: number,
    step: number,
    start: number,
    stop: number,
    maxIntervals = 1000,
  ): [number, number][] {
    return this.runGfWindow(start, stop, maxIntervals, (cnfineCell, resultCell) =>
      this.call(
        'gfposc_c',
        this.str(target),
        this.str(frame),
        this.str(abcorr),
        this.str(observer),
        this.str(crdsys),
        this.str(coord),
        this.str(relate),
        refval,
        adjust,
        step,
        maxIntervals,
        cnfineCell,
        resultCell,
      ),
    );
  }

  /**
   * Phase-angle interval finder (gfpa): intervals over [start,stop] in which the
   * phase angle (rad) at `target` between `illmn` and the observer satisfies
   * `relate` (e.g. "<", ">", "=", "LOCMAX", "ABSMIN") against refval. The angle
   * is the one phaseq_c evaluates, so the target sits at the observer's
   * light-time epoch under a corrected `abcorr` -- which no gfsep call can
   * express. `adjust` applies only to the ABSMAX/ABSMIN relations. Returns [s,e]
   * ET-second intervals.
   */
  gfpa(
    target: string,
    illmn: string,
    abcorr: AberrationCorrection,
    observer: string,
    relate: string,
    refval: number,
    adjust: number,
    step: number,
    start: number,
    stop: number,
    maxIntervals = 1000,
  ): [number, number][] {
    return this.runGfWindow(start, stop, maxIntervals, (cnfineCell, resultCell) =>
      this.call(
        'gfpa_c',
        this.str(target),
        this.str(illmn),
        this.str(abcorr),
        this.str(observer),
        this.str(relate),
        refval,
        adjust,
        step,
        maxIntervals,
        cnfineCell,
        resultCell,
      ),
    );
  }

  // --- Reporting geometry finders -----------------------------------------------
  // The same four searches as above, run through CSPICE's general entry points
  // (gfevnt_c, gfocce_c via native/gf-report.c) instead of the simplified
  // gf*_c wrappers, so they can report progress and be interrupted mid-call.
  //
  // They stand alongside the simplified calls rather than replacing them: the
  // simplified ones remain the default path, and gf-reporting.test.ts holds the
  // two tiers against each other interval for interval, which is what makes
  // "the general routines answer identically" a checked claim rather than an
  // assumption.
  //
  // Argument lists match their simplified counterparts exactly. The workspace
  // interval count and the convergence tolerance, which the wrappers supply
  // internally, are supplied here from `maxIntervals` and GF_CNVTOL.

  /** {@link gfoclt}, reporting progress and interruptible. */
  gfocltReporting(
    occtyp: string,
    front: string,
    fshape: string,
    fframe: string,
    back: string,
    bshape: string,
    bframe: string,
    abcorr: AberrationCorrection,
    observer: string,
    step: number,
    start: number,
    stop: number,
    report: GfReport,
    maxIntervals = 1000,
  ): [number, number][] {
    return this.runReportingGfWindow(start, stop, maxIntervals, report, 1, (cnfineCell, resultCell) =>
      this.call(
        'gfrpt_oclt',
        this.str(occtyp),
        this.str(front),
        this.str(fshape),
        this.str(fframe),
        this.str(back),
        this.str(bshape),
        this.str(bframe),
        this.str(abcorr),
        this.str(observer),
        step,
        GF_CNVTOL,
        cnfineCell,
        resultCell,
      ),
    );
  }

  /** {@link gfdist}, reporting progress and interruptible. */
  gfdistReporting(
    target: string,
    abcorr: AberrationCorrection,
    observer: string,
    relate: string,
    refval: number,
    step: number,
    start: number,
    stop: number,
    report: GfReport,
    maxIntervals = 1000,
  ): [number, number][] {
    return this.runReportingGfWindow(start, stop, maxIntervals, report, gfPassCount(relate, 0), (cnfineCell, resultCell) =>
      this.call(
        'gfrpt_dist',
        this.str(target),
        this.str(abcorr),
        this.str(observer),
        this.str(relate),
        refval,
        0, // adjust (used only by ABSMAX/ABSMIN/LOCMAX/LOCMIN), as gfdist above
        step,
        maxIntervals,
        GF_CNVTOL,
        cnfineCell,
        resultCell,
      ),
    );
  }

  /** {@link gfsep}, reporting progress and interruptible. */
  gfsepReporting(
    targ1: string,
    shape1: string,
    frame1: string,
    targ2: string,
    shape2: string,
    frame2: string,
    abcorr: AberrationCorrection,
    observer: string,
    relate: string,
    refval: number,
    adjust: number,
    step: number,
    start: number,
    stop: number,
    report: GfReport,
    maxIntervals = 1000,
  ): [number, number][] {
    return this.runReportingGfWindow(start, stop, maxIntervals, report, gfPassCount(relate, adjust), (cnfineCell, resultCell) =>
      this.call(
        'gfrpt_sep',
        this.str(targ1),
        this.str(shape1),
        this.str(frame1),
        this.str(targ2),
        this.str(shape2),
        this.str(frame2),
        this.str(abcorr),
        this.str(observer),
        this.str(relate),
        refval,
        adjust,
        step,
        maxIntervals,
        GF_CNVTOL,
        cnfineCell,
        resultCell,
      ),
    );
  }

  /** {@link gfposc}, reporting progress and interruptible. */
  gfposcReporting(
    target: string,
    frame: string,
    abcorr: AberrationCorrection,
    observer: string,
    crdsys: string,
    coord: string,
    relate: string,
    refval: number,
    adjust: number,
    step: number,
    start: number,
    stop: number,
    report: GfReport,
    maxIntervals = 1000,
  ): [number, number][] {
    return this.runReportingGfWindow(start, stop, maxIntervals, report, gfPassCount(relate, adjust), (cnfineCell, resultCell) =>
      this.call(
        'gfrpt_posc',
        this.str(target),
        this.str(frame),
        this.str(abcorr),
        this.str(observer),
        this.str(crdsys),
        this.str(coord),
        this.str(relate),
        refval,
        adjust,
        step,
        maxIntervals,
        GF_CNVTOL,
        cnfineCell,
        resultCell,
      ),
    );
  }

  /**
   * Instantaneous occultation state (occult) at et: the occultation code for the
   * configuration of targ1 (shape1/frame1) and targ2 (shape2/frame2) seen from the
   * observer. Negative = targ1 occulted by targ2; positive = the reverse; 0 = none.
   */
  occult(
    targ1: string,
    shape1: string,
    frame1: string,
    targ2: string,
    shape2: string,
    frame2: string,
    abcorr: AberrationCorrection,
    observer: string,
    et: number,
  ): number {
    return this.scope(() => {
      const out = this.scratch(4);
      this.call(
        'occult_c',
        this.str(targ1),
        this.str(shape1),
        this.str(frame1),
        this.str(targ2),
        this.str(shape2),
        this.str(frame2),
        this.str(abcorr),
        this.str(observer),
        et,
        out,
      );
      this.checkFailed();
      return this.readInt(out);
    });
  }

  getfov(instId: number, room = 16): FovResult {
    return this.scope(() => {
      const shapeLen = 64;
      const frameLen = 64;
      const shape = this.scratch(shapeLen);
      const frame = this.scratch(frameLen);
      const bsight = this.scratch(24);
      const nPtr = this.scratch(4);
      const bounds = this.scratch(room * 24);
      this.call('getfov_c', instId, room, shapeLen, frameLen, shape, frame, bsight, nPtr, bounds);
      this.checkFailed();
      // Clamp to room: the bounds buffer holds room*24 bytes, so never read past it
      // even if getfov_c reports more vectors than were requested.
      const count = Math.min(this.readInt(nPtr), room);
      const boundsArr: Vec3[] = [];
      for (let i = 0; i < count; i++) boundsArr.push(this.readVec3(bounds + i * 24));
      return {
        shape: this.mod.UTF8ToString(shape),
        frame: this.mod.UTF8ToString(frame),
        boresight: this.readVec3(bsight),
        bounds: boundsArr,
      };
    });
  }

  private readDoubles(item: string, dim: number, fill: (valuesPtr: number, dimPtr: number) => void): number[] {
    return this.scope(() => {
      const maxn = Math.max(1, dim);
      const dimPtr = this.scratch(4);
      const values = this.scratch(maxn * 8);
      fill(values, dimPtr);
      this.checkFailed();
      const out: number[] = [];
      const got = this.readInt(dimPtr);
      for (let i = 0; i < got; i++) out.push(this.readDouble(values + i * 8));
      return out;
    });
  }

  bodvrd(body: string, item: string, maxn = 3): number[] {
    return this.readDoubles(item, maxn, (values, dimPtr) =>
      this.call('bodvrd_c', this.str(body), this.str(item), maxn, dimPtr, values),
    );
  }

  bodvcd(bodyId: number, item: string, maxn = 3): number[] {
    return this.readDoubles(item, maxn, (values, dimPtr) =>
      this.call('bodvcd_c', bodyId, this.str(item), maxn, dimPtr, values),
    );
  }

  pxform(from: string, to: string, et: number): number[] {
    return this.scope(() => {
      const rot = this.scratch(9 * 8);
      this.call('pxform_c', this.str(from), this.str(to), et, rot);
      this.checkFailed();
      const out: number[] = [];
      for (let i = 0; i < 9; i++) out.push(this.readDouble(rot + i * 8));
      return out;
    });
  }

  sxform(from: string, to: string, et: number): number[] {
    return this.scope(() => {
      const xf = this.scratch(36 * 8);
      this.call('sxform_c', this.str(from), this.str(to), et, xf);
      this.checkFailed();
      const out: number[] = [];
      for (let i = 0; i < 36; i++) out.push(this.readDouble(xf + i * 8));
      return out;
    });
  }

  sincpt(
    method: string,
    target: string,
    et: number,
    fixref: string,
    abcorr: AberrationCorrection,
    observer: string,
    dref: string,
    dvec: Vec3,
  ): InterceptResult {
    return this.scope(() => {
      const dvecPtr = this.scratch(24);
      this.mod.setValue(dvecPtr, dvec.x, 'double');
      this.mod.setValue(dvecPtr + 8, dvec.y, 'double');
      this.mod.setValue(dvecPtr + 16, dvec.z, 'double');
      const spoint = this.scratch(24);
      const trgepc = this.scratch(8);
      const srfvec = this.scratch(24);
      const found = this.scratch(4);
      this.call(
        'sincpt_c',
        this.str(method),
        this.str(target),
        et,
        this.str(fixref),
        this.str(abcorr),
        this.str(observer),
        this.str(dref),
        dvecPtr,
        spoint,
        trgepc,
        srfvec,
        found,
      );
      this.checkFailed();
      return {
        found: this.readInt(found) !== 0,
        point: this.readVec3(spoint),
        trgepc: this.readDouble(trgepc),
        srfvec: this.readVec3(srfvec),
      };
    });
  }

  ilumin(
    method: string,
    target: string,
    et: number,
    fixref: string,
    abcorr: AberrationCorrection,
    observer: string,
    point: Vec3,
  ): IluminResult {
    return this.scope(() => {
      const spoint = this.scratch(24);
      this.mod.setValue(spoint, point.x, 'double');
      this.mod.setValue(spoint + 8, point.y, 'double');
      this.mod.setValue(spoint + 16, point.z, 'double');
      const trgepc = this.scratch(8);
      const srfvec = this.scratch(24);
      const phase = this.scratch(8);
      const incdnc = this.scratch(8);
      const emissn = this.scratch(8);
      this.call(
        'ilumin_c',
        this.str(method),
        this.str(target),
        et,
        this.str(fixref),
        this.str(abcorr),
        this.str(observer),
        spoint,
        trgepc,
        srfvec,
        phase,
        incdnc,
        emissn,
      );
      this.checkFailed();
      return {
        phase: this.readDouble(phase),
        incidence: this.readDouble(incdnc),
        emission: this.readDouble(emissn),
        trgepc: this.readDouble(trgepc),
        srfvec: this.readVec3(srfvec),
      };
    });
  }

  /**
   * Phase angle (rad) at `target`'s centre between `illuminator` and `observer`
   * (phaseq). The vertex is the target: the angle is illuminator→target→observer.
   *
   * `abcorr` follows phaseq: the target's position as seen by the observer is
   * corrected as requested, and the illuminator's position is taken as seen
   * from the target at the target epoch `et - lt`. Transmission (`X…`)
   * corrections are rejected by CSPICE.
   */
  phaseq(
    et: number,
    target: string,
    illuminator: string,
    observer: string,
    abcorr: AberrationCorrection,
  ): number {
    return this.scope(() => {
      const phase = this.call(
        'phaseq_c',
        et,
        this.str(target),
        this.str(illuminator),
        this.str(observer),
        this.str(abcorr),
      );
      this.checkFailed();
      return phase;
    });
  }

  /**
   * Read every type-2 segment of a DSK into one triangle mesh, by staging the
   * bytes and using the DAS/DLA-level readers.
   *
   * Segments are concatenated in file order, each segment's plate indices offset
   * past the vertices before it. They must agree on centre and frame: one mesh
   * has one body-fixed frame, and a file that mixes them is two shapes, not one.
   * Segments of any other data type are skipped and counted in `skippedSegments`.
   *
   * The bytes are staged under a private name and removed afterwards, so a
   * read never shadows or outlives a kernel of the same name that was furnished.
   */
  readDsk(name: string, bytes: Uint8Array): DskShape {
    return this.scope(() => {
      const path = `${KERNEL_DIR}/.readdsk-${name}`;
      this.mod.FS.writeFile(path, bytes);
      try {
        return this.readDskStaged(name, path);
      } finally {
        if (this.mod.FS.analyzePath(path).exists) this.mod.FS.unlink(path);
      }
    });
  }

  private readDskStaged(name: string, path: string): DskShape {
    const handlePtr = this.scratch(4);
    this.call('dasopr_c', this.str(path), handlePtr);
    this.checkFailed();
    const handle = this.readInt(handlePtr);

    try {
      // SpiceDLADescr is 8 ints. SpiceDSKDescr is 6 ints (surfce, center,
      // dclass, dtype, frmcde, corsys) then 24 doubles, 168 bytes in all.
      let dla = this.scratch(8 * 4);
      let next = this.scratch(8 * 4);
      const dsk = this.scratch(DSK_DESCR_BYTES);
      const found = this.scratch(4);
      const nvPtr = this.scratch(4);
      const npPtr = this.scratch(4);

      const parts: { vertices: Float64Array; plates: Int32Array }[] = [];
      const segments: DskSegmentInfo[] = [];
      let skippedSegments = 0;

      this.call('dlabfs_c', handle, dla, found);
      this.checkFailed();
      while (this.readInt(found) !== 0) {
        this.call('dskgd_c', handle, dla, dsk);
        this.checkFailed();
        const surfaceId = this.readInt(dsk);
        const centerId = this.readInt(dsk + 4);
        const dataType = this.readInt(dsk + 12);
        const frameId = this.readInt(dsk + 16);

        if (dataType === 2) {
          this.call('dskz02_c', handle, dla, nvPtr, npPtr);
          this.checkFailed();
          const nv = this.readInt(nvPtr);
          const np = this.readInt(npPtr);
          const vertices = new Float64Array(nv * 3);
          const plates = new Int32Array(np * 3);
          this.readDskRows(nv, 3, vertices, (start, room, nPtr, buf) =>
            this.call('dskv02_c', handle, dla, start, room, nPtr, buf),
          );
          this.readDskRows(np, 3, plates, (start, room, nPtr, buf) =>
            this.call('dskp02_c', handle, dla, start, room, nPtr, buf),
          );
          parts.push({ vertices, plates });
          segments.push({
            surfaceId,
            centerId,
            frameId,
            frame: this.frmnam(frameId),
            vertexCount: nv,
            plateCount: np,
          });
        } else {
          skippedSegments++;
        }

        this.call('dlafns_c', handle, dla, next, found);
        this.checkFailed();
        [dla, next] = [next, dla];
      }

      const first = segments[0];
      if (!first) {
        throw new SpiceError(
          skippedSegments > 0
            ? `DSK "${name}" has no type-2 segments (${skippedSegments} of another type)`
            : `DSK "${name}" has no segments`,
        );
      }
      for (const seg of segments) {
        if (seg.centerId !== first.centerId || seg.frameId !== first.frameId) {
          throw new SpiceError(
            `DSK "${name}" mixes segments for centre ${first.centerId} / frame ${first.frame || first.frameId}` +
              ` and centre ${seg.centerId} / frame ${seg.frame || seg.frameId}; one mesh needs one body-fixed frame`,
          );
        }
      }

      const totalV = parts.reduce((n, p) => n + p.vertices.length, 0);
      const totalP = parts.reduce((n, p) => n + p.plates.length, 0);
      const vertices = new Float64Array(totalV);
      const plates = new Uint32Array(totalP);
      let vOff = 0;
      let pOff = 0;
      for (const part of parts) {
        vertices.set(part.vertices, vOff);
        // Plate vertex indices are 1-based in CSPICE and local to the segment.
        const base = vOff / 3 - 1;
        for (let i = 0; i < part.plates.length; i++) plates[pOff + i] = part.plates[i]! + base;
        vOff += part.vertices.length;
        pOff += part.plates.length;
      }

      return {
        vertices,
        plates,
        centerId: first.centerId,
        frame: first.frame,
        segments,
        skippedSegments,
      };
    } finally {
      this.call('dascls_c', handle);
      this.checkFailed();
    }
  }

  /** Read `count` rows of `cols` values into `out` (Float64Array: doubles; Int32Array: ints), in chunks. */
  private readDskRows(
    count: number,
    cols: number,
    out: Float64Array | Int32Array,
    fetch: (start: number, room: number, nPtr: number, buf: number) => number,
  ): void {
    this.scope(() => {
      const CHUNK = 1000;
      const isDouble = out instanceof Float64Array;
      const bytes = isDouble ? 8 : 4;
      const nPtr = this.scratch(4);
      const buf = this.scratch(CHUNK * cols * bytes);
      let start = 1;
      let o = 0;
      while (start <= count) {
        const room = Math.min(CHUNK, count - start + 1);
        fetch(start, room, nPtr, buf);
        this.checkFailed();
        const n = this.readInt(nPtr);
        if (n <= 0) break;
        for (let i = 0; i < n * cols; i++) {
          out[o++] = isDouble ? this.readDouble(buf + i * 8) : this.readInt(buf + i * 4);
        }
        start += n;
      }
      if (o !== count * cols) {
        throw new SpiceError(`DSK read returned ${o / cols} of ${count} rows`);
      }
    });
  }

  subpnt(
    method: string,
    target: string,
    et: number,
    fixref: string,
    abcorr: AberrationCorrection,
    observer: string,
  ): SubPointResult {
    return this.scope(() => {
      const spoint = this.scratch(24);
      const trgepc = this.scratch(8);
      const srfvec = this.scratch(24);
      this.call(
        'subpnt_c',
        this.str(method),
        this.str(target),
        et,
        this.str(fixref),
        this.str(abcorr),
        this.str(observer),
        spoint,
        trgepc,
        srfvec,
      );
      this.checkFailed();
      return {
        point: this.readVec3(spoint),
        trgepc: this.readDouble(trgepc),
        srfvec: this.readVec3(srfvec),
      };
    });
  }
}
