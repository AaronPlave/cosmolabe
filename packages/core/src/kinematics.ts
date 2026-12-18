import type { Body } from './Body.js';
import type { InertialFrameName, Quaternion, RotationModel } from './rotations/RotationModel.js';
import { BODY_FIXED, DEFAULT_FRAMES, type FrameRegistry } from './frames/FrameRegistry.js';
import { mat3ToQuat, mat3Vec } from './frames/mat3.js';
import { CompositeTrajectory } from './trajectories/CompositeTrajectory.js';
import { StateUnavailableError, intersectCoverage, shrinkCoverage, type StateAvailability, type StateDependency } from './availability.js';

/**
 * Frame-aware kinematics: the low-level primitives (frame alignment,
 * quaternion composition) and the two body-fixed geometry functions built on
 * them, `subPointOf` and `bodyFixedVelocityMagnitudeOf`. Both used to be
 * methods on `Universe`, which they needed only for a name → body lookup;
 * they take that lookup as an argument instead, so the geometry is reachable
 * without a universe and new helpers land here rather than on the model.
 *
 * Frame conversions go through the frame registry (`frames/FrameRegistry.ts`).
 * The stateless helpers here use `DEFAULT_FRAMES` — the built-in inertial and
 * Earth frames, no SPICE, no bodies — so SPICE-named and body-fixed frames
 * (`IAU_MOON`, `MOON_ME`, etc.) flow through unchanged: the position is assumed
 * to already be in the rotation's source frame, which is the common case for
 * SPICE-driven bodies whose trajectory shares the rotation's inertialFrame.
 * `Universe.frames` resolves those too.
 */

// The one Vec3 of the tree, from the SPICE interface core is written against.
export type { Vec3 } from './spice-injection.js';
import type { RotationMatrix, Vec3 } from './spice-injection.js';

/** Rotate a vector from one named frame to another, through the built-in
 *  frame registry (`DEFAULT_FRAMES`): every inertial frame it defines —
 *  EclipticJ2000 / ECLIPJ2000, EquatorJ2000 / J2000 / EME2000 / ICRF, B1950,
 *  GALACTIC — and, when `et` is given, the time-dependent Earth frames (TEME,
 *  MOD, TOD, ITRF).
 *
 *  Frames it cannot resolve pass through unchanged: SPICE-named, declared and
 *  body-fixed frames need the registry that knows them — pass
 *  `universe.frames` as `frames` — and a time-dependent frame needs `et`. That lets
 *  callers thread the function unconditionally without per-frame dispatch. */
export function alignPositionToFrame(
  pos: Vec3,
  sourceFrame: InertialFrameName,
  targetFrame: InertialFrameName,
  et?: number,
  frames: FrameRegistry = DEFAULT_FRAMES,
): Vec3 {
  const m = staticOrTimedRotation(sourceFrame, targetFrame, et, frames);
  return m ? mat3Vec(m, pos) : pos;
}

/** The registry rotation between two frames, restricted to what a stateless
 *  caller can ask for: static frames always, time-dependent ones only with an
 *  epoch. */
function staticOrTimedRotation(
  sourceFrame: InertialFrameName,
  targetFrame: InertialFrameName,
  et: number | undefined,
  frames: FrameRegistry,
): RotationMatrix | undefined {
  if (sourceFrame === targetFrame || frames.sameFrame(sourceFrame, targetFrame)) return undefined;
  if (et === undefined) {
    if (!frames.get(sourceFrame)?.isStatic || !frames.get(targetFrame)?.isStatic) {
      return undefined;
    }
  }
  return frames.rotation(sourceFrame, targetFrame, et ?? 0);
}

/** Inertial frame the body's `stateAt(et).position` lives in, by name
 *  (`Body.frame`: `ECLIPJ2000`, `EME2000`, `TEME`, …).
 *
 *  Returns `undefined` for body-fixed bodies — their positions are NOT in an
 *  inertial frame; they're in the parent body's rotating frame. Callers that
 *  need an inertial frame for a body-fixed child must first apply the parent's
 *  rotation conjugate (lifting body-fixed → inertial) and then use the
 *  parent's `rotation.sourceFrame`, or use `Universe.frames`, which does both.
 *  See `bodyPositionFrame()` for a helper that bundles this. */
export function bodyTrajectoryFrameName(body: Body): InertialFrameName | undefined {
  if (body.trajectoryFrame === 'body-fixed') return undefined;
  return body.frame;
}

/** Inertial frame the body's POSITION effectively lives in, accounting for
 *  body-fixed bodies whose stored position requires unwrapping via the
 *  parent's rotation. For inertial-trajectory bodies, equivalent to
 *  `bodyTrajectoryFrameName(body)`. For body-fixed bodies, returns the
 *  parent's `rotation.sourceFrame` — the frame the body-fixed position
 *  lifts to after applying the parent's rotation conjugate.
 *
 *  Returns `undefined` only when the body is body-fixed AND the parent
 *  has no rotation registered (a catalog error). Callers that pass a
 *  non-body-fixed body get a defined result. */
export function bodyPositionFrame(body: Body, parent?: Body): InertialFrameName | undefined {
  if (body.trajectoryFrame !== 'body-fixed') {
    return bodyTrajectoryFrameName(body);
  }
  return parent?.rotation?.sourceFrame;
}

/** Apply a unit quaternion `[w, x, y, z]` to a 3-vector. Matches
 *  `BodyMesh`'s internal convention. */
export function rotateVecByQuat(v: Vec3, q: Quaternion): Vec3 {
  const [w, x, y, z] = q;
  const [vx, vy, vz] = v;
  const tx = 2 * (y * vz - z * vy);
  const ty = 2 * (z * vx - x * vz);
  const tz = 2 * (x * vy - y * vx);
  return [
    vx + w * tx + (y * tz - z * ty),
    vy + w * ty + (z * tx - x * tz),
    vz + w * tz + (x * ty - y * tx),
  ];
}

/** Hamilton product of two `[w, x, y, z]` quaternions (a applied second,
 *  b first — i.e. the rotation `a ∘ b`). Matches `THREE.Quaternion.multiply`. */
export function multiplyQuat(a: Quaternion, b: Quaternion): Quaternion {
  const [aw, ax, ay, az] = a;
  const [bw, bx, by, bz] = b;
  return [
    aw * bw - ax * bx - ay * by - az * bz,
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
  ];
}

/** Quaternion `[w, x, y, z]` that rotates a vector FROM a named inertial frame
 *  INTO `worldFrame` (cosmolabe's canonical EclipticJ2000 by default). This is
 *  the quaternion analogue of `alignPositionToFrame` — the two MUST encode the
 *  same rotation (pinned by the obliquity-consistency test), since one drives
 *  body orientation (BodyMesh) and the other drives body position (Universe).
 *  Both read the same registry matrix, so they cannot drift apart.
 *
 *  Returns identity for same-frame, same-frame-different-spelling, and
 *  unresolvable frames — matching `alignPositionToFrame`'s pass-through
 *  semantics. Time-dependent frames (TEME, …) need `et`. */
export function frameAlignmentQuat(
  sourceFrame: InertialFrameName,
  worldFrame: InertialFrameName = 'EclipticJ2000',
  et?: number,
  frames: FrameRegistry = DEFAULT_FRAMES,
): Quaternion {
  const m = staticOrTimedRotation(sourceFrame, worldFrame, et, frames);
  return m ? mat3ToQuat(m) : [1, 0, 0, 0];
}

/** Compose a body's full body→world orientation quaternion `[w, x, y, z]`.
 *
 *  `rotationQuat` is `RotationModel.rotationAt(et)` — the rotation FROM the
 *  model's `sourceFrame` TO the body-fixed frame. We conjugate it (body→source)
 *  then pre-multiply by the source→world frame alignment, giving body→world:
 *    frameAlign(source→world) ∘ conjugate(rotationQuat)
 *
 *  This is the single source of truth for the orientation composition that was
 *  previously duplicated inside `BodyMesh.updatePosition` (`frameToEclipticQuat`).
 *  The Three.js-specific model-axis convention (`meshRotationQ`) is intentionally
 *  NOT folded in here — callers in the renderer post-multiply that themselves. */
export function composeBodyToWorldQuat(
  rotationQuat: Quaternion,
  sourceFrame: InertialFrameName,
  worldFrame: InertialFrameName = 'EclipticJ2000',
  et?: number,
  frames: FrameRegistry = DEFAULT_FRAMES,
): Quaternion {
  // rotationAt returns source→body; conjugate [w,-x,-y,-z] gives body→source.
  const bodyToSource: Quaternion = [
    rotationQuat[0],
    -rotationQuat[1],
    -rotationQuat[2],
    -rotationQuat[3],
  ];
  const frameAlign = frameAlignmentQuat(sourceFrame, worldFrame, et, frames);
  return multiplyQuat(frameAlign, bodyToSource);
}

/** Place a point at `distance` from a body's centre, in the direction given by
 *  planetocentric `latitudeDeg` / `longitudeDeg`, expressed in the world frame.
 *
 *  This is the catalog viewpoint convention (`distance` + `latitude` +
 *  `longitude`): the offset is **body-fixed**, so "Jezero Overhead" keeps
 *  pointing at Jezero as Mars turns, rather than at inertial coordinates Mars
 *  no longer faces. Body-fixed axes are Z = pole, X = prime meridian, matching
 *  `WaypointTrajectory` and the surface pick path.
 *
 *  `rotationQuat` is `RotationModel.rotationAt(et)` and `sourceFrame` its
 *  declared frame; the mapping to world goes through
 *  `composeBodyToWorldQuat`, so it carries the source→world frame alignment
 *  (i.e. the J2000 obliquity when the model is stated in EquatorJ2000) rather
 *  than stopping at the model's own source frame. Getting only half of that
 *  composition right lands the point ~23.44° from the surface feature it
 *  names, which is why this lives here with a test rather than inline in the
 *  app that happens to need it. */
export function bodyFixedOffsetToWorld(
  distance: number,
  latitudeDeg: number,
  longitudeDeg: number,
  rotationQuat: Quaternion,
  sourceFrame: InertialFrameName,
  worldFrame: InertialFrameName = 'EclipticJ2000',
  et?: number,
  frames: FrameRegistry = DEFAULT_FRAMES,
): Vec3 {
  const lat = (latitudeDeg * Math.PI) / 180;
  const lon = (longitudeDeg * Math.PI) / 180;
  const bodyFixed: Vec3 = [
    distance * Math.cos(lat) * Math.cos(lon),
    distance * Math.cos(lat) * Math.sin(lon),
    distance * Math.sin(lat),
  ];
  return rotateVecByQuat(bodyFixed, composeBodyToWorldQuat(rotationQuat, sourceFrame, worldFrame, et, frames));
}

/** Resolve a body by name. `Universe.getBody` satisfies this, and it is the
 *  only thing the two geometry helpers below need a universe for — they are
 *  otherwise pure functions of `(body, parent, et)`. */
export type BodyLookup = (name: string) => Body | undefined;

/** A derived geometry value, or null with the structured reason it is missing (#43). */
export interface GeometryResult<T> {
  readonly value: T | null;
  /**
   * Why `value` is null, never collapsed: no such body (`unbound`), no model
   * to evaluate it with (`unmodeled`: no active parent, or a parent with no
   * rotation model), an input without data at this epoch (`dependency`, with
   * each input's own answer in `dependencies`), or a failure (`error`).
   * When available, `coverage` is where every input is evaluable, if they all
   * declare windows.
   */
  readonly availability: StateAvailability;
}

/** Planetocentric sub-point on a body's active parent. */
export interface SubPointGeometry { lat: number; lon: number; altKm: number }

type Pair = { body: Body; parent: Body; parentRotation: RotationModel };

/** A body, the parent it is active around at `et`, and that parent's rotation
 *  model — or the structured reason one of the three is missing.
 *
 *  Shared by `subPointAt` and `bodyFixedSpeedAt` so their unavailable
 *  conditions cannot drift apart: both are defined relative to the body-fixed
 *  frame of the active parent, and neither means anything without one. The
 *  rotation is returned rather than re-read off `parent` so callers get it
 *  already narrowed to non-undefined. */
function activeParentPair(
  lookup: BodyLookup,
  bodyName: string,
  et: number,
): Pair | StateAvailability {
  const body = lookup(bodyName);
  if (!body) return { available: false, reason: 'unbound', message: `No body named ${bodyName}.`, epoch: et };
  const parentName = body.activeParentAt(et);
  if (!parentName) return { available: false, reason: 'unmodeled', message: `${body.name} has no parent body at this epoch.`, epoch: et };
  const parent = lookup(parentName);
  if (!parent) return { available: false, reason: 'unbound', message: `${body.name}'s parent ${parentName} is not loaded.`, epoch: et };
  if (!parent.rotation) {
    const attitude: StateAvailability = { available: false, reason: 'unmodeled', message: `${parent.name} has no rotation model.`, epoch: et };
    return {
      available: false, reason: 'unmodeled', epoch: et,
      message: `${parent.name} has no rotation model, so there is no body-fixed frame to measure ${body.name} in.`,
      dependencies: [{ body: parent.name, channel: 'attitude', availability: attitude }],
    };
  }
  return { body, parent, parentRotation: parent.rotation };
}

const isPair = (p: Pair | StateAvailability): p is Pair => 'body' in p;

/** A body's own position answer at `et`, from its model when coverage-aware. */
function positionAvailability(body: Body, et: number): StateAvailability {
  const declared = body.trajectory.availabilityAt?.(et);
  if (declared) return declared.epoch === undefined ? { ...declared, epoch: et } : declared;
  return { available: true, epoch: et };
}

/** A parent's attitude answer at `et`, from its model when coverage-aware. */
function attitudeAvailability(rotation: RotationModel, et: number): StateAvailability {
  const declared = rotation.availabilityAt?.(et);
  if (declared) return declared.epoch === undefined ? { ...declared, epoch: et } : declared;
  return { available: true, epoch: et };
}

/** The fault for inputs that have no data: `dependency`, each input's answer attached. */
function dependencyFault(et: number, dependencies: StateDependency[]): StateAvailability {
  const names = dependencies.map(d => `${d.body}'s ${d.channel}`).join(' and ');
  return { available: false, reason: 'dependency', message: `${names} unavailable at this epoch.`, epoch: et, dependencies };
}

/** Where every input is evaluable, if each declares windows; else undefined. */
function jointCoverage(inputs: readonly StateAvailability[]): StateAvailability['coverage'] {
  let joint: StateAvailability['coverage'];
  for (const a of inputs) {
    if (!a.coverage) return undefined;
    joint = joint ? intersectCoverage(joint, a.coverage) : a.coverage;
  }
  return joint;
}

/**
 * Where a central difference of half-width `dt` is evaluable: the inputs'
 * joint windows shrunk by `dt` at each edge, and, for a body that switches
 * parent between arcs, kept inside the current arc. Undefined when that
 * cannot be established (an input with no declared windows): no coverage
 * is better than an optimistic one.
 */
function speedCoverage(body: Body, et: number, dt: number, inputs: readonly StateAvailability[]): StateAvailability['coverage'] {
  const joint = jointCoverage(inputs);
  if (!joint) return undefined;
  let windows = shrinkCoverage(joint, dt);
  const trajectory = body.trajectory;
  if (trajectory instanceof CompositeTrajectory) {
    const arc = trajectory.arcAt(et);
    if (et < arc.startTime || et > arc.endTime) return undefined;
    windows = intersectCoverage(windows, shrinkCoverage([{ start: arc.startTime, end: arc.endTime }], dt));
  }
  // A window list that does not hold the epoch it is reported with would
  // contradict the answer; say nothing instead.
  return windows.some(c => et >= c.start && et <= c.end) ? windows : undefined;
}

/** A computed value that is not a number: never reported as available. */
function notFinite(body: Body, et: number): StateAvailability {
  return { available: false, reason: 'error', message: `${body.name}'s body-fixed geometry is not finite at this epoch.`, epoch: et };
}

/** The structured reason a thrown evaluation failed: an input's own unavailability, else an error. */
function thrownFault(err: unknown, et: number, parent: Body): StateAvailability {
  if (err instanceof StateUnavailableError) {
    return dependencyFault(et, [{ body: parent.name, channel: 'attitude', availability: { ...err.availability, epoch: err.availability.epoch ?? et } }]);
  }
  return { available: false, reason: 'error', message: `Geometry relative to ${parent.name}'s body-fixed frame could not be evaluated.`, diagnostic: err instanceof Error ? err.message : String(err), epoch: et };
}

/**
 * Inputs a body-fixed quantity needs at `et`: the body's position and its
 * parent's attitude. Unavailable ones are returned as dependencies; the
 * available answers are returned for the joint coverage.
 */
function checkInputs(pair: Pair, et: number): { missing: StateDependency[]; answers: StateAvailability[] } | StateAvailability {
  let position: StateAvailability;
  let attitude: StateAvailability;
  try {
    position = positionAvailability(pair.body, et);
    attitude = attitudeAvailability(pair.parentRotation, et);
  } catch (err) {
    // An availability provider that throws is itself a failure to report, not to propagate.
    return { available: false, reason: 'error', message: 'The inputs could not be checked at this epoch.', diagnostic: err instanceof Error ? err.message : String(err), epoch: et };
  }
  const missing: StateDependency[] = [];
  if (!position.available) missing.push({ body: pair.body.name, channel: 'position', availability: position });
  if (!attitude.available) missing.push({ body: pair.parent.name, channel: 'attitude', availability: attitude });
  return { missing, answers: [position, attitude] };
}

const isFault = (c: ReturnType<typeof checkInputs>): c is StateAvailability => 'available' in c;

/** Lunar surface queries follow the same declared realization as placement.
 * A named IAU_MOON input cannot be treated as the selected ME body frame. */
function lunarSurfacePosition(body: Body, rotation: RotationModel, position: Vec3, et: number, frames: FrameRegistry): Vec3 | undefined {
  const target = rotation.bodyFixedFrame;
  if (!target || !/^(MOON_ME|MOON_PA)(_|$)/i.test(target)) return undefined;
  rotation.rotationAt(et); // Same-frame local coordinates still require orientation availability.
  const source = body.frameAt(et);
  if (frames.canonicalName(source) === BODY_FIXED || frames.sameFrame(source, target)) return position;
  return frames.transformRequired(position, source, target, et);
}

/** Planetocentric sub-point — the lat/lon on the body's active parent
 *  (per `body.activeParentAt(et)`) directly below the body, plus altitude
 *  above the parent's equatorial radius — with the structured reason when it
 *  cannot be computed (see {@link GeometryResult}).
 *
 *  Frame composition: walks the parent rotation's `sourceFrame` and
 *  rotates `body.stateAt(et).position` into that frame if its own
 *  trajectory lives in a different one (EquatorJ2000 ↔ EclipticJ2000
 *  via the J2000 obliquity). Same machinery as `BodyMesh.updatePosition`,
 *  exposed so app-side body-fixed math doesn't have to re-derive. */
export function subPointAt(
  lookup: BodyLookup,
  bodyName: string,
  et: number,
  frames: FrameRegistry = DEFAULT_FRAMES,
): GeometryResult<SubPointGeometry> {
  const pair = activeParentPair(lookup, bodyName, et);
  if (!isPair(pair)) return { value: null, availability: pair };
  const { body, parent, parentRotation } = pair;
  const inputs = checkInputs(pair, et);
  if (isFault(inputs)) return { value: null, availability: inputs };
  if (inputs.missing.length) return { value: null, availability: dependencyFault(et, inputs.missing) };
  let state;
  try {
    state = body.stateAt(et);
  } catch (err) {
    return { value: null, availability: { available: false, reason: 'error', message: `${body.name}'s position could not be evaluated.`, diagnostic: err instanceof Error ? err.message : String(err), epoch: et } };
  }
  if (!state || !state.position.every(Number.isFinite)) {
    const position: StateAvailability = { available: false, message: 'Ephemeris unavailable at this epoch.', epoch: et };
    return { value: null, availability: dependencyFault(et, [{ body: body.name, channel: 'position', availability: position }]) };
  }
  let lunarPosition: Vec3 | undefined;
  let q: Quaternion | undefined;
  try { lunarPosition = lunarSurfacePosition(body, parentRotation, state.position, et, frames); q = parent.rotationAt(et); }
  catch (err) { return { value: null, availability: thrownFault(err, et, parent) }; }
  if (!q) return { value: null, availability: dependencyFault(et, [{ body: parent.name, channel: 'attitude', availability: { available: false, epoch: et } }]) };
  // For body-fixed bodies, state.position is already in the parent's
  // body-fixed frame — no inertial-frame alignment is meaningful. Pass
  // through the parent's rotation source frame so alignPositionToFrame
  // becomes a no-op for this case.
  const bodyFrame: InertialFrameName = bodyTrajectoryFrameName(body) ?? parentRotation.sourceFrame;
  const aligned = alignPositionToFrame(
    state.position,
    bodyFrame,
    parentRotation.sourceFrame,
    et,
    frames,
  );
  const bf = lunarPosition ?? rotateVecByQuat(aligned, q);
  const r = Math.sqrt(bf[0] * bf[0] + bf[1] * bf[1] + bf[2] * bf[2]);
  if (!(r > 0)) return { value: null, availability: { available: false, reason: 'error', message: `${body.name} is at the centre of ${parent.name}; a sub-point is undefined.`, epoch: et } };
  const lat = (Math.asin(bf[2] / r) * 180) / Math.PI;
  const lon = (Math.atan2(bf[1], bf[0]) * 180) / Math.PI;
  const surfaceRadius = parent.radii
    ? Math.max(parent.radii[0], parent.radii[1])
    : 0;
  const altKm = r - surfaceRadius;
  if (![lat, lon, altKm].every(Number.isFinite)) return { value: null, availability: notFinite(body, et) };
  const coverage = jointCoverage(inputs.answers);
  return { value: { lat, lon, altKm }, availability: { available: true, epoch: et, ...(coverage ? { coverage } : {}) } };
}

/** {@link subPointAt}'s value alone: null when the sub-point cannot be
 *  computed (no parent, a parent with no rotation model, out of coverage, or
 *  a failure). Use `subPointAt` to tell those apart. */
export function subPointOf(
  lookup: BodyLookup,
  bodyName: string,
  et: number,
  frames: FrameRegistry = DEFAULT_FRAMES,
): SubPointGeometry | null {
  return subPointAt(lookup, bodyName, et, frames).value;
}

/** Body-fixed (rotating-frame) velocity magnitude of a body relative to
 *  its active parent, via numerical d/dt of body-fixed position, with the
 *  structured reason when it cannot be computed (see {@link GeometryResult}).
 *  Goes to ~0 for a landed spacecraft co-rotating with its parent; ~7.2 km/s
 *  for a typical LEO sat (ground-track speed).
 *
 *  Both ends of the difference, `et ± dt`, must be evaluable; an unavailable
 *  input is reported at the end where it is missing. `dt` defaults to 1
 *  second — finer is noisier, coarser smears burns. */
export function bodyFixedSpeedAt(
  lookup: BodyLookup,
  bodyName: string,
  et: number,
  dt: number = 1,
  frames: FrameRegistry = DEFAULT_FRAMES,
): GeometryResult<number> {
  const pair = activeParentPair(lookup, bodyName, et);
  if (!isPair(pair)) return { value: null, availability: pair };
  const { body, parent, parentRotation } = pair;
  // A central difference across a change of parent compares two frames.
  if (body.activeParentAt(et - dt) !== parent.name || body.activeParentAt(et + dt) !== parent.name) {
    return { value: null, availability: {
      available: false, reason: 'unmodeled', epoch: et,
      message: `${body.name} changes parent within ${dt} s of this epoch, so a body-fixed speed is undefined here.`,
    } };
  }
  const before = checkInputs(pair, et - dt);
  if (isFault(before)) return { value: null, availability: before };
  if (before.missing.length) return { value: null, availability: dependencyFault(et - dt, before.missing) };
  const after = checkInputs(pair, et + dt);
  if (isFault(after)) return { value: null, availability: after };
  if (after.missing.length) return { value: null, availability: dependencyFault(et + dt, after.missing) };
  const parentFrame = parentRotation.sourceFrame;
  // Body-fixed bodies pass through (state.position is already in parent's
  // body-fixed frame). Aligning a body-fixed value as an inertial source
  // would be meaningless — make it a no-op by matching the target.
  const scFrame: InertialFrameName = bodyTrajectoryFrameName(body) ?? parentFrame;
  try {
    const sA = body.stateAt(et - dt);
    const sB = body.stateAt(et + dt);
    for (const [s, t] of [[sA, et - dt], [sB, et + dt]] as const) {
      if (!s || !s.position.every(Number.isFinite)) {
        const position: StateAvailability = { available: false, message: 'Ephemeris unavailable at this epoch.', epoch: t };
        return { value: null, availability: dependencyFault(t, [{ body: body.name, channel: 'position', availability: position }]) };
      }
    }
    const qA = parent.rotationAt(et - dt);
    const qB = parent.rotationAt(et + dt);
    if (!qA || !qB) {
      const t = qA ? et + dt : et - dt;
      return { value: null, availability: dependencyFault(t, [{ body: parent.name, channel: 'attitude', availability: { available: false, epoch: t } }]) };
    }
    const pA = alignPositionToFrame(sA.position, scFrame, parentFrame, et - dt, frames);
    const pB = alignPositionToFrame(sB.position, scFrame, parentFrame, et + dt, frames);
    const bfA = lunarSurfacePosition(body, parentRotation, sA.position, et - dt, frames) ?? rotateVecByQuat(pA, qA);
    const bfB = lunarSurfacePosition(body, parentRotation, sB.position, et + dt, frames) ?? rotateVecByQuat(pB, qB);
    const dvx = (bfB[0] - bfA[0]) / (2 * dt);
    const dvy = (bfB[1] - bfA[1]) / (2 * dt);
    const dvz = (bfB[2] - bfA[2]) / (2 * dt);
    const speed = Math.sqrt(dvx * dvx + dvy * dvy + dvz * dvz);
    if (!Number.isFinite(speed)) return { value: null, availability: notFinite(body, et) };
    const coverage = speedCoverage(body, et, dt, [...before.answers, ...after.answers]);
    return { value: speed, availability: { available: true, epoch: et, ...(coverage ? { coverage } : {}) } };
  } catch (err) {
    return { value: null, availability: thrownFault(err, et, parent) };
  }
}

/** {@link bodyFixedSpeedAt}'s value alone: null on the same conditions as
 *  `subPointOf`. Use `bodyFixedSpeedAt` to tell them apart. */
export function bodyFixedVelocityMagnitudeOf(
  lookup: BodyLookup,
  bodyName: string,
  et: number,
  dt: number = 1,
  frames: FrameRegistry = DEFAULT_FRAMES,
): number | null {
  return bodyFixedSpeedAt(lookup, bodyName, et, dt, frames).value;
}
