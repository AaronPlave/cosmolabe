# @cosmolabe/three

Three.js rendering layer for [Cosmolabe](https://github.com/AaronPlave/cosmolabe). Syncs a [`@cosmolabe/core`](../core) `Universe` into an interactive 3D scene with origin-shifting, multi-pass depth, eclipse shadows, atmospheric scattering, streaming terrain, and a plugin system.

## Components

- **Scene and navigation:** UniverseRenderer, BodyMesh, CameraController and
  TimeController manage rendering, picking, tracking, playback and camera frames.
- **Spatial data:** configured cube and tiled terrain, runtime imagery and
  geographic layers. See the [viewer guide](../../docs/viewer-overview.md)
  for product availability and frame limitations.
- **Mission geometry:** adaptive trajectory trails, sensor frustums, instrument
  views, and observation footprints. General archived image projection is
  [separate work](https://github.com/AaronPlave/cosmolabe/issues/150).
- **Appearance:** atmosphere, eclipse and ring shadows, solar illumination and
  stars; the data and renderer settings affect what is visible.
- **Extensions:** scene-scoped renderer plugins and stock trajectory colors,
  maneuver vectors, communication links and capture.

Build this private workspace package from the repository root. Three.js is a
peer dependency. See [exports](src/index.ts) for the actual API.

## Quick example

```ts
import { Universe } from '@cosmolabe/core';
import { UniverseRenderer, TrajectoryColorPlugin } from '@cosmolabe/three';

const universe = new Universe(spice);
const renderer = new UniverseRenderer({
  universe,
  container: document.getElementById('viewer')!,
});

const colors = new TrajectoryColorPlugin();
colors.setSegments([{ bodyName: 'Cassini', startEt, endEt, color: '#ff8800' }]);
renderer.use(colors);

renderer.start();
```

## Custom plugin

Directional lights in the shared scene are reserved for the renderer's Sun.
Atmospheric body and terrain materials apply solar RGB extinction to every
directional light. Plugins should use `PointLight` or `SpotLight` for local
illumination; an additional `DirectionalLight` is unsupported because it would
inherit the Sun's atmospheric path. Ambient and environment lighting are unaffected.

```ts
import type { RendererPlugin, RendererContext } from '@cosmolabe/three';

export class RadarSwathPlugin implements RendererPlugin {
  name = 'radar-swath';
  onSceneSetup(ctx: RendererContext) {
    this.mesh = new THREE.Mesh(swathGeometry, swathMaterial);
    ctx.attachToBody('Spacecraft', this.mesh, { followRotation: true });
  }
  onBeforeRender(et: number, ctx: RendererContext) {
    const alt = computeAltitude(ctx.universe.getBody('Spacecraft')!, et);
    this.mesh.scale.set(alt * 0.1, alt * 0.4, 1);
  }
}
```

## License

Apache-2.0. See [LICENSE](https://github.com/AaronPlave/cosmolabe/blob/main/LICENSE) and [NOTICE](https://github.com/AaronPlave/cosmolabe/blob/main/NOTICE).

Plugin products distinguish adapter-issued host authority from exploratory viewer
geometry and preserve provenance chains. See [plugin data contracts](../../docs/plugin-data.md).
