import type { DataProvenance } from '../plugins/PluginData.js';
import { archiveSpans, ANALYTIC_INVENTORY, subtractCoverage, type CoverageInventory } from '../coverage-inventory.js';
import type { SpiceInstance } from '../spice-injection.js';
import { StateUnavailableError, intersectCoverage, kernelsAround, unionCoverage, type CoverageInterval, type KernelCandidate, type KernelCoverage, type StateAvailability } from '../availability.js';
import { kernelArchiveOf, kernelSourcesOf, type ArchiveIndex, type KernelArchiveProvider } from '../kernel-sources.js';
import { resolveCkStructure, isAnalyticFrame, frameInfoOf, type CkResolution } from '../frame-metadata.js';
import { spiceFrameGeneration } from '../trajectories/SpiceTrajectory.js';
import type {
  InertialFrameName,
  Quaternion,
  RotationModel,
} from './RotationModel.js';

/** Options a catalog can add to a SPICE rotation. */
export interface SpiceRotationOptions {
  /**
   * Override for the CK structure whose coverage governs this attitude. Not
   * needed for a CK frame: its structure is read from the frame definition
   * (`frinfo`). Use it only where the definition cannot settle it, such as a
   * TK frame mounted on a CK frame. Never inferred from the frame name.
   */
  readonly ckId?: number;
  /** The catalog's declared product classification, if it states one. */
  readonly classification?: DataProvenance['classification'];
}

export class SpiceRotation implements RotationModel {
  /** The inertial frame the rotation is sourced FROM. Same value as the
   *  `inertialFrame` constructor arg — exposed under the standard
   *  `RotationModel.sourceFrame` name so consumers can compose frames
   *  without caring whether the body is Spice- or Builtin-driven. */
  readonly sourceFrame: InertialFrameName;

  constructor(
    private readonly spice: SpiceInstance,
    /** The SPICE body-fixed frame the rotation goes TO. Public so a consumer
     *  holding geometry stated in a named frame (a DSK) can check it matches,
     *  and so geometry meant to sit on the body as it is drawn (observation
     *  footprints) is computed in this same frame. */
    readonly bodyFixedFrame: string,
    private readonly inertialFrame: string = 'ECLIPJ2000',
    /** Frame to use where `bodyFixedFrame` cannot be resolved — a CK frame
     *  outside its coverage. An articulated part's fixed "zero" frame is the
     *  usual choice (a solar array's ROS_SA+Y_ZERO), so the part sits in its
     *  rest pose through a gap rather than in whatever pose it last had. */
    readonly fallbackFrame?: string,
    readonly coverage?: readonly CoverageInterval[],
    private readonly options: SpiceRotationOptions = {},
  ) {
    this.sourceFrame = inertialFrame;
    this.poolGeneration = spiceFrameGeneration(spice);
  }

  private readonly poolGeneration: { readonly current: number };
  private structureGeneration = -1;
  private resolution: CkResolution = { kind: 'unknown', why: 'unsupported' };
  /** Whether the frame's definition makes it a closed-form model (see `isAnalyticFrame`). */
  private analyticFrame = false;
  private ckGeneration = -1;
  private ckCoverage: readonly CoverageInterval[] | undefined;
  private ckKernels: readonly KernelCoverage[] | undefined;
  /** Why `ckKernels` is what it is: read from SPICE, no engine to ask, or the read failed. */
  private ckLookup: 'read' | 'unsupported' | { failed: string } = 'unsupported';

  /**
   * How this attitude's CK structure was found, for the pool as it is now: a
   * catalog override, the frame's own definition, or not at all (with why).
   */
  get ckResolution(): CkResolution {
    this.resolveStructure();
    return this.resolution;
  }

  /** The CK structure this attitude's coverage is read from: the override, else the frame definition's. */
  get ckId(): number | undefined {
    this.resolveStructure();
    return this.resolution.kind === 'ck' ? this.resolution.structure : undefined;
  }

  /**
   * The loaded C-kernels carrying this attitude's CK structure, each with its
   * own windows, as SPICE reports them for the pool as it is now. Undefined
   * when the structure is unknown or the engine cannot name kernels.
   */
  get kernels(): readonly KernelCoverage[] | undefined {
    this.queryCk();
    return this.ckKernels;
  }

  /**
   * The windows this attitude is evaluable in: the catalog's declared
   * coverage when it states one; else, for a streamed source whose index is
   * complete for this structure, what the whole source covers, loaded or not;
   * else `ckcov` of the loaded C-kernels.
   */
  get effectiveCoverage(): readonly CoverageInterval[] | undefined {
    if (this.coverage) return this.coverage;
    const index = this.archiveIndex();
    if (index?.complete) return index.coverage;
    this.queryCk();
    // No loaded CK carrying the structure is not a window of nothing: the
    // kernel may still be on its way, so pxform stays the judge.
    return this.ckCoverage?.length ? this.ckCoverage : undefined;
  }

  /** Re-read the CK structure when the pool changes: a frame kernel may have arrived. */
  private resolveStructure(): void {
    if (this.structureGeneration === this.poolGeneration.current) return;
    this.structureGeneration = this.poolGeneration.current;
    const explicit = this.options.ckId;
    this.resolution = explicit !== undefined ? { kind: 'ck', structure: explicit } : resolveCkStructure(this.spice, this.bodyFixedFrame);
    this.analyticFrame = this.resolution.kind === 'not-ck' && isAnalyticFrame(frameInfoOf(this.spice, this.bodyFixedFrame));
  }

  private queryCk(): void {
    if (this.ckGeneration === this.poolGeneration.current) return;
    this.ckGeneration = this.poolGeneration.current;
    this.ckCoverage = undefined;
    this.ckKernels = undefined;
    this.ckLookup = 'unsupported';
    const ckId = this.ckId;
    const sources = kernelSourcesOf(this.spice);
    if (ckId === undefined || !sources) return;
    try {
      const kernels = sources.ckSources(ckId);
      this.ckKernels = kernels.length ? kernels : undefined;
      this.ckCoverage = unionCoverage(kernels.flatMap(k => k.coverage));
      this.ckLookup = 'read';
    } catch (err) {
      // A coverage query that fails leaves the attitude to pxform, as before,
      // and is never reported as "no C-kernel carries it".
      this.ckLookup = { failed: err instanceof Error ? err.message : String(err) };
    }
  }

  private indexCache: { archive: KernelArchiveProvider; ckId: number; index: ArchiveIndex | undefined } | undefined;

  /**
   * For a streamed source, its offline index for this structure, held per
   * archive and structure (the index is static; residency is read live).
   * Undefined for an eager pool, an unknown structure, or a structure the
   * source does not index (the loaded pool then decides).
   */
  private archiveIndex(): ArchiveIndex | undefined {
    const archive = kernelArchiveOf(this.spice);
    if (!archive) return undefined;
    const ckId = this.ckId;
    if (ckId === undefined) return undefined;
    const cached = this.indexCache;
    if (cached && cached.archive === archive && cached.ckId === ckId) return cached.index;
    let index: ArchiveIndex | undefined;
    try { index = archive.ckIndex(ckId); } catch { index = undefined; }
    this.indexCache = { archive, ckId, index };
    return index;
  }

  /**
   * What the source says about `et` before SPICE is asked. Nothing for an
   * eager pool, an unindexed structure, or an epoch whose covering kernels are
   * all resident: SPICE's answer stands. A fault when covering kernels are not
   * all here (a lower-priority file could answer with a plausible wrong
   * attitude meanwhile), and a source gap only when the index is complete;
   * a partial index leaves an uncovered epoch to SPICE.
   */
  private sourceFault(et: number, display = false): { gap: boolean; fault: StateAvailability } | undefined {
    const index = this.archiveIndex();
    if (!index) return undefined;
    const readiness = index.readinessAt(et);
    if (readiness === 'resident') return undefined;
    // What the scene draws asks for its data: without this, the fault comes
    // before the pxform that would have asked, and a part nobody else needs
    // stays hidden for good. A readout or a coverage read never loads.
    if (display && (readiness === 'absent' || readiness === 'pending')) index.request?.(et);
    if (readiness === 'uncovered') {
      if (!index.complete) return undefined;
      const fault = this.outsideCoverage(et, index.coverage, false);
      return { gap: true, fault: { ...fault, kernels: index.candidatesAt(et) } };
    }
    const reason = readiness === 'pending' ? 'pending' : readiness === 'absent' ? 'not-loaded' : 'load-failed';
    return {
      gap: false,
      fault: {
        available: false,
        reason,
        message: reason === 'pending' ? `${this.bodyFixedFrame} pointing is loading.`
          : reason === 'not-loaded' ? `${this.bodyFixedFrame} pointing for this time is not loaded.`
          : `${this.bodyFixedFrame} pointing kernels failed to load.`,
        epoch: et,
        ...(index.complete ? { coverage: index.coverage } : {}),
        kernels: index.candidatesAt(et),
      },
    };
  }

  /** The fault for an epoch outside `coverage`, with everything that explains it. */
  private outsideCoverage(et: number, coverage: readonly CoverageInterval[], declared: boolean): StateAvailability {
    const what = declared ? 'declared pointing coverage' : 'CK coverage';
    const reason = coverage.length === 0 ? 'gap'
      : et < coverage[0].start ? 'before-coverage'
        : et > coverage[coverage.length - 1].end ? 'after-coverage' : 'gap';
    const message = coverage.length === 0 ? `No ${what} for ${this.bodyFixedFrame}.`
      : reason === 'before-coverage' ? `Before ${this.bodyFixedFrame} ${what}.`
        : reason === 'after-coverage' ? `After ${this.bodyFixedFrame} ${what}.`
          : `In a gap in ${this.bodyFixedFrame} ${what}.`;
    return { available: false, reason, message, coverage, epoch: et, ...this.kernelsField(et) };
  }

  /**
   * The C-kernels around `et` (see `KernelCandidate`): candidates for a fault,
   * never a claim about which segment SPICE evaluated.
   */
  private kernelsField(et: number): { kernels?: readonly KernelCandidate[] } {
    this.queryCk();
    const kernels = this.ckKernels ? kernelsAround(this.ckKernels, et) : [];
    return kernels.length ? { kernels } : {};
  }

  /**
   * Whether `rotationAt(et)` has an attitude, and why not: the window it falls
   * outside, the epoch, and the C-kernels around it. An attitude shown in the
   * fallback frame is available with `fallbackFrame` set. A frame SPICE does
   * not know, or any other failure that is not a coverage question, is
   * `error`, with SPICE's text in `diagnostic`.
   */
  availabilityAt(et: number): StateAvailability {
    let fallback: boolean;
    try {
      fallback = this.evaluate(et).fallback;
    } catch (err) {
      if (err instanceof StateUnavailableError) return err.availability;
      return {
        available: false, reason: 'error', epoch: et,
        message: `${this.bodyFixedFrame} attitude could not be evaluated.`,
        diagnostic: err instanceof Error ? err.message : String(err),
      };
    }
    // A fallback answer is not the primary attitude: it claims none of its coverage.
    if (fallback) return { available: true, epoch: et, fallbackFrame: this.fallbackFrame, message: `No ${this.bodyFixedFrame} attitude here; shown in ${this.fallbackFrame}.` };
    const coverage = this.effectiveCoverage;
    return { available: true, epoch: et, ...(coverage ? { coverage } : {}) };
  }

  /** Declared pointing coverage when the catalog gives it; otherwise undetermined (never sampled). */
  /**
   * The attitude's coverage for the timeline, from metadata only: the
   * catalog's declared windows; else the loaded C-kernels carrying this
   * structure (held), plus, in a streamed scene, what this structure's own
   * archive index covers but isn't loaded (not loaded). A complete index
   * proves the rest is a gap; otherwise the rest is undetermined.
   */
  coverageInventory(): CoverageInventory {
    const classification = this.options.classification;
    const extra = { sourceId: `spice:${this.bodyFixedFrame}`, ...(classification ? { classification } : {}) };
    this.resolveStructure();
    // An inertial frame is a fixed transform, and a text-PCK body-fixed frame
    // (IAU_SATURN) evaluates its rotation elements: both at any time, with no
    // data to load. A binary-PCK frame (MOON_PA_DE421) has finite segments
    // and is not analytic: its coverage stays undetermined here (#344 Dec 27).
    if (!this.coverage && this.analyticFrame) return ANALYTIC_INVENTORY;
    this.queryCk();
    const loaded = this.ckCoverage ?? [];
    const index = this.archiveIndex();
    const revision = `ck:${this.coverage ? 'declared:' : ''}${this.poolGeneration.current}`;
    if (this.coverage) {
      // The catalog's windows say where pointing should be, not that it is
      // loaded: inside them, held CK data is held, what the archive index
      // has unloaded is not loaded (or loading), and the rest is declared only.
      const declared = this.coverage;
      const held = intersectCoverage(declared, loaded);
      const indexed = index ? intersectCoverage(declared, index.coverage) : undefined;
      const known = archiveSpans(held, indexed, index?.requestedCoverage?.(), extra, index);
      const rest = subtractCoverage(declared, unionCoverage([...held, ...(indexed ?? [])]))
        .map(w => ({ start: w.start, end: w.end, state: 'declared' as const, sourceId: extra.sourceId }));
      return { basis: 'declared', revision, spans: [...known, ...rest].sort((x, y) => x.start - y.start), ...this.fallbackField() };
    }
    // An eager pool with a known CK structure: the loaded CKs are everything.
    const eager = !kernelArchiveOf(this.spice) && this.ckLookup === 'read';
    if (!loaded.length && !index) return { basis: eager ? 'complete' : 'undetermined', revision, spans: [], ...this.fallbackField() };
    const spans = archiveSpans(loaded, index?.coverage, index?.requestedCoverage?.(), extra, index);
    return { basis: eager || index?.complete ? 'complete' : 'declared', revision, spans, ...this.fallbackField() };
  }

  private fallbackField(): { fallbackFrame?: string } {
    return this.fallbackFrame ? { fallbackFrame: this.fallbackFrame } : {};
  }

  rotationAt(et: number): Quaternion {
    return this.evaluate(et, true).q;
  }

  /** The attitude at `et`, and whether it came from the fallback frame. */
  private evaluate(et: number, display = false): { q: Quaternion; fallback: boolean } {
    const declared = this.coverage !== undefined;
    const source = declared ? undefined : this.sourceFault(et, display);
    if (source?.gap && this.fallbackFrame) {
      return { q: rotationMatrixToQuaternion(this.spice.pxform(this.inertialFrame, this.fallbackFrame, et)), fallback: true };
    }
    if (source) throw new StateUnavailableError(source.fault);
    const coverage = this.effectiveCoverage;
    if (coverage && !coverage.some(({ start, end }) => et >= start && et <= end)) {
      if (this.fallbackFrame) {
        return { q: rotationMatrixToQuaternion(this.spice.pxform(this.inertialFrame, this.fallbackFrame, et)), fallback: true };
      }
      throw new StateUnavailableError(this.outsideCoverage(et, coverage, declared));
    }
    try {
      return { q: rotationMatrixToQuaternion(this.spice.pxform(this.inertialFrame, this.bodyFixedFrame, et)), fallback: false };
    } catch (err) {
      if (declared) throw err;
      if (this.fallbackFrame) {
        if (!isMissingCkLink(err)) throw err;
        return { q: rotationMatrixToQuaternion(this.spice.pxform(this.inertialFrame, this.fallbackFrame, et)), fallback: true };
      }
      if (!isCoverageGap(err)) throw err;
      // Inside the segment windows (or with none known): SPICE found no
      // pointing here, e.g. between a segment's interpolation intervals.
      this.queryCk();
      const lookup = this.ckLookup;
      const ckId = this.ckId;
      const noCk = ckId !== undefined && lookup === 'read' && !this.ckKernels;
      const lookupFailed = ckId !== undefined && typeof lookup === 'object';
      throw new StateUnavailableError({
        available: false,
        reason: 'gap',
        message: noCk ? `No loaded C-kernel carries CK structure ${ckId} for ${this.bodyFixedFrame}.`
          : lookupFailed ? `No ${this.bodyFixedFrame} attitude at this epoch; which C-kernels carry CK structure ${ckId} could not be read.`
            : `No ${this.bodyFixedFrame} attitude at this epoch.`,
        diagnostic: [
          err instanceof Error ? err.message : String(err),
          ...(lookupFailed ? [lookup.failed] : []),
          ...(this.resolution.kind === 'unknown' && this.resolution.why === 'lookup-failed' && this.resolution.detail ? [this.resolution.detail] : []),
        ].join(' | '),
        epoch: et,
        ...(coverage ? { coverage } : {}),
        ...this.kernelsField(et),
      });
    }
  }
}

/** SPICE's "insufficient information to transform" -- a frame with no data at the epoch, not a misconfiguration. */
function isCoverageGap(err: unknown): boolean {
  const e = err as { message?: string; shortMessage?: string } | null;
  return /NOFRAMECONNECT/.test(e?.shortMessage ?? '') || /insufficient information available to transform/i.test(e?.message ?? '');
}

function isMissingCkLink(error: unknown): boolean {
  return error instanceof Error && 'shortMessage' in error &&
    error.shortMessage === 'SPICE(NOFRAMECONNECT)' && error.message.includes('is a CK frame;');
}

function rotationMatrixToQuaternion(m: [number, number, number, number, number, number, number, number, number]): Quaternion {
  // m is row-major 3x3: [m00, m01, m02, m10, m11, m12, m20, m21, m22]
  const [m00, m01, m02, m10, m11, m12, m20, m21, m22] = m;
  const trace = m00 + m11 + m22;

  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1.0);
    return [0.25 / s, (m21 - m12) * s, (m02 - m20) * s, (m10 - m01) * s];
  } else if (m00 > m11 && m00 > m22) {
    const s = 2.0 * Math.sqrt(1.0 + m00 - m11 - m22);
    return [(m21 - m12) / s, 0.25 * s, (m01 + m10) / s, (m02 + m20) / s];
  } else if (m11 > m22) {
    const s = 2.0 * Math.sqrt(1.0 + m11 - m00 - m22);
    return [(m02 - m20) / s, (m01 + m10) / s, 0.25 * s, (m12 + m21) / s];
  } else {
    const s = 2.0 * Math.sqrt(1.0 + m22 - m00 - m11);
    return [(m10 - m01) / s, (m02 + m20) / s, (m12 + m21) / s, 0.25 * s];
  }
}
