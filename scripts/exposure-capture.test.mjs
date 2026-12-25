import { test } from 'vitest';
import assert from 'node:assert/strict';
import { checkExposureMetadata } from './lib/exposure-capture.mjs';
import { solarExposureMetadata } from '../packages/three/src/SolarRadiometry.ts';

const fixed = solarExposureMetadata({ mode: 'fixed-reference' });
const normalized = solarExposureMetadata({ mode: 'normalized' });
test('accepts the live fixed and normalized contracts, and the legacy alias', () => {
  checkExposureMetadata(fixed, 'fixed');
  checkExposureMetadata(normalized, 'normalized');
  checkExposureMetadata(solarExposureMetadata({ mode: 'legacy-observer-adapted' }), 'normalized');
});
test('rejects a missing hook result, wrong policy, changed multiplier or display contract', () => {
  for (const metadata of [undefined, normalized, { ...fixed, exposure: fixed.exposure * 2 },
    { ...fixed, multiplier: 2 }, { ...fixed, response: 'reinhard-0.94' },
    { ...fixed, referenceDistanceKm: 1 }, { ...fixed, unit: 'SI' }]) {
    assert.throws(() => checkExposureMetadata(metadata, 'fixed'));
  }
  assert.throws(() => checkExposureMetadata(fixed, 'normalized'));
});
