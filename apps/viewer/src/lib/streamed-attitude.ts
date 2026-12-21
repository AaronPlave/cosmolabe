import { StateUnavailableError, type ViewpointDefinition } from '@cosmolabe/core';
import type { HeritageSpice } from '@cosmolabe/frames';
import type { KernelStreamingConfig } from './kernel-streaming';

type Attitude = KernelStreamingConfig['attitude'];

function needsFrame(attitude: Attitude, frame: string | undefined): boolean {
  const name = frame?.trim().toUpperCase();
  return !!attitude && !!name &&
    (attitude.frames.includes(name) || attitude.framePrefixes.some((prefix) => name.startsWith(prefix)));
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
    attitudeReadiness(epoch: number, frames: readonly string[]): Readiness;
  },
  epoch: number,
  frames: readonly string[] | null,
): Readiness {
  const positions = stream.residency.readiness(epoch, { positions: true }).status;
  if (!frames || positions !== 'ready') return positions;
  return frames.length ? stream.attitudeReadiness(epoch, frames) : stream.residency.readiness(epoch).status;
}

/** Guard CSPICE entry points individually: native calls do not go through the JS pxform wrapper. */
export function guardStreamedAttitude(
  spice: HeritageSpice,
  attitude: Attitude,
  /** Readiness of the attitude `frames` need at `et` (only the CKs those frames depend on). */
  readiness: (et: number, frames: readonly string[]) => 'ready' | 'pending' | 'failed',
): void {
  if (!attitude) return;
  const check = (et: number, ...frames: (string | undefined)[]) => {
    const needed = frames.filter((frame): frame is string => needsFrame(attitude, frame)).map((f) => f.trim().toUpperCase());
    if (!needed.length) return;
    const status = readiness(et, needed);
    if (status === 'ready') return;
    throw new StateUnavailableError({
      available: false,
      reason: status === 'pending' ? 'pending' : 'error',
      message: status === 'pending' ? 'Attitude kernels are loading' : 'Attitude kernels failed to load',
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
