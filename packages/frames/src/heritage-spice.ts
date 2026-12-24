// The heritage adapter of the Session 4 re-point: a drop-in implementation of
// the SpiceInstance runtime surface over the frames tier and its cspice-wasm
// bindings. Cosmolabe's injection sites (the viewer loader, the trajectory
// cache worker, the test harness) construct this, so every state and
// orientation the core consumes flows through the
// M-0002 contracts (iron rule 1) while the core's own code keeps its existing
// interface. The part of that interface core still calls now lives with its
// consumer, in packages/core/src/spice-injection.ts — narrower than this
// adapter, and shrinking, per the dissolution plan below. The types here stay
// structural mirrors rather than imports: frames sits *below* core, so
// importing core's declarations would invert the tier order that makes the
// injection work at all. TypeScript matches the shapes, not the names, and
// core pins this adapter to its interface at compile time
// (packages/core/src/__tests__/spice-injection-conformance.test.ts).
//
// Charter. The adapter makes no semantic choice it did not inherit: every
// choice below matches measured heritage behavior, is pinned one for one by
// the charter block in heritage-spice.test.ts, and is value-checked against
// committed independent CSPICE outputs by reference-regression.test.ts. Enumerated:
//   correction   spkpos, spkezr, the gf finders, and the geometry calls take
//                the caller's aberration correction verbatim; the adapter
//                never defaults, never substitutes, and accepts the full
//                nine-value heritage union (the contract's five plus the
//                transmission corrections) through the tier's own primitive.
//   frame        every frame string passes through verbatim (spkpos, spkezr,
//                pxform via FramesService.chain, sxform, sincpt dref and
//                fixref); the adapter introduces no frame conversion of its
//                own and owns no default frame.
//   epochs       str2et normalises an ISO-8601 instant to the SPICE calendar
//                form with UTC named explicitly (frames toEt, iso-epoch.ts)
//                and passes every other form verbatim. This is the one
//                charter entry that is deliberately no longer heritage's
//                behavior: heritage stripped one trailing Z and left the UTC
//                reading to CSPICE's default (issue #8). It is value-identical
//                on every form heritage accepted — measured, see the
//                reference regression suite — and additionally accepts the ISO forms
//                heritage threw on (an offset epoch, a designator on a
//                date-only string). utc2et passes the string verbatim and
//                uses CSPICE's UTC grammar, which accepts ISO timestamps
//                ending in Z as of N0067.
//   shapes       sub-point results carry planetocentric longitude
//                atan2(y, x), latitude atan2(z, hypot(x, y)), and altitude
//                |srfvec|, the heritage reclat semantics; matrices stay
//                row-major; quaternions never appear on this surface.
//   windows      the gf finders search each cnfine window independently and
//                concatenate results in cnfine order; spkcov unions segment
//                windows across every furnished SPK, ascending and merged;
//                ckcov is ckcov_c itself over every loaded CK, unioned by
//                SPICE, defaulting to segment level in TDB so a coverage
//                answer reads the same whichever kernel kind produced it;
//                getfov defaults maxBounds to 20 as heritage does.
//   gaps         members whose CSPICE entry points are absent from the WASM
//                export allowlist (cidfrm, fovray, fovtrg, a nonzero gfdist
//                adjust, KernelSource type 'file') throw a typed SpiceError:
//                no cosmolabe runtime path calls them today, and silence
//                would hide a semantic gap. Extend the allowlist
//                deliberately when a caller appears -- as ckcov_c and ckobj_c
//                were for issue #39, which is the shape that change should
//                take: the allowlist is the mechanism that keeps NAIF's
//                semantics instead of a second reader approximating them.
//
// Dissolution plan (recorded here and in docs/collab/RE-ENTRY-BRIEF.md): this
// adapter is scaffolding with a defined end state, not a load-bearing
// abstraction. At the packages/ restructure, core call sites migrate from
// the SpiceInstance surface to explicit StateQuery and FramesService calls
// as Class B work in Aaron's paths (baseline-diffed, correction explicit at
// every migrated call site), and the adapter shrinks method by method toward
// zero; if any residue earns permanence, that is decided by ADR with Aaron,
// not by default.

import {
  createSpiceBindings,
  SpiceError,
  SpiceSearchCancelled,
  type CkCoverageOptions,
  type GfReport,
  type SpiceBindings,
  type AberrationCorrection,
  type SpiceEngineOptions,
  type Vec3 as WVec3,
} from 'cspice-wasm';
import { framesLayerOver, type FramesLayer } from './frames.js';

// Re-exported so a caller that interrupts a search can recognise the result
// without taking a dependency on cspice-wasm of its own: the adapter is the
// seam, and this error crosses it.
export { SpiceSearchCancelled };

// ── structural mirrors of core's spice-injection types ──────────────────────

export type HVec3 = [number, number, number];
export type HState = [number, number, number, number, number, number];
export type HMat3 = [
  number, number, number, number, number, number, number, number, number,
];
export interface HTimeWindow {
  start: number;
  end: number;
}
export interface HOrbitalElements {
  rp: number;
  ecc: number;
  inc: number;
  lnode: number;
  argp: number;
  m0: number;
  t0: number;
  mu: number;
}
export interface HSubPoint {
  point: HVec3;
  altitude: number;
  longitude: number;
  latitude: number;
}
export interface HSurfaceIntercept {
  point: HVec3;
  found: boolean;
  trgepc: number;
  srfvec: HVec3;
}
export interface HIlluminationAngles {
  phaseAngle: number;
  solarIncidence: number;
  emission: number;
}
export type HFovShape = 'POLYGON' | 'RECTANGLE' | 'CIRCLE' | 'ELLIPSE';

/**
 * A DSK read as one triangle mesh (cspice-wasm's DskShape). Vertices are km in
 * the body-fixed frame named by `frame`; plates are 0-based vertex indices.
 */
export interface HDskShape {
  readonly vertices: Float64Array;
  readonly plates: Uint32Array;
  /** NAIF ID of the body the shape describes. */
  readonly centerId: number;
  /** The body-fixed frame of the vertices; empty if the loaded kernels do not name it. */
  readonly frame: string;
  readonly segments: readonly {
    readonly surfaceId: number;
    readonly centerId: number;
    readonly frameId: number;
    readonly frame: string;
    readonly vertexCount: number;
    readonly plateCount: number;
  }[];
  /** Segments skipped because their data type is not 2. */
  readonly skippedSegments: number;
}
export interface HInstrumentFov {
  shape: HFovShape;
  frame: string;
  boresight: HVec3;
  bounds: HVec3[];
}
/**
 * Progress reporting and interruption for one geometry-finder call.
 *
 * Optional on every gf* method below, and present only on this adapter: the
 * heritage `Spice` these signatures mirror has no way to report progress or be
 * interrupted, because the simplified CSPICE wrappers it calls take neither
 * handler. Omit it and the call goes through those wrappers exactly as before.
 *
 * `shouldBail` is polled from inside the running CSPICE call, so it must answer
 * from state the caller already has -- reading a shared word, not waiting on a
 * message, which a thread blocked in CSPICE could never receive.
 */
export interface HGfReport {
  /** Fraction (0..1) of the whole search window covered, and the running pass number. */
  onProgress?: (fraction: number, pass: number) => void;
  /** Polled during the search; returning true aborts it, throwing SpiceSearchCancelled. */
  shouldBail?: () => boolean;
}

export type HKernelSource =
  | { type: 'file'; path: string }
  | { type: 'url'; url: string }
  | { type: 'buffer'; data: ArrayBuffer; filename: string };

const vec = (v: WVec3): HVec3 => [v.x, v.y, v.z];

/**
 * Coverage intervals, ascending and merged -- the shape heritage `spkcov`
 * returns, and the charter's "ascending and merged" above.
 *
 * Adjacent rather than merely overlapping intervals are joined too (`start <=
 * last.end`), because a body whose coverage is split across two SPKs that abut
 * exactly has continuous coverage, and reporting a seam there would invite a
 * caller to refuse an epoch SPICE can actually answer for.
 */
function mergeWindows(raw: [number, number][]): HTimeWindow[] {
  raw.sort((a, b) => a[0] - b[0]);
  const merged: HTimeWindow[] = [];
  for (const [start, end] of raw) {
    const last = merged[merged.length - 1];
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else merged.push({ start, end });
  }
  return merged;
}

/** One loaded SPK segment descriptor; see {@link HeritageSpice.spkSegments}. */
export interface HSpkSegment {
  file: string;
  body: number;
  center: number;
  frame: number;
  type: number;
  start: number;
  end: number;
}

/** One CK segment descriptor; see {@link HeritageSpice.ckSegments}. */
export interface HCkSegment {
  file: string;
  /** CK structure id the segment orients. */
  inst: number;
  /** NAIF id of the frame that orientation is relative to. */
  reference: number;
  type: number;
  angularVelocity: boolean;
}

/** A loaded kernel and the windows it covers for one NAIF object. */
export interface HKernelCoverage {
  kernel: string;
  coverage: HTimeWindow[];
}

/** A frame's definition (`frinfo`): see `HeritageSpice.frameInfo`. */
export interface HFrameInfo {
  id: number;
  center: number;
  frameClass: number;
  classId: number;
}

/**
 * `ckcov` options. These are `ckcov_c`'s own arguments, forwarded unchanged --
 * the adapter adds no default CSPICE does not already have, and reinterprets
 * none of them. Re-exported from the tier below so the adapter and the engine
 * cannot drift apart.
 */
export type HCkCoverageOptions = CkCoverageOptions;

/**
 * The name a kernel fetched from `url` is furnished under.
 *
 * The one place that answer is computed, because several layers have to agree
 * on it and they disagree in ways nothing reports. It is what CSPICE knows the
 * file by, so it is what `unload` takes and what a coverage query is asked
 * about; a worker furnishing the same URL under a different spelling holds a
 * kernel its host cannot name, and a host that unloads the wrong spelling
 * unloads nothing.
 *
 * Query and fragment go first -- a signed or cache-busted URL
 * (`de440s.bsp?token=...`) is the same kernel as the bare one, and a name
 * carrying the token would be neither stable nor recognisable. Then the
 * basename, then `.gz`: the bytes are decompressed on the way in, and CSPICE
 * identifies a kernel's type from its extension, so a `.gz` left on the name
 * is a kernel it silently ignores.
 */
export function kernelNameFromUrl(url: string): string {
  const path = url.split(/[?#]/)[0] ?? url;
  return (path.split('/').pop() || path).replace(/\.gz$/i, '');
}

/** The SpiceInstance-compatible surface plus the seam beneath it. */
export interface HeritageSpice {
  /** The frames tier under the adapter, for provenance (the kernel set hash). */
  readonly frames: FramesLayer;

  furnish(source: HKernelSource): Promise<void>;
  unload(filename: string): void;
  clear(): void;
  totalLoaded(): number;
  str2et(timeString: string): number;
  et2utc(et: number, format: 'C' | 'D' | 'J' | 'ISOC' | 'ISOD', precision: number): string;
  utc2et(utcString: string): number;
  et2lst(
    et: number,
    bodyId: number,
    longitude: number,
    type: 'PLANETOCENTRIC' | 'PLANETOGRAPHIC',
  ): { hr: number; mn: number; sc: number; time: string; ampm: string };
  timout(et: number, pictur: string): string;
  unitim(epoch: number, insys: string, outsys: string): number;
  spkpos(
    target: string,
    et: number,
    frame: string,
    abcorr: AberrationCorrection,
    observer: string,
  ): { position: HVec3; lightTime: number };
  spkezr(
    target: string,
    et: number,
    frame: string,
    abcorr: AberrationCorrection,
    observer: string,
  ): { state: HState; lightTime: number };
  pxform(from: string, to: string, et: number): HMat3;
  sxform(from: string, to: string, et: number): number[];
  frmnam(frcode: number): string | null;
  /** Frame name to NAIF frame id (namfrm); null when the name is not recognized. */
  namfrm(frname: string): number | null;
  cidfrm(cent: number): { frcode: number; frname: string } | null;
  sincpt(
    method: string,
    target: string,
    et: number,
    fixref: string,
    abcorr: AberrationCorrection,
    observer: string,
    dref: string,
    dvec: HVec3,
  ): HSurfaceIntercept;
  subpnt(
    method: string,
    target: string,
    et: number,
    fixref: string,
    abcorr: AberrationCorrection,
    observer: string,
  ): HSubPoint;
  subslr(
    method: string,
    target: string,
    et: number,
    fixref: string,
    abcorr: AberrationCorrection,
    observer: string,
  ): HSubPoint;
  ilumin(
    method: string,
    target: string,
    et: number,
    fixref: string,
    abcorr: AberrationCorrection,
    observer: string,
    spoint: HVec3,
  ): HIlluminationAngles;
  /** Phase angle (rad) at the target centre, illuminator→target→observer (CSPICE phaseq). */
  phaseq(et: number, target: string, illuminator: string, observer: string, abcorr: AberrationCorrection): number;
  oscelt(state: HState, et: number, mu: number): HOrbitalElements;
  conics(elements: HOrbitalElements, et: number): HState;
  bodvcd(bodyId: number, item: string): number[];
  bodvrd(body: string, item: string): number[];
  bodc2n(code: number): string | null;
  bodn2c(name: string): number | null;
  gfposc(
    target: string,
    frame: string,
    abcorr: string,
    observer: string,
    crdsys: string,
    coord: string,
    relate: string,
    refval: number,
    adjust: number,
    step: number,
    cnfine: HTimeWindow[],
    report?: HGfReport,
  ): HTimeWindow[];
  gfsep(
    target1: string,
    shape1: string,
    frame1: string,
    target2: string,
    shape2: string,
    frame2: string,
    abcorr: string,
    observer: string,
    relate: string,
    refval: number,
    adjust: number,
    step: number,
    cnfine: HTimeWindow[],
    report?: HGfReport,
  ): HTimeWindow[];
  /**
   * Phase-angle windows (gfpa): illuminator→target→observer, vertex at the
   * target, the angle `phaseq` evaluates. CSPICE's gfpa takes no progress or
   * interrupt handlers, so `report` only learns when each window is done.
   */
  gfpa(
    target: string,
    illuminator: string,
    abcorr: string,
    observer: string,
    relate: string,
    refval: number,
    adjust: number,
    step: number,
    cnfine: HTimeWindow[],
    report?: HGfReport,
  ): HTimeWindow[];
  gfoclt(
    occtyp: string,
    front: string,
    fshape: string,
    fframe: string,
    back: string,
    bshape: string,
    bframe: string,
    abcorr: string,
    observer: string,
    step: number,
    cnfine: HTimeWindow[],
    report?: HGfReport,
  ): HTimeWindow[];
  gfdist(
    target: string,
    abcorr: string,
    observer: string,
    relate: string,
    refval: number,
    adjust: number,
    step: number,
    cnfine: HTimeWindow[],
    report?: HGfReport,
  ): HTimeWindow[];
  spkcov(idcode: number): HTimeWindow[];
  spkobj(filename: string): number[];
  spkFileCoverage(filename: string): HTimeWindow[];
  /**
   * Every loaded SPK segment, lowest priority first (see
   * `SpiceBindings.loadedSpkSegments`): the per-segment centers and frames
   * `spkcov` unions away, which deciding whether a state is computable needs.
   */
  spkSegments(): HSpkSegment[];
  ckcov(idcode: number, options?: CkCoverageOptions): HTimeWindow[];
  ckFileCoverage(filename: string, idcode: number, options?: CkCoverageOptions): HTimeWindow[];
  ckobj(filename: string): number[];
  /** Every segment of a furnished C-kernel: structure, and the frame it is relative to. */
  ckSegments(filename: string): HCkSegment[];
  /**
   * CSPICE's type for a loaded kernel (kdata_c): 'SPK', 'CK', 'PCK', 'TEXT',
   * ..., or null when none is loaded under that name. The one identification
   * that is right for a legacy NAIF/DAF file.
   */
  kernelType(filename: string): string | null;
  /**
   * The loaded C-kernels carrying CK structure `idcode`, in load order, each
   * with its own `ckcov` window list: which file is behind an attitude window,
   * so a structured fault can name the kernel that would have supplied it.
   * Satisfies core's `KernelSourceProvider`.
   */
  ckSources(idcode: number, options?: CkCoverageOptions): HKernelCoverage[];
  /**
   * A frame's definition as CSPICE holds it now (namfrm + frinfo): id, center,
   * class (1 inertial, 2 PCK, 3 CK, 4 TK, 5 dynamic, 6 switch) and class id,
   * which for a CK frame is its CK structure. Null when the frame is not
   * defined in the pool. Satisfies core's `FrameMetadataProvider`.
   */
  frameInfo(name: string): HFrameInfo | null;
  /**
   * Every body in the loaded SP-kernels, from one pass over the segment table:
   * body id to the files with segments for it, in load order, each with the
   * merged windows of those segments. Satisfies core's `KernelSourceProvider`.
   */
  spkSourceIndex(): Map<number, HKernelCoverage[]>;
  getfov(instId: number, maxBounds?: number): HInstrumentFov;
  /**
   * Read a DSK's type-2 segments as one mesh. The bytes are read, not furnished:
   * the shape is for rendering, and this neither adds a kernel nor needs one.
   */
  readDsk(name: string, bytes: Uint8Array): HDskShape;
  fovray(
    inst: string,
    raydir: HVec3,
    rframe: string,
    abcorr: AberrationCorrection,
    observer: string,
    et: number,
  ): boolean;
  fovtrg(
    inst: string,
    target: string,
    tshape: string,
    tframe: string,
    abcorr: AberrationCorrection,
    observer: string,
    et: number,
  ): boolean;
  mxv(matrix: HMat3, vin: HVec3): HVec3;
  mtxv(matrix: HMat3, vin: HVec3): HVec3;
  vcrss(v1: HVec3, v2: HVec3): HVec3;
  vnorm(v: HVec3): number;
  vdot(v1: HVec3, v2: HVec3): number;
  vsep(v1: HVec3, v2: HVec3): number;
  vhat(v: HVec3): HVec3;
  vsub(v1: HVec3, v2: HVec3): HVec3;
  vadd(v1: HVec3, v2: HVec3): HVec3;
  vscl(s: number, v: HVec3): HVec3;
  recrad(rectan: HVec3): { range: number; ra: number; dec: number };
}

export type HeritageSpiceOptions = SpiceEngineOptions;

/** Build the heritage adapter: one WASM instance, one frames layer, one pool. */
export async function createHeritageSpice(options?: HeritageSpiceOptions): Promise<HeritageSpice> {
  const bindings: SpiceBindings = await createSpiceBindings(options);
  const frames = framesLayerOver(bindings);

  /** A single state, synchronously, for the heritage signature. This is the
   * identical primitive StateProvider.states batches over (the tier's own
   * spkezr binding); the heritage interface is synchronous, so the adapter
   * cannot await the batched contract and calls the primitive directly.
   * Correction stays explicit and required by the signature. */
  const stateAt = (
    target: string,
    et: number,
    frame: string,
    abcorr: AberrationCorrection,
    observer: string,
  ): { state: HState; lightTime: number } => {
    const s = bindings.spkezr(target, et, frame, abcorr, observer);
    return {
      state: [s.position.x, s.position.y, s.position.z, s.velocity.x, s.velocity.y, s.velocity.z],
      lightTime: s.lightTime,
    };
  };

  const windows = (intervals: [number, number][]): HTimeWindow[] =>
    intervals.map(([start, end]) => ({ start, end }));

  /**
   * Run a finder once per confinement interval and concatenate the results.
   *
   * When the caller asked for a report, the progress fraction each CSPICE call
   * hands back is of *that* interval, so it is rescaled into the whole window by
   * duration -- a caller with a two-interval window should see one bar cross
   * once, not twice. The pass number goes through untouched: it says which pass
   * of the CSPICE search is running, and rescaling would make it a lie.
   */
  const overCnfine = (
    cnfine: HTimeWindow[],
    report: HGfReport | undefined,
    find: (start: number, stop: number, report: GfReport | null) => [number, number][],
  ): HTimeWindow[] => {
    const out: HTimeWindow[] = [];
    const total = cnfine.reduce((n, w) => n + Math.max(0, w.end - w.start), 0);
    let done = 0;
    for (const w of cnfine) {
      const span = Math.max(0, w.end - w.start);
      const before = done;
      const scoped: GfReport | null = report?.onProgress || report?.shouldBail
        ? {
            onProgress: report.onProgress
              ? (fraction: number, pass: number) =>
                  report.onProgress!(total > 0 ? (before + fraction * span) / total : fraction, pass)
              : undefined,
            shouldBail: report.shouldBail,
          }
        : null;
      out.push(...windows(find(w.start, w.end, scoped)));
      done += span;
    }
    return out;
  };

  return {
    frames,

    async furnish(source) {
      if (source.type === 'buffer') {
        const bytes = new Uint8Array(source.data);
        frames.furnish(source.filename.split('/').pop()!, bytes);
        return;
      }
      if (source.type === 'url') {
        const res = await fetch(source.url);
        if (!res.ok) throw new SpiceError(`furnish: fetch of ${source.url} failed (${res.status})`);
        frames.furnish(kernelNameFromUrl(source.url), new Uint8Array(await res.arrayBuffer()));
        return;
      }
      throw new SpiceError(
        "furnish: the frames tier takes kernel bytes, not paths; the host layer reads storage (KernelSource type 'file' is not supported by the heritage adapter)",
      );
    },
    unload(filename) {
      frames.unload(filename);
    },
    clear() {
      for (const n of frames.furnishedNames()) frames.unload(n);
    },
    totalLoaded() {
      return bindings.ktotal('ALL');
    },

    str2et(timeString) {
      return frames.toEt(timeString);
    },
    et2utc(et, format, precision) {
      return bindings.et2utc(et, format, precision);
    },
    utc2et(utcString) {
      // CSPICE owns parsing on this path, including ISO UTC with a trailing Z.
      return bindings.utc2et(utcString);
    },
    et2lst(et, bodyId, longitude, type) {
      return bindings.et2lst(et, bodyId, longitude, type);
    },
    timout(et, pictur) {
      return bindings.timout(et, pictur);
    },
    unitim(epoch, insys, outsys) {
      return bindings.unitim(epoch, insys, outsys);
    },

    spkpos(target, et, frame, abcorr, observer) {
      // The true spkpos_c, not a spkezr projection: the two CSPICE entry
      // points can differ in the last bits under corrections, and the
      // adapter must be bit-faithful to the heritage call it replaces.
      const s = bindings.spkpos(target, et, frame, abcorr, observer);
      return { position: vec(s.position), lightTime: s.lightTime };
    },
    spkezr(target, et, frame, abcorr, observer) {
      return stateAt(target, et, frame, abcorr, observer);
    },

    pxform(from, to, et) {
      return [...frames.chain(from, to, et).rotation] as HMat3;
    },
    sxform(from, to, et) {
      return [...bindings.sxform(from, to, et)];
    },
    frmnam(frcode) {
      const name = bindings.frmnam(frcode);
      return name === '' ? null : name;
    },
    namfrm(frname) {
      const code = bindings.namfrm(frname);
      return code === 0 ? null : code;
    },
    cidfrm() {
      throw new SpiceError(
        'cidfrm is not in the CSPICE WASM export allowlist; extend it deliberately if a caller appears',
      );
    },

    sincpt(method, target, et, fixref, abcorr, observer, dref, dvec) {
      const r = bindings.sincpt(method, target, et, fixref, abcorr, observer, dref, {
        x: dvec[0],
        y: dvec[1],
        z: dvec[2],
      });
      return { point: vec(r.point), found: r.found, trgepc: r.trgepc, srfvec: vec(r.srfvec) };
    },
    subpnt(method, target, et, fixref, abcorr, observer) {
      const r = bindings.subpnt(method, target, et, fixref, abcorr, observer);
      const p = r.point;
      return {
        point: vec(p),
        altitude: Math.hypot(r.srfvec.x, r.srfvec.y, r.srfvec.z),
        longitude: Math.atan2(p.y, p.x),
        latitude: Math.atan2(p.z, Math.hypot(p.x, p.y)),
      };
    },
    subslr(method, target, et, fixref, abcorr, observer) {
      const r = bindings.subslr(method, target, et, fixref, abcorr, observer);
      const p = r.point;
      return {
        point: vec(p),
        altitude: Math.hypot(r.srfvec.x, r.srfvec.y, r.srfvec.z),
        longitude: Math.atan2(p.y, p.x),
        latitude: Math.atan2(p.z, Math.hypot(p.x, p.y)),
      };
    },
    ilumin(method, target, et, fixref, abcorr, observer, spoint) {
      const r = bindings.ilumin(method, target, et, fixref, abcorr, observer, {
        x: spoint[0],
        y: spoint[1],
        z: spoint[2],
      });
      return { phaseAngle: r.phase, solarIncidence: r.incidence, emission: r.emission };
    },
    phaseq(et, target, illuminator, observer, abcorr) {
      return bindings.phaseq(et, target, illuminator, observer, abcorr);
    },
    oscelt(state, et, mu) {
      return bindings.oscelt(
        {
          position: { x: state[0], y: state[1], z: state[2] },
          velocity: { x: state[3], y: state[4], z: state[5] },
        },
        et,
        mu,
      );
    },
    conics(elements, et) {
      const s = bindings.conics(elements, et);
      return [s.position.x, s.position.y, s.position.z, s.velocity.x, s.velocity.y, s.velocity.z];
    },
    bodvcd(bodyId, item) {
      return bindings.bodvcd(bodyId, item);
    },
    bodvrd(body, item) {
      return bindings.bodvrd(body, item);
    },
    bodc2n(code) {
      return bindings.bodc2n(code);
    },
    bodn2c(name) {
      return bindings.bodn2c(name);
    },

    gfposc(target, frame, abcorr, observer, crdsys, coord, relate, refval, adjust, step, cnfine, report) {
      return overCnfine(cnfine, report, (start, stop, r) =>
        r
          ? bindings.gfposcReporting(
              target, frame, abcorr as AberrationCorrection, observer,
              crdsys, coord, relate, refval, adjust, step, start, stop, r,
            )
          : bindings.gfposc(
              target, frame, abcorr as AberrationCorrection, observer,
              crdsys, coord, relate, refval, adjust, step, start, stop,
            ),
      );
    },
    gfsep(target1, shape1, frame1, target2, shape2, frame2, abcorr, observer, relate, refval, adjust, step, cnfine, report) {
      return overCnfine(cnfine, report, (start, stop, r) =>
        r
          ? bindings.gfsepReporting(
              target1, shape1, frame1, target2, shape2, frame2,
              abcorr as AberrationCorrection, observer, relate, refval, adjust, step, start, stop, r,
            )
          : bindings.gfsep(
              target1, shape1, frame1, target2, shape2, frame2,
              abcorr as AberrationCorrection, observer, relate, refval, adjust, step, start, stop,
            ),
      );
    },
    gfpa(target, illuminator, abcorr, observer, relate, refval, adjust, step, cnfine, report) {
      return overCnfine(cnfine, report, (start, stop, r) => {
        const found = bindings.gfpa(target, illuminator, abcorr as AberrationCorrection, observer, relate, refval, adjust, step, start, stop);
        r?.onProgress?.(1, 1);
        return found;
      });
    },
    gfoclt(occtyp, front, fshape, fframe, back, bshape, bframe, abcorr, observer, step, cnfine, report) {
      return overCnfine(cnfine, report, (start, stop, r) =>
        r
          ? bindings.gfocltReporting(
              occtyp, front, fshape, fframe, back, bshape, bframe,
              abcorr as AberrationCorrection, observer, step, start, stop, r,
            )
          : bindings.gfoclt(
              occtyp, front, fshape, fframe, back, bshape, bframe,
              abcorr as AberrationCorrection, observer, step, start, stop,
            ),
      );
    },
    gfdist(target, abcorr, observer, relate, refval, adjust, step, cnfine, report) {
      if (adjust !== 0) {
        throw new SpiceError(
          'gfdist: the cspice-wasm wrapper does not carry the adjust parameter; extend it deliberately if a nonzero adjust caller appears',
        );
      }
      return overCnfine(cnfine, report, (start, stop, r) =>
        r
          ? bindings.gfdistReporting(target, abcorr as AberrationCorrection, observer, relate, refval, step, start, stop, r)
          : bindings.gfdist(target, abcorr as AberrationCorrection, observer, relate, refval, step, start, stop),
      );
    },

    spkcov(idcode) {
      const raw: [number, number][] = [];
      for (const name of frames.furnishedNames()) {
        if (!/\.bsp$/i.test(name)) continue;
        raw.push(...bindings.spkCoverage(name, idcode));
      }
      return mergeWindows(raw);
    },
    spkobj(filename) {
      return bindings.spkObjects(filename);
    },

    /**
     * One file's coverage, unioned over every body it carries.
     *
     * The transpose of `spkcov`, which asks about one body across every loaded
     * file. This asks whether a *file* is worth loading at all, which is a
     * question `spkcov` cannot answer: a search confined to a window can only
     * be served by segments covering it, so a file whose coverage misses the
     * window need not be furnished into a worker at all.
     */
    spkFileCoverage(filename) {
      const raw: [number, number][] = [];
      for (const body of bindings.spkObjects(filename)) {
        raw.push(...bindings.spkCoverage(filename, body));
      }
      return mergeWindows(raw);
    },

    spkSegments() {
      return bindings.loadedSpkSegments();
    },

    /**
     * When attitude is available for a CK structure, unioned across every
     * loaded C-kernel -- the `spkcov` of orientation.
     *
     * The asymmetry this removes: without it a caller could say when a position
     * is available and could only discover the absence of an orientation one
     * epoch at a time, by asking and being told no. A window list is what turns
     * "attitude unavailable" from a dead end into an answer ("not here; here").
     *
     * Every semantic choice is `ckcov_c`'s. The loaded CKs are the ones CSPICE
     * reports for the 'CK' kind, not the ones whose names end in `.bc`; segment
     * versus interval coverage, the tolerance, the angular-velocity filter and
     * the SCLK the TDB conversion runs through (`ckmeta_c`, which honours a
     * `CK_<id>_SCLK` pool assignment) are all resolved inside CSPICE. The
     * adapter only reshapes the pairs into the `HTimeWindow` objects this
     * surface returns.
     */
    ckcov(idcode, options) {
      return bindings
        .ckCoverageAll(idcode, options)
        .map(([start, end]) => ({ start, end }));
    },

    ckFileCoverage(filename, idcode, options) {
      return bindings.ckCoverage(filename, idcode, options).map(([start, end]) => ({ start, end }));
    },

    /** The CK structure ids a furnished C-kernel carries (ckobj). */
    ckobj(filename) {
      return bindings.ckObjects(filename);
    },

    ckSegments(filename) {
      return bindings.ckSegments(filename);
    },
    kernelType(filename) {
      return bindings.kernelType(filename);
    },

    frameInfo(name) {
      const id = bindings.namfrm(name);
      if (id === 0) return null;
      const info = bindings.frinfo(id);
      return info ? { id, ...info } : null;
    },

    ckSources(idcode, options) {
      return bindings.loadedCkSources(idcode, options).map(({ file, windows }) => ({
        kernel: file,
        coverage: windows.map(([start, end]) => ({ start, end })),
      }));
    },

    spkSourceIndex() {
      const byBody = new Map<number, Map<string, [number, number][]>>();
      for (const seg of bindings.loadedSpkSegments()) {
        let byFile = byBody.get(seg.body);
        if (!byFile) byBody.set(seg.body, byFile = new Map());
        const windows = byFile.get(seg.file) ?? [];
        windows.push([seg.start, seg.end]);
        byFile.set(seg.file, windows);
      }
      const index = new Map<number, HKernelCoverage[]>();
      for (const [body, byFile] of byBody) {
        index.set(body, [...byFile].map(([kernel, windows]) => ({ kernel, coverage: mergeWindows(windows) })));
      }
      return index;
    },

    getfov(instId, maxBounds = 20) {
      const r = bindings.getfov(instId, maxBounds);
      return {
        // getfov_c returns exactly these shape words; the wrapper types them
        // loosely as string, so the adapter narrows to the heritage union.
        shape: r.shape as HFovShape,
        frame: r.frame,
        boresight: vec(r.boresight),
        bounds: r.bounds.map(vec),
      };
    },
    readDsk(name, bytes) {
      return bindings.readDsk(name, bytes);
    },
    fovray() {
      throw new SpiceError(
        'fovray is not in the CSPICE WASM export allowlist; extend it deliberately if a caller appears',
      );
    },
    fovtrg() {
      throw new SpiceError(
        'fovtrg is not in the CSPICE WASM export allowlist; extend it deliberately if a caller appears',
      );
    },

    mxv(m, v) {
      return [
        m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
        m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
        m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
      ];
    },
    mtxv(m, v) {
      return [
        m[0] * v[0] + m[3] * v[1] + m[6] * v[2],
        m[1] * v[0] + m[4] * v[1] + m[7] * v[2],
        m[2] * v[0] + m[5] * v[1] + m[8] * v[2],
      ];
    },
    vcrss(a, b) {
      return [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
      ];
    },
    vnorm(v) {
      return Math.hypot(v[0], v[1], v[2]);
    },
    vdot(a, b) {
      return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    },
    vsep(a, b) {
      const na = Math.hypot(a[0], a[1], a[2]);
      const nb = Math.hypot(b[0], b[1], b[2]);
      if (na === 0 || nb === 0) return 0;
      const d = (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (na * nb);
      return Math.acos(Math.min(1, Math.max(-1, d)));
    },
    vhat(v) {
      const n = Math.hypot(v[0], v[1], v[2]);
      return n === 0 ? [0, 0, 0] : [v[0] / n, v[1] / n, v[2] / n];
    },
    vsub(a, b) {
      return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
    },
    vadd(a, b) {
      return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
    },
    vscl(s, v) {
      return [s * v[0], s * v[1], s * v[2]];
    },
    recrad(rectan) {
      const range = Math.hypot(rectan[0], rectan[1], rectan[2]);
      if (range === 0) return { range: 0, ra: 0, dec: 0 };
      let ra = Math.atan2(rectan[1], rectan[0]);
      if (ra < 0) ra += 2 * Math.PI;
      return { range, ra, dec: Math.asin(rectan[2] / range) };
    },
  };
}
