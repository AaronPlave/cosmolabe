import { test } from 'vitest';
import assert from 'node:assert/strict';
import { checkExposureMetadata } from './lib/exposure-capture.mjs';
import { DEFAULT_SOLAR_EXPOSURE_POLICY, solarExposureMetadata } from '../packages/three/src/SolarRadiometry.ts';

const fixed = solarExposureMetadata({ mode: 'fixed-reference' });
const normalized = solarExposureMetadata({ mode: 'normalized' });
test('accepts the live fixed and normalized contracts, and the legacy alias', () => {
  checkExposureMetadata(fixed, 'fixed');
  checkExposureMetadata(normalized, 'normalized');
  checkExposureMetadata(solarExposureMetadata({ mode: 'legacy-observer-adapted' }), 'normalized');
});
test('accepts the default, metered at any view, and nothing else in its place', () => {
  const metered = solarExposureMetadata({ mode: 'automatic' }, 3.7);
  checkExposureMetadata(solarExposureMetadata(DEFAULT_SOLAR_EXPOSURE_POLICY), 'automatic');
  checkExposureMetadata(metered, 'automatic');
  for (const metadata of [undefined, fixed, normalized, { ...metered, multiplier: 1 }, { ...metered, stops: NaN },
    solarExposureMetadata({ mode: 'automatic' }, 11)]) {
    assert.throws(() => checkExposureMetadata(metadata, 'automatic'));
  }
  assert.throws(() => checkExposureMetadata(metered, 'normalized'));
});
test('rejects a missing hook result, wrong policy, changed multiplier or display contract', () => {
  for (const metadata of [undefined, normalized, { ...fixed, exposure: fixed.exposure * 2 },
    { ...fixed, multiplier: 2 }, { ...fixed, response: 'reinhard-0.94' },
    { ...fixed, referenceDistanceKm: 1 }, { ...fixed, unit: 'SI' }]) {
    assert.throws(() => checkExposureMetadata(metadata, 'fixed'));
  }
  assert.throws(() => checkExposureMetadata(fixed, 'normalized'));
});
