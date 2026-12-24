import assert from 'node:assert/strict';

/** Reject captures whose live renderer does not match the requested URL policy. */
export function checkExposureMetadata(metadata, mode) {
  const distance = 149597870;
  const fixed = mode === 'fixed';
  if (fixed) {
    const expected = 1 / (3.2 * 0.8 * Math.PI * (695000 / distance) ** 2);
    assert.ok(Number.isFinite(metadata?.exposure) &&
      Math.abs(metadata.exposure / expected - 1) < 1e-12, 'Expected the fixed 1 AU multiplier');
  }
  assert.deepEqual(metadata, {
    mode: fixed ? 'fixed-reference' : 'normalized',
    policy: fixed ? 'fixed-reference' : 'normalized',
    multiplier: 1,
    stops: 0,
    exposure: fixed ? metadata.exposure : null,
    response: 'peak-shoulder-0.8',
    unit: 'white-lambertian-normal-incidence=2/pi',
    starPolicy: fixed ? 'physical-flux' : 'display-boost',
    referenceDistanceKm: distance,
    rendering: 'display',
  }, 'Live exposure metadata must match the requested reference contract');
}
