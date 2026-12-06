# @cosmolabe/frames

Frame, epoch and state-query contracts shared by Cosmolabe's renderers and model.
Use the package from this repository's workspace; see the [development guide](../../CONTRIBUTING.md).

- **StateProvider** evaluates states with explicit target, observer, reference
  frame, epochs and correction convention.
- **FramesService** converts epochs, describes frame chains and evaluates
  transforms using the active kernel set.
- **createHeritageSpice** provides the compatibility adapter used by the viewer
  over [CSPICE WASM](../cspice-wasm/README.md), currently based on NAIF N0067.
  The active catalog and furnished kernels determine actual coverage.

The interfaces and their units are defined in [contracts.ts](src/contracts.ts).
Hosts providing their own states should follow the
[mission-state source contract](../../docs/embedding.md#the-source-contract).
