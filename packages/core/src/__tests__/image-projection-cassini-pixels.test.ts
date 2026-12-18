/**
 * Real detector pixels (#150): does the frozen acquisition pose put Titan where
 * the Cassini ISS NAC actually recorded it?
 *
 * N1467453843_2 (co-iss-n1467453843, CL1/CB3, FULL, no missing lines) shows
 * Titan's limb crossing the frame. For each detector line the SPICE-predicted
 * limb (the last sample whose pixel ray meets the IAU Titan ellipsoid, from the
 * same frozen pose and IK camera the renderer drapes with) is compared with
 * the limb in the recorded pixels (where the calibrated I/F, read in detector
 * order from the committed fixture, falls to half the disk brightness).
 *
 * Titan's haze puts the bright limb above the solid surface, so the offset is
 * not zero: what pins registration is that it is small and *uniform along the
 * arc*. A pointing, timing or detector-orientation error moves or turns the
 * predicted arc relative to the recorded one, which shows as a large or
 * line-varying offset — the mutation controls below demonstrate both.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'node:path';
import sharp from 'sharp';
import { createHeritageSpice } from '@cosmolabe/frames';
import { furnishKernels } from './_harness/kernels.js';
import type { SpiceInstance, Vec3 } from '../spice-injection.js';
import {
  createImageProjection, pixelRayInTarget, resolveSpiceAcquisitionPose, type ImageProjection, type PinholeCamera,
} from '../observations/index.js';
import type { Quaternion } from '../rotations/RotationModel.js';

const FIXTURE = join(__dirname, '../../../../apps/viewer/test-catalogs/observations/N1467453843_2.png');
const NAC: PinholeCamera = {
  kind: 'pinhole', widthPx: 1024, heightPx: 1024, focalLengthPx: [2003.44 / 0.012, 2003.44 / 0.012], principalPointPx: [512, 512],
  calibration: { source: 'cas_iss_v10.ti INS-82360_FOCAL_LENGTH, _PIXEL_SIZE, _CCD_CENTER (no distortion model)' },
};
/** IK: samples and lines increase with decreasing X and Y — 180° about the boresight. */
const DETECTOR_TO_NAC: Quaternion = [0, 0, 0, 1];

describe('Cassini ISS NAC N1467453843: frozen pose vs recorded pixels', () => {
  let spice: SpiceInstance;
  let radii: Vec3;
  let pixels: Uint8Array;
  let et: number;

  beforeAll(async () => {
    spice = await createHeritageSpice() as unknown as SpiceInstance;
    await furnishKernels(spice, [
      'naif0012.tls', 'pck00010.tpc', 'cassini/040909R_SCPSE_04183_04185_subset.bsp', 'cassini/cas_v43.tf',
      'cassini/cas00172.tsc', 'cassini/cas_iss_v10.ti', 'cassini/04183_04185ra.bc',
    ]);
    et = spice.str2et('2004-07-02T09:39:24.630Z'); // mid-exposure: 46 s ending at IMAGE_TIME 09:39:47.630
    radii = (spice as unknown as { bodvcd(id: number, item: string): number[] }).bodvcd(spice.bodn2c('TITAN')!, 'RADII') as Vec3;
    const { data, info } = await sharp(FIXTURE).greyscale().raw().toBuffer({ resolveWithObject: true });
    expect([info.width, info.height]).toEqual([1024, 1024]);
    pixels = new Uint8Array(data.buffer, data.byteOffset, data.length);
  });

  const projectionFor = (options: { cameraToInstrument?: Quaternion; et?: number; camera?: PinholeCamera } = {}): ImageProjection => {
    const r = resolveSpiceAcquisitionPose(spice as never, {
      observer: 'CASSINI', target: 'TITAN', fixref: 'IAU_TITAN', instrumentFrame: 'CASSINI_ISS_NAC',
      et: options.et ?? et, abcorr: 'LT+S', cameraToInstrument: options.cameraToInstrument ?? DETECTOR_TO_NAC,
    });
    if (r.status !== 'resolved') throw new Error(r.message);
    return createImageProjection({ id: 'n1467453843', camera: options.camera ?? NAC, pose: r.pose, provenance: 'observed', recordId: 'co-iss-n1467453843', productId: 'N1467453843_2' });
  };

  /** Ray–ellipsoid: does the pixel ray meet Titan's surface? */
  const hits = (p: ImageProjection, s: number, l: number): boolean => {
    const { originKm: o, direction: d } = pixelRayInTarget(p, s, l);
    const os = o.map((v, i) => v / radii[i]!), ds = d.map((v, i) => v / radii[i]!);
    const a = ds[0]! ** 2 + ds[1]! ** 2 + ds[2]! ** 2, b = os[0]! * ds[0]! + os[1]! * ds[1]! + os[2]! * ds[2]!, c = os[0]! ** 2 + os[1]! ** 2 + os[2]! ** 2 - 1;
    return b * b - a * c >= 0 && -b - Math.sqrt(b * b - a * c) > 0;
  };

  /** Predicted limb sample per line: the disk lies at lower samples (left) in this frame. */
  const predictedLimb = (p: ImageProjection, line: number): number | null => {
    let lo = 0, hi = 1024;
    if (!hits(p, lo, line) || hits(p, hi, line)) return null;
    while (hi - lo > 0.01) { const m = (lo + hi) / 2; if (hits(p, m, line)) lo = m; else hi = m; }
    return lo;
  };

  /** Recorded limb: from the dark side inward, where a 5-px mean first reaches half the disk level. */
  const recordedLimb = (line: number): number | null => {
    const row = pixels.subarray(line * 1024, line * 1024 + 1024);
    const smooth = (s: number) => { let n = 0, t = 0; for (let k = s - 2; k <= s + 2; k++) if (k >= 0 && k < 1024) { t += row[k]!; n++; } return t / n; };
    let peak = 0;
    for (let s = 0; s < 1024; s++) peak = Math.max(peak, smooth(s));
    let background = 255;
    for (let s = 1000; s < 1024; s++) background = Math.min(background, smooth(s));
    // Only rows that reach dark sky: where the frame edge still shows haze, there is no limb to measure.
    if (background > 25 || peak - background < 60) return null;
    const half = (peak + background) / 2;
    for (let s = 1022; s > 0; s--) {
      const a = smooth(s), b = smooth(s - 1);
      if (b >= half && a < half) return s - 1 + (b - half) / (b - a) + 0.5; // continuous coordinate of the crossing
    }
    return null;
  };

  /** Lowest altitude of a pixel ray above Titan's ellipsoid (in the radii-scaled metric), km. */
  const rayAltitude = (p: ImageProjection, s: number, l: number): number => {
    const { originKm: o, direction: d } = pixelRayInTarget(p, s, l);
    const t = -(o[0] * d[0] + o[1] * d[1] + o[2] * d[2]);
    const c = [o[0] + t * d[0], o[1] + t * d[1], o[2] + t * d[2]];
    const scaled = Math.hypot(c[0] / radii[0]!, c[1] / radii[1]!, c[2] / radii[2]!);
    return (scaled - 1) * Math.hypot(...c) / scaled;
  };

  /** Radial measure: the recorded limb's altitude per line, and its offset from the predicted limb along the row. */
  const compare = (p: ImageProjection) => {
    const altitudes: number[] = [];
    for (let line = 0; line < 1024; line += 8) {
      const predicted = predictedLimb(p, line + 0.5);
      const recorded = recordedLimb(line);
      // Only rows with at least 100 px of sky past the limb, so the background level is sky, not haze.
      if (predicted !== null && recorded !== null && recorded < 1024 - 100) altitudes.push(rayAltitude(p, recorded, line + 0.5));
    }
    const sorted = [...altitudes].sort((a, b) => a - b);
    const q = (f: number) => sorted[Math.floor(f * (sorted.length - 1))] ?? NaN;
    return { n: altitudes.length, median: q(0.5), spread: q(0.9) - q(0.1) };
  };

  it('puts the predicted Titan limb on the recorded limb, uniformly along the arc', () => {
    const p = projectionFor();
    const r = compare(p);
    const kmPerPx = Math.hypot(...p.pose.positionKm) / NAC.focalLengthPx[0];
    console.info(`N1467453843 limb: ${r.n} lines; recorded limb ${r.median.toFixed(0)} km above the ellipsoid (median), p10–p90 spread ${r.spread.toFixed(1)} km = ${(r.spread / kmPerPx).toFixed(2)} px at ${kmPerPx.toFixed(2)} km/px`);
    expect(r.n).toBeGreaterThan(50);
    // Haze lifts the bright limb above the surface: a positive, bounded altitude...
    expect(r.median).toBeGreaterThan(0);
    expect(r.median).toBeLessThan(600);
    // ...that is the same all along the recorded arc, to a few pixels (the haze itself varies a little).
    expect(r.spread / kmPerPx).toBeLessThan(5);
  });

  it('mutation controls: a wrong detector orientation or shutter time is caught', () => {
    // Identity instead of the IK's 180° turn: Titan lands in the opposite corner, so no line agrees.
    const kmPerPx = Math.hypot(...projectionFor().pose.positionKm) / NAC.focalLengthPx[0];
    const good = compare(projectionFor());
    const flipped = compare(projectionFor({ cameraToInstrument: [1, 0, 0, 0] }));
    // Ten minutes off the shutter: Cassini's pointing and position move Titan across the frame.
    const late = compare(projectionFor({ et: et + 600 }));
    // An 8 px boresight error (principal point moved along the limb normal, here down-right).
    const shifted = compare(projectionFor({ camera: { ...NAC, principalPointPx: [512 - 8 / Math.SQRT2 * 1.3, 512 - 8 / Math.SQRT2 * 0.7] } }));
    console.info(`8 px boresight error: recorded limb ${shifted.median.toFixed(0)} km (vs ${good.median.toFixed(0)}), spread ${(shifted.spread / kmPerPx).toFixed(2)} px`);
    expect(Math.abs(shifted.median - good.median)).toBeGreaterThan(5 * kmPerPx);
    console.info(`mutations: flipped ${JSON.stringify(flipped)}, +600 s ${JSON.stringify(late)}`);
    for (const bad of [flipped, late]) {
      expect(bad.n < 50 || Math.abs(bad.median - good.median) > 10 * kmPerPx || bad.spread / kmPerPx > 5).toBe(true);
    }
  });
});
