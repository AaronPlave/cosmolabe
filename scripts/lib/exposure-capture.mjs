import assert from 'node:assert/strict';

/** Reject captures whose live renderer does not match the requested URL policy. */
export function checkExposureMetadata(metadata, mode) {
  const distance = 149597870;
  const fixed = mode === 'fixed', automatic = mode === 'automatic';
  if (fixed) {
    const expected = 1 / (3.2 * 0.8 * Math.PI * (695000 / distance) ** 2);
    assert.ok(Number.isFinite(metadata?.exposure) &&
      Math.abs(metadata.exposure / expected - 1) < 1e-12, 'Expected the fixed 1 AU multiplier');
  }
  // Metered for each view, so only its range and its multiplier are known here.
  const stops = automatic ? metadata?.stops : 0;
  if (automatic) {
    assert.ok(Number.isFinite(stops) && stops >= 0 && stops <= 15, 'Expected 0 to 15 metered stops');
    // The browser's power function and Node's can differ in the last digit.
    assert.ok(Math.abs(metadata.multiplier / 2 ** stops - 1) < 1e-12, 'Expected the multiplier of the metered stops');
  }
  const policy = fixed ? 'fixed-reference' : automatic ? 'automatic' : 'normalized';
  assert.deepEqual(metadata, {
    mode: policy,
    policy,
    multiplier: automatic ? metadata.multiplier : 1,
    stops,
    compensation: 0,
    exposure: fixed ? metadata.exposure : null,
    response: 'peak-shoulder-0.8',
    unit: 'white-lambertian-normal-incidence=2/pi',
    // True flux needs an exposure that suits a dark sky: nothing opens `normalized`.
    starPolicy: policy === 'normalized' ? 'display-boost' : 'physical-flux',
    referenceDistanceKm: distance,
    rendering: 'display',
  }, 'Live exposure metadata must match the requested reference contract');
}
