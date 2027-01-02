# Viewer workflows and integration

[Back to the project overview](../README.md). This guide covers supported inputs,
workflow limits, local assets and embedding options.

## Workflows

- **Load and follow a mission.** Open an example, configure a [catalog source](catalog-sources.md),
  or drop in a catalog and its files. Pick and track bodies, change camera
  frames, and open Instrument View to inspect modeled pointing. SPICE is
  optional for visualization; unavailable position and attitude depend on the
  supplied coverage.
- **Inspect a site.** Use Navigate for a named place or coordinates on the
  body. Open Surface Layers to browse imagery and geographic layers. Use
  [Draw](geographic-editing.md) for editable features and Point Probe for
  available native measurements and terrain information. A raster's colors are
  not elevation; check the layer metadata, frame and units.
- **Add imagery.** With an eligible streamed surface selected, use **Imagery →
  Add imagery**. Browse a provider or enter a custom WMTS, XYZ or TMS service.
  Choose a product, review coverage and compatibility, and add or remove it
  from the session. For daily Earth imagery, inspect the date policy before
  assuming the date is the mission epoch. A product can be discoverable but not
  supported for rendering. See [provider limits](trek-imagery-providers.md).
- **Explore lunar science.** In **MoonFall at Shackleton**, inspect permanently
  shadowed regions, Diviner brightness temperature and regional Mini-RF
  delta-CPR alongside the authored hopper timeline. The datasets have different
  coverage, resolution and physical meanings. [Source and units](validation/moonfall-science-integration.md).
- **Inspect observations.** In **Cassini Full Mission**, use the observation archive browser to
  discover ISS acquisitions, replay covered observations, and inspect their
  geometry in 3D. Archive target, available surface coverage and instrument pointing are
  related but distinct. Instrument View reconstructs the pointing from the
  available data; it does not show the archived image. [Cassini replay and geometry limits](catalog-format.md#observations-surface-placement).
- **Analyze an encounter.** Run Event Finder for closest approaches, range
  windows, eclipses, occultations, angular separation or phase angle. Inspect candidates on the timeline, add
  continuous profiles or make measurements between objects and surface points.
  Search results and sampled plots answer different questions; check coverage
  and the selected metric. [Analysis context](analysis-context.md).
- **Return to or automate a view.** [Copy a view link](view-state.md),
  take a screenshot, record the WebGL canvas, or use the [Script tool](scripting.md).
  The recipient of a view link needs access to the same catalog and assets. A
  viewport recorder is needed to include the panels in a video. Deployment or
  host configuration is required for optional [Ask](agent-tools.md#ask-cosmolabe-in-the-viewer).

The tool rail groups tools by what they are for (Explore, Analyze, Observe,
Surface, Views, More) and keeps the ones you pin at the end. **Open tools** lists
what is open, wherever you left it. The rail can expand to list every tool by name;
on a phone, **Tools** lists them all. They open as panels that can dock, float, resize or minimize. The
timeline combines playback with activities, observations, searches and
profiles as available. See the [viewer shell](ui-shell.md) and
[renderer and availability inventory](../CAPABILITIES.md). For how far to trust a
number or a picture, see [verification and validation](verification-and-validation.md).

## Local setup and assets

Use Node.js 24 or later. For local mission examples, install
[Git LFS](https://git-lfs.com/) **before cloning** so tracked meshes, DDS textures,
large lunar maps, shared DE440s and the two large test oracles are downloaded rather than left
as pointers. Mission-specific binary kernels are fetched or R2-hosted.
A small analytical scene does not require every mission dataset.

```sh
git clone https://github.com/AaronPlave/cosmolabe.git
cd cosmolabe
git lfs pull          # fetch LFS-managed assets if the clone skipped them
npm install
npm run build
npm --prefix apps/viewer run dev
```

Open the URL printed by Vite. To run the Cesium integration viewer instead:

```sh
npm --prefix apps/cesium-viewer run dev
```

LFS is only part of the asset setup: large ignored mission kernels are obtained
with the relevant `scripts/fetch-*-kernels.sh` scripts, and generated terrain has
its own build prerequisites. The hosted deployment rewrites published datasets
to Cloudflare R2 when configured; it does not make a local clone's relative data
paths available automatically. See [data hosting](data-hosting.md),
[contributing](../CONTRIBUTING.md) and the [capture prerequisites](readme-media.md).

```sh
npm test              # numerical, model, control and viewer-state tests
npm run typecheck     # packages, tests, viewer and Svelte
npm run lint
```

GPU/browser checks are separate; see the [visual regression guide](../apps/viewer/test-screenshots/README.md).
Promotional captures live in `docs/img/`, separately from regression goldens.

## Architecture and format support

The standalone viewer composes a queryable universe model, injected SPICE/frame
services and a renderer. Core and control have no rendering or DOM dependencies;
host applications can query states or drive the viewer without rewriting its UI.

```text
cosmolabe/
├── apps/
│   ├── viewer/           Svelte 5 mission viewer over Three.js
│   └── cesium-viewer/    Cesium integration examples
├── packages/
│   ├── core/             Universe, catalogs, trajectories and geometry
│   ├── control/          ViewerControl, scripts and portable view state
│   ├── interop/          CCSDS subsets, PDS archive adapters, CSV/CZML export
│   ├── frames/           State/frame contracts and heritage SPICE adapter
│   ├── cspice-wasm/      Runtime CSPICE WASM and bindings
│   ├── three/            Three.js renderer and renderer plugins
│   ├── cesium-adapter/   CZML scene export and coordinate transforms
│   └── cesium/           Cesium renderer
├── docs/                 Formats, architecture, workflows and validation
└── scripts/              Data preparation, hosting and browser checks
```

- **[Core](../packages/core/README.md)** loads supported Cosmographia-style catalog
  definitions plus Cosmolabe extensions. Compatibility is bounded by the
  [catalog reference](catalog-format.md), available assets and supported
  geometry; Cosmographia Python scripts are not source-compatible with viewer scripts.
- **[Three.js](../packages/three/README.md)** renders trajectories, instrument FOVs,
  event markers, textured globes, terrain, atmospheres, eclipses, rings and ring
  shadows. Surface Explorer and Mars surface workflows remain experimental.
  Catalog data and kernel coverage bound the geometry shown. Ordinary textured
  globes do not yet accept arbitrary runtime imagery overlays.
- **[Control](../packages/control/README.md)** provides host time, selection and camera
  control, scripting and observation hooks. Renderer plugins add custom overlays.
- **[Interop](../packages/interop/README.md)** parses/writes KVN OEM and quaternion
  AEM, parses CDM encounter summaries, and exports CSV time series/intervals and
  CZML availability/ground tracks. OEM is directly loadable as a catalog trajectory;
  AEM/CDM are library transforms, not general viewer drop-in sources. These are
  scoped format implementations, not complete CCSDS message coverage.
- **[Cesium adapter](../packages/cesium-adapter/README.md)** and
  **[Cesium renderer](../packages/cesium/README.md)** support globe-centric integration.
  See [choosing a renderer](../packages/cesium-adapter/CHOOSING_A_RENDERER.md).

For engine details see [CSPICE WASM](../packages/cspice-wasm/README.md), the
[SPICE validation and reference provenance](spice-retirement.md) and [development architecture](../CONTRIBUTING.md#project-layout).
[ROADMAP.md](../ROADMAP.md) tracks planned work; this README describes shipped workflows
rather than promising complete renderer or catalog coverage.

