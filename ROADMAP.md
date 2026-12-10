# Roadmap

Cosmolabe brings spacecraft state, instruments, surface data, illumination and
the mission timeline into the same spatial analysis workflow. The standalone
viewer and embeddable workspace are first-class; reusable libraries support both.
The point is to answer mission questions, not to replace a general-purpose GIS.

This is a guide to priorities, not a release schedule. The [capabilities
inventory](CAPABILITIES.md) describes what works today; GitHub issues track
current scope and dependencies. Add a schema, extension point or public API when
a concrete mission workflow needs it. Prefer extending the shared tools over
adding a second implementation for a single host. Keep public APIs stable where
possible, document plugin ownership and cleanup, and provide deprecation and
migration guidance before removing a public contract.

| Priority | Next outcomes |
| --- | --- |
| Scientific correctness | Build on [named frames #101](https://github.com/AaronPlave/cosmolabe/issues/101) and improve how [unavailable states and coverage #43](https://github.com/AaronPlave/cosmolabe/issues/43) are reported. Extend reproducible validation around real mission encounters, including the [Europa Clipper tour #410](https://github.com/AaronPlave/cosmolabe/issues/410). Consolidate [trajectory and rotation factories #38](https://github.com/AaronPlave/cosmolabe/issues/38) and tighten [type checking #98](https://github.com/AaronPlave/cosmolabe/issues/98). |
| Mission analysis and observations | Build the [observation browser #408](https://github.com/AaronPlave/cosmolabe/issues/408) on the shipped [observation model #28](https://github.com/AaronPlave/cosmolabe/issues/28). Add [terrain-aware visibility and access windows #254](https://github.com/AaronPlave/cosmolabe/issues/254) independent of display LOD. Finish archive and irregular-surface acceptance, including [Rosetta #107](https://github.com/AaronPlave/cosmolabe/issues/107). [Image projection #150](https://github.com/AaronPlave/cosmolabe/issues/150) has a pinhole [first slice](docs/observation-image-projection.md) bound to #28 records (images declared in observation data) and `ViewerControl`; next are a real irregular-body acquisition (Bennu/Ryugu) and calibrated distortion models (#282). |
| Planetary surfaces and science | Extend runtime imagery to [eligible ordinary globes #407](https://github.com/AaronPlave/cosmolabe/issues/407), and bring [measured small-body surfaces #416](https://github.com/AaronPlave/cosmolabe/issues/416) into the standard catalog where frames, coverage and performance are validated. Support [georeferenced scalar grids #285](https://github.com/AaronPlave/cosmolabe/issues/285) beyond the current catalog science products. Keep texture coverage separate from measured terrain. |
| Mission operations and embedding | Build on shipped host time/selection sync, state coverage and activity metadata ([workspace #304](https://github.com/AaronPlave/cosmolabe/issues/304), [activities #293](https://github.com/AaronPlave/cosmolabe/issues/293)). Improve timeline legibility and evaluate [explicit ephemeris fallback #396](https://github.com/AaronPlave/cosmolabe/pull/396) without obscuring source changes or gaps. |
| Physical visualization | Improve [surface illumination #209](https://github.com/AaronPlave/cosmolabe/issues/209) and [atmosphere from the surface #134](https://github.com/AaronPlave/cosmolabe/issues/134). Improve [terrain shadow stability and horizon occlusion #205](https://github.com/AaronPlave/cosmolabe/issues/205). Keep photographic and simulated lighting distinct and validate ground and orbital views separately. |
| Interaction and performance | Make [responsive layouts #59](https://github.com/AaronPlave/cosmolabe/issues/59), selection and navigation predictable across mouse and touch. Improve terrain-aware movement in [Surface Explorer #51](https://github.com/AaronPlave/cosmolabe/issues/51) and continue real-device testing for [constrained platforms #86](https://github.com/AaronPlave/cosmolabe/issues/86) and [mobile memory #88](https://github.com/AaronPlave/cosmolabe/issues/88). Judge optimizations against usable mission scenes. |
| Automation and extensibility | Close gaps in analysis control and verification ([capability parity #328](https://github.com/AaronPlave/cosmolabe/issues/328), [agent workflows #315](https://github.com/AaronPlave/cosmolabe/issues/315)). Use the same viewer contracts for host adapters, scripts and [external agent/MCP control #312](https://github.com/AaronPlave/cosmolabe/issues/312). Add plugin hooks when there is a named use case. |

The public examples, portable view links, embeddable workspace, mission
activities and provenance, place navigation and runtime imagery are already
available with the limits described in [Capabilities](CAPABILITIES.md). The
[viewer guide](docs/viewer-overview.md) and [technical references](README.md#architecture-and-embedding)
explain how to use them.

A universal GIS, maneuver design or trajectory optimization, and one-for-one
Cosmographia compatibility are not goals. Framework wrappers, new plugin
families and deterministic video export are deferred until an actual workflow
requires them.
