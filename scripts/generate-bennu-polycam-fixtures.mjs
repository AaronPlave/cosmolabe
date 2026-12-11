#!/usr/bin/env node
/**
 * Real OSIRIS-REx OCAMS PolyCam acquisitions of Bennu for the observation-image demo and checks
 * (#150): three overlapping Detailed Survey frames of Benben Saxum, 2019-03-21, ~3.6 km slant range,
 * ~4.8 cm/px, focus 16650. Writes `apps/viewer/test-catalogs/observations/<stem>.jpg` and the records'
 * `image` blocks in `apps/viewer/test-catalogs/bennu-observations.json`.
 *
 * Inputs (public PDS / NAIF archives; nothing here is fabricated):
 *  - calibrated I/F frames and labels, PDS4 orex.ocams data_calibrated/detailed_survey:
 *      https://sbnarchive.psi.edu/pds4/orex/orex.ocams/data_calibrated/detailed_survey/<stem>_pol_iofL2pan.{fits,xml}
 *  - kernels, NAIF orex_spice bundle (https://naif.jpl.nasa.gov/pub/naif/pds/pds4/orex/orex_spice/spice_kernels/):
 *      lsk/naif0012.tls sclk/orx_sclkscet_00093.tsc fk/orx_v14.tf ik/orx_ocams_v07.ti pck/bennu_v17.tpc
 *      ck/orx_struct_polycam_v01.bc ck/orx_sc_rel_190318_190324_v02.bc
 *      spk/orx_190301_190424_190412_od125_v1.bsp spk/orx_struct_v04.bsp spk/de424.bsp
 *      dsk/bennu_g_03250mm_alt_obj_0000n00000_v021a.bds (footprint outlines only)
 *
 * Run: node scripts/generate-bennu-polycam-fixtures.mjs <dir with the .fits/.xml> <kernel dir>
 *
 * Camera (Golish et al. 2020, Space Sci. Rev. 216:12, Table 7a, in-flight calibration at focus 16650):
 * f = 628.21 mm, 8.5 µm pixels, 1024², pinhole. Its radial distortion (p2 = 5.97e-5, p3 = 3.19e-5,
 * ρ in mm) is at most ~1.2 px at the corners and ~0.45 px at edge midpoints; it is not modelled.
 * Each label's secondary IK must be ORX_OCAMS_POLYCAM_16650 (-64589); that IK entry's ground value,
 * 627.68 ± 5 mm, differs by 0.08 % (≤ 0.43 px at the detector edge).
 *
 * Optical origin: the ORX_OCAMS_POLYCAM structure point (-64360, orx_struct_v04.bsp), not the
 * spacecraft origin (-64). PolyCam sits ~1.0 m off the boresight axis through the spacecraft origin,
 * which at 3.7 km is ~20 detector pixels; the script reports that translation per frame.
 * Detector axes (orx_ocams_v07.ti SPOC_FITS_NAXIS1/2): samples increase toward instrument +Y, FITS
 * lines toward +X, and the label's display direction is lines bottom to top. The JPEG is written in that
 * display orientation (FITS line 1024 first), so image x = +Y and image y (down) = −X: 90° about the
 * boresight, cameraToInstrument = [cos 45°, 0, 0, sin 45°].
 *
 * The pose is the record's shutter epoch (label mid_obs), LT+S, evaluated once with the archived
 * reconstructed CK and OD125 SPK, and declared as an explicit body-fixed pose so the viewer needs none
 * of those kernels. The script also reports, per frame, the angle between that CK boresight and the
 * label's J2000→Instrument quaternion (SPOC's own pointing) as an independent consistency check.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { createHeritageSpice } from '@cosmolabe/frames';
import { resolveSpiceAcquisitionPose } from '@cosmolabe/core';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [dataDir, kernelDir] = process.argv.slice(2);
if (!dataDir || !kernelDir) throw new Error('usage: generate-bennu-polycam-fixtures.mjs <fits+xml dir> <kernel dir>');

const STEMS = ['20190321T192345S952', '20190321T192734S090', '20190321T192929S812'];
const KERNELS = ['naif0012.tls', 'orx_sclkscet_00093.tsc', 'orx_v14.tf', 'orx_ocams_v07.ti', 'bennu_v17.tpc',
  'orx_struct_polycam_v01.bc', 'orx_sc_rel_190318_190324_v02.bc', 'orx_190301_190424_190412_od125_v1.bsp', 'orx_struct_v04.bsp', 'de424.bsp',
  'bennu_g_03250mm_alt_obj_0000n00000_v021a.bds'];
const SIZE = 1024, PIXEL_MM = 0.0085, FOCAL_MM = 628.21, F_PX = FOCAL_MM / PIXEL_MM;
const H = Math.SQRT1_2;
const DETECTOR_TO_POLYCAM = [H, 0, 0, H];
const OBSERVER = '-64360'; // ORX_OCAMS_POLYCAM aperture
const ABCORR = 'LT+S';

const spice = await createHeritageSpice();
const kernels = [];
for (const name of KERNELS) {
  const data = readFileSync(join(kernelDir, name));
  kernels.push({ name, sha256: createHash('sha256').update(data).digest('hex') });
  await spice.furnish({ type: 'buffer', data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength), filename: name });
}

const tag = (xml, name) => {
  const m = xml.match(new RegExp(`<${name}[^>]*>([^<]+)</${name}>`));
  if (!m) throw new Error(`label has no ${name}`);
  return m[1].trim();
};
/** The label's J2000 → Instrument quaternion (SPICE "plus" convention, qcos first). */
const labelInstrumentQuaternion = (xml) => {
  for (const block of xml.split('<geom:Quaternion_Plus_To_From>').slice(1)) {
    if (!/<geom:Rotate_To>\s*<geom:frame_spice_name>Instrument</.test(block)) continue;
    return ['qcos', 'qsin1', 'qsin2', 'qsin3'].map(k => Number(tag(block, `geom:${k}`)));
  }
  throw new Error('label has no J2000 → Instrument quaternion');
};
/** SPICE q2m: rotation matrix (row-major) of a unit quaternion (c, s1, s2, s3). */
const q2m = ([c, x, y, z]) => [
  1 - 2 * (y * y + z * z), 2 * (x * y - c * z), 2 * (x * z + c * y),
  2 * (x * y + c * z), 1 - 2 * (x * x + z * z), 2 * (y * z - c * x),
  2 * (x * z - c * y), 2 * (y * z + c * x), 1 - 2 * (x * x + y * y),
];
const angle = (a, b) => Math.acos(Math.min(1, (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / Math.hypot(...a) / Math.hypot(...b)));

const OUT_DIR = resolve(repoRoot, 'apps/viewer/test-catalogs/observations');
mkdirSync(OUT_DIR, { recursive: true });
const records = [];
for (const stem of STEMS) {
  const xml = readFileSync(join(dataDir, `${stem}_pol_iofL2pan.xml`), 'utf8');
  const fits = readFileSync(join(dataDir, `${stem}_pol_iofL2pan.fits`));
  if (tag(xml, 'orex:motor_pos') !== '16650') throw new Error(`${stem}: focus ${tag(xml, 'orex:motor_pos')} is not the calibrated 16650`);
  if (tag(xml, 'orex:secondary_ik_num') !== '-64589') throw new Error(`${stem}: secondary IK ${tag(xml, 'orex:secondary_ik_num')} is not ORX_OCAMS_POLYCAM_16650`);
  const midUtc = tag(xml, 'orex:mid_obs');
  // The archive's shutter-midpoint ET (TDB); the UTC string is rounded to 1 ms.
  const et = Number(tag(xml, 'orex:mid_obs_et'));
  // FITS: 11520-byte header, then NAXIS2 lines × NAXIS1 samples of big-endian float32 I/F, line 1 first.
  const offset = 11520;
  if (fits.length < offset + SIZE * SIZE * 4) throw new Error(`${stem}: too short`);
  const iof = new Float32Array(SIZE * SIZE);
  for (let i = 0; i < iof.length; i++) iof[i] = fits.readFloatBE(offset + 4 * i);
  const finite = [...iof].filter(Number.isFinite).sort((a, b) => a - b);
  const high = finite[Math.floor(finite.length * 0.999)];
  const gray = Buffer.alloc(SIZE * SIZE);
  for (let row = 0; row < SIZE; row++) {
    const line = SIZE - 1 - row; // display orientation: lines bottom to top
    for (let s = 0; s < SIZE; s++) {
      const v = iof[line * SIZE + s];
      gray[row * SIZE + s] = Math.round(255 * (Number.isFinite(v) ? Math.max(0, Math.min(1, v / high)) : 0));
    }
  }
  await sharp(gray, { raw: { width: SIZE, height: SIZE, channels: 1 } }).jpeg({ quality: 90 }).toFile(join(OUT_DIR, `${stem}.jpg`));

  const r = resolveSpiceAcquisitionPose(spice, {
    observer: OBSERVER, target: '2101955', fixref: 'IAU_BENNU', instrumentFrame: 'ORX_OCAMS_POLYCAM',
    et, abcorr: ABCORR, cameraToInstrument: DETECTOR_TO_POLYCAM,
  });
  if (r.status !== 'resolved') throw new Error(`${stem}: ${r.message}`);
  // The aperture's offset from the spacecraft origin, in the instrument frame, and the footprint shift it
  // makes in detector pixels at this range (instrument X → image −y, instrument Y → image +x).
  const aperture = spice.spkpos(OBSERVER, et, 'ORX_OCAMS_POLYCAM', 'NONE', '-64').position;
  const rangeM = Math.hypot(...r.pose.positionKm) * 1000;
  const apertureOffset = { instrumentM: aperture.map(v => v * 1000), imagePx: [aperture[1] * 1000 / rangeM * F_PX, -aperture[0] * 1000 / rangeM * F_PX] };
  // Consistency: the archived CK boresight against SPOC's label pointing (R_J2000→inst = q2m(q)ᵀ, so its
  // third row, the boresight in J2000, is q2m(q)'s third column).
  const toJ2000 = spice.pxform('ORX_OCAMS_POLYCAM', 'J2000', et);
  const ck = [toJ2000[2], toJ2000[5], toJ2000[8]];
  const m = q2m(labelInstrumentQuaternion(xml));
  const label = [m[2], m[5], m[8]];
  const boresightUrad = angle(ck, label) * 1e6;
  const [x, y, z] = r.pose.positionKm;
  // Coverage: the detector outline (pixel edges, 16 samples a side) intersected with the archived DSK.
  const outline = [];
  for (let i = 0; i < 64; i++) {
    const side = i >> 4, t = (i % 16) / 16 * SIZE;
    const [u, v] = [[t, 0], [SIZE, t], [SIZE - t, SIZE], [0, SIZE - t]][side];
    const c = [(u - 512) / F_PX, (v - 512) / F_PX, 1]; // camera: x samples, y lines (display order), z boresight
    const s = spice.sincpt('DSK/UNPRIORITIZED', '2101955', et, 'IAU_BENNU', ABCORR, OBSERVER, 'ORX_OCAMS_POLYCAM', [-c[1], c[0], c[2]]);
    if (!s.found) continue;
    const [px, py, pz] = s.point;
    outline.push([+(Math.atan2(py, px) * 180 / Math.PI).toFixed(5), +(Math.atan2(pz, Math.hypot(px, py)) * 180 / Math.PI).toFixed(5)]);
  }
  records.push({ stem, midUtc, et, high, rangeKm: Math.hypot(x, y, z), apertureOffset, boresightVsLabel: { urad: boresightUrad, px: boresightUrad * 1e-6 * F_PX }, outline, pose: r.pose });
  console.log(JSON.stringify({ ...records.at(-1), outline: `${records.at(-1).outline.length} of 64 edge rays on the DSK` }, (k, v) => (typeof v === 'number' ? +v.toPrecision(10) : v)));
}

// Declare each frame on its own exposure record.
const CATALOG = resolve(repoRoot, 'apps/viewer/test-catalogs/bennu-observations.json');
const catalog = JSON.parse(readFileSync(CATALOG, 'utf8'));
const item = catalog.items.find(i => i.name === 'OCAMS PolyCam → Bennu');
if (!item) throw new Error('catalog has no "OCAMS PolyCam → Bennu" observation');
const iso = (et) => spice.et2utc(et, 'ISOC', 3) + 'Z';
// Given coverage: the frames' outlines on the DSK (planetocentric lon east, lat), not a whole-disk view.
// #28 coverage is per observation, so this is the union of its exposures; no polygon is owned by an
// exposure (a per-acquisition coverage contract is tracked under #150/#408).
// Given polygons are drawn on the reference ellipsoid, tens of metres off Bennu's relief here, so they
// are kept as data but not drawn (footprintOpacity 0); the drape outlines its own detector edge on the
// drawn surface when highlighted.
item.geometry.coverage = { kind: 'footprint', polygonLonLat: records.map(r => r.outline) };
item.geometry.footprintOpacity = 0;
item.geometry.groups = records.map(r => ({
  startTime: iso(r.et - 1), endTime: iso(r.et + 1),
  recordId: `orx-polycam-${r.stem.toLowerCase()}`,
  // ET (TDB seconds): the label's mid_obs_et, to keep the light-time target epoch below a millisecond.
  exposureTime: r.et,
  image: {
    url: `observations/${r.stem}.jpg`,
    productId: `${r.stem}_pol_iofL2pan`,
    camera: {
      widthPx: SIZE, heightPx: SIZE, focalLengthPx: [+F_PX.toFixed(3), +F_PX.toFixed(3)], principalPointPx: [512, 512],
      calibrationSource: 'Golish et al. 2020 (SSR 216:12) Table 7a focus 16650: f 628.21 mm, 8.5 um pixels, CCD centre 511.5 (0-based); pinhole, radial distortion (<=1.2 px at corners) not modelled; detector rows in label display order (lines bottom to top)',
    },
    acquisition: {
      source: 'explicit',
      frame: r.pose.frame,
      correction: r.pose.correction,
      targetEpoch: +r.pose.targetEpochEt.toFixed(9),
      positionKm: r.pose.positionKm.map(v => +v.toFixed(9)),
      cameraToTarget: r.pose.cameraToTarget.map(v => +v.toFixed(12)),
      derivation: `SPICE ${ABCORR}, observer ORX_OCAMS_POLYCAM aperture (${OBSERVER}), instrument frame ORX_OCAMS_POLYCAM, at mid_obs ${r.midUtc} (ET ${r.et})`,
    },
    provenance: 'observed',
    // Shown on load and kept at any time, so the demo needs no product IDs or seeking.
    show: 'always',
    credit: `NASA/Goddard/University of Arizona, OSIRIS-REx OCAMS PolyCam ${r.stem}_pol_iofL2pan (calibrated I/F, PDS SBN orex.ocams). Pose from NAIF orex_spice ${KERNELS.slice(1, -1).join(', ')}.`,
  },
}));
writeFileSync(CATALOG, JSON.stringify(catalog, null, 2) + '\n');
console.log(JSON.stringify({ kernels }, null, 1));
