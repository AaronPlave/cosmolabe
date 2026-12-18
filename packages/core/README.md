# @cosmolabe/core

Pure TypeScript universe model with **zero rendering dependencies**. Part of [Cosmolabe](https://github.com/AaronPlave/cosmolabe), a web mission visualization toolkit.

Use this package server-side, in tests, or under any renderer. The companion packages [`@cosmolabe/three`](../three) and [`@cosmolabe/cesium`](../cesium) compose over it.

## Public surface

- Universe and catalog loading for documented [catalog types](../../docs/catalog-format.md):
  a Cosmographia-derived subset plus Cosmolabe extensions.
- SPICE and analytical trajectories, sampled states, rotations and frame transforms.
- Geometry calculations, event searches and trajectory analysis.
- Versioned mission activities, host state with explicit availability, and the
  shared observation data model.
- Geographic models, surface build planning and plugin data contracts.

See the [exports](src/index.ts) for the full API. Use the renderer packages for
visualization and Interop for archive and standard-format adapters.

## SPICE is optional

Trajectories like `TLE`, `Keplerian`, `InterpolatedStates`, `FixedPoint`, and `ChebyshevPoly` work with no SPICE kernels loaded. Rotations like `Uniform`, `Fixed`, `Euler`, `Interpolated`, and `TrajectoryNadir` also work without SPICE. Load SPICE only when you need high-precision SPK / CK ephemerides, exact frame transforms, or geometry event finders.

## SPICE arrives by injection

core imports no SPICE package. It declares the surface it calls — `SpiceInstance` in
[`src/spice-injection.ts`](src/spice-injection.ts) — and every entry point that needs an engine takes
one as an argument. Anything with the right shape satisfies it; in this repo
[`@cosmolabe/frames`](../frames) does, with `createHeritageSpice()` over `cspice-wasm`, which is what
the viewer and the trajectory cache worker construct. That direction is deliberate: core depends on
an interface and the frames tier satisfies it, so the engine underneath can be replaced without core
changing.

**It is transitional and deliberately narrow.** New code should use typed state and
frame contracts where available. A new capability belongs in a narrow contract owned by its consumer — the model is
`GeometryFinderProvider` in [`src/geometry/events/provider.ts`](src/geometry/events/provider.ts) —
not here. Both implementations are pinned to it at compile time by
[`src/__tests__/spice-injection-conformance.test.ts`](src/__tests__/spice-injection-conformance.test.ts).

## Install

Use the source workspace and build it from the repository root. These are
private workspace packages, not assumed npm registry releases.

## Quick example

```ts
import { Universe } from '@cosmolabe/core';
import { createHeritageSpice } from '@cosmolabe/frames';

const spice = await createHeritageSpice();
await spice.furnish({ type: 'url', url: naif0012TlsUrl });

const universe = new Universe(spice);
universe.loadCatalog(catalogJson);

const et = spice.str2et('2025-01-01T00:00:00Z');
const { position, velocity } = universe.getBody('LRO')!.stateAt(et);
```

## License

Apache-2.0. See [LICENSE](https://github.com/AaronPlave/cosmolabe/blob/main/LICENSE) and [NOTICE](https://github.com/AaronPlave/cosmolabe/blob/main/NOTICE).

Plugin products distinguish adapter-issued host authority from exploratory viewer
geometry and preserve provenance chains. See [plugin data contracts](../../docs/plugin-data.md).
