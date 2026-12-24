import { SpiceRotation, StateUnavailableError, type Body, type ViewpointDefinition } from '@cosmolabe/core';
import type { HeritageSpice } from '@cosmolabe/frames';
import type { KernelStreamingConfig } from './kernel-streaming';

type Attitude = KernelStreamingConfig['attitude'];

function needsFrame(attitude: Attitude, frame: string | undefined): boolean {
  const name = frame?.trim().toUpperCase();
  return !!attitude && !!name &&
    (attitude.frames.includes(name) || attitude.framePrefixes.some((prefix) => name.startsWith(prefix)));
}

/**
 * The craft whose pointing the timeline marks: the first body the catalog's
 * `kernelStreaming.attitude.bodies` names. Its articulated parts come after it.
 */
export function pointedCraft(bodies: readonly Body[], attitude: Attitude): Body | undefined {
  const name = attitude?.bodies[0];
  return name === undefined ? undefined : bodies.find((b) => b.name.toUpperCase() === name);
}

/** The CK structure behind a body's own attitude, when its frame's definition settles it. */
export function pointingStructure(body: Pick<Body, 'rotation'> | undefined): number | undefined {
  return body?.rotation instanceof SpiceRotation ? body.rotation.ckId : undefined;
}

/**
 * The attitude frames a viewpoint resolves through, or null when it needs no
 * streamed attitude. An empty list means attitude whose frames are not known
 * (every CK). A view along an instrument's boresight leans on that instrument's
 * frame chain, not only the bus: it is the viewpoint's own frames that must be
 * ready before it can be applied (#486 review).
 */
export function viewpointAttitudeFrames(attitude: Attitude, def: ViewpointDefinition | undefined): readonly string[] | null {
  if (!attitude || !def) return null;
  const { frame, from, up, center } = def;
  const frames = [frame, from && 'frame' in from ? from.frame : undefined, up && 'frame' in up ? up.frame : undefined];
  const own = [...new Set(frames.filter((name): name is string => needsFrame(attitude, name)).map((name) => name.trim().toUpperCase()))];
  const bodyFixed = !!center && attitude.bodies.includes(center.toUpperCase()) &&
    (frames.some((name) => name?.toUpperCase() === 'BODYFIXED') || (!frame && !def.eye && !from && def.distance !== undefined));
  // A body-fixed view of an attitude body turns with that body's configured attitude frames.
  if (bodyFixed) return [...new Set([...own, ...attitude.frames])];
  return own.length ? own : null;
}

export function viewpointNeedsAttitude(attitude: Attitude, def: ViewpointDefinition | undefined): boolean {
  return viewpointAttitudeFrames(attitude, def) !== null;
}

type Readiness = 'ready' | 'pending' | 'failed';

/**
 * Whether a viewpoint can be applied at `epoch`: positions, then the attitude
 * of exactly the frames it resolves through (null: none). Asking for those
 * frames registers them with the stream, which plans their CKs; nothing else
 * has to request them first.
 */
export function viewpointReadiness(
  stream: {
    residency: { readiness(epoch: number, opts?: { positions?: boolean }): { status: Readiness } };
    attitudeReadiness(epoch: number, frames: readonly string[]): Readiness | 'not-loaded';
  },
  epoch: number,
  frames: readonly string[] | null,
): Readiness {
  const positions = stream.residency.readiness(epoch, { positions: true }).status;
  if (!frames || positions !== 'ready') return positions;
  if (!frames.length) return stream.residency.readiness(epoch).status;
  // A viewpoint waits for its attitude either way: asking registers the frames.
  const a = stream.attitudeReadiness(epoch, frames);
  return a === 'not-loaded' ? 'pending' : a;
}

/** Guard CSPICE entry points individually: native calls do not go through the JS pxform wrapper. */
export function guardStreamedAttitude(
  spice: HeritageSpice,
  attitude: Attitude,
  /** Readiness of the attitude `frames` need at `et` (only the CKs those frames depend on); `not-loaded` where nothing has asked for them yet. */
  readiness: (et: number, frames: readonly string[]) => 'ready' | 'pending' | 'not-loaded' | 'failed',
): void {
  if (!attitude) return;
  const check = (et: number, ...frames: (string | undefined)[]) => {
    const needed = frames.filter((frame): frame is string => needsFrame(attitude, frame)).map((f) => f.trim().toUpperCase());
    if (!needed.length) return;
    const status = readiness(et, needed);
    if (status === 'ready') return;
    // The scientific guard is unchanged (no attitude until resident); only
    // the words say whether anything is actually on its way.
    throw new StateUnavailableError({
      available: false,
      reason: status === 'failed' ? 'load-failed' : status === 'not-loaded' ? 'not-loaded' : 'pending',
      message: status === 'pending' ? 'Attitude kernels are loading.'
        : status === 'not-loaded' ? 'Attitude kernels for this time are not loaded yet.'
        : 'Attitude kernels failed to load.',
      epoch: et,
    });
  };

  const pxform = spice.pxform.bind(spice);
  spice.pxform = (...args) => { check(args[2], args[0], args[1]); return pxform(...args); };
  const sxform = spice.sxform.bind(spice);
  spice.sxform = (...args) => { check(args[2], args[0], args[1]); return sxform(...args); };
  const spkpos = spice.spkpos.bind(spice);
  spice.spkpos = (...args) => { check(args[1], args[2]); return spkpos(...args); };
  const spkezr = spice.spkezr.bind(spice);
  spice.spkezr = (...args) => { check(args[1], args[2]); return spkezr(...args); };
  const sincpt = spice.sincpt.bind(spice);
  spice.sincpt = (...args) => { check(args[2], args[3], args[6]); return sincpt(...args); };
  const ilumin = spice.ilumin.bind(spice);
  spice.ilumin = (...args) => { check(args[2], args[3]); return ilumin(...args); };
  const subpnt = spice.subpnt.bind(spice);
  spice.subpnt = (...args) => { check(args[2], args[3]); return subpnt(...args); };
  const subslr = spice.subslr.bind(spice);
  spice.subslr = (...args) => { check(args[2], args[3]); return subslr(...args); };
}

/** The clock surface a viewpoint gate drives (a TimeController). */
export interface ViewpointClock {
  readonly et: number;
  readonly playing: boolean;
  setTime(et: number): void;
  play(): void;
  pause(): void;
  onRequest(listener: (et: number, source: 'seek' | 'playback' | 'retry') => void): unknown;
  onTimeChange(listener: (et: number) => void): unknown;
}

/**
 * Apply named viewpoints in a streamed scene only once the geometry they
 * resolve through is ready (#486 review).
 *
 * - A timeless viewpoint (no epoch of its own) needing attitude waits at
 *   whatever epoch the clock shows: playback keeps running, and the view is
 *   applied at the first displayed epoch whose positions and frames are ready.
 *   Playback ticks do not cancel it; a deliberate seek does.
 * - A viewpoint with its own epoch seeks there. Playback is paused while it
 *   waits (an ordinary tick would otherwise move the clock off the epoch) and
 *   resumed once it is applied, fails, or is superseded. Any other clock
 *   request -- the user seeking or pressing play -- supersedes it.
 * - Another viewpoint supersedes either kind, and inherits the playback the
 *   waiting view paused: it is resumed whether the new view applies at once,
 *   fails or waits in turn.
 */
export function gateStreamedViewpoints<O extends object>(opts: {
  clock: ViewpointClock;
  attitude: Attitude;
  lookup(name: string): { epoch?: number; definition?: ViewpointDefinition } | undefined;
  /** viewpointReadiness against the stream: positions, then the given frames' attitude. */
  readiness(epoch: number, frames: readonly string[] | null): Readiness;
  positionsReady(epoch: number): boolean;
  onBufferChange(listener: () => void): unknown;
  apply(name: string, applyOpts: O): boolean;
  /** False once the stream has been replaced. */
  active(): boolean;
}): (name: string, applyOpts?: O) => boolean {
  type Pending = { name: string; epoch: number | null; frames: readonly string[] | null; applyOpts: O; resume: boolean };
  const { clock } = opts;
  let pending: Pending | null = null;
  const settle = (p: Pending) => {
    if (pending === p) pending = null;
    if (p.resume && !clock.playing && pending === null) clock.play();
  };
  clock.onRequest((et, source) => {
    if (!pending) return;
    // Dated: playback is paused for it, so any move off its epoch is deliberate.
    // Timeless: only a seek is; playback ticks and held-epoch retries are not.
    if (pending.epoch !== null ? et !== pending.epoch : source === 'seek') settle(pending);
  });
  const tryApply = () => {
    const p = pending;
    if (!p || !opts.active()) return;
    if (p.epoch !== null && clock.et !== p.epoch) return;
    const readiness = opts.readiness(p.epoch ?? clock.et, p.frames);
    if (readiness === 'pending') return;
    pending = null;
    if (readiness === 'ready') opts.apply(p.name, p.applyOpts);
    settle(p);
  };
  clock.onTimeChange(tryApply);
  opts.onBufferChange(tryApply);
  return (name, applyOpts = {} as O) => {
    const view = opts.lookup(name);
    // A viewpoint that replaces a waiting one inherits its paused playback.
    const resume = !!pending?.resume;
    pending = null;
    /** Settled at once (applied or failed): give back playback a replaced view paused. */
    const now = (result: boolean) => {
      if (resume && !clock.playing) clock.play();
      return result;
    };
    const frames = viewpointAttitudeFrames(opts.attitude, view?.definition);
    const epoch = view?.epoch;
    if (epoch === undefined) {
      if (!frames) return now(opts.apply(name, applyOpts));
      const readiness = opts.readiness(clock.et, frames);
      if (readiness !== 'pending') return now(readiness === 'ready' ? opts.apply(name, applyOpts) : false);
      if (resume && !clock.playing) clock.play(); // a timeless view waits with playback running
      pending = { name, epoch: null, frames, applyOpts, resume: false };
      return true;
    }
    if (!frames && opts.positionsReady(epoch)) return now(opts.apply(name, applyOpts));
    const readiness = opts.readiness(epoch, frames);
    if (readiness === 'ready') return now(opts.apply(name, applyOpts));
    if (readiness === 'failed') {
      clock.setTime(epoch);
      return now(false);
    }
    const p: Pending = { name, epoch, frames, applyOpts, resume: resume || clock.playing };
    clock.pause();
    pending = p;
    clock.setTime(epoch);
    tryApply(); // already at the epoch, waiting only for attitude
    return true;
  };
}
