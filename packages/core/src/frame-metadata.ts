/**
 * Which CK structure, if any, a SPICE frame's attitude is read from (#43):
 * what lets an out-of-coverage attitude name its coverage and C-kernels for
 * every CK-backed rotation by default, rather than for catalogs that repeat
 * the structure id by hand.
 *
 * A narrow consumer-owned contract, like `KernelSourceProvider`: it is not
 * added to `SpiceInstance`, and the heritage adapter satisfies it with
 * CSPICE's own `namfrm`/`frinfo`. The answer is the frame definition in the
 * pool as it is now, never a guess from the frame's name.
 */

/** A frame's definition as SPICE holds it (`frinfo`). */
export interface FrameInfo {
  readonly id: number;
  readonly center: number;
  /** 1 inertial, 2 PCK, 3 CK, 4 TK, 5 dynamic, 6 switch. */
  readonly frameClass: number;
  /** The class's own id: for a CK frame (class 3), its CK structure. */
  readonly classId: number;
}

export interface FrameMetadataProvider {
  /** The frame's definition, or null when the pool does not define it. May throw when the engine cannot read it. */
  frameInfo(name: string): FrameInfo | null;
}

/** The engine's {@link FrameMetadataProvider}, when it has one. */
export function frameMetadataOf(engine: unknown): FrameMetadataProvider | undefined {
  const e = engine as Partial<FrameMetadataProvider> | null | undefined;
  return e && typeof e.frameInfo === 'function' ? e as FrameMetadataProvider : undefined;
}

/**
 * Where a frame's attitude comes from, as far as its definition says.
 *
 * - `ck`: a CK frame; its attitude is CK structure `structure`.
 * - `not-ck`: inertial, PCK or a frame with no CK in its definition.
 * - `unknown`: the definition cannot settle it: the frame is not (yet)
 *   defined, it is a TK, dynamic or switch frame whose dependencies are not
 *   resolved here, the engine cannot read frame metadata, or the read failed.
 *   Nothing is inferred in that case.
 */
export type CkResolution =
  | { readonly kind: 'ck'; readonly structure: number }
  | { readonly kind: 'not-ck'; readonly frameClass: number }
  | { readonly kind: 'unknown'; readonly why: 'undefined-frame' | 'derived-frame' | 'unsupported' | 'lookup-failed'; readonly detail?: string };

/** SPICE frame classes (frinfo): inertial and PCK body-fixed. */
export const INERTIAL_FRAME_CLASS = 1;
/** SPICE frame class of a PCK body-fixed frame (IAU_SATURN): orientation from the PCK's rotation elements. */
export const PCK_FRAME_CLASS = 2;
const INERTIAL = INERTIAL_FRAME_CLASS;
const PCK = PCK_FRAME_CLASS;
const CK = 3;

/**
 * Whether a frame's orientation is a closed-form model that evaluates at any
 * time with no data to load, from its definition alone (#344 Dec 27): an
 * inertial frame, or a PCK frame whose class id is its own center body (the
 * text PCK rotation elements of IAU_SATURN, IAU_MOON). A PCK frame with any
 * other class id reads a binary PCK (MOON_PA_DE421, ITRF93), whose segments
 * have finite coverage: that is never analytic, and one good evaluation does
 * not make it so. Anything else is not settled here.
 */
export function isAnalyticFrame(info: FrameInfo | null | undefined): boolean {
  if (!info) return false;
  if (info.frameClass === INERTIAL) return true;
  return info.frameClass === PCK && info.classId === info.center;
}

/** The frame's definition, or null when the engine has none or cannot read it. */
export function frameInfoOf(engine: unknown, frame: string): FrameInfo | null {
  try {
    return frameMetadataOf(engine)?.frameInfo(frame) ?? null;
  } catch {
    return null;
  }
}

/** Resolve `frame`'s CK structure from the pool's frame definitions. */
export function resolveCkStructure(engine: unknown, frame: string): CkResolution {
  const metadata = frameMetadataOf(engine);
  if (!metadata) return { kind: 'unknown', why: 'unsupported' };
  let info: FrameInfo | null;
  try {
    info = metadata.frameInfo(frame);
  } catch (err) {
    return { kind: 'unknown', why: 'lookup-failed', detail: err instanceof Error ? err.message : String(err) };
  }
  if (!info) return { kind: 'unknown', why: 'undefined-frame' };
  if (info.frameClass === CK) return { kind: 'ck', structure: info.classId };
  if (info.frameClass === INERTIAL || info.frameClass === PCK) return { kind: 'not-ck', frameClass: info.frameClass };
  // TK, dynamic and switch frames can sit on a CK frame; following them needs
  // pool reads this contract does not make, so they stay unknown.
  return { kind: 'unknown', why: 'derived-frame' };
}
