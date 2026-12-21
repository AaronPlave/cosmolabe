/** Machine-checkable UI/control/script/discovery inventory. No assertion of complete UI parity. */
import { agentDefinitions } from './agent.js';
import { capabilityDomain, defaultAskDefinitions } from './capabilities.js';
import { VERBS } from './verbs.js';

const UI: Readonly<Record<string, string>> = {
  profiles: 'AddProfile / ProfileConfig / ProfileRow / TimelineDock',
  analysis: 'EventFinder / EventDetails / TimelineDock',
  spatial: 'Point Probe / DrawToolbar',
  scene: 'BodyDrawer / NavigationView / ScriptConsole', camera: 'NavigationActions / NavigationView / ScriptConsole',
  time: 'TimeScrubber / TimelineDock / ScriptConsole', activities: 'MissionActivityTimeline / TimelineNavigator / SelectedEventInspector',
  places: 'NavigatePanel', surface: 'SurfaceLayersPanel / ImageryLayersSection', grids: 'SurfaceLayersPanel / ScriptConsole',
  measurements: 'MeasurementPanel', geographic: 'SurfaceLayersPanel / DrawToolbar', readiness: 'Scene loading / SurfaceLayersPanel',
  events: 'EventFinder / EventDetails / TimelineDock', instruments: 'InstrumentViewPanel', bookmarks: 'DisplaySettings / view-link',
  display: 'BodyDrawer / ScriptConsole', capture: 'Command palette / ScriptConsole',
  observations: 'Observations browser and Script Console',
};
/** Existing port methods which have no catalog operation. A new method must be classified here or registered. */
export const CONTROL_CONTRACT_GAPS = {
  getTimelineLayout: 'Trusted host read of the timeline track layout (#344); the same layout shared views carry in their validated timeline envelope.',
  setTimelineLayout: 'Trusted host write of the personal timeline track layout (#344): presentation only, never analysis or the 3D scene.',
  listObservations: 'Trusted host read used by Observations and timeline navigation. The agent surface currently exposes observation image and projection inventories.',
  selectObservation: 'Trusted scene-scoped selection and explicit navigation shared with the browser and timeline.',
  replayObservation: 'Trusted scene-scoped acquisition replay with live geometry preparation.',
  setObservationFootprintPinned: 'Trusted scene-scoped retain and release for one footprint component.',
  clearObservationFootprintPins: 'Trusted host and viewer operation to release the current scene’s footprint pins.',
  setObservationDisplayMode: 'Trusted host and viewer operation for the footprint and projected image channels.',
  projectObservationImage: 'Trusted host operation (#150): for an image its data does not declare, the host vouches for the image URL, the calibrated camera and the acquisition geometry. Agents use showObservationImage for declared images and list, show, hide and remove projections. Archive search and runtime ingestion use the viewer’s observation browser and trusted host providers.',
  resolvePlace: 'Trusted exact body/layer/feature resolver. Agents resolve through bounded searchPlaces and exact refs, which withhold private source identities.',
  getViewState: 'Trusted portable export through existing ViewState v1. Raw catalog/resource state is withheld from agent transport; snapshot/restore uses typed host operations.',
  getSurfaceBasemaps: 'Viewer control for reading exclusive basemap choices and the current selection.',
  setSurfaceBasemap: 'Viewer control for selecting an exclusive basemap or neutral relief.',
  getSelectedMeasurement: 'Observed by listMeasurements; trusted hosts receive full definitions.',
  getSelectedGeographicFeature: 'Scene-scoped geographic selection read; included in notifications.',
  getActivity: 'Activity detail is currently derived from listActivities; direct lookup is not a separate tool.',
  getViewerState: 'Structured view state behind snapshots; observed through operation contracts (state predicates), not offered as a model read.',
  getCamera: 'Used by UI and snapshot; explicit pose read schema missing (#297).',
  getCameraReference: '#297: portable floating-origin read/write schema missing.',
  setCameraReference: '#297: portable floating-origin read/write schema missing.',
  getSelectedActivity: 'Observed by describeScene and receipt readback.',
  getSelectedPlace: 'Observed by describeScene and receipt readback.',
  getPlace: 'Used for exact scene reference readback; searchPlaces is the bounded public read.',
  getTime: 'Observed by describeScene and receipt readback.',
  getRate: 'Observed by describeScene and receipt readback.',
  isPlaying: 'Observed by describeScene and receipt readback.',
  getSelected: 'Observed by describeScene and receipt readback.',
  getTracked: 'Observed by describeScene and receipt readback.',
  getFlight: 'Observed by describeScene and flight receipts.',
  listObjects: 'Bounded by describeScene and resolve.',
  listViewpoints: 'Bounded by describeScene and resolve.',
  snapshot: 'Trusted script serialization; raw text is not exposed to agents.',
  getScene: 'Observed by describeScene; scene identity guards every task.',
  on: 'Infrastructure: task lifecycle, progress and camera ownership events.',
} as const;

export const UI_CAPABILITY_GAPS = [
  { feature: 'Event Finder', ui: 'EventFinder / EventDetails', reason: 'Existing query configuration, run/progress/cancel/results/selection are registered. Trajectory height extrema uses the shared #329 solver, typed operation and native event-to-visualization path.' },
  { feature: 'Geographic file import/export', ui: 'DrawToolbar', reason: 'Bounded annotation edits are supported; local file import/export and authored layer snapshot transport require an explicit portable-resource contract.' },
  { feature: 'Instruments', ui: 'InstrumentViewPanel', reason: 'Synthetic sensor feeds and truthful pointing inspection are registered. Calibrated observation ingestion/authority is owned by #28/#192-195; no calibrated measurements are fabricated.' },
  { feature: 'Bookmarks / view sharing', ui: 'NavigationView / camera bookmark and permalink actions', reason: 'Session bookmark CRUD and same-catalog ViewState v1 restore are registered. Raw portable state capture is trusted-host-only; automatic file/clipboard/network export is withheld.' },
  { feature: 'Surface planner', ui: 'SurfaceLayersPanel / external plan:surface CLI', reason: 'CLI planning/building is outside ViewerControl; no browser filesystem/network tool. #297 owns any future viewer contract.' },
  { feature: 'Terrain appearance / readiness', ui: 'SurfaceAppearanceControls / SurfaceLayersPanel', reason: 'getSurfaceData inventories existing configuration/runtime observations. Appearance writes and bounded readiness predicates are supported. Current-view product-footprint geometry coverage and target LOD are exposed. Arbitrary-region/planet-wide coverage is not a supported predicate.' },
] as const;

export function capabilityCoverage() {
  const direct = new Set(defaultAskDefinitions().map(d => d.name));
  return [
    ...agentDefinitions().map(def => {
      const domain = capabilityDomain(def);
      return { feature: domain, operation: `${domain}.${def.name}`, ui: UI[domain],
        semantic: def.method ?? 'bounded composite read', script: VERBS.has(def.name) ? def.name : null,
        discovery: true, defaultAsk: direct.has(def.name) ? 'direct' : 'discovery', effect: def.effect, permission: def.effect === 'authoring' ? 'approve-authoring' : def.effect === 'export' ? 'approve-external' : def.requiresAuthoring ? 'host-authoring' : 'direct', status: 'registered', missingReason: null,
        // How a result is known (#345): a read; a write checked by its own postconditions; or a stated reason it cannot be.
        writes: def.contract.writes, evidence: def.contract.writes.length === 0 ? 'read' : def.contract.unobservable && !def.contract.observes?.length ? `unobservable: ${def.contract.unobservable}` : 'postconditions' };
    }),
    ...UI_CAPABILITY_GAPS.map(gap => ({ ...gap, operation: null, semantic: null, script: null,
      discovery: false, status: 'gap', missingReason: gap.reason })),
  ];
}
