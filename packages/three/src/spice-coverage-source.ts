/**
 * A CSPICE instance's furnished kernels as a coverage source for
 * `assessEventCoverage`.
 *
 * Shared by the viewer's main thread (the playback pool) and the geometry
 * worker (a streamed catalog's separately furnished analysis working sets), so
 * both assess coverage with the same segment walk and the same probe.
 */
import type { AberrationCorrection, CoverageSource, SpkSegmentInfo } from '@cosmolabe/core';
import type { HeritageSpice } from '@cosmolabe/frames';

/** Which way a correction reads the target: SPICE's `LT`/`CN` (reception) or `XLT`/`XCN` (transmission). */
function lightTimeDirection(abcorr: string): 'none' | 'reception' | 'transmission' {
  const value = abcorr.trim().toUpperCase();
  if (value.startsWith('XLT') || value.startsWith('XCN')) return 'transmission';
  if (value.startsWith('LT') || value.startsWith('CN')) return 'reception';
  return 'none';
}

/**
 * The loaded kernels as a {@link CoverageSource}: their segments, and the
 * calculation a search evaluates, run at one epoch.
 *
 * The probe is the search's own geometry, not a stand-in for it: the GF
 * distance and occultation finders read each observer→target state through
 * the same `spkez` path `spkpos` takes, with the same correction, and GFOCLT
 * additionally reads each body's body-fixed frame and radii.
 */
export function spiceCoverageSource(
  spice: Pick<HeritageSpice, 'bodn2c' | 'bodc2n' | 'spkSegments' | 'spkpos' | 'pxform' | 'bodvrd'>
    & Partial<Pick<HeritageSpice, 'totalLoaded'>>,
): CoverageSource {
  return {
    bodn2c: (name) => spice.bodn2c(name),
    bodc2n: (code) => spice.bodc2n(code),
    spkSegments: () => loadedSegments(spice),
    lightTime: (target, observer, et) => spice.spkpos(target, et, 'J2000', 'NONE', observer).lightTime,
    // The edge solver: swap the roles and ask SPICE for the converged light
    // time from the target's side. Reception reads the target at t - lt, so
    // the observer epoch for target epoch τ is the arrival time of a signal
    // the target emits at τ (XCN); transmission, the departure time of one
    // the target receives at τ (CN).
    observerEpochFor: (vector, targetEt) => {
      const reception = !vector.abcorr.trim().toUpperCase().startsWith('X');
      const { lightTime } = spice.spkpos(
        vector.observer, targetEt, 'J2000', reception ? 'XCN' : 'CN', vector.target,
      );
      return reception ? targetEt + lightTime : targetEt - lightTime;
    },
    correctedLightTime: (vector, et) =>
      spice.spkpos(vector.target, et, 'J2000', vector.abcorr as AberrationCorrection, vector.observer).lightTime,
    probe: (dependencies, et) => {
      for (const v of dependencies.vectors) {
        // A vector read at another's target epoch is probed there, as SPICE
        // will evaluate it.
        const at = v.readAt && lightTimeDirection(v.readAt.abcorr) !== 'none'
          ? et + (lightTimeDirection(v.readAt.abcorr) === 'reception' ? -1 : 1)
            * spice.spkpos(v.readAt.target, et, 'J2000', v.readAt.abcorr as AberrationCorrection, v.readAt.observer).lightTime
          : et;
        spice.spkpos(v.target, at, 'J2000', v.abcorr as AberrationCorrection, v.observer);
      }
      for (const frame of dependencies.frames ?? []) spice.pxform(frame, 'J2000', et);
      for (const body of dependencies.radii ?? []) spice.bodvrd(body, 'RADII');
    },
  };
}

/**
 * Segment listings, kept per SPICE instance and kernel count.
 *
 * The listing is a walk over every loaded SPK's descriptors, and the
 * suggestion is recomputed on every body or kind change. A scene load replaces
 * the instance, and a dropped kernel changes its count, so neither can leave a
 * stale listing behind.
 */
const segmentCache = new WeakMap<object, { count: number; segments: readonly SpkSegmentInfo[] }>();

function loadedSegments(
  spice: Pick<HeritageSpice, 'spkSegments'> & Partial<Pick<HeritageSpice, 'totalLoaded'>>,
): readonly SpkSegmentInfo[] {
  const count = spice.totalLoaded?.() ?? -1;
  const cached = segmentCache.get(spice);
  if (cached && cached.count === count) return cached.segments;
  const segments = spice.spkSegments();
  segmentCache.set(spice, { count, segments });
  return segments;
}
