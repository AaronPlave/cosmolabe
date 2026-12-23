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

export function viewpointNeedsAttitude(attitude: Attitude, def: ViewpointDefinition | undefined): boolean {
  if (!attitude || !def) return false;
  const { frame, from, up, center } = def;
  const frames = [frame, from && 'frame' in from ? from.frame : undefined, up && 'frame' in up ? up.frame : undefined];
  if (frames.some((name) => needsFrame(attitude, name))) return true;
  if (!center || !attitude.bodies.includes(center.toUpperCase())) return false;
  return frames.some((name) => name?.toUpperCase() === 'BODYFIXED') ||
    (!frame && !def.eye && !from && def.distance !== undefined);
}

/** Guard CSPICE entry points individually: native calls do not go through the JS pxform wrapper. */
export function guardStreamedAttitude(
  spice: HeritageSpice,
  attitude: Attitude,
  readiness: (et: number) => 'ready' | 'pending' | 'not-loaded' | 'failed',
): void {
  if (!attitude) return;
  const check = (et: number, ...frames: string[]) => {
    if (!frames.some((frame) => needsFrame(attitude, frame))) return;
    const status = readiness(et);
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
