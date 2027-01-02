/**
 * Machine-checkable UI/control/script/discovery inventory (#328). No assertion of complete UI parity.
 *
 * Registered operations are generated from the live registry. Everything else is a named sub-capability
 * with one honest status: `missing` (a UI action that could be a shared operation and is not one yet),
 * `host-only` (a trusted host can do it through ViewerControl; agents deliberately cannot) or
 * `unsupported` (no operation offers it: local files, the clipboard, or a claim nothing can verify).
 */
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
export type ControlContractKind = 'observed' | 'host-only' | 'infrastructure' | 'missing';
export interface ControlContractGap {
  /** observed: an agent sees this state through `via`; host-only: trusted hosts only, by design;
   *  infrastructure: no user-facing meaning; missing: a viewer action no operation offers yet. */
  readonly kind: ControlContractKind;
  readonly reason: string;
  /** Registered operations through which the state is observed or the work is done instead. */
  readonly via?: readonly string[];
}

const observed = (reason: string, ...via: string[]): ControlContractGap => ({ kind: 'observed', reason, via });
const hostOnly = (reason: string, ...via: string[]): ControlContractGap => ({ kind: 'host-only', reason, ...(via.length ? { via } : {}) });
const missing = (reason: string): ControlContractGap => ({ kind: 'missing', reason });
const infrastructure = (reason: string): ControlContractGap => ({ kind: 'infrastructure', reason });
const RECEIPT_STATE = 'Observed by describeScene and every receipt’s viewer observation.';

/** Existing port methods which have no catalog operation. A new method must be classified here or registered. */
export const CONTROL_CONTRACT_GAPS = {
  getTimelineLayout: hostOnly('Trusted host read of the timeline track layout (#344); the same layout shared views carry in their validated timeline envelope.'),
  setTimelineLayout: hostOnly('Trusted host write of the personal timeline track layout (#344): presentation only, never analysis or the 3D scene.'),
  listObservations: hostOnly('Raw records carry source and preview URLs and runtime source identities. Agents read declared images and projections instead; a bounded observation list is part of the missing observation browser operations.', 'listObservationImages', 'listObservationProjections'),
  selectObservation: missing('The Observations browser and timeline select, seek to and fly to an observation; no agent operation does.'),
  replayObservation: missing('The Observations browser replays an acquisition with live geometry; no agent operation does.'),
  setObservationFootprintPinned: missing('The Observations browser pins one footprint component; no agent operation does.'),
  clearObservationFootprintPins: missing('The Observations browser releases the scene’s footprint pins; no agent operation does.'),
  setObservationDisplayMode: missing('The Observations browser switches the footprint and projected image channels; no agent operation does.'),
  projectObservationImage: hostOnly('For an image its data does not declare, the trusted host vouches for the image URL, the calibrated camera and the acquisition geometry (#150). Archive search and runtime ingestion use the observation browser and trusted host providers.', 'showObservationImage', 'listObservationProjections', 'setObservationProjection', 'removeObservationProjection'),
  resolvePlace: hostOnly('Exact body/layer/feature resolver that returns private source identities. Agents use the bounded place search and exact refs.', 'searchPlaces'),
  getViewState: hostOnly('Portable ViewState v1 capture. Raw catalog and resource state is withheld from agent transport; agents restore a host-supplied state.', 'restoreViewState'),
  getSurfaceBasemaps: missing('The imagery panel reads a body’s exclusive basemap choices; no agent operation does.'),
  setSurfaceBasemap: missing('The imagery panel selects an exclusive basemap or neutral relief; no agent operation does.'),
  getSelectedMeasurement: observed('Observed through the measurement list; trusted hosts receive full definitions.', 'listMeasurements'),
  getSelectedGeographicFeature: observed('Observed by state predicates and selection readback.', 'selectGeographicFeature', 'clearGeographicSelection'),
  getActivity: observed('The getActivity operation answers from the activity list; the direct port lookup adds nothing an agent needs.', 'getActivity', 'listActivities'),
  getViewerState: observed('Structured view state behind snapshots; operation contracts read it through state predicates. Not offered as a model read.', 'checkGoal'),
  getCamera: observed('Every receipt’s viewer observation carries the camera pose; state predicates read it.', 'checkGoal'),
  getCameraReference: observed('Every receipt’s viewer observation carries the floating origin; state predicates read it.', 'checkGoal'),
  setCameraReference: infrastructure('Restores the floating origin without moving the camera, for snapshot and ViewState restore. It changes nothing a person sees, so it is not an agent operation.'),
  getSelectedActivity: observed(RECEIPT_STATE, 'describeScene'),
  getSelectedPlace: observed(RECEIPT_STATE, 'describeScene'),
  getPlace: observed('Exact scene reference readback; the place search is the bounded public read.', 'searchPlaces'),
  getTime: observed(RECEIPT_STATE, 'describeScene'),
  getRate: observed(RECEIPT_STATE, 'describeScene'),
  isPlaying: observed(RECEIPT_STATE, 'describeScene'),
  getSelected: observed(RECEIPT_STATE, 'describeScene'),
  getTracked: observed(RECEIPT_STATE, 'describeScene'),
  getFlight: observed('Observed by describeScene and flight receipts.', 'describeScene'),
  listObjects: observed('Bounded by describeScene and resolve.', 'describeScene', 'resolve'),
  listViewpoints: observed('Bounded by describeScene and resolve.', 'describeScene', 'resolve'),
  snapshot: hostOnly('Trusted script serialization; raw text is not exposed to agents.'),
  getScene: observed('Observed by describeScene; scene identity guards every task.', 'describeScene'),
  on: infrastructure('Task lifecycle, progress and camera ownership events.'),
} as const satisfies Record<string, ControlContractGap>;

export type UiCapabilityStatus = 'missing' | 'host-only' | 'unsupported';
export interface UiCapabilityGap {
  /** The feature the sub-capability belongs to; the feature's own operations are in `supportedBy`. */
  readonly feature: string;
  /** Exactly what is not an agent operation. */
  readonly capability: string;
  readonly ui: string;
  readonly status: UiCapabilityStatus;
  readonly reason: string;
  /** Registered operations that do cover the feature, so a limit never reads as a missing feature. */
  readonly supportedBy: readonly string[];
  /** ViewerControl members behind it, classified in CONTROL_CONTRACT_GAPS. */
  readonly methods?: readonly (keyof typeof CONTROL_CONTRACT_GAPS)[];
  /** Issue that owns the work, when there is one. */
  readonly owner?: string;
}

/**
 * Viewer sub-capabilities without an agent operation. Features whose operations are all registered
 * (Event Finder, continuous timeline profiles, measurements, places, grids, imagery layers) have no row.
 */
export const UI_CAPABILITY_GAPS: readonly UiCapabilityGap[] = [
  { feature: 'Observations', capability: 'Browse, select, replay and pin observations; switch footprint and image display modes', ui: 'ObservationsPanel / ObservationRecordList / TimelineDock', status: 'missing',
    reason: 'Reversible viewer actions with no shared operation yet. A bounded public observation list must withhold source and preview URLs.',
    supportedBy: ['listObservationImages', 'showObservationImage', 'listObservationProjections', 'setObservationProjection', 'removeObservationProjection'],
    methods: ['selectObservation', 'replayObservation', 'setObservationFootprintPinned', 'clearObservationFootprintPins', 'setObservationDisplayMode'], owner: '#479' },
  { feature: 'Observations', capability: 'Archive search, runtime ingestion and projecting an undeclared image', ui: 'ObservationArchiveSearch / ObservationsPanel', status: 'host-only',
    reason: 'The trusted host vouches for image URLs, cameras and acquisition geometry; agents project declared images only.',
    supportedBy: ['listObservationImages', 'showObservationImage'], methods: ['listObservations', 'projectObservationImage'], owner: '#28' },
  { feature: 'Imagery layers', capability: 'Read and select a body’s exclusive basemap', ui: 'ImageryLayersSection', status: 'missing',
    reason: 'The port has the reads and writes; no operation registers them.',
    supportedBy: ['getImagery', 'showImagery', 'addImagery', 'removeImagery', 'setImageryOpacity'], methods: ['getSurfaceBasemaps', 'setSurfaceBasemap'], owner: '#480' },
  { feature: 'Surface planner', capability: 'Plan regions, candidates and estimates in the planner workspace', ui: 'SurfacePlannerPanel', status: 'missing',
    reason: 'Agent control is deferred until there is a concrete use case. #250 owns the authoring UI, not agent parity. Plan and lock files are saved as local files; the plan:surface CLI runs outside the viewer.',
    supportedBy: [] },
  { feature: 'Geographic layers', capability: 'Import and export local geographic files', ui: 'DrawToolbar', status: 'unsupported',
    reason: 'Bounded annotation edits are registered. Local file import/export and authored layer transport need a portable-resource contract; there is no agent filesystem tool.',
    supportedBy: ['listGeographicLayers', 'createAnnotationLayer', 'editAnnotation', 'showGeographicLayer', 'setGeographicLayerStyle'] },
  { feature: 'Bookmarks / view sharing', capability: 'Capture the portable view state', ui: 'DisplaySettings / view-link', status: 'host-only',
    reason: 'ViewState v1 capture includes raw catalog and resource state, so only trusted hosts read it.',
    supportedBy: ['listBookmarks', 'saveBookmark', 'upsertBookmark', 'removeBookmark', 'restoreViewState'], methods: ['getViewState'] },
  { feature: 'Bookmarks / view sharing', capability: 'Copy a permalink or save and load a camera view file', ui: 'DisplaySettings / view-link / camera view import and export', status: 'unsupported',
    reason: 'Clipboard, file and network export are withheld from agents.',
    supportedBy: ['listBookmarks', 'saveBookmark', 'restoreViewState'] },
  { feature: 'Instruments', capability: 'Calibrated sensor measurements', ui: 'InstrumentViewPanel', status: 'unsupported',
    reason: 'Synthetic sensor feeds and pointing inspection are registered. No calibrated measurement is fabricated; calibrated observation authority is owned by the Instrument View initiative.',
    supportedBy: ['listInstruments', 'getInstrument', 'selectInstrument'], owner: '#318' },
  { feature: 'Terrain appearance / readiness', capability: 'Arbitrary-region or planet-wide terrain coverage as a readiness predicate', ui: 'SurfaceLayersPanel', status: 'unsupported',
    reason: 'Current-view product-footprint coverage and target LOD are exposed; coverage of an arbitrary region is not a supported predicate.',
    supportedBy: ['getSurfaceData', 'getSurfaceAppearance', 'setSurfaceAppearance', 'getReadiness', 'waitUntilReady'] },
];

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
      discovery: false, missingReason: gap.reason })),
  ];
}
