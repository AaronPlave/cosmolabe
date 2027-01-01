# Cosmolabe

[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Node.js: 24+](https://img.shields.io/badge/node-24%2B-brightgreen)](https://nodejs.org/)

**Open-source spacecraft mission visualization and spatial analysis for the browser.**
Explore trajectories, instrument geometry, observations and planetary surfaces
on a shared mission clock. Use the hosted viewer, embed the same workspace in a
mission application, or build on the TypeScript libraries.

**[Try the viewer](https://aaronplave.com/cosmolabe/)** ·
**[Capabilities](CAPABILITIES.md)** · **[Viewer guide](docs/viewer-overview.md)** ·
**[Embed Cosmolabe](docs/embedding.md)** ·
**[Validation](docs/verification-and-validation.md)**

<a href="https://pub-45f254f8b4eb457cbb976eef69d77878.r2.dev/showcase/readme/clipper-a1822b324dc14e3c/index.html"><img src="docs/img/mission-flyby.png" width="640" alt="Play the Europa Clipper flyby: instrument cones, a rendered wide-angle instrument view and Jupiter emerging behind Europa"></a>

**[Watch the 24-second Clipper flyby](https://pub-45f254f8b4eb457cbb976eef69d77878.r2.dev/showcase/readme/clipper-a1822b324dc14e3c/index.html)** ·
[Download MP4](https://pub-45f254f8b4eb457cbb976eef69d77878.r2.dev/showcase/readme/clipper-a1822b324dc14e3c/clipper.mp4)

*Jupiter emerges behind Europa before a pullback to the system, with a rendered
wide-angle instrument view. FOVs come from instrument kernels; pointing is
illustrative and target-facing, without CK attitude coverage.*

## What you can do

- **Replay a mission.** Follow a spacecraft, inspect its instruments and scrub
  activities or browse archived exposures in the Cassini example.
- **Analyze geometry.** Find encounters and eclipses, compare timeline profiles,
  and measure distances, angles and supported surface clearances.
- **Inspect a site.** Explore Moon and Mars terrain, add supported external
  imagery, or combine places and editable geographic layers with science products.
- **Share or integrate the view.** Copy a view link, script a replay, or supply
  mission state and activities from a host application.

See [Capabilities](CAPABILITIES.md) for which workflows need a specific renderer,
catalog, kernel or dataset.

## Getting started

**[Launch the hosted viewer](https://aaronplave.com/cosmolabe/)** and choose an example catalog.

To run locally, use Node.js 24+ and install [Git LFS](https://git-lfs.com/) before
cloning to download tracked binary assets:

```sh
git clone https://github.com/AaronPlave/cosmolabe.git
cd cosmolabe
npm install
npm run build
npm --prefix apps/viewer run dev
```

Open the URL printed by Vite. Analytical examples need no SPICE kernels; mission
examples may need additional downloads, and generated terrain needs local setup.
The full `npm test` suite still needs shared DE440s and two selectively fetched
LFS scientific oracles plus the existing LRO and Cosmographia test data; see the commands in
[contributing](CONTRIBUTING.md#development-setup). Mission-specific binary kernels are
fetched or R2-hosted, while small test fixtures are committed directly.
See [asset prerequisites](docs/viewer-overview.md#local-setup-and-assets) and
[development commands](CONTRIBUTING.md).

## Example missions

| Example | Explore |
| --- | --- |
| [Europa Clipper](docs/europa-clipper.md) | Launch, gravity assists, cruise and the planned Jupiter tour, with flown pointing and every published flyby |
| [Cassini Full Mission](docs/kernel-residency.md) | Launch through the final plunge, with streamed ephemeris and pointing and archived ISS observations |
| [OSIRIS-REx at Bennu](docs/osiris-rex.md) | Bennu mapping, Nightingale sampling and the Earth-return capsule |
| [LRO Full Mission](docs/lro-mission.md) | Reconstructed lunar orbit, articulated instruments, terrain and LROC observations |
| Earth from Orbit | NASA daily imagery with the ISS in orbit |
| MoonFall at Shackleton | Fictional lunar surface operations and south-pole science |
| Psyche | An interplanetary cruise trajectory |
| Earth–Moon Scripted Tour | Scripted camera, time and display changes |

Browse the [13 public experiences](apps/viewer/test-catalogs/index.json),
[developer examples and regression fixtures](apps/viewer/test-catalogs/README.md), or
[configure another catalog source](docs/catalog-sources.md).

## Gallery

| **Europa Clipper flyby** (archival still, illustrative pointing) | **Cassini’s Saturn tour** |
| --- | --- |
| [![Europa Clipper’s illustrative EIS NAC field of view toward Europa, with Jupiter beyond](docs/img/mission-clipper.jpg)](docs/img/mission-clipper.jpg) | [![Cassini and moon orbit arcs around Saturn and its shadowed rings](docs/img/gallery/cassini-saturn-tour.webp)](docs/img/gallery/cassini-saturn-tour.webp) |
| **Shadows at Shackleton** | **Lunar south-pole temperatures** |
| [![Low simulated sunlight and terrain-cast shadows at Shackleton crater](docs/img/gallery/shackleton-moonfall.webp)](docs/img/gallery/shackleton-moonfall.webp) | [![Diviner’s polar temperature map over the Moon, with a probe readout](docs/img/gallery/moonfall-diviner.webp)](docs/img/gallery/moonfall-diviner.webp) |

See the [full viewer gallery](docs/gallery.md) for replay links and more workflows.

## Architecture and embedding

Use the standalone viewer, embed its complete workspace in any web page — with
spacecraft state, activities, time and selection supplied by the host
([embedding guide](docs/embedding.md), [reference host](examples/embed-host)) —
or build on the TypeScript packages directly.
The viewer combines a queryable universe model with injected SPICE/frame services
and a renderer; core and control have no rendering or DOM dependencies.

| Role | Packages |
| --- | --- |
| Mission data and host control | [Core](packages/core/README.md), [Control](packages/control/README.md) |
| Rendering | [Three.js](packages/three/README.md), [Cesium](packages/cesium/README.md), [Cesium adapter](packages/cesium-adapter/README.md) |
| Geometry and formats | [Frames](packages/frames/README.md), [CSPICE WASM](packages/cspice-wasm/README.md), [Interop](packages/interop/README.md) |

Catalogs support a subset of Cosmographia definitions plus Cosmolabe extensions;
CCSDS format support is scoped to the implementations in Interop.
See [architecture and compatibility details](docs/viewer-overview.md#architecture-and-format-support),
[choosing a renderer](packages/cesium-adapter/CHOOSING_A_RENDERER.md) and the [roadmap](ROADMAP.md).

## Attribution, contributing and license

Named after Jacques Besson's 1566 [cosmolabe](https://en.wikipedia.org/wiki/Cosmolabe).
The catalog format derives from NASA JPL's
[Cosmographia](https://naif.jpl.nasa.gov/naif/cosmographia.html), created by
Chris Laurel, author of [Celestia](https://celestiaproject.space/).

Cosmolabe uses **CSPICE compiled to WebAssembly via `cspice-wasm`, accessed
through `@cosmolabe/frames`**, [Three.js](https://threejs.org/),
[3DTilesRendererJS](https://github.com/NASA-AMMOS/3DTilesRendererJS),
[CesiumJS](https://cesium.com/platform/cesiumjs/) and
[satellite.js](https://github.com/shashwatak/satellite-js).
What its results have been checked against, and what is still unchecked, is in
[verification and validation](docs/verification-and-validation.md). Component and data attribution,
including historical reference provenance, is retained in [NOTICE](NOTICE).

[Contributing](CONTRIBUTING.md) · [Code of conduct](CODE_OF_CONDUCT.md) ·
[Security reporting](SECURITY.md) · [Apache-2.0 license](LICENSE)

This software is independently developed and maintained, and is not approved or
endorsed by NASA or JPL.
