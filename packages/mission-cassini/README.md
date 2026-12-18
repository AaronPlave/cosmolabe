# @cosmolabe/mission-cassini

Cassini's mission plugin (issue #28, Phase 2). It applies to any scene with
archive campaigns from a sensor riding on the Cassini spacecraft,
and adds:

- an **ISS campaigns (span)** timeline lane: the scene's Cassini observations
  grouped by their archive campaign key (OPUS `CASSINIobsname`), one interval
  per campaign spanning the first and last exposure.
- an **ISS exposures** lane with one mark per archive ID. A mark can name
  several footprint targets for the same exposure.
- the campaign and frame count in the observation inspector.

The campaign key is carried opaque and never decoded here. The observation
footprints themselves are drawn by the renderer's generic
`ObservationsVisualizer` and do not depend on this package: remove it and they
still render.

The host installs it through its mission-plugin registry (`registration.ts`);
a catalog never names it.
