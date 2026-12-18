#!/usr/bin/env node
// Writes the real Cassini ISS NAC frame used by the acquisition-time image
// projection demo and checks (#150): N1467453843_2, Titan, CL1/CB3, FULL
// 1024 × 1024, no missing lines, mid-exposure 2004-07-02T09:39:24.630Z — the
// `co-iss-n1467453843` record of apps/viewer/test-catalogs/cassini-observations.json.
//
// Input: the calibrated product (PDS3, PC_REAL I/F, CISSCAL stage 10) from the
// PDS Ring-Moon Systems Node:
//   https://pds-rings.seti.org/holdings/calibrated/COISS_2xxx/COISS_2004/data/1467431905_1467495142/N1467453843_2_CALIB.IMG
// Output: apps/viewer/test-catalogs/observations/N1467453843_2.png — 8-bit
// grayscale in detector order (line 1 is the first PNG row, sample 1 the first
// column; nothing flipped or rotated), I/F stretched linearly from 0 to the
// 99.9th percentile (printed; filters CL1/CB3, 46 s exposure). The record's
// `image` block in the catalog declares the product: its URL, the IK-calibrated
// camera and the SPICE acquisition geometry; this script rewrites that block.
//
// Run: node scripts/generate-cassini-projection-fixture.mjs path/to/N1467453843_2_CALIB.IMG
// PDS data are public domain.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = resolve(repoRoot, 'apps/viewer/test-catalogs/observations');
const input = process.argv[2];
if (!input) throw new Error('usage: generate-cassini-projection-fixture.mjs N1467453843_2_CALIB.IMG');

const RECORD_BYTES = 4096, LINES = 1024, SAMPLES = 1024; // from N1467453843_2_CALIB.LBL
const bytes = readFileSync(input);
// ^IMAGE = (file, 2): one header record, then LINES × SAMPLES little-endian float32.
const offset = RECORD_BYTES;
if (bytes.length < offset + LINES * SAMPLES * 4) throw new Error(`${input}: too short for ${LINES}×${SAMPLES} PC_REAL`);
const iof = new Float32Array(LINES * SAMPLES);
for (let i = 0; i < iof.length; i++) iof[i] = bytes.readFloatLE(offset + 4 * i);

const finite = [...iof].filter(Number.isFinite).sort((a, b) => a - b);
const high = finite[Math.floor(finite.length * 0.999)];
const png = new PNG({ width: SAMPLES, height: LINES, colorType: 0, inputColorType: 0, bitDepth: 8 });
png.data = Buffer.alloc(SAMPLES * LINES);
for (let i = 0; i < iof.length; i++) {
  const v = Number.isFinite(iof[i]) ? Math.max(0, Math.min(1, iof[i] / high)) : 0;
  png.data[i] = Math.round(v * 255);
}
mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(resolve(OUT_DIR, 'N1467453843_2.png'), PNG.sync.write(png, { colorType: 0, inputColorType: 0 }));
// Declare the product on its #28 exposure record: identity, target, shutter epoch and provenance stay the record's.
const CATALOG = resolve(repoRoot, 'apps/viewer/test-catalogs/cassini-observations.json');
const image = {
  url: 'observations/N1467453843_2.png',
  productId: 'N1467453843_2',
  camera: {
    widthPx: SAMPLES, heightPx: LINES, focalLengthPx: [2003.44 / 0.012, 2003.44 / 0.012], principalPointPx: [512, 512],
    calibrationSource: 'cas_iss_v10.ti INS-82360_FOCAL_LENGTH 2003.44 mm, _PIXEL_SIZE 12 um, _CCD_CENTER 512.5 (1-based); no distortion model',
  },
  // IK: samples and lines increase with decreasing X and Y — 180° about the boresight.
  acquisition: { source: 'spice', observer: 'CASSINI', instrumentFrame: 'CASSINI_ISS_NAC', cameraToInstrument: [0, 0, 0, 1], abcorr: 'LT+S' },
  provenance: 'observed',
  credit: 'Cassini ISS, NASA/JPL/SSI; CISSCAL-calibrated I/F from the PDS Ring-Moon Systems Node (https://pds-rings.seti.org/holdings/calibrated/COISS_2xxx/COISS_2004/data/1467431905_1467495142/N1467453843_2_CALIB.IMG), public domain',
};
// The Titan observation's row for this exposure (the catalog keeps one group per line).
const lines = readFileSync(CATALOG, 'utf8').split('\n');
let titan = false, done = false;
for (let i = 0; i < lines.length && !done; i++) {
  if (lines[i].includes('"name"')) titan = lines[i].includes('ISS_000TI_SPOLEB001_PRIME (ISS NAC → Titan)');
  if (!titan || !lines[i].includes('"recordId":"co-iss-n1467453843"')) continue;
  const trail = lines[i].trimEnd().endsWith(',') ? ',' : '';
  const group = JSON.parse(lines[i].trim().replace(/,$/, ''));
  group.image = image;
  lines[i] = lines[i].match(/^\s*/)[0] + JSON.stringify(group) + trail;
  done = true;
}
if (!done) throw new Error('co-iss-n1467453843 not found in the Titan observation');
writeFileSync(CATALOG, lines.join('\n'));
console.log(`wrote ${OUT_DIR}/N1467453843_2.png (I/F 0–${high.toFixed(4)}) and its image block in ${CATALOG}`);
