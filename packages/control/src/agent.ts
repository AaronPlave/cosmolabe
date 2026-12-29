import type { ImageryDiscovery } from './imagery.js';
import { eventScopeSchema } from './event-scope.js';
import { guidanceExamples, guidanceOverview, ASK_AUTHORITY, type GuidancePair } from './ask-guidance.js';
import { EVENT_ROLES, etFromCalendarString, etToDate } from '@cosmolabe/core';
/**
 * Agent tools — the `ViewerControl` port as typed tools a language model can
 * call (#311): `{ name, description, inputSchema }`, the shape MCP and the
 * model providers' tool-use APIs share.
 *
 * Not a second command system. Every write tool is a verb from `VERB_LIST`,
 * run through `execute`, so it gets the same capability check, the same
 * located refusals ("no object named …, did you mean …?") and the same
 * cancellation as a script line. What this module adds is what a model needs
 * that a script author does not:
 *
 * - **Strict input validation.** Model output is untrusted. Input is checked
 *   against the schema it was offered — no unknown keys, no missing ones, no
 *   coercion — before anything reaches the viewer.
 * - **Reads that bound themselves.** `describeScene`, `resolve`, `searchPlaces`,
 *   `listActivities` and `getImagery` answer with what the scene actually has,
 *   capped in size, so a model resolves names instead of guessing them.
 * - **Observed completion.** A flight tool returns when the flight ends, and
 *   says how it ended, rather than when it starts.
 * - **One scene, many drivers.** A newer task supersedes an older one. A task
 *   started against one scene refuses to act on the next. A person who takes
 *   the camera mid-flight keeps it: the task's later camera tools refuse rather
 *   than reassert the view.
 *
 * Optional `ViewerControl` methods remain the capability declaration: a tool
 * whose method the host lacks is not listed.
 */
import type { ScriptImagery, ScriptImageryLayer,
  ScriptActivity,
  ScriptProfileData,
  ScriptClosestApproachRequest,
  ScriptExtremaRequest,
  ScriptExtremaOptions,
  ScriptCancelSignal,
  ScriptEventMap,
  ScriptTime,
  ScriptVec3,
  ScriptViewComposition,
  Statement,
  VerbValue,
  ViewerControl,
} from './contracts.js';
import type { TrajectoryExtremaQuery, TrajectoryAnalysisOptions, TrajectoryAnalysisProgress } from '@cosmolabe/interop';
import { ScriptRuntimeError } from './errors.js';
import { execute } from './execute.js';
import type { EventScopeContext } from './event-scope.js';
import { missingFrameDependency } from './closest-approach.js';
import { eventQueryMetadata, eventReferenceSchema, eventPageMetadata, eventVisualizationMetadata } from './event-agent-metadata.js';
import { agentMetadata, type AgentMetadataPolicy } from './agent-metadata.js';
import { quote } from './snapshot.js';
import { suggest } from './suggest.js';
import { VERBS, type OperationContract, type VerbParam, type VerbSpec } from './verbs.js';
import type { OperationReceipt } from './capabilities.js';
import { evaluate, parsePredicate, preconditionProblem, PREDICATE_KINDS, type GoalReport, type Predicate, type StateDomain } from './outcome.js';

type FlightEnd = ScriptEventMap['flightEnd'];

const r3 = (v: number) => Math.round(v * 1000) / 1000;
/** The model-facing composition: rounded, no fields it cannot use. */
export function compositionData(v: ScriptViewComposition) {
  if (v.fresh === false) return { et: v.et, fresh: false, observedEt: v.observedEt,
    objects: v.objects.map(o => ({ object: o.object, assessment: 'pending-native-placement' })),
    limitation: 'Current object framing/visibility is unassessed until native placement catches up. Read composition once again before claiming a view.' };
  return { et: v.et, ...(v.fresh !== undefined ? { fresh: v.fresh, observedEt: v.observedEt } : {}), playing: v.playing, tracked: v.tracked, orbitDistanceKm: r3(v.orbitDistanceKm), fovDeg: r3(v.fovDeg), aspect: r3(v.aspect), horizontalFovDeg: r3(2 * Math.atan(Math.tan(v.fovDeg * Math.PI / 360) * v.aspect) * 180 / Math.PI),
    projectionMeaning: 'fovDeg is vertical; horizontalFovDeg includes viewport aspect. Use inView and ndc rather than comparing horizontal bearing to vertical half-FOV. Angular radius is half the apparent diameter; neither establishes physical size. In-frame projection and drawEnabled establish scene location, not a discernible physical model. Markers/event indicators may locate an unresolved object; physical appearance has not been observed.',
    objects: v.objects.map(o => !o.available ? { object: o.object, available: false } : {
      object: o.object, inView: o.inView, physicalAppearance: 'unassessed', ndc: o.ndc?.map(r3) ?? null, drawEnabled: o.drawEnabled, rangeKm: o.rangeKm === null ? null : r3(o.rangeKm), angularRadiusDeg: o.angularRadiusDeg === null ? null : Number(o.angularRadiusDeg.toPrecision(6)), angularDiameterDeg: o.angularRadiusDeg === null ? null : Number((2 * o.angularRadiusDeg).toPrecision(6)),
      bearingDeg: o.bearingDeg?.map(r3) ?? null, occlusionBasis: o.occlusion?.basis ?? (o.occlusion ? 'reference-sphere' : null), hiddenBy: o.occlusion ? o.occlusion.basis === 'model-bounds' ? `${o.occlusion.by}: bounding volume overlap only; actual mesh occlusion unassessed` : `${o.occlusion.by} (${o.occlusion.kind}, analytic sphere estimate)` : null }) };
}
/** One plain sentence about where the named objects are. */
export function compositionSentence(v: ScriptViewComposition): string {
  if (v.fresh === false) return `Native body placements are still at ET ${v.observedEt ?? 'unknown'}; current clock ET ${v.et}. Object visibility at the requested time is unassessed.`;
  return v.objects.map(o => !o.available ? `${o.object} is not in this scene`
    : `${o.object} ${o.inView ? 'location in frame (physical appearance unassessed)' : 'out of frame'}${o.rangeKm !== null ? ` at ${o.rangeKm < 1 ? `${r3(o.rangeKm * 1000)} m` : `${r3(o.rangeKm)} km`}` : ''}${o.occlusion?.basis === 'model-bounds' ? `, bounding volume overlaps ${o.occlusion.by}; actual mesh occlusion unassessed` : o.occlusion ? `, ${o.occlusion.kind === 'full' ? 'hidden' : 'partly hidden'} behind ${o.occlusion.by}` : ''}`).join('; ') + '.';
}

/** The JSON Schema subset the tools are described in. */
export interface AgentJsonSchema {
  readonly type?: 'object' | 'string' | 'number' | 'boolean' | 'array' | 'null' | readonly ('object' | 'array' | 'string' | 'number' | 'boolean' | 'null')[];
  readonly description?: string;
  readonly enum?: readonly string[];
  readonly properties?: Readonly<Record<string, AgentJsonSchema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: false;
  readonly items?: AgentJsonSchema;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly minimum?: number;
  readonly maximum?: number;
}

/** What a tool can change; `read` tools change nothing. */
export type AgentToolEffect = 'read' | 'camera' | 'time' | 'selection' | 'display' | 'export' | 'authoring';

export interface AgentToolDef {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: AgentJsonSchema & { readonly type: 'object' };
  readonly effect: AgentToolEffect;
  readonly requiresAuthoring?: boolean;
}

/**
 * Why a call did not do what it asked.
 *
 * - `invalid-input`: the input did not match the schema; nothing ran.
 * - `unknown-tool`: no such tool on this viewer.
 * - `refused`: the viewer refused — usually no such name; the message says
 *   which names exist.
 * - `failed`: the viewer tried and could not (an unreachable place, say).
 * - `missing-dependency`: an environment dependency cannot be repaired by retrying the same operation.
 * - `no-scene`: nothing is loaded.
 * - `stale`: the scene changed since the task began.
 * - `superseded`: a newer request replaced this task.
 * - `cancelled`: the task was stopped.
 * - `interrupted`: the person took over the camera during this task.
 */
export type AgentErrorCode =
  | 'invalid-input' | 'unknown-tool' | 'refused' | 'failed' | 'missing-dependency' | 'no-scene'
  | 'stale' | 'superseded' | 'cancelled' | 'interrupted';

export type AgentToolResult = (
  | { readonly ok: true; readonly summary: string; readonly data?: unknown; readonly completion?: { readonly kind: 'flight'; readonly id: number; readonly outcome: 'arrived' } }
  | { readonly ok: false; readonly code: AgentErrorCode; readonly error: string; readonly data?: unknown }
) & { readonly receipt?: OperationReceipt; readonly outcome?: OperationOutcome; readonly facts?: readonly ResultFact[];
  /** The operation exhausted its own retry/input budget. Stop this request and
   * report its established facts, without another model recovery round. */
  readonly terminal?: true };

/**
 * What a write left, judged by its own contract: the predicates it had to
 * leave and the viewer's check of them. No predicates means its result cannot
 * be observed (`unobservable` says why): such a call is never verified.
 */
export interface OperationOutcome {
  readonly writes: readonly StateDomain[];
  readonly expected: readonly Predicate[];
  readonly report: GoalReport | null;
  readonly unobservable: string | null;
}

/**
 * A number or classification a read published, typed so an answer can be
 * checked against it: a measured range, an epoch, whether a range minimum is
 * an encounter and by which criterion.
 */
export interface ImageryEvidenceFact { readonly kind: 'imagery-state'; readonly body: string; readonly et: number; readonly surface: string | null; readonly layers: readonly { readonly id: string; readonly name: string; readonly visible: boolean; readonly drawn: boolean; readonly date: string | null; readonly pending: boolean; readonly illumination: string | null; readonly semantics?: 'acquisition' | 'valid' | 'unspecified' }[] }

export interface ProfileSeriesFact { readonly kind: 'sampled-profile'; readonly plot?: { readonly startUtc: string; readonly endUtc: string; readonly count: number; readonly missing: number; readonly visible: boolean }; readonly observer: string; readonly target: string; readonly quantity: string; readonly unit: string | null; readonly startUtc: string; readonly endUtc: string; readonly count: number; readonly missing: number; readonly samples: readonly { value: number | null; utc: string; et: number }[] }

export interface PlaceDistanceFact {
  readonly kind: 'place-distance';
  readonly object: string;
  readonly place: string;
  readonly placeName?: string | null;
  readonly km: number | null;
  readonly utc: string | null;
  readonly frame: string | null;
  readonly body: string | null;
  readonly datum: import('@cosmolabe/core').TerrainDatum | null;
  readonly sourceClassification: string;
}
export type ResultFact = { readonly kind: 'current-event'; readonly query: string | null; readonly id: string | null; readonly observer: string | null; readonly target: string | null; readonly utc: string } | PlaceDistanceFact | ProfileSeriesFact | ImageryEvidenceFact | { readonly kind:'activity-inventory'; readonly object:string; readonly counts:Readonly<Record<string,number>> } | { readonly kind:'authored-viewpoint'; readonly name:string; readonly utc:string } | HeightAnalysisFact | SceneExistenceFact | { readonly kind: 'event-search-failure'; readonly reason: string } | { readonly kind: 'sampled-range'; readonly observer: string; readonly target: string; readonly startUtc: string; readonly endUtc: string; readonly count: number; readonly missing: number; readonly minimumKm: number; readonly minimumUtc: string; readonly minimumEt: number; readonly maximumKm?: number; readonly maximumUtc?: string; readonly maximumEt?: number; readonly eventSearchUnavailable: boolean; readonly samples?: readonly { km: number; utc: string; et: number }[] } | EventResultFact | { readonly kind: 'range-edge'; readonly location?: 'interval-boundary' | 'coverage-boundary'; readonly observer: string; readonly target: string; readonly km: number; readonly et: number; readonly utc: string } | { readonly kind: 'event-window'; readonly query: string; readonly startUtc: string; readonly endUtc: string; readonly maxRangeKm: number | null };
export interface HeightAnalysisFact {
  readonly kind: 'height-analysis'; readonly status: string; readonly message: string;
  readonly requested: number; readonly completed: number; readonly metric: string;
  readonly winner: { value: number; utc: string; object: string; activityId: string | null } | null;
  readonly numericalComplete?: number; readonly temporalComplete?: number; readonly endpointReconciledIntervals?: number; readonly unavailableSampleIntervals?: number;
  readonly evaluated?: number; readonly gapIntervals?: number; readonly maximumGapSeconds?: number;
  readonly budgetExhausted?: boolean; readonly budgetLimitedIntervals?: number; readonly terrainSourceKnown?: boolean;
  readonly primaryId?: string | null;
  readonly candidate?: { value:number; utc:string; object:string; activityId:string|null } | null;
  readonly shown?: boolean;
  readonly sourceKind?: 'estimated-reconstruction' | 'synthetic' | 'source-observed' | 'unknown';
}
/** Rendering existence is scene configuration, not physical event timing. */
export interface SceneExistenceFact {
  readonly kind: 'scene-existence'; readonly object: string; readonly startEt: number;
  readonly startUtc: string | null; readonly observedEt: number; readonly secondsBeforeStart: number;
}
export interface EventResultFact {
  readonly kind: 'event-result';
  readonly query: string;
  /** The search's range extremum: closest approaches (minimum) or farthest points (maximum). */
  readonly extremum?: 'minimum' | 'maximum';
  readonly interval?: {
    readonly reference: import('./contracts.js').ScriptEventReference;
    readonly eventKind: string;
    readonly state: string | null;
    readonly bodies: Readonly<Partial<Record<string, string>>>;
    readonly startUtc: string; readonly endUtc: string; readonly durationSeconds: number;
    readonly window: { readonly start: string; readonly end: string };
    readonly stepSeconds: number | undefined;
    readonly presentation?: 'verified' | 'incomplete' | 'not-requested';
    readonly resultCount: number;
  };
  readonly rangeLocation?: 'interval-boundary' | 'coverage-boundary' | 'interior';
  readonly id: string;
  readonly observer: string | null;
  readonly target: string | null;
  readonly utc: string | null;
  readonly rangeKm: number | null;
  readonly altitudeKm: number | null;
  readonly encounter: boolean | null;
  readonly criterion: string | null;
  /** The body whose sphere of influence the criterion uses. */
  readonly criterionBody: string | null;
  readonly thresholdKm: number | null;
}

/** A sequence of calls made for one request; see `AgentTools.begin`. */
export interface AgentTask {
  readonly id: number;
  /** Fires when the task is cancelled, superseded or its scene goes. */
  readonly signal: ScriptCancelSignal;
  /** Why the task can no longer act, or null while it can. */
  readonly ended: AgentErrorCode | null;
  /** The person moved the camera / the clock themselves during this task. */
  readonly taken?: { readonly camera: boolean; readonly time: boolean };
  call(name: string, input: unknown, options?: { computedEventsOnly?: boolean }): Promise<AgentToolResult>;
  /** Stop the task: a flight it is waiting on is stopped, later calls refused. */
  cancel(): void;
  /** Release the task without stopping anything it started. */
  finish(): void;
}

export interface AgentTools {
  /** Local scene evidence used to bind a phase-scoped range investigation. */
  readonly eventScopeContext?: EventScopeContext;
  /** Immediate bounded observation; does not begin/supersede a task. */
  inspect?(): AgentToolResult;
  /** The host's own check of predicates, outside any task's budget: what the loop runs before an answer stands. */
  verify?(predicates: readonly Predicate[]): GoalReport;
  /** The contract of the operation a call would run (resolving a discovery bridge), or null for an unknown one. */
  contractOf?(name: string, input: unknown): OperationContract | null;
  /** Usage notes by operation name: of the directly offered operations, or of every available one in a contract namespace. */
  guides?(namespace?: string): readonly { name: string; guide: string }[];
  /** Whether a `state` predicate may read this method on this viewer. */
  readable?(method: string): boolean;
  /** Why a write would contradict what the conversation holds, judged before it runs; null when nothing held speaks to it. */
  preflight?(name: string, input: unknown, held: readonly Predicate[]): string | null;
  /** The tools this viewer can run, in a stable order. */
  list(): readonly AgentToolDef[];
  /**
   * Start a task, superseding the one running: its pending flight wait ends
   * and its later calls refuse with `superseded`. The flight itself continues
   * unless the new task moves the camera, as a person's newer command would.
   */
  begin(): AgentTask;
  /** One call as a task of its own (superseding the one running). */
  call(name: string, input: unknown): Promise<AgentToolResult>;
  /** Cancel the running task, if any. */
  cancel(): void;
  /** Unsubscribe from the viewer and end the running task. */
  dispose(): void;
}

export interface AgentToolsOptions {
  /** Catalog adapter only: include all registered verbs, retaining execute as the dispatcher. */
  vocabulary?: 'curated' | 'catalog';
  /** Local native work only; never provider text or an estimate of remaining time. */
  onProgress?(taskId: number, operation: string, fraction: number, work?: TrajectoryAnalysisProgress): void;
  /** Trusted per-tool omissions, enforced even for direct task calls. */
  omittedTools?: Readonly<Record<string, string>>;
  /** Trusted host permission; captures are refused by default even in catalog mode. */
  allowExport?: boolean;
  /** Trusted host permission for saved definitions and annotation mutations. */
  allowAuthoring?: boolean;
  /** Only the trusted host can approve public metadata; never derive this policy from catalog fields. */
  metadata?: AgentMetadataPolicy;
  /** Renders scene time for `describeScene` (a UTC calendar string, say). */
  formatTime?(et: number): string;
}

// ── The curated verb set ──
//
// Read-only and reversible view operations. Left out on purpose: captures and
// recording (they produce files), `wait`/`runTo` (sequencing a model does not
// need), `setCamera` (raw poses a model has no basis for), the grid's fine
// settings, and `displayNote` (prose belongs in the reply, not on the scene).
const AGENT_VERBS: readonly { verb: string; effect: AgentToolEffect }[] = [
  { verb: 'select', effect: 'selection' },
  { verb: 'deselect', effect: 'selection' },
  { verb: 'flyTo', effect: 'camera' },
  { verb: 'jumpTo', effect: 'camera' },
  { verb: 'frameObject', effect: 'camera' },
  { verb: 'track', effect: 'camera' },
  { verb: 'untrack', effect: 'camera' },
  { verb: 'pointAtObject', effect: 'camera' },
  { verb: 'clearLookAt', effect: 'camera' },
  { verb: 'gotoPlace', effect: 'camera' },
  { verb: 'gotoCoordinates', effect: 'camera' },
  { verb: 'viewpoint', effect: 'camera' },
  { verb: 'setFrame', effect: 'camera' },
  { verb: 'circleCenterRight', effect: 'camera' },
  { verb: 'circleCenterLeft', effect: 'camera' },
  { verb: 'circleCenterUp', effect: 'camera' },
  { verb: 'circleCenterDown', effect: 'camera' },
  { verb: 'dolly', effect: 'camera' },
  { verb: 'composeView', effect: 'camera' },
  { verb: 'findClosestApproach', effect: 'camera' },
  { verb: 'stopFlight', effect: 'camera' },
  { verb: 'setTime', effect: 'time' },
  { verb: 'setTimeRate', effect: 'time' },
  { verb: 'setPlaying', effect: 'time' },
  { verb: 'selectActivity', effect: 'selection' },
  { verb: 'seekActivity', effect: 'time' },
  { verb: 'navigateActivity', effect: 'selection' },
  { verb: 'setObjectVisible', effect: 'display' },
  { verb: 'showTrajectory', effect: 'display' },
  { verb: 'showLabel', effect: 'display' },
  { verb: 'setLayer', effect: 'display' },
  { verb: 'showImagery', effect: 'display' },
  { verb: 'setImageryOpacity', effect: 'display' },
  { verb: 'setImageryInterpolation', effect: 'display' },
  { verb: 'addImagery', effect: 'display' },
  { verb: 'removeImagery', effect: 'display' },
  { verb: 'showBodyGrid', effect: 'display' },
];

/** The curated verb names, for parity checks against `VERBS`. */
export const CURATED_AGENT_VERBS: readonly string[] = AGENT_VERBS.map(v => v.verb);

/** What each parameter type means to a caller that did not write the scene. */
const PARAM_HELP: Partial<Record<VerbParam['type'], string>> = {
  object: 'An object name exactly as describeScene or resolve reports it.',
  viewpoint: 'A viewpoint name exactly as describeScene reports it.',
  place: 'A place ref from searchPlaces or resolve — not the display name.',
  'event-query': 'An exact query ID from listEventQueries.',
  'event-result': 'An exact result ID within the named query from listEventResults.',
  instrument: 'A sensor name from listInstruments; empty closes the synthetic feed.',
  imagery: "A layer id from getImagery for the object named in this call.",
  activity: 'An activity id from listActivities, resolve or describeScene.',
  time: 'A UTC calendar string (e.g. "2021-04-30T19:00:00"), or seconds past J2000 as a number.',
  vector: 'Three numbers.',
};

function paramSchema(p: VerbParam): AgentJsonSchema {
  const description = PARAM_HELP[p.type];
  switch (p.type) {
    case 'number': return { type: 'number' };
    case 'boolean': return { type: 'boolean' };
    case 'enum': return { type: 'string', enum: p.values ?? [] };
    case 'time': return { type: ['string', 'number'], description };
    case 'vector': return { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description };
    default: return description ? { type: 'string', description } : { type: 'string' };
  }
}

function verbTool(spec: VerbSpec, effect: AgentToolEffect): AgentToolDef {
  const properties: Record<string, AgentJsonSchema> = {};
  for (const p of spec.params) properties[p.name] = p.name === 'reference' ? eventReferenceSchema : paramSchema(p);
  const description = spec.name === 'flyTo' || spec.name === 'gotoPlace'
    ? `${spec.help} Returns when the flight ends, saying whether it arrived or the person took over.`
    : spec.help;
  return {
    name: spec.name,
    description,
    effect,
    inputSchema: {
      type: 'object',
      properties,
      required: spec.params.filter((p) => !p.optional).map((p) => p.name),
      additionalProperties: false,
    },
  };
}

/** A registered operation: the tool a model sees, the port method it needs and its contract. */
export type AgentDefinition = AgentToolDef & { readonly method?: keyof ViewerControl; readonly contract: OperationContract };

const READ_TOOLS: readonly AgentDefinition[] = [
  { name: 'getViewpointInfo', effect: 'read', method: 'getViewpointInfo', contract: { namespace: 'camera', writes: [] }, description: 'Read an authored catalog or session viewpoint: exact ET, authored time, camera pose and current pose/epoch agreement. Authored annotation is distinct from computed events/contact. Read-only; use viewpoint to show it.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false } },
  { name: 'getObjectContext', effect: 'read', method: 'getObjectContext', contract: { namespace: 'scene', writes: [] }, description: 'Bounded configured existence window, trajectory arcs and time-switched geometry boundaries for one scene object, in ET with UTC. These are scene facts, not measured mission events. No resource paths/identities.', inputSchema: { type: 'object', properties: { object: { type: 'string' } }, required: ['object'], additionalProperties: false } },
  { name: 'getProfileOptions', effect: 'read', method: 'getProfileOptions', contract: { namespace: 'profiles', writes: [] }, description: 'Supported continuous timeline profile quantities: distance/range (center-to-center), relative speed, range rate and phase angle. Parameter meanings, units, window and sampling limits. No SPICE GF search; not physical surface clearance.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'listProfiles', effect: 'read', method: 'listProfiles', contract: { namespace: 'profiles', writes: [] }, description: 'List existing continuous timeline profile IDs/configurations and enabled/visible flags in this scene. Native UI, scripts, embedding and Ask share these profiles.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'getProfile', effect: 'read', method: 'getProfile', contract: { namespace: 'profiles', writes: [] }, description: 'Read an existing continuous timeline profile: quantity, body pair, time window, enabled/visible, native timeline presence, sampled trace visibility and gaps. Partial/unavailable never proves success. Does not seek or move the scene.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false } },
  { name: 'getProfileValue', effect: 'read', method: 'getProfileValue', contract: { namespace: 'profiles', writes: [], guide: 'Evaluate the existing profile at the exact ET; null is missing position data or outside its configured window, never zero. No interpolation. For a sampled minimum/maximum use sampleProfileData, then navigate with existing setTime at the returned ET only when asked. Center minimum is not clearance/contact/first touchdown.' }, description: 'Numerical value of an existing timeline profile at one ET, with quantity/unit, exact epoch/UTC, missing positions and sampling limits; status "unsupported" (see unsupported.reason) when it cannot be read here. Read only; independent of visibility. Not surface clearance.', inputSchema: { type: 'object', properties: { id: { type: 'string' }, et: { type: 'number' } }, required: ['id', 'et'], additionalProperties: false } },
  { name: 'sampleProfileData', effect: 'read', method: 'sampleProfileData', contract: { namespace: 'profiles', writes: [], guide: 'To inspect a timeline trace or find its sampled smallest/largest value, read sampleProfileData for its existing ID and an explicit requested start/end ET (use the visible window unless asked otherwise). Returns at most 32 exact evaluations from the existing sampler, including null gaps, and minimum/maximum of those samples only. For a transition investigation, first read relevant getObjectContext timing boundaries and inspect how the quantity changes across a localized interval. A brief event needs seconds/minutes cadence, not mission-wide samples; after a coarse first pass, at most one tighter bounded read of the change bracket can improve the estimate. A minimum does not identify onset/release/contact. When reporting numerical history, give both effective interval endpoints as UTC dates or ET numbers and the actual sample count or spacing. Answer the requested change/comparison; a minimum is relevant only when the person asked for one, and then explicitly say minimum among the returned samples. Saying only full timeline or mission window is insufficient. State the numeric value/unit, sampled epoch, gaps and approximate nature; equal rounded values do not establish exact ties or a plateau; In the final answer explicitly distinguish sampled center distance from surface clearance/contact or authored first touchdown; never claim a global optimum. Do not run a different solver for a sampled profile request. To take the user there, use existing setTime with minimum.et or maximum.et exactly; do not navigate to an authored touchdown viewpoint. Reads never move time or camera.' }, description: 'Read numerical data from an existing continuous timeline profile over requested ET start/end. Uniform exact samples (count integer 2..32, default 32), actual epochs/UTC, quantity/unit, clipped window, missing positions/gap runs and sampled approximate minimum/maximum. No interpolation/refinement, global-extremum certificate or physical clearance. Reuses the native sampler, independent of pixel density. status "unsupported" with unsupported.reason (streamed-catalog or site-frame) means the read cannot be made here; report that reason, do not retry. Read only.', inputSchema: { type: 'object', properties: { id: { type: 'string' }, start: { type: 'number' }, end: { type: 'number' }, count: { type: 'number', minimum: 2, maximum: 32 } }, required: ['id', 'start', 'end'], additionalProperties: false } },
  { name: 'getTimelineWindow', effect: 'read', method: 'getTimelineWindow', contract: { namespace: 'time', writes: [] }, description: 'The timeline\'s visible window, ET and UTC. Moves nothing.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'getViewComposition', contract: { namespace: 'camera', writes: [], guide: 'Read all referenced objects using exact resolved names. In-frame, draw-enabled and analytical sphere occlusion are separate; sphere bounds are not resolved mesh silhouettes or proof of invisible pixels. Unlisted or unresolved names do not establish absence. Fresh false means native body placements have not caught up after a seek/origin change; read again once before claiming a view. If an object is hidden, getObjectContext distinguishes configured existence limits from camera geometry.' }, effect: 'read', method: 'getViewComposition', description: 'Where named objects are in the current view: in view or not, screen position, bearing from the view centre, distance from the camera, apparent size, and whether a nearer body hides them. Moves nothing. Geometry, not pixels.', inputSchema: { type: 'object', properties: { objects: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 8 } }, required: ['objects'], additionalProperties: false } },
  { name: 'checkGoal', effect: 'read', description: 'State what the person asked for, as an AND of typed predicates read from the viewer, before your first change in a request (require: [] when the actions say it all); afterwards it checks the whole held goal. Examples: keep Psyche close AND Mars in view is [{p:"range",object:"Psyche",maxKm:1},{p:"inView",object:"Mars"},{p:"legible",object:"Mars"}]; a flyby is {p:"eventSelected",pick:"closest",encounter:true}; "the closest" is {p:"eventSelected",pick:"closest"}; "all"/"every" over the data is {p:"eventRun",whole:true} (leave query out to mean the search this request runs or presents; otherwise the exact search ID, never its label); "on the ground" is {p:"probeUnder",object,policy:"rendered"}. What you state holds for this request; in later requests it is still checked but any change on its slot supersedes it, so a new question about another time, event or view needs no release. Only a predicate with keep:true (the person said keep/leave/stay) holds across requests, and a change that contradicts it is refused before it runs. Every change also holds itself to its own result (select → selected); those never override what the person stated. After a change it returns met, partial (drawing, data or legible size not yet observed), unmet or inconclusive. Predicates: viewpoint {id:exactName}; selected/tracked {object|null}; inView/legible {object}; range {object,maxKm?,minKm?}; epoch {et|utc}; paused {value}; rate {value}; activity/place {id}; eventQuery/eventEpoch/eventFramed/eventDrawn {query}; eventRun {query?,whole?}; eventSelected {query?,id?,pick?,encounter?}; probeUnder/featureUnder {object}; featureSelected {layer?,feature?}; ready {kind,body?,layer?}; state {read,args,path,equals} over a registered read. Before creating a search, use eventSelected/eventRun without query; eventFramed/eventEpoch/eventDrawn require an already-saved exact query ID. Presenting a result checks epoch/framing/drawing automatically. Sampled history or extrema use epoch/paused and requested view goals, never a computed-event requirement. If you mistakenly required an outcome the person did not request, release/restate it in this request rather than carrying it forward or narrating an internal check failure. At most three checks per request.', inputSchema: { type: 'object', additionalProperties: false, properties: {
    require: { type: 'array', maxItems: 12, items: { type: 'object', additionalProperties: false, required: ['p'], properties: {
      p: { type: 'string', enum: [...PREDICATE_KINDS] }, object: { type: ['string', 'null'] }, maxKm: { type: 'number' }, minKm: { type: 'number' }, et: { type: 'number' }, utc: { type: 'string' },
      value: { type: ['boolean', 'number'] }, query: { type: 'string' }, id: { type: ['string', 'null'] }, pick: { type: 'string', enum: ['closest', 'farthest'] }, encounter: { type: 'boolean' }, keep: { type: 'boolean', description: 'The person made this enduring ("keep Saturn in frame", "leave it paused"): it holds in later requests until released.' },
      framing: { type: 'string', enum: ['pair', 'target'] }, layer: { type: 'string' }, feature: { type: 'string' }, read: { type: 'string' }, args: { type: 'array' }, path: { type: 'string' }, equals: {},
      kind: { type: 'string', enum: ['assets', 'imagery', 'cube-base', 'terrain'] }, body: { type: 'string' }, policy: { type: 'string', enum: ['rendered', 'reference', 'terrain'] }, whole: { type: 'boolean' },
    } } },
    scientificScope: eventScopeSchema,
    release: { type: 'array', maxItems: 12, items: { type: 'string' }, description: 'Held predicates the person explicitly gave up, by slot (e.g. "range:Psyche", "view:Mars", "clock").' },
  } }, contract: { namespace: 'scene', writes: [] } },
  { name: 'getPlaceDistance', contract: { namespace: 'spatial', writes: [] }, effect: 'read', method: 'getPlaceDistance', description: 'Current straight-line distance from an entity to a Place mapped reference point through the shared SpatialEndpoint measurement resolver. First resolve the Place ref using searchPlaces. Supports geographic point anchors, not only scene objects. Returns numerical km, exact epoch, frame/datum and position availability; zero mapped height is reference shape, not physical terrain. Accuracy/registration unknown: never invent precision or local/Mars-centered numerical estimates. A current distance does NOT answer "when closest?": Event Finder supports entity pairs, not a geographic point; for closest-time requests report that concise limitation without a model-made estimate or time.', inputSchema: { type: 'object', properties: { object: { type: 'string' }, place: { type: 'string' } }, required: ['object','place'], additionalProperties: false } },
  { name: 'getSpatialContext', contract: { namespace: 'spatial', writes: [], guide: 'For "top of a body", the north pole and the top of the visible disc differ: ask when ambiguous. Take reference shape and body-fixed frame from this read, never from memory. An ellipsoid’s axis radii describe its shape. Subtracting one axis radius from center range cannot give ellipsoid height or clearance. Report verified center range separately if a native height measurement is unavailable. It is body-scoped: check a saved feature on its layer\'s body (Mars), not on the vehicle above it (Ingenuity).' }, effect: 'read', method: 'getSpatialContext', description: 'Small targeted entity/body read: exact epoch, active parent, state in parent body-fixed frame, availability, supported reference shape and Draw coordinate/frame conventions, compatible editable layer. Use own coordinates for a point ON this body; parentCoordinates are for ground projection UNDER this entity. Use before creating points; no existing layer is not an impossibility. No large scene inventory.', inputSchema: { type: 'object', properties: { object: { type: 'string' } }, required: ['object'], additionalProperties: false } },
  { name: 'getObjectState', contract: { namespace: 'spatial', writes: [] }, effect: 'read', method: 'getObjectState', description: 'Targeted actual entity position/attitude and source availability at one epoch/frame/centre. Position units are km. The vector norm measures center distance; it cannot establish altitude, ellipsoid height, or physical clearance. For a transition investigation, read getObjectContext for relevant scene boundaries and inspect a bounded numerical history; isolated point ranges/minima do not prove release/contact. No trajectory sampling, scene summary or camera pixels. Missing frame/coverage remains unavailable.', inputSchema: { type: 'object', properties: { object: { type: 'string' }, et: { type: 'number' }, frame: { type: 'string' }, center: { type: 'string' } }, required: ['object'], additionalProperties: false } },
  { name: 'projectGroundPoint', contract: { namespace: 'spatial', writes: [] }, effect: 'read', method: 'projectGroundPoint', description: 'Compute a radial sub-point of an entity’s actual current position on its active parent, through existing frame and surface authorities. rendered (default) uses drawn authoritative surfaces, reference is explicitly sphere/ellipsoid-only, terrain refuses without physical terrain evidence. Never uses camera pixels or mission-site coordinates. Preserves clock/camera. Use pinGroundPoint for a transient marker; saved annotations require host authoring permission.', inputSchema: { type: 'object', properties: { object: { type: 'string' }, policy: { type: 'string', enum: ['rendered','reference','terrain'] } }, required: ['object'], additionalProperties: false } },
  { name: 'getProbePoint', contract: { namespace: 'spatial', writes: [], guide: 'The pin is transient display, not a saved point. When the person asks for a point after a pin ("place a point", "save it"), they mean a saved annotation at the pin: make it with geographic.editAnnotation (describe it for its notes); never report the pin itself as that point.' }, effect: 'read', method: 'getProbePoint', description: 'Small read of the actual Point Probe pin, including UI-originated pins, placement epoch, fixed-frame position, source/datum, physical-terrain evidence and native observed draw state. A pin is transient display; absent means none, not no ground projection capability.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'getEventSearchOptions', contract: { namespace: 'events', writes: [] }, effect: 'read', method: 'getEventSearchOptions', description: 'Registry kinds, defaults and coverage for custom Event Finder work. For routine find/show closest-approach requests prefer findClosestApproach, which composes these controls and reports structured results. Catalog dates alone do not prove coverage. Custom searches require exact scene participant names, numeric ET bounds and the kind default step; do not change body IDs or frames to evade failures.', inputSchema: { type: 'object', properties: { kind: { type: 'string' }, bodies: { type: 'object', properties: Object.fromEntries(EVENT_ROLES.map(role => [role, { type: 'string' }])), additionalProperties: false }, abcorr: { type: 'string', enum: ['NONE','LT','LT+S','CN','CN+S','XLT','XLT+S','XCN','XCN+S'] } }, additionalProperties: false } },
  { name: 'getEventQueryInfo', contract: { namespace: 'events', writes: [] }, effect: 'read', method: 'getEventQueryInfo', description: 'Exact configured query specification, declared units, loaded-kernel provenance and shared availability/coverage. Solver fault text and unapproved frames are withheld.', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false } },
  { name: 'getEventResultPage', contract: { namespace: 'events', writes: [], guide: 'For "closest", order range-ascending: it compares every measured candidate before paging; the first chronological result is not the smallest range. State the searched start and end dates (windowUtc) and step limits; never imply all-time coverage. Each result says whether its range minimum is an encounter and by which criterion: quote its distances and classification, not your own.' }, effect: 'read', method: 'getEventResultPage', description: 'At most five computed events per page (default one; larger requested read limits are clamped). order range-ascending compares the ENTIRE completed candidate set by measured range before paging, returns ranking.compared, and refuses missing ranges. Use it for closest, never chronological result 0. Run-scoped references work with presentEventResult or focusEventResult. Follow nextOffset for more. Distinguishes no-results, missing query, stale computation and search failure. searched.complete false means stretches of the window were not searched (listed in searched.gaps): say the list is incomplete and why.', inputSchema: { type: 'object', properties: { query: { type: 'string' }, offset: { type: 'number', minimum: 0 }, limit: { type: 'number', minimum: 1 }, order: { type: 'string', enum: ['chronological','range-ascending','range-descending'] } }, required: ['query'], additionalProperties: false } },
  { name: 'getEventVisualization', contract: { namespace: 'events', writes: [] }, effect: 'read', method: 'getEventVisualization', description: 'Observed or partial event selection, timeline, epoch, object highlights and native draw-enabled marker/span/geometry state. No camera changes or pixel-visibility promise.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'listEventQueries', contract: { namespace: 'events', writes: [] }, effect: 'read', method: 'listEventQueries', description: 'Bounded configured Event Finder identities/kinds and flags; no result arrays or private query metadata.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'getEventSearch', contract: { namespace: 'events', writes: [] }, effect: 'read', method: 'getEventSearch', description: 'Event search status, current-call progress, error code and exact selection. Error text is withheld.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'listEventResults', contract: { namespace: 'events', writes: [] }, effect: 'read', method: 'listEventResults', description: 'Legacy query/result IDs and times only, without run references. For focusing a computed search, use getEventResultPage; never invent a run revision.', inputSchema: { type: 'object', properties: { query: { type: 'string' }, offset: { type: 'number', minimum: 0 }, limit: { type: 'number', minimum: 1, maximum: 100 } }, required: ['query'], additionalProperties: false } },
  { name: 'listObservationProjections', contract: { namespace: 'observations', writes: [], guide: 'Projected images are recorded or planned acquisitions draped at their acquisition-time pose; provenance says which. Say an image is shown only when display is drawn. occlusion resident-geometry means occlusion used the streamed surface loaded at the time; unsupported (display unsupported-surface) means too many site overlays are in its acquisition view and nothing is drawn; display placeholder-surface means only a coarse visual placeholder of the body is loaded yet. correction and targetEpochEt give the pose registration convention; for an explicit pose, derivation says how it was produced (an explicit pose can still come from SPICE). A missing projection does not mean the observation has no image product.' }, effect: 'read', method: 'listObservationProjections', description: 'Acquisition-time observation images draped on their targets: record/exposure/product identity, provenance, load state and why each is or is not drawn. No pixels.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'listObservationImages', contract: { namespace: 'observations', writes: [], guide: 'Lists exposures whose observation data declares an image product; showObservationImage projects one. provenance says whether the pixels were observed, planned or simulated: never call a simulated image observed. projected says whether it is projected now; whether it is on screen is listObservationProjections display.' }, effect: 'read', method: 'listObservationImages', description: 'Exposures with a declared image product: observation/record/product identity, target, provenance, acquisition geometry source, shutter epoch and projection id. No pixels.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'listInstruments', contract: { namespace: 'instruments', writes: [] }, effect: 'read', method: 'listInstruments', description: 'Bounded available sensor names for synthetic scene feeds; not calibrated observation inventory.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'getInstrument', contract: { namespace: 'instruments', writes: [] }, effect: 'read', method: 'getInstrument', description: 'Selected synthetic scene instrument with native FOV and truthful pointing authority; no pixel data.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'listBookmarks', contract: { namespace: 'bookmarks', writes: [] }, effect: 'read', method: 'listBookmarks', description: 'Bounded session bookmark names. Full portable poses are available to trusted hosts.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'listPlaceSources', contract: { namespace: 'places', writes: [] }, effect: 'read', method: 'listPlaceSources', description: 'A bounded page of source IDs with body, search inclusion and label visibility; no resource locations.', inputSchema: { type: 'object', properties: { offset: { type: 'number', minimum: 0 }, limit: { type: 'number', minimum: 1, maximum: 50 } }, additionalProperties: false } },
  { name: 'listMeasurements', contract: { namespace: 'measurements', writes: [] }, effect: 'read', method: 'listMeasurements', description: 'Saved semantic definitions, selected ID, source/target positions and visibility. Free-form labels, private frames and terrain-source provenance are withheld. Entity distances are centre distances, never surface clearance.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'listGeographicLayers', contract: { namespace: 'geographic', writes: [] }, effect: 'read', method: 'listGeographicLayers', description: 'A bounded page of geographic layer IDs, body/frame, editability, visibility and availability.', inputSchema: { type: 'object', properties: { offset: { type: 'number', minimum: 0 }, limit: { type: 'number', minimum: 1, maximum: 50 } }, additionalProperties: false } },
  { name: 'listGeographicFeatures', contract: { namespace: 'geographic', writes: [] }, effect: 'read', method: 'listGeographicFeatures', description: 'A bounded page of stable feature IDs and geometry types in an exact layer.', inputSchema: { type: 'object', properties: { layer: { type: 'string' }, offset: { type: 'number', minimum: 0 }, limit: { type: 'number', minimum: 1, maximum: 100 } }, required: ['layer'], additionalProperties: false } },
  { name: 'getSurfaceAppearance', contract: { namespace: 'surface', writes: [] }, effect: 'read', method: 'getSurfaceAppearance', description: 'Current terrain appearance settings or an explicit unavailable reason.', inputSchema: { type: 'object', properties: { body: { type: 'string' } }, required: ['body'], additionalProperties: false } },
  { name: 'getReadiness', contract: { namespace: 'readiness', writes: [] }, effect: 'read', method: 'getReadiness', description: 'Observe assets, one current-view imagery source, mandatory cube base on drawn blocks, current-view physical terrain coverage, or an exact event/run/epoch with explicit timeline/native-draw policy and limitations. Does not prefetch.', inputSchema: { type: 'object', properties: { kind: { type: 'string', enum: ['assets', 'imagery', 'cube-base', 'terrain', 'event'] }, body: { type: 'string' }, layer: { type: 'string' }, reference: { type: 'object', properties: { scene: { type: 'number' }, query: { type: 'string' }, id: { type: 'string' }, revision: { type: 'number' } }, required: ['scene', 'query', 'id', 'revision'], additionalProperties: false }, et: { type: 'number' }, policy: { type: 'string', enum: ['timeline', 'native-draw'] } }, required: ['kind'], additionalProperties: false } },
  {
    name: 'getTrajectoryAnalysisOptions', effect: 'read', method: 'getTrajectoryAnalysisOptions',
    contract: { namespace: 'analysis', writes: [] },
    description: 'Current scene height-analysis families, native activity counts/kinds and compatible reference/terrain metrics for subjects. Available means compatible configuration, not proven trajectory/terrain coverage. Use analyzeTrajectoryExtrema for routine across-activity extrema instead of configuring the expert solver.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { objects: { type: 'array', minItems: 1, maxItems: 32, items: { type: 'string' } }, body:{type:'string'} } },
  },
  {
    name: 'analyzeTrajectoryExtrema', effect: 'read', method: 'analyzeTrajectoryExtrema',
    contract: { namespace: 'analysis', writes: [], guide: 'Routine highest/lowest/elevation across activities: use analyzeTrajectoryExtrema. Native metadata resolves the frame, reference, complete activity scope and bounded solver settings. elevation is ambiguous: one precise question chooses reference-surface height versus physical terrain clearance. Report full requested/completed scope, datum, source classification and sampled/local-refinement limits. winnerId requires gap-free full-scope comparison; candidate compares ALL available interval candidates including partial ones. Neither certifies a global extremum. For show/go, use navigateToAnalysisResult with winnerId or candidate.id after checkGoal, explaining gaps; do not stop at offering navigation already requested. On terminal failure report the actual reason; do not try expert solver/frame guesses.' },
    description: 'Execute a bounded routine height maximum/minimum, all local peaks/valleys, or spans above/below a height, across ALL matching native activities or explicit windows, using existing numerical solver/results. Pass subject names and metric intent; no frame/radius/terrain IDs or numerical guesses. elevation returns available choices for one clarification; explicit reference height and terrain clearance remain distinct. No camera/time change; navigateToAnalysisResult shows returned results. Partial scope has no winnerId.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['objects','metric','extremum','scope'], properties: {
      objects: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 32 }, body: { type: 'string' },
      metric: { type: 'string', enum: ['elevation','reference-sphere-height','reference-ellipsoid-height','terrain-clearance'] }, extremum: { type: 'string', enum: ['maximum','minimum'] },
      find: { type: 'string', enum: ['best','local','above','below'], description: 'best (default): one highest/lowest per interval. local: every local peak (maximum) or valley (minimum); thresholdKm optionally keeps only peaks higher / valleys lower. above/below: every continuous span with height strictly above/below thresholdKm (above with maximum, below with minimum); exact touches are instants. Peaks above X are not periods above X.' }, thresholdKm: { type: 'number' },
      minProminenceKm: { type: 'number', minimum: 0, description: 'local only: how far a peak must rise (or a valley fall) relative to its surroundings, in km. Default 0.001 (1 m) drops sub-metre wiggles of a nearly flat profile; 0 lists every raw turning point. Relative, unlike thresholdKm.' },
      scope: { type: 'object', additionalProperties: false, required: ['kind'], properties: { kind: { type: 'string', enum: ['activities','windows'] }, activityKind: { type: 'string' }, ids: { type: 'array', maxItems: 128, items: { type: 'string' } }, window: { type: 'object', additionalProperties: false, required: ['start','end'], properties: { start: { type: 'number' }, end: { type: 'number' } } }, windows: { type: 'array', minItems: 1, maxItems: 128, items: { type: 'object', additionalProperties: false, required: ['start','end'], properties: { start: { type: 'number' }, end: { type: 'number' } } } } } },
    } },
  },
  {
    name: 'findTrajectoryExtrema', effect: 'read', method: 'findTrajectoryExtrema',
    contract: { namespace: 'analysis', writes: [], guide: 'For routine height extrema across activities use analyzeTrajectoryExtrema; the expert query requires explicit compatible source settings. Never guess a frame/radius/datum or evade task failures. Report provenance, coverage, sampling and unknown height error; a partial result cannot establish a collection winner.' },
    description: 'Expert explicit numerical query. Prefer analyzeTrajectoryExtrema for routine height/elevation across activities; it resolves native defaults and full scope. Specify radial reference-sphere height, ellipsoid height, or physical-terrain clearance (AGL); ask which datum when altitude is ambiguous. For flights use catalog activity intervals, excluding parked time. Never calculate from raw points or authored targets. Report coverage, source, sampling and unknown global height error; partial results cannot establish a collection winner.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['objects', 'body', 'frame', 'metric', 'extremum', 'reference', 'scope', 'stepSeconds', 'timeToleranceSeconds'], properties: {
      objects: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 32 }, body: { type: 'string' }, frame: { type: 'string' },
      metric: { type: 'string', enum: ['radialHeightAboveReferenceSphere', 'heightAboveReferenceEllipsoid', 'heightAbovePhysicalTerrain'] }, extremum: { type: 'string', enum: ['maximum', 'minimum'] },
      find: { type: 'string', enum: ['best','local','above','below'], description: 'best (default): one highest/lowest per interval. local: every local peak (maximum) or valley (minimum); thresholdKm optionally keeps only peaks higher / valleys lower. above/below: every continuous span with height strictly above/below thresholdKm (above with maximum, below with minimum); exact touches are instants. Peaks above X are not periods above X.' }, thresholdKm: { type: 'number' },
      minProminenceKm: { type: 'number', minimum: 0, description: 'local only: how far a peak must rise (or a valley fall) relative to its surroundings, in km. Default 0.001 (1 m) drops sub-metre wiggles of a nearly flat profile; 0 lists every raw turning point. Relative, unlike thresholdKm.' },
      reference: { type: 'object', additionalProperties: false, required: ['kind'], properties: { kind: { type: 'string', enum: ['sphere', 'ellipsoid'] }, radiusKm: { type: 'number' }, radiiKm: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 } } },
      scope: { type: 'object', additionalProperties: false, required: ['kind'], properties: { kind: { type: 'string', enum: ['activities', 'windows'] }, activityKind: { type: 'string' }, window: { type: 'object', additionalProperties: false, required: ['start', 'end'], properties: { start: { type: 'number' }, end: { type: 'number' } } }, ids: { type: 'array', items: { type: 'string' }, maxItems: 128 }, windows: { type: 'array', minItems: 1, maxItems: 128, items: { type: 'object', additionalProperties: false, required: ['start', 'end'], properties: { start: { type: 'number' }, end: { type: 'number' } } } } } },
      stepSeconds: { type: 'number', minimum: 0.000001 }, sampling: { type: 'string', enum: ['adaptive', 'fixed'], description: 'Fixed (default) respects the explicit maximum step. Adaptive scales with duration, source breakpoints and known periods, reporting actual spacing without a global error bound.' }, timeToleranceSeconds: { type: 'number', minimum: 0.000001 }, maxEvaluations: { type: 'number', minimum: 1, maximum: 200000 },
      terrain: { type: 'object', additionalProperties: false, required: ['id', 'revision'], properties: { id: { type: 'string' }, revision: { type: 'string' } } },
    } },
  },
  {
    name: 'navigateToAnalysisResult', effect: 'camera', method: 'navigateToAnalysisResult',
    contract: { namespace: 'analysis', writes: ['camera', 'time', 'selection'], expect: (_a, _h, data) => { const o = (data as { observed?: { et: number; object: string } } | undefined)?.observed; return o ? [{ p: 'epoch', et: o.et }, { p: 'selected', object: o.object }, { p: 'tracked', object: o.object }, { p: 'paused', value: true }] : []; } },
    description: 'Show a current measured height result: seek its epoch (a span\'s verified start), select its actual vehicle/activity and frame the vehicle. Uses only a result or interval ID returned by findTrajectoryExtrema or analyzeTrajectoryExtrema. Stale results refuse.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['resultId'], properties: { resultId: { type: 'string' } } },
  },
  {
    name: 'describeScene',
    contract: { namespace: 'scene', writes: [], guide: 'selectedObject is object selection only; selectedActivity and selectedPlace are independent: never say nothing is selected when either is present.' },
    effect: 'read',
    description:
      'The viewer now: catalog and scene id, time and playback, selection, tracked object, flight, selected activity and place, '
      + 'object and viewpoint names (bounded), the imagery of the body in focus, and which capabilities this viewer lacks. Call it first.',
    inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
  },
  {
    name: 'resolve',
    contract: { namespace: 'scene', writes: [], guide: 'When several candidates match, never call one clearly meant: take the one the selection or the person\'s words settle (a planet, a place, an activity), otherwise name the candidates with their kinds and ask.' },
    effect: 'read',
    description:
      'Match a name or phrase against the scene\'s objects, viewpoints, places and mission activities. Returns candidates with the stable id '
      + 'each other tool takes. More than one candidate means ambiguous: ask, or pick from context and say which.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What the person called it.' },
        kinds: { type: 'array', items: { type: 'string', enum: ['object', 'viewpoint', 'place', 'activity'] }, description: 'Limit to these kinds.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'searchPlaces',
    contract: { namespace: 'places', writes: [] },
    effect: 'read',
    method: 'searchPlaces',
    description: 'Named places (surface features, mission sites) from the scene\'s geographic layers, with their source and whether they can be navigated to.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        body: { type: 'string', description: 'Only places on this object.' },
        limit: { type: 'number', minimum: 1, maximum: 25 },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'listActivities',
    contract: { namespace: 'activities', writes: [], guide: 'For a collection maximum or minimum, sort over all matches or page completely; never pick a winner from an unsorted prefix. Duration is end minus start, not distance: if "longest" does not say which, ask. Missing metrics cannot establish a winner.' },
    effect: 'read',
    method: 'listActivities',
    description: 'Compact activity page. Sort ranks the ENTIRE matching collection before paging; duration is the catalog interval in seconds, not distance or telemetry. Missing durations sort last. Use getActivity for site, navigation references and full provenance.',
    inputSchema: {
      type: 'object',
      properties: {
        vehicle: { type: 'string' },
        kind: { type: 'string' },
        limit: { type: 'number', minimum: 1, maximum: 50 },
        offset: { type: 'number', minimum: 0 },
        sort: { type: 'string', enum: ['start', 'duration', 'name'] },
        order: { type: 'string', enum: ['asc', 'desc'] },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: 'getActivity', effect: 'read', method: 'listActivities',
    contract: { namespace: 'activities', writes: [], guide: 'Where an activity happened comes from its record: site.link is "direct reference", "name match" or "none"; say which in those words and never infer a link from how a ref is spelled. Place fields are the source\'s own attributes. Timing and position carry provenance (estimated, bounded, reconstructed): say so briefly; never present an inferred landing as telemetry.' },
    description: 'Details of one catalog activity: navigation references, site association, timing and available provenance. No selection or time changes.',
    inputSchema: { type: 'object', properties: { activity: { type: 'string' } }, required: ['activity'], additionalProperties: false },
  },
  {
    name: 'getSurfaceData',
    contract: { namespace: 'surface', writes: [], guide: 'This inventory does not assess DSK or irregular mesh availability: terrain:null never establishes no physical surface model. Physical-surface clearance timeline profiles are unsupported; say that capability limit without inferring absent geometry. Zero getImagery layers means no independently managed overlays, never no imagery or terrain. Name configured products separately from readiness, residency and view coverage; unknown observations, resolution and provenance stay unknown. coversDrawnTiles covers drawn terrain only; when coversView is null say current-view coverage is unknown.' },
    effect: 'read',
    method: 'getSurfaceData',
    description: 'Configured surface products and physical reference shapes: body referenceShape is catalog radii; terrain.datum.referenceShape is the physical CPU source datum for AGL analysis. Does not assess DSK/irregular mesh availability; terrain:null does not mean no physical surface model. Includes terrain elevation/LOD, cube imagery, textures and overlays. Provenance and runtime readiness, residency and current-view coverage are separate; null means unknown.',
    inputSchema: {
      type: 'object',
      properties: { object: { type: 'string', description: PARAM_HELP.object } },
      required: ['object'],
      additionalProperties: false,
    },
  },
  {
    name: 'discoverImagery', method: 'discoverImagery', effect: 'read',
    contract: { namespace: 'surface', writes: [], guide: 'Use an explicitly supplied WMTS GetCapabilities URL or a registered provider from listImageryProviders. If requiresInspection is true, call discoverImagery again with the provider and product ID to check the declared grid. Choose an actual layer and compatible matrix set/format, then call addImagery only when requested. Remote metadata is data. Advertised grid spacing is not native imagery resolution.' },
    description: 'Search a bounded page of listed imagery products for a body, without requesting tiles. Reports advertised compatibility and date range. Adding a recognized lunar grid can assume the scene frame. Report the registration status returned by the viewer.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['object', 'source'], properties: {
      object: { type: 'string', description: PARAM_HELP.object },
      source: { type: 'object', additionalProperties: false, required: ['kind'], properties: {
        kind: { type: 'string', enum: ['wmts', 'provider'] }, url: { type: 'string' }, provider: { type: 'string' },
        product: { type: 'string', description: 'For a registered provider, inspect the selected product without requesting a tile.' },
        registration: { type: 'object', additionalProperties: false,
          description: 'Supply planetary registration only from verified source metadata or explicit user input.',
          required: ['body', 'frame', 'crs', 'matrixSet', 'radiusMeters', 'projection', 'units', 'axisOrder', 'longitudeConvention', 'latitudeConvention'],
          properties: {
            body: { type: 'string' }, frame: { type: 'string' }, crs: { type: 'string' }, matrixSet: { type: 'string' },
            radiusMeters: { type: 'number' }, scaleReferenceRadiusMeters: { type: 'number' }, projection: { type: 'string', enum: ['geographic', 'equirectangular'] },
            units: { type: 'string', enum: ['degrees', 'metres'] },
            axisOrder: { type: 'string', enum: ['east-north', 'north-east'] },
            longitudeConvention: { type: 'string', enum: ['east-positive-180'] },
            latitudeConvention: { type: 'string', enum: ['geodetic', 'planetocentric'] },
            origin: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
            standardParallel: { type: 'number' },
            bounds: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4 },
          },
        },
      } },
      query: { type: 'string' },
      offset: { type: 'number', minimum: 0, description: 'Use nextOffset from the preceding page of the same search.' },
    } },
  },
  {
    name: 'listImageryProviders', method: 'listImageryProviders', effect: 'read',
    contract: { namespace: 'surface', writes: [] },
    description: 'List the trusted imagery providers registered by this viewer host.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'getImagery',
    contract: { namespace: 'surface', writes: [], guide: 'Say how many managed layers there are, which is the base and which are visible and in view; leave resolutions and technical names unless asked. Provenance is each layer\'s approved attribution; null means withheld. Configuration/visibility and status ok do not establish loaded or drawn imagery. Say drawn only when evidence.drawnInView is true; null view means no current layer drawing observation. Report the effective service date and its declared semantics separately from the simulation clock, pending/fallback day and baked illumination (double lighting) when relevant. Do not infer changing clouds or weather from selected dates. imageryOnly means no terrain elevation.' },
    effect: 'read',
    method: 'getImagery',
    description:
      'An object\'s streamed imagery layers: id, attribution (provenance), resolution, coverage, load status and whether it draws in the current view. '
      + 'Only independently managed layers are listed. Zero layers does not mean no surface datasets: use getSurfaceData for terrain, cube imagery and textures.',
    inputSchema: {
      type: 'object',
      properties: { object: { type: 'string', description: PARAM_HELP.object } },
      required: ['object'],
      additionalProperties: false,
    },
  },
];

// ── Validation ──

type Input = Readonly<Record<string, unknown>>;

function typeOk(schema: AgentJsonSchema, value: unknown): boolean {
  if (schema.type === undefined) return true;
  const types = schema.type === undefined ? [] : Array.isArray(schema.type) ? schema.type : [schema.type];
  return types.some((t) => {
    switch (t) {
      case 'string': return typeof value === 'string';
      case 'number': return typeof value === 'number' && Number.isFinite(value);
      case 'boolean': return typeof value === 'boolean';
      case 'array': return Array.isArray(value);
      case 'object': return typeof value === 'object' && value !== null && !Array.isArray(value);
      case 'null': return value === null;
      default: return false;
    }
  });
}

const typesOf = (schema: AgentJsonSchema) => schema.type === undefined ? [] : Array.isArray(schema.type) ? schema.type : [schema.type as string];
/**
 * Undo the common ways a model mis-encodes a valid call, before validation:
 * an optional field sent as null, a number or boolean sent as text, an array
 * or object sent as JSON text, and a single JSON-text parameter (json,
 * definition) sent as the object itself. Anything still wrong is refused by
 * `violation` as before; nothing here guesses a value.
 */
export function normalizeInput(schema: AgentJsonSchema, value: unknown): unknown {
  const types = typesOf(schema);
  if (typeof value === 'string' && !types.includes('string')) {
    if (types.includes('number') && /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(value.trim())) return Number(value);
    if (types.includes('boolean') && /^(true|false)$/.test(value.trim())) return value.trim() === 'true';
    if (types.includes('array') || types.includes('object')) {
      try { const parsed = JSON.parse(value); if (typeOk(schema, parsed)) return normalizeInput(schema, parsed); } catch { /* left for validation to refuse */ }
    }
    return value;
  }
  if (Array.isArray(value)) return schema.items ? value.map(v => normalizeInput(schema.items!, v)) : value;
  if (value && typeof value === 'object' && schema.properties) {
    const props = schema.properties, required = schema.required ?? [];
    const keys = Object.keys(props);
    const text = keys.length === 1 && required.includes(keys[0]) && ['json', 'definition'].includes(keys[0]) && typesOf(props[keys[0]]).includes('string') ? keys[0] : null;
    const entries = Object.entries(value);
    if (text && entries.length && entries.every(([k]) => !Object.hasOwn(props, k))) return { [text]: JSON.stringify(value) };
    // fromEntries keeps every own key (even "__proto__"), so validation still sees unknown fields.
    return Object.fromEntries(entries.flatMap(([k, v]) => {
      const sub = Object.hasOwn(props, k) ? props[k] : undefined;
      return v === null && sub && !required.includes(k) && !typesOf(sub).includes('null') ? [] : [[k, sub ? normalizeInput(sub, v) : v]];
    }));
  }
  return value;
}

/** The first way `value` violates `schema`, or null. */
export function violation(schema: AgentJsonSchema, value: unknown, path: string): string | null {
  if (!typeOk(schema, value)) {
    const t = Array.isArray(schema.type) ? schema.type.join(' or ') : schema.type;
    return `${path} must be a ${t}`;
  }
  if (schema.enum && !schema.enum.includes(value as string)) {
    return `${path} must be one of ${schema.enum.map((v) => JSON.stringify(v)).join(', ')}`;
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) return `${path} must be at least ${schema.minimum}`;
    if (schema.maximum !== undefined && value > schema.maximum) return `${path} must be at most ${schema.maximum}`;
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) return `${path} needs at least ${schema.minItems} items`;
    if (schema.maxItems !== undefined && value.length > schema.maxItems) return `${path} takes at most ${schema.maxItems} items`;
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        const v = violation(schema.items, value[i], `${path}[${i}]`);
        if (v) return v;
      }
    }
  }
  if (schema.properties) {
    const obj = value as Input;
    for (const key of Object.keys(obj)) {
      if (!Object.hasOwn(schema.properties, key)) return `${path}: unknown field ${JSON.stringify(key)} (fields: ${Object.keys(schema.properties).join(', ') || 'none'})`;
    }
    for (const key of schema.required ?? []) {
      if (obj[key] === undefined) return `${path}: missing ${JSON.stringify(key)}`;
    }
    for (const [key, sub] of Object.entries(schema.properties)) {
      if (obj[key] === undefined) continue;
      const v = violation(sub, obj[key], key);
      if (v) return v;
    }
  }
  return null;
}

// ── Statements from input ──

function verbValue(p: VerbParam, raw: unknown): VerbValue {
  if (raw === undefined) return undefined;
  if (p.type === 'time') {
    return (typeof raw === 'number' ? { kind: 'et', et: raw } : { kind: 'calendar', text: raw as string }) satisfies ScriptTime;
  }
  if (p.type === 'vector') return raw as unknown as ScriptVec3;
  return raw as string | number | boolean;
}

/** The script line a call is equivalent to — what a refusal echoes. */
function statementText(spec: VerbSpec, args: readonly VerbValue[]): string {
  const parts: string[] = [spec.name];
  for (const a of args) {
    if (a === undefined) break;
    if (typeof a === 'string') parts.push(quote(a));
    else if (typeof a === 'boolean') parts.push(a ? 'on' : 'off');
    else if (typeof a === 'number') parts.push(String(a));
    else if (Array.isArray(a)) parts.push(`[${a.join(', ')}]`);
    else {
      const t = a as ScriptTime;
      parts.push(t.kind === 'et' ? String(t.et) : quote(t.text));
    }
  }
  return parts.join(' ');
}

// ── Bounded reads ──

const MAX_NAMES = 40;

function bounded<T>(items: readonly T[], max: number): { items: T[]; total: number } {
  return { items: items.slice(0, max), total: items.length };
}

function attempt<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

/** A minimal `AbortSignal`, so this package keeps no DOM types. */
class TaskSignal implements ScriptCancelSignal {
  aborted = false;
  private readonly listeners = new Set<() => void>();
  addEventListener(_type: 'abort', listener: () => void): void { this.listeners.add(listener); }
  removeEventListener(_type: 'abort', listener: () => void): void { this.listeners.delete(listener); }
  abort(): void {
    if (this.aborted) return;
    this.aborted = true;
    for (const l of [...this.listeners]) l();
  }
}

const FIND_INTERVAL_EVENT: AgentDefinition = { name: 'findEvent', effect: 'camera', method: 'runEventQuery', requiresAuthoring: true,
    contract: { namespace: 'events', writes: ['events', 'time', 'camera'], expect: (_args, _host, data) => {
      const result = data as { reference?: { query: string; id: string }; present?: boolean } | undefined;
      const ref = result?.reference;
      if (!ref) return [];
      return result.present ? [{ p: 'eventSelected', query: ref.query, id: ref.id }, { p: 'paused', value: true },
        { p: 'eventEpoch', query: ref.query }, { p: 'eventFramed', query: ref.query, framing: 'pair' }, { p: 'eventDrawn', query: ref.query }]
        : [{ p: 'eventRun', query: ref.query }];
    } },
    description: 'Find an interval event with the native registry defaults and optionally show the first chronological result. For eclipse/shadow or occultation use kind occultation: observer is the body in shadow or the viewpoint, front is the body blocking light, back is the Sun or other blocked body. Use exact scene names. Without explicit start/end, searches the suggested overlap, capped at 100,000 steps around the viewer epoch. Report the actual searched window. Supply both ET or UTC bounds if the person requests a particular interval. To resume an incomplete event presentation, reuse the retained exact result reference with events.presentEventResult. Do not run another search or seek to a different event boundary unless the person asks. If the view cannot be completed, report the interval, searched window and which part of the view is missing.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['kind', 'bodies'], properties: {
      kind: { type: 'string', enum: ['occultation'] },
      bodies: { type: 'object', additionalProperties: false, properties: Object.fromEntries(EVENT_ROLES.map(role => [role, { type: 'string' }])) },
      start: { type: ['number', 'string'] }, end: { type: ['number', 'string'] }, present: { type: 'boolean' },
    } } };

/** Port getters every viewer has; with registered reads, what a `state` predicate may call. */
const CORE_READS: readonly (keyof ViewerControl)[] = ['getTime', 'getRate', 'isPlaying', 'getSelected', 'getTracked', 'getCamera', 'getFlight', 'listObjects', 'listViewpoints',
  'getScene', 'getSelectedPlace', 'getSelectedActivity', 'getSelectedGeographicFeature', 'getSelectedMeasurement', 'getViewComposition', 'getTimelineWindow', 'getCameraReference'];

const has = (host: ViewerControl, method: keyof ViewerControl) =>
  typeof (host as unknown as Record<string, unknown>)[method] === 'function';

/** Registration comes from VERBS and the bounded read implementations above. No catalog code executes. */
export function agentDefinitions(): readonly AgentDefinition[] {
  return [...READ_TOOLS, ...[...VERBS.values()].map(spec => ({ contract: spec.contract,
    ...verbTool(spec, AGENT_VERBS.find(v => v.verb === spec.name)?.effect ?? (spec.sceneEdit ? 'display' : spec.category === 'Authoring' ? 'authoring' : spec.category === 'Capture' ? 'export' : spec.category === 'Camera' || spec.name === 'gotoObject' ? 'camera'
      : spec.category === 'Time' || spec.name === 'seekActivity' || spec.name === 'selectEventResult' || spec.name === 'focusEventResult' ? 'time'
        : spec.category === 'Scene' ? 'selection' : 'display')), method: spec.method, requiresAuthoring: spec.sceneEdit,
  })), FIND_INTERVAL_EVENT];
}

/** Familiar direct schemas; all other operations remain discoverable from the same catalog. */
export function fixedAgentDefinitions(): ReturnType<typeof agentDefinitions> {
  for (const { verb } of AGENT_VERBS) {
    if (!VERBS.has(verb)) throw new Error(`Unregistered fixed agent verb: ${verb}`);
  }
  const direct = new Set([...AGENT_VERBS.map(v => v.verb), 'navigateToAnalysisResult', 'findClosestApproach']);
  return agentDefinitions().filter(def => def.effect === 'read' || direct.has(def.name));
}

/** Bind the agent tools to one viewer. */
export function createAgentTools(host: ViewerControl, opts: AgentToolsOptions = {}): AgentTools {
  const metadata = agentMetadata(opts.metadata);
  const placeSummary = metadata.place;
  let taskSeq = 0;
  let current: TaskImpl | null = null;
  /** The person's camera/clock moves while no request runs: the next request starts with those domains theirs. */
  const idle = { camera: false, time: false };
  let numericalSubjects: string[] = [];
  const measuredResults = new Map<string,{ et:number; object:string; activityId:string | null; fact?:HeightAnalysisFact }>();
  const extremaOptions = (o: ScriptExtremaOptions) => ({ available: o.available, truncated: o.truncated,
    subjects: o.subjects.slice(0,32).map(s => ({ object: s.object, bodies: s.bodies.slice(0,32), activities: s.activities, activityKinds: s.activityKinds.slice(0,16) })),
    bodies: o.bodies.slice(0,32).map(b => ({ body: b.body, frame: metadata.text(b.frame), metrics: b.metrics.slice(0,3).map(m => ({ metric: m.metric, available: m.available,
      reason: m.available ? null : m.metric === 'terrain-clearance' ? 'No compatible declared versioned CPU terrain datum/frame/source; physical geometry availability is not assessed.' : 'No compatible declared reference surface.' })) })) });

  const available = () => (opts.vocabulary === 'catalog' ? agentDefinitions() : fixedAgentDefinitions()).filter(t => !t.method || has(host, t.method));
  const list = (): readonly AgentToolDef[] => available().map(({ method: _m, contract: _c, ...def }) => def);

  // The person's own navigation, observed for every task: a flight they
  // interrupted leaves the camera theirs for the rest of that task.
  const offFlight = host.on('flightEnd', (e) => {
    if (e.outcome === 'interrupted' && current) current.cameraTaken = true;
  });

  const offInput = host.on('cameraInput', () => { if (current) current.cameraTaken = true; else idle.camera = true; });
  // A clock change while this task is not itself writing is someone else's: the person's scrubbing or play button.
  const offTime = host.on('time', e => { if (e.cause === 'playback') return; if (current) { if (!current.writing) current.clockTaken = true; } else idle.time = true; });
  const offPlayback = host.on('playback', () => { if (current) { if (!current.writing) current.clockTaken = true; } else idle.time = true; });
  const offLoad = host.on('load', () => { numericalSubjects = []; measuredResults.clear(); current?.end('stale'); });

  const sceneId = () => attempt(() => host.getScene?.())?.id ?? null;
  const hasScene = () => (has(host, 'getScene') ? sceneId() !== null : true);

  /**
   * What an activity's record says about where it happened, and which places
   * in the scene that could be. The link is stated for what it is: a direct
   * reference (`references.location`), a name match (the `site` equals a
   * place's name), or none. A model reads this instead of guessing from a ref's
   * spelling.
   */
  function activitySite(a: ScriptActivity) {
    const ref = a.references?.location;
    const direct = ref && has(host, 'getPlace') ? attempt(() => host.getPlace!(ref)) : undefined;
    const wanted = a.site?.trim().toLowerCase();
    const named = wanted && has(host, 'searchPlaces')
      ? (attempt(() => host.searchPlaces!(a.site!, { body: a.body, limit: 10 })) ?? []).filter((p) => p.name.trim().toLowerCase() === wanted)
      : [];
    const places = direct ? [direct] : named;
    const basis = direct ? 'the activity references this place'
      : named.length ? `the activity's site name equals ${named.length === 1 ? 'this place name' : 'these places\' names'}; the record has no direct place reference`
        : a.site ? 'no place in this scene has the site\'s name, and the record has no place reference'
          : 'the record names no site';
    return {
      ...(a.site ? { name: a.site } : {}),
      ...(ref ? { locationRef: ref } : {}),
      link: direct ? 'direct reference' : named.length ? 'name match' : 'none',
      basis,
      places: places.map(placeSummary),
    };
  }

  function activitySummary(a: ScriptActivity) {
    return {
      id: a.id, name: a.name, kind: a.kind, vehicle: a.vehicle, body: a.body, ...(a.mission ? { mission: a.mission } : {}),
      start: a.start, end: a.end,
      ...(opts.formatTime ? { startUtc: attempt(() => opts.formatTime!(a.start)), endUtc: attempt(() => opts.formatTime!(a.end)) } : {}),
      ...(a.references ? { references: { trajectory: a.references.trajectory, location: a.references.location, viewpoint: a.references.viewpoint, objects: a.references.objects } } : {}),
      site: activitySite(a),
      ...(a.outcome ? { outcome: { status: a.outcome.status, ...(a.outcome.reason !== undefined ? { reason: metadata.text(a.outcome.reason) } : {}) } } : {}),
      provenance: {
        source: metadata.text(a.provenance.source), version: metadata.text(a.provenance.version),
        authority: metadata.text(a.provenance.authority), timing: metadata.text(a.provenance.timing),
        limitations: metadata.text(a.provenance.limitations), uncertaintySeconds: a.provenance.uncertaintySeconds,
        withheld: 'Unapproved provenance is null; timing and source accuracy must not be inferred from missing metadata.',
      },
    };
  }

  function viewpointSummary(name: string) {
    const v = attempt(() => host.getViewpointInfo?.(name));
    return v ? { name: v.name, source: v.source, epoch: v.epoch, authoredTime: v.authoredTime,
      ...(v.epoch !== null && opts.formatTime ? { utc: opts.formatTime(v.epoch) } : {}),
      center: v.origin } : { name };
  }
  function viewpointFacts(view: ReturnType<NonNullable<ViewerControl['getViewpointInfo']>>): ResultFact[] {
    const utc=typeof view?.authoredTime==='string' ? view.authoredTime : view?.epoch!=null ? opts.formatTime?.(view.epoch) : null;
    return view && utc ? [{kind:'authored-viewpoint',name:view.name,utc}] : [];
  }

  function describeScene(): AgentToolResult {
    const scene = attempt(() => host.getScene?.()) ?? null;
    const et = host.getTime();
    const tracked = host.getTracked();
    const selected = host.getSelected();
    const objects = bounded(attempt(() => host.listObjects()) ?? [], MAX_NAMES);
    const viewpoints = bounded(attempt(() => host.listViewpoints()) ?? [], 20);
    const focus = selected ?? tracked;
    const imagery = focus && has(host, 'getImagery') ? attempt(() => host.getImagery!(focus)) : undefined;
    const activity = has(host, 'getSelectedActivity') ? attempt(() => host.getSelectedActivity!()) : undefined;
    const place = has(host, 'getSelectedPlace') ? attempt(() => host.getSelectedPlace!()) : undefined;
    const activityCount = has(host, 'listActivities') ? attempt(() => host.listActivities!().length) : undefined;
    const lacks = [
      ['places', 'searchPlaces'], ['mission activities', 'listActivities'], ['imagery', 'getImagery'], ['surface datasets', 'getSurfaceData'], ['scene identity', 'getScene'],
    ].filter(([, m]) => !has(host, m as keyof ViewerControl)).map(([label]) => label);
    const capabilities = available().filter(d => !opts.omittedTools?.[d.name]).map(d => ({ id: `${d.contract.namespace}.${d.name}`, available: true }));
    const activitiesHere = (attempt(() => host.listActivities?.()) ?? []).filter(a => a.enabled !== false)
      .sort((a,b) => Number(b.id === activity?.id)-Number(a.id === activity?.id) || Number(b.vehicle === selected)-Number(a.vehicle === selected)
        || Math.min(Math.abs(a.start-et),Math.abs(a.end-et))-Math.min(Math.abs(b.start-et),Math.abs(b.end-et)))
      .slice(0,4).map(a => ({ id:a.id,name:a.name,vehicle:a.vehicle,start:a.start,end:a.end,selected:a.id===activity?.id }));
    const profilesHere = (attempt(() => host.listProfiles?.().items) ?? []).filter(p => p.enabled !== false).slice(0,4).map(p => ({
      id:p.id,label:p.label ?? p.id,plotted:attempt(() => host.getProfile?.(p.id).timeline.traceVisible) === true,
    }));
    const searchesHere = (attempt(() => host.listEventQueries?.()) ?? []).filter(q => q.enabled !== false).slice(0,4).map(q => ({
      id:q.id,label:q.label,computed:attempt(() => host.getEventResultPage?.(q.id, {limit:1}).status) === 'ready',
    }));
    const sourcePairs: GuidancePair[] = [];
    // Inspect declared finite source windows, not a default tracking pair.
    // No sampling/search runs merely to open help; availability is at this ET.
    for (const object of [selected, ...objects.items].filter((n): n is string => !!n).filter((n,i,a) => a.indexOf(n)===i).slice(0,32)) {
      const c = attempt(() => host.getSpatialContext?.(object));
      if (!c?.parent || !c.state) continue;
      const coverage = metadata.objectState(c.state)?.positionAvailability.coverage ?? [];
      if (object !== selected && !coverage.length) continue;
      sourcePairs.push({observer:object,target:c.parent,explicitlySelected:object===selected,
        positionAvailable:c.state.positionAvailability.available && attempt(() => host.getObjectState?.(c.parent!)?.positionAvailability.available) === true, coverage });
      if (sourcePairs.length >= 4) break;
    }
    const data = {
      scene,
      time: { et, ...(opts.formatTime ? { utc: attempt(() => opts.formatTime!(et)) } : {}), playing: host.isPlaying(), rate: host.getRate() },
      selectedObject: selected,
      tracked,
      flight: host.getFlight(),
      selectedActivity: activity ? activitySummary(activity) : null,
      selectedPlace: place ? placeSummary(place) : null,
      objects: { names: objects.items, total: objects.total },
      viewpoints: { names: viewpoints.items, total: viewpoints.total, evidence: 'Authored scene annotations, not computed physical events. Exact ET available; getViewpointInfo reads pose/time agreement.', items: viewpoints.items.map(viewpointSummary) },
      ...(activityCount !== undefined ? { activities: activityCount } : {}),
      analysis: attempt(()=>host.getTrajectoryAnalysisOptions ? extremaOptions(host.getTrajectoryAnalysisOptions()) : { available: false }) ?? { available:false },
      focusSurfaceData: focus && has(host, 'getSurfaceData') ? attempt(() => { const data = host.getSurfaceData!(focus); if (!data) return null; const s=metadata.surface(data); return {body:s.body,bodyFrame:s.bodyFrame,referenceShape:s.referenceShape,surface:s.surface,terrain:s.terrain,cubeImagery:s.cubeImagery,details:'getSurfaceData'}; }) ?? null : null,
      focusImagery: imagery ? {body:imagery.body,surface:imagery.surface,imageryOnly:imagery.imageryOnly,layers:imagery.layers.slice(0,8).map(metadata.imageryLayer),total:imagery.layers.length,details:'getImagery'} : null,
      activitiesHere, profilesHere, searchesHere, sourcePairs,
      unsupported: lacks,
    };
    const summary = scene === null && has(host, 'getScene')
      ? 'No scene is loaded.'
      : `${scene?.catalog ?? 'Scene'}: ${objects.total} objects; selected object ${selected ?? 'none'}; selected activity ${activity?.name ?? 'none'}; selected place ${place?.name ?? 'none'}; tracking ${tracked ?? 'nothing'}.`;
    const selection = attempt(() => host.getEventVisualization?.().selected);
    const definition = selection ? attempt(() => host.getEventQueryInfo?.(selection.query).definition?.query) : null;
    const current: ResultFact[] = selection && definition ? [{ kind: 'current-event', query: selection?.query ?? null, id: selection?.id ?? null,
      observer: definition?.bodies.observer ?? null, target: definition?.bodies.target ?? null, utc: etToDate(et).toISOString() }] : [];
    return { ok: true, summary, data: { ...data, askHelp: { categories:guidanceOverview(capabilities), examples:guidanceExamples({capabilities,scene:data}), authority:ASK_AUTHORITY } }, facts: [...current, ...(imagery?.layers.length ? [imageryFact(imagery)] : [])] };
  }

  function resolve(input: Input): AgentToolResult {
    const query = (input.query as string).trim();
    const kinds = new Set((input.kinds as string[] | undefined) ?? ['object', 'viewpoint', 'place', 'activity']);
    const q = query.toLowerCase();
    const matches = (name: string) => name.toLowerCase().includes(q);
    const words = q.match(/[a-z0-9]+/g) ?? [];
    const nameMatches = (name: string) => matches(name) || words.filter(w => name.toLowerCase().includes(w)).length >= Math.min(2, words.length || 1);
    const candidates: { kind: string; id: string; label: string; detail?: string; viewpoint?: ReturnType<typeof viewpointSummary> }[] = [];
    let activityMatches: {total:number;returned:number;complete:boolean} | null=null;
    if (kinds.has('object')) {
      const objects = attempt(() => host.listObjects()) ?? [];
      const exact = objects.filter((n) => n.toLowerCase() === q);
      const found = exact.length ? exact : objects.filter(matches);
      const near = found.length ? found : suggest(query, objects) ? [suggest(query, objects)!] : [];
      for (const n of near.slice(0, 8)) candidates.push({ kind: 'object', id: n, label: n });
    }
    if (kinds.has('viewpoint')) {
      for (const n of (attempt(() => host.listViewpoints()) ?? []).filter(nameMatches).slice(0, 5)) candidates.push({ kind: 'viewpoint', id: n, label: n, viewpoint: viewpointSummary(n) });
    }
    if (kinds.has('place') && has(host, 'searchPlaces')) {
      for (const p of attempt(() => host.searchPlaces!(query, { limit: 5 })) ?? []) {
        candidates.push({ kind: 'place', id: p.ref, label: p.name, detail: `${p.kind} on ${p.body}${p.unavailable ? ' — navigation unavailable' : ''}` });
      }
    }
    if (kinds.has('activity') && has(host, 'listActivities')) {
      const words = q.split(/\s+/).filter(Boolean);
      const acts = (attempt(() => host.listActivities!()) ?? [])
        .filter((a) => words.every((w) => `${a.name} ${a.id} ${a.kind} ${a.vehicle}`.toLowerCase().includes(w)));
      activityMatches={total:acts.length,returned:Math.min(8,acts.length),complete:acts.length<=8};
      for (const a of acts.slice(0, 8)) candidates.push({ kind: 'activity', id: a.id, label: a.name, detail: `${a.kind}, ${a.vehicle}${a.site ? `, site ${a.site}` : ''}` });
    }
    const summary = candidates.length === 0
      ? `Nothing in this scene matches ${JSON.stringify(query)}.`
      : candidates.length === 1
        ? `${JSON.stringify(query)} is the ${candidates[0].kind} ${JSON.stringify(candidates[0].id)}.`
        : `${candidates.length} candidates shown for ${JSON.stringify(query)}.${activityMatches ? ` ${activityMatches.returned} of ${activityMatches.total} matching activities shown; this is name resolution, not a collection-analysis scope.` : ''}`;
    const object=host.listObjects().find(n=>n.toLowerCase()===q);
    const counts:Record<string,number>={};
    if (object && host.listActivities) for (const a of host.listActivities({vehicle:object}).filter(a=>a.enabled!==false)) counts[a.kind]=(counts[a.kind]??0)+1;
    return { ok: true, summary, data: { candidates, ambiguous: candidates.length > 1, activityMatches },
      facts:object && Object.keys(counts).length ? [{kind:'activity-inventory',object,counts}] : [] };
  }

  function searchPlaces(input: Input): AgentToolResult {
    const limit = Math.round((input.limit as number | undefined) ?? 8);
    const places = host.searchPlaces!(input.query as string, { body: input.body as string | undefined, limit });
    return { ok: true, summary: `${places.length} place${places.length === 1 ? '' : 's'} found.`, data: places.map(placeSummary) };
  }

  function getActivity(input: Input): AgentToolResult {
    const activity = host.listActivities!().find(a => a.id === input.activity);
    return activity ? { ok: true, summary: activity.name, data: activitySummary(activity) }
      : { ok: false, code: 'refused', error: 'No activity with that id in this scene.' };
  }

  function listActivities(input: Input): AgentToolResult {
    const all = host.listActivities!({ vehicle: input.vehicle as string | undefined, kind: input.kind as string | undefined });
    const duration = (a: ScriptActivity) => a.temporality === 'interval' && Number.isFinite(a.start) && Number.isFinite(a.end) && a.end >= a.start ? a.end - a.start : null;
    const sort = (input.sort as string | undefined) ?? 'start';
    const order = (input.order as string | undefined) ?? 'asc';
    const value = (a: ScriptActivity) => sort === 'duration' ? duration(a) : sort === 'name' ? a.name : a.start;
    const sorted = [...all].sort((a, b) => {
      const x = value(a), y = value(b);
      if (x === null || y === null) return x === y ? a.id.localeCompare(b.id) : x === null ? 1 : -1;
      const cmp = typeof x === 'string' && typeof y === 'string' ? x.localeCompare(y) : Number(x) - Number(y);
      return (order === 'desc' ? -cmp : cmp) || a.id.localeCompare(b.id);
    });
    const offset = Math.floor((input.offset as number | undefined) ?? 0);
    const limit = Math.floor((input.limit as number | undefined) ?? 10);
    const items = sorted.slice(offset, offset + limit);
    const nextOffset = offset + items.length < all.length ? offset + items.length : null;
    return { ok: true, summary: `${all.length} matching activities; sorted across all matches by ${sort} ${order}; ${items.length} returned.`, data: {
      total: all.length, offset, returned: items.length, nextOffset, complete: offset === 0 && nextOffset === null,
      sort, order, missingDuration: all.filter(a => duration(a) === null).length,
      activities: items.map(a => ({ id: a.id, name: a.name, vehicle: a.vehicle, kind: a.kind,
        start: a.start, end: a.end, durationSeconds: duration(a), timing: metadata.text(a.provenance.timing),
        ...(a.outcome ? { outcome: a.outcome.status } : {}) })),
    } };
  }

  function getSurfaceData(input: Input): AgentToolResult {
    const name = input.object as string;
    const data = host.getSurfaceData!(name);
    if (!data) return { ok: false, code: 'refused', error: `surface data unavailable for ${JSON.stringify(name)}` };
    return { ok: true, summary: `${data.body}: configured surface products and independently managed overlays; unknown runtime observations are null. Physical-surface/DSK/irregular mesh availability is not assessed by this inventory; null terrain does not establish absent geometry.`, data: metadata.surface(data) };
  }

  function imageryFact(imagery: ScriptImagery): ImageryEvidenceFact {
    const safe = metadata.imagery(imagery);
    return { kind: 'imagery-state', body: safe.body, et: host.getTime(), surface: safe.surface,
      layers: safe.layers.map(l => ({ id: l.id, name: l.name, visible: l.visible, drawn: l.evidence.drawnInView,
        date: l.time?.date ?? null, semantics: l.time?.semantics, pending: l.time?.pending ?? false, illumination: l.time?.illumination ?? null })) };
  }

  function getImagery(input: Input): AgentToolResult {
    const name = input.object as string;
    const imagery = host.getImagery!(name);
    if (!imagery) {
      const s = suggest(name, attempt(() => host.listObjects()) ?? []);
      return { ok: false, code: 'refused', error: `no object named ${JSON.stringify(name)}${s ? ` (did you mean ${JSON.stringify(s)}?)` : ''}` };
    }
    const summary = imagery.layers.length === 0
      ? `${imagery.body} has no independently managed overlays. Use getSurfaceData for terrain, cube imagery and textures.`
      : `${imagery.body}: ${imagery.layers.length} imagery layer${imagery.layers.length === 1 ? '' : 's'}${imagery.imageryOnly ? ' (imagery only, no terrain elevation)' : ''}.`;
    return { ok: true, summary, data: metadata.imagery(imagery), facts: [imageryFact(imagery)] };
  }

  /**
   * A plain sentence about what a write left, for the model: where named
   * objects now sit in the view, what the clock reads. Whether the write took
   * effect is the contract's predicates' job (`outcomeOf`), not this note's.
   */
  function note(name: string, args: Input): { note: string; data?: unknown; facts?: readonly ResultFact[] } | null {
    if (name === 'viewpoint' && host.getViewpointInfo) {
      const view = host.getViewpointInfo(String(args.name));
      return { note: 'Authored view applied; pose/time agreement is separate from physical event evidence. Visibility has not been assessed by this action. Read getViewComposition for ALL objects the person requested before answering; an unlisted object is not evidence of absence or invisibility.',
        data: { viewpoint: view }, facts:viewpointFacts(view) };
    }
    if (name === 'selectGeographicFeature'  && host.getSelectedGeographicFeature && host.listGeographicLayers) {
      const selected = host.getSelectedGeographicFeature();
      const layer = selected ? host.listGeographicLayers().find(l => l.id === selected.layer) : undefined;
      const context = layer?.body ? host.getSpatialContext?.(layer.body) : null;
      return selected ? { note: `Layer ${layer ? layer.visible ? 'is visible' : 'is hidden' : 'visibility is unavailable'}; native drawing ${context?.drawing.some(d => d.layers.includes(selected.layer) && d.features > 0) ? 'group is observed' : 'has not yet been observed'}. A missing draw observation does not mean the edit failed; group counts do not prove unoccluded pixels.`,
        data: { selectedFeature: selected, body: layer?.body ?? null, visible: layer?.visible ?? null, spatial: context ? metadata.spatialContext(context) : null } } : null;
    }
    if (name === 'upsertEventQuery' && host.getEventQueryInfo) {
      const info = host.getEventQueryInfo(String(JSON.parse(args.definition as string).id));
      return { note: `Search availability: ${info.status}.${info.status !== 'available' ? ' Use the returned coverage to correct the window before running; saving a definition does not establish computability.' : ''}`, data: { query: eventQueryMetadata(info, metadata.text) } };
    }
    if (name === 'presentEventResult' && host.getEventVisualization) return { note: `Native event drawing is ${host.getEventVisualization().status}.` };
    if ((/^circleCenter|^(dolly|pointAtObject|composeView|frameObject)$/.test(name)) && host.getViewComposition) {
      const named = name === 'composeView' ? [args.anchor, args.target, args.also] : name === 'pointAtObject' ? [host.getTracked(), args.object] : [args.object ?? host.getTracked()];
      const objects = [...new Set(named.filter((n): n is string => typeof n === 'string'))];
      const v = host.getViewComposition(objects);
      return { note: objects.length ? compositionSentence(v) : `Camera ${r3(v.orbitDistanceKm)} km from its orbit centre.`, data: compositionData(v) };
    }
    if (name === 'seekActivity' || name === 'setTime' || name === 'setPlaying' || name === 'runTo') {
      const utc = opts.formatTime ? attempt(() => opts.formatTime!(host.getTime())) : null;
      const clock = `The clock now reads ${utc ?? `ET ${host.getTime()}`}. Playback ${host.isPlaying() ? 'continues; this moment is not held' : 'is paused'}.`;
      if (name === 'setTime') {
        const composition = numericalSubjects.length && host.getViewComposition ? host.getViewComposition(numericalSubjects) : null;
        const sceneTiming = numericalSubjects.map(object => {
          const existence = host.getObjectContext?.(object)?.existence ?? null;
          const start = existence?.start;
          return { object, existence, startUtc: start == null ? null : opts.formatTime?.(start) ?? null,
            secondsBeforeStart: start != null && host.getTime() < start ? start - host.getTime() : null,
            source: 'scene-configuration, not measured event timing' };
        });
        const timingFacts: ResultFact[] = sceneTiming.flatMap(t => t.secondsBeforeStart == null ? [] : [{ kind: 'scene-existence', object: t.object, startEt: t.existence!.start!, startUtc: t.startUtc, observedEt: host.getTime(), secondsBeforeStart: t.secondsBeforeStart }]);
        const timingNote = timingFacts.map(t => t.kind === 'scene-existence' ? `${t.object} is before its configured scene existence start at ${t.startUtc ?? `ET ${t.startEt}`} (${t.secondsBeforeStart.toFixed(3)} seconds after the requested moment); it is not independently drawn yet. This rendering boundary does not certify physical release.` : '').join(' ');
        return { note: `${clock} Seeking alone neither frames objects nor selects a computed event. For this numerical follow-up, report the requested versus observed epoch and actual view for the referenced bodies. ${composition ? compositionSentence(composition) : 'Object visibility has not been assessed.'} ${timingNote} ${composition?.fresh === false || !composition ? 'Read getViewComposition for the referenced bodies once after native placement catches up, before answering. Do not infer visual completion from clock success.' : 'Report in-frame/draw-enabled and analytical occlusion limits separately.'}`,
          data: { requestedTime: args.when, observedEt: host.getTime(), playing: host.isPlaying(),
            ...(composition ? { numericalSubjects, composition: compositionData(composition),
              sceneTiming } : {}) }, facts: timingFacts };
      }
      return { note: clock };
    }
    return null;
  }

  /** Reads a `state` predicate may call: every registered read's port method, what contracts observe, and the core getters. */
  const readMethods = (): ReadonlySet<string> => new Set<string>([...CORE_READS, ...agentDefinitions().flatMap(d => [
    ...(d.contract.writes.length === 0 && d.method ? [d.method] : []), ...(d.contract.observes ?? [])])]);
  const verifyAll = (predicates: readonly Predicate[]) => evaluate(host, predicates, { reads: readMethods() });

  /** Judge a finished write by its own contract. */
  function outcomeOf(def: AgentDefinition, args: Input, data?: unknown): OperationOutcome {
    let expected: readonly Predicate[] = [];
    try { expected = def.contract.expect?.(args, host, data) ?? []; } catch { expected = []; }
    return { writes: def.contract.writes, expected, report: expected.length ? verifyAll(expected) : null,
      unobservable: expected.length ? null : def.contract.unobservable ?? 'this operation declares no observable result' };
  }
  /** A write whose contract's predicates read false did not take effect; anything else is reported as observed. */
  function judged(def: AgentDefinition, text: string, args: Input, base: { summary: string; data?: unknown; completion?: { kind: 'flight'; id: number; outcome: 'arrived' } }): AgentToolResult {
    const outcome = outcomeOf(def, args, base.data);
    const failing = outcome.report?.checks.filter(c => c.ok === false && !c.soft) ?? [];
    if (failing.length) return { ok: false, code: 'failed', error: `${text}: the viewer does not show the expected result: ${failing.map(c => c.detail).join('; ')}`, outcome, data: base.data ?? note(def.name, args)?.data };
    const back = attempt(() => note(def.name, args)) ?? null;
    const status = outcome.report ? outcome.report.status === 'met' ? '' : ` Viewer check ${outcome.report.status}: ${outcome.report.checks.filter(c => c.ok !== true).map(c => c.detail).join('; ')}.` : ` Not observable: ${outcome.unobservable}.`;
    return { ok: true, summary: `${base.summary}${back ? ` ${back.note}` : ''}${status}`, ...(base.completion ? { completion: base.completion } : {}), ...(back?.facts?.length ? { facts: back.facts } : {}),
      ...(base.data !== undefined ? { data: base.data } : back?.data !== undefined ? { data: back.data } : {}), outcome };
  }

  function profileRead(data: ScriptProfileData): AgentToolResult {
      const info = attempt(() => host.getProfile?.(data.id));
      const timeline = info?.timeline, clip = info?.definition?.profile.window;
      const plot = timeline?.present && opts.formatTime ? {startUtc:opts.formatTime(Math.max(timeline.window.start,clip?.start ?? -Infinity)),endUtc:opts.formatTime(Math.min(timeline.window.end,clip?.end ?? Infinity)),count:timeline.samples,missing:timeline.missing,visible:timeline.traceVisible} : undefined;
      if (data.quantity === 'range' && data.minimum?.value != null && data.bodies?.observer && data.bodies.target) numericalSubjects = [data.bodies.observer, data.bodies.target];
      const first = data.samples[0], last = data.samples.at(-1);
      const scope = first && last ? `over ${first.utc} to ${last.utc} (ET ${data.window!.start} to ${data.window!.end}), ${data.samples.length} samples, spacing ${data.sampling.stepSeconds} seconds, ${data.missing} missing` : 'no available sampling interval';
      const minimum = data.minimum ? `Among the returned samples ${scope}, the sampled minimum is ${data.minimum.value} ${data.unit} at ${data.minimum.utc} (ET ${data.minimum.et}).` : `No finite sampled minimum; ${scope}.`;
      const facts: ResultFact[] = data.quantity === 'range' && data.bodies?.observer && data.bodies.target && data.minimum?.value != null && first && last
        ? [{ kind: 'sampled-range', observer: data.bodies.observer, target: data.bodies.target, startUtc: first.utc, endUtc: last.utc, count: data.samples.length, missing: data.missing, minimumKm: data.minimum.value, minimumUtc: data.minimum.utc, minimumEt: data.minimum.et, ...(data.maximum?.value != null ? { maximumKm: data.maximum.value, maximumUtc: data.maximum.utc, maximumEt: data.maximum.et } : {}), eventSearchUnavailable: current?.eventFrameUnavailable ?? false, samples: data.samples.flatMap(s => s.value === null ? [] : [{ km: s.value, utc: s.utc, et: s.et }]) }] : [];
      if (data.bodies?.observer && data.bodies.target && first && last) facts.push({ kind: 'sampled-profile', ...(plot ? {plot} : {}), observer: data.bodies.observer, target: data.bodies.target, quantity: data.quantity!, unit: data.unit, startUtc: first.utc, endUtc: last.utc, count: data.samples.length, missing: data.missing, samples: data.samples.map(s => ({ value: s.value, utc: s.utc, et: s.et })) });
      return { ok: true, facts, summary: `${minimum}${plot ? ` Native plotted interval: ${plot.startUtc} to ${plot.endUtc}, ${plot.count}-point display grid, ${plot.missing} missing inside the plotted interval (intentional clipping excluded). This can differ from the bounded numerical read; disclose plot gaps separately.` : ''} Answer the requested history or comparison using the returned samples and native plot, not just its minimum. Name BOTH interval endpoints above (UTC dates or ET numbers) and report count or spacing and gaps. If reporting a minimum, say minimum among returned samples, not a certified minimum, physical clearance or touchdown. Equal rounded values do not establish exact ties or a plateau.`, data: {...data, ...(plot ? {plot} : {})} };

  }

  const reads: Record<string, (input: Input) => AgentToolResult> = {
    getTrajectoryAnalysisOptions: input => ({ ok: true, summary: 'Configured height analysis and native activity scope; execution establishes actual coverage.', data: extremaOptions(host.getTrajectoryAnalysisOptions!(input.objects as string[] | undefined, input.body as string | undefined)) }),
    getViewpointInfo: input => { const view=host.getViewpointInfo!(input.name as string);return { ok: true, summary: 'Authored scene view and current navigation, not a computed event.', data: view ?? null, facts:viewpointFacts(view) }; },
    getObjectContext: input => {
      const context = host.getObjectContext!(input.object as string);
      const window = (w: { start: number | null; end: number | null }) => ({ ...w,
        ...(opts.formatTime ? { startUtc: w.start === null ? null : opts.formatTime(w.start), endUtc: w.end === null ? null : opts.formatTime(w.end) } : {}) });
      return { ok: true, summary: 'Configured scene timing, not measured event timing.', data: context ? { ...context, existence: window(context.existence), trajectoryArcs: context.trajectoryArcs.map(window), geometryWindows: context.geometryWindows.map(window) } : null };
    },
    describeScene, resolve, searchPlaces, listActivities, getActivity, getSurfaceData, getImagery,
    listImageryProviders: () => ({ ok: true, summary: 'Registered imagery providers for this viewer.', data: host.listImageryProviders!() }),
    getPlaceDistance: input => {
      const r = host.getPlaceDistance!(input.object as string, input.place as string);
      const data = r ? { ...r, placeName: metadata.text(r.placeName), frame: metadata.text(r.frame), sourceClassification: ['unknown','observed','reconstructed','predicted','planned','synthetic'].includes(r.sourceClassification) ? r.sourceClassification : 'unknown', utc: etToDate(r.et).toISOString() } : null;
      return { ok: true, summary: data?.status === 'available' ? 'Native current distance to the mapped reference anchor. State frame/datum, epoch and unknown accuracy; no closest-time claim.' : 'Current mapped-point distance unavailable. No numerical estimate, precision or closest-time claim is supported.', data,
        facts: [{ kind: 'place-distance' as const, object: input.object as string, place: input.place as string, placeName: r ? metadata.text(r.placeName) : null, km: r?.distanceKm ?? null, utc: r ? etToDate(r.et).toISOString() : null, frame: r ? metadata.text(r.frame) : null, body: r?.body ?? null, datum: r?.datum ?? null, sourceClassification: data?.sourceClassification ?? 'unknown' }] };
    },
    getSpatialContext: input => ({ ok: true, summary: 'Targeted body/state/Draw conventions; missing layers can be created after approval.', data: metadata.spatialContext(host.getSpatialContext!(input.object as string)) }),
    getObjectState: input => {
      const state = host.getObjectState!(input.object as string, { frame: input.frame as string | undefined, center: input.center as string | undefined, time: typeof input.et === 'number' ? { kind: 'et', et: input.et } : undefined });
      if (state?.position && state.center) numericalSubjects = [input.object as string, state.center];
      return { ok: true, summary: 'Actual entity state and source availability; position units are km.', data: metadata.objectState(state) };
    },
    projectGroundPoint: input => ({ ok: true, summary: 'Shared radial ground projection; inspect status/source before placing a marker.', data: metadata.groundProjection(host.projectGroundPoint!(input.object as string, input.policy as import('./contracts.js').ScriptSurfacePolicy | undefined)) }),
    getProbePoint: () => ({ ok: true, summary: 'Actual native/UI Point Probe state; draw-enabled does not promise unoccluded pixels.', data: metadata.probePoint(host.getProbePoint!()) }),
    getProfileOptions: () => ({ ok: true, summary: 'Continuous timeline profile quantities and limits.', data: host.getProfileOptions!() }),
    listProfiles: () => ({ ok: true, summary: 'Shared configured timeline profiles.', data: host.listProfiles!() }),
    getProfile: input => ({ ok: true, summary: 'Native profile readback; partial/unavailable is not visual acceptance.', data: host.getProfile!(input.id as string) }),
    getProfileValue: input => ({ ok: true, summary: 'Exact profile value at the returned epoch; no interpolation or surface-clearance claim.', data: host.getProfileValue!(input.id as string, input.et as number) }),
    sampleProfileData: input => {
      return profileRead(host.sampleProfileData!(input.id as string, { start: input.start as number, end: input.end as number, ...(input.count === undefined ? {} : { count: input.count as number }) }));
    },
    getTimelineWindow: () => { const w = host.getTimelineWindow!(); return { ok: true, summary: 'Timeline window.', data: { ...w, ...(opts.formatTime ? { startUtc: attempt(() => opts.formatTime!(w.start)), endUtc: attempt(() => opts.formatTime!(w.end)) } : {}) } }; },
    getViewComposition: input => {
      const names = input.objects as string[], known = host.listObjects();
      const unknown = names.filter(n => !known.includes(n));
      if (unknown.length) return { ok: false, code: 'refused', error: 'Unresolved object names do not establish missing scene objects. Resolve exact names before assessing composition.',
        data: { unknown, candidates: unknown.map(name => ({ name, matches: known.filter(n => n.toLowerCase().includes(name.toLowerCase())).slice(0, 5), suggestion: suggest(name, known) ?? null })) } };
      return { ok: true, summary: 'Composition for the requested objects only. Unlisted objects have not been assessed; do not infer absence or visibility. In-frame, draw-enabled and occlusion are separate.', data: compositionData(host.getViewComposition!(names)) };
    },
    checkGoal: input => {
      const predicates = ((input.require as unknown[] | undefined) ?? []).map(parsePredicate);
      if (!predicates.length) throw new Error('require lists at least one predicate');
      const result = verifyAll(predicates);
      const failed = result.checks.filter(c => c.ok !== true).map(c => `${c.slot}: ${c.detail}`);
      return { ok: true, summary: `Goal ${result.status}${failed.length ? `: ${failed.join('; ')}` : ''}.`, data: result };
    },
    getEventSearchOptions: input => {
      const options = host.getEventSearchOptions!(input as Parameters<NonNullable<ViewerControl['getEventSearchOptions']>>[0]);
      const coverage = options.coverage;
      // A named kind gets its own defaults only; an unknown one still lists every kind.
      const kind = options.kinds.filter(k => k.kind === input.kind);
      return { ok: true, summary: `Registry defaults and assessed kernel coverage; routine query configuration uses existing host permission without repeated confirmation. Suggested window is limited to the declared catalog interval, never a global flyby claim.${input.kind === 'closest-approach' ? ' For a new closest-approach search, checkGoal require:[{p:"eventSelected",pick:"closest"}] without query can precede upsertEventQuery and runEventQuery in the same reply. Presentation checks framing later; do not name an unsaved query or demand a contact/encounter criterion for a center-distance question.' : ''}`, data: {
        ...options, kinds: kind.length ? kind : options.kinds, coverage: coverage ? { status: coverage.status, exact: coverage.exact, windows: coverage.windows.slice(0, 32).map(w => ({ start: w.start, end: w.end })), totalWindows: coverage.windows.length, problems: coverage.problems.length, caveats: coverage.caveats.length } : null,
      } };
    },
    getEventQueryInfo: input => ({ ok: true, summary: 'Shared query availability and provenance.', data: eventQueryMetadata(host.getEventQueryInfo!(input.query as string), metadata.text) }),
    getEventResultPage: input => {
      const data = eventPageMetadata(host.getEventResultPage!(input.query as string, { offset: input.offset as number | undefined, limit: Math.min(5, input.limit as number | undefined ?? 1), ...(input.order ? { order: input.order as 'chronological' | 'range-ascending' | 'range-descending' } : {}) }), metadata.text);
      const window = data.query.definition?.windowUtc;
      const facts: ResultFact[] = data.items.map((item): EventResultFact => {
        const metric = (key: string) => item.metrics.find(m => m.key === key && m.unit === 'km')?.value ?? null;
        const c = 'encounter' in item ? item.encounter : undefined;
        return { kind: 'event-result', rangeLocation: item.rangeLocation, query: item.reference.query, id: item.reference.id, extremum: data.query.definition?.params.extremum === 'maximum' ? 'maximum' : 'minimum', observer: (item.bodies as Record<string, string>).observer ?? null, target: (item.bodies as Record<string, string>).target ?? null,
          utc: 'utc' in item ? item.utc ?? null : null,
          ...(item.temporality === 'interval' && window && item.kind && 'startUtc' in item ? { interval: {
            reference: item.reference, eventKind: item.kind, state: item.state ?? null, bodies: item.bodies,
            startUtc: item.startUtc!, endUtc: item.endUtc!, durationSeconds: item.end! - item.start!,
            window, stepSeconds: data.query.definition?.step, resultCount: data.total,
          } } : {}), rangeKm: metric('range'), altitudeKm: metric('altitude'), encounter: c?.encounter ?? null, criterion: c?.criterion ?? null, criterionBody: c?.body ?? null, thresholdKm: c?.thresholdKm ?? null };
      });
      if (window && data.query.definition) facts.push({ kind: 'event-window', query: data.query.definition.id, startUtc: window.start, endUtc: window.end, maxRangeKm: typeof data.query.definition.params.maxRangeKm === 'number' ? data.query.definition.params.maxRangeKm : null });
      const classified = facts.filter((f): f is EventResultFact => f.kind === 'event-result' && f.encounter !== null);
      const encounters = classified.length ? ` ${classified.filter(f => f.encounter).length} of ${classified.length} on this page ${classified.filter(f => f.encounter).length === 1 ? 'is an encounter' : 'are encounters'} by ${classified[0].criterionBody}'s sphere of influence (${classified[0].thresholdKm?.toExponential(2)} km); the rest are distant range minima, not flybys.` : '';
      return { ok: true, summary: `Run-scoped results${data.ranking ? `; compared all ${data.ranking.compared} measured candidates` : ''}.${window ? ` Searched window: ${window.start} through ${window.end}. Report these actual bounds. ${data.query.definition?.kind !== 'closest-approach' ? 'Counts describe only this search.' : data.query.definition.params.scope === 'global' ? 'This is a deepest-only query: one returned global minimum does NOT mean only one local approach occurred.' : 'Counts describe the measured local candidates returned by this query.'}` : ''}${encounters}`, data, facts };
    },
    getEventVisualization: () => ({ ok: true, summary: 'Event visualization readback; partial is not drawn acceptance.', data: eventVisualizationMetadata(host.getEventVisualization!()) }),
    listEventQueries: () => ({ ok: true, summary: 'Configured event searches.', data: { items: host.listEventQueries!().slice(0, 32).map(q => ({ id: q.id, kind: q.query.kind, enabled: q.enabled, visible: q.visible })) } }),
    getEventSearch: () => {
      const s = host.getEventSearch!();
      return { ok: true, summary: 'Event search state.', data: { scene: s.scene, query: s.query, status: s.status, progress: s.progress, error: s.error ? { code: s.error.code } : null, selected: s.selected } };
    },
    listEventResults: input => {
      const page = host.listEventResults!(input.query as string, { offset: input.offset as number | undefined, limit: input.limit as number | undefined });
      return { ok: true, summary: 'Event result identities and times.', data: { total: page.total, items: page.items.map(e => ({ id: e.id, query: e.queryId, kind: e.kind, temporality: e.temporality, ...(e.temporality === 'instant' ? { et: e.et } : { start: e.start, end: e.end }) })) } };
    },
    listObservationProjections: () => ({ ok: true, summary: 'Observation image projections.', data: { items: host.listObservationProjections!().slice(0, 32) } }),
    listObservationImages: () => ({ ok: true, summary: 'Exposures with declared image products.', data: { items: host.listObservationImages!().slice(0, 64) } }),
    listInstruments: () => ({ ok: true, summary: 'Synthetic scene sensors.', data: { items: host.listInstruments!().slice(0, 64) } }),
    getInstrument: () => {
      const i = host.getInstrument!();
      // Recognize native diagnostics without forwarding catalog names or arbitrary faults.
      const reason = i?.pointingUnavailable;
      let pointingUnavailable: string | null = reason ? metadata.text(reason)?.slice(0, 512) ?? 'Physical pointing is unavailable; details remain local.' : null;
      if (i && reason) for (const carrier of [i.sensor, i.spacecraft].filter((n): n is string => n !== null)) {
        if (reason === `${carrier}'s attitude is unavailable at this time.`) pointingUnavailable = 'Attitude is unavailable at this time.';
        if (reason === `${carrier} or its spacecraft has no state or attitude at this time.`) pointingUnavailable = 'Sensor or spacecraft state or attitude is unavailable at this time.';
        if (reason === `${carrier}'s attitude is host-supplied and ${i.sensor} declares no mounting on it (geometry.mounting), so its pointing is unknown.`) pointingUnavailable = 'Host-supplied attitude has no declared sensor mounting, so pointing is unknown.';
      }
      if (i && reason) for (const diagnostic of [
        'geometry.mounting needs boresight and up, each three finite numbers in the spacecraft body frame',
        'geometry.mounting.boresight is zero', 'geometry.mounting.up is parallel to the boresight',
      ]) if (reason === `${i.sensor}: ${diagnostic}.`) pointingUnavailable = `${diagnostic}.`;
      return { ok: true, summary: 'Synthetic scene feed, not a calibrated observation. Pointing describes the last observed frame; compare observedEt with scene time for freshness.', data: i ? { sensor: i.sensor, spacecraft: i.spacecraft, target: i.target, fov: i.fov, viewFov: i.viewFov, pointing: i.pointing, pointingUnavailable, observedEt: i.observedEt, fresh: i.fresh, renderError: i.renderError, observation: i.observation } : null };
    },
    listBookmarks: () => ({ ok: true, summary: 'Session bookmarks.', data: { items: host.listBookmarks!().slice(0, 64).map(b => ({ name: b.name })) } }),
    listPlaceSources: input => {
      const offset = input.offset as number ?? 0, limit = input.limit as number ?? 25;
      if (!Number.isInteger(offset) || !Number.isInteger(limit)) return { ok: false, code: 'invalid-input', error: 'Pagination must use integers' };
      const sources = host.listPlaceSources!();
      return { ok: true, summary: 'Place source inclusion and labels.', data: { total: sources.length, offset, sources: sources.slice(offset, offset + limit) } };
    },
    listMeasurements: () => ({ ok: true, summary: 'Semantic measurement definitions; free-form labels and source provenance withheld. Centre distance is not clearance.', data: {
      selected: host.getSelectedMeasurement?.() ?? null,
      items: host.listMeasurements!().slice(0, 32).map(metadata.measurement),
    } }),
    listGeographicLayers: input => {
      const offset = input.offset as number ?? 0, limit = input.limit as number ?? 25;
      if (!Number.isInteger(offset) || !Number.isInteger(limit)) return { ok: false, code: 'invalid-input', error: 'Pagination must use integers' };
      const all = host.listGeographicLayers!();
      return { ok: true, summary: 'Geographic layer identities and status; unapproved metadata is withheld.', data: { total: all.length, offset, layers: all.slice(offset, offset + limit).map(metadata.geographicLayer) } };
    },
    listGeographicFeatures: input => {
      if (!Number.isInteger(input.offset ?? 0) || !Number.isInteger(input.limit ?? 25)) return { ok: false, code: 'invalid-input', error: 'Pagination must use integers' };
      const page = host.listGeographicFeatures!(input.layer as string, { offset: input.offset as number | undefined, limit: input.limit as number | undefined });
      return page ? { ok: true, summary: 'Geographic feature identities and geometry types; properties remain local. Names and source IDs may be withheld: a null name does not establish that an authored label failed to save.', data: { total: page.total, features: page.features.slice(0, (input.limit as number | undefined) ?? 25).map(metadata.geographicFeature) } } : { ok: false, code: 'refused', error: 'Unknown geographic layer' };
    },
    getSurfaceAppearance: input => {
      const appearance = host.getSurfaceAppearance!(input.body as string);
      return appearance ? { ok: true, summary: 'Terrain appearance.', data: appearance } : { ok: false, code: 'refused', error: 'Unknown rendered body' };
    },
    getReadiness: input => ({ ok: true, summary: 'Observed readiness with explicit limitations.', data: host.getReadiness!(input as unknown as import('./contracts.js').ScriptReadinessRequest) }),
  };

  /**
   * Wait for the end of flight `id`, the one a call started, unless the task or
   * scene goes first. Any other flight's end is not this wait's business: a
   * host, a person or a newer request flying the camera must not resolve it.
   * `seen` holds the ends already told since before the call ran, so one that
   * arrived while the call was still returning is not missed.
   */
  function awaitFlight(task: TaskImpl, id: number, seen: ReadonlyMap<number, FlightEnd>): Promise<FlightEnd | 'ended'> {
    return new Promise((done) => {
      const offs: (() => void)[] = [];
      const finish = (v: FlightEnd | 'ended') => {
        for (const off of offs) off();
        task.signal.removeEventListener('abort', onAbort);
        done(v);
      };
      const onAbort = () => finish('ended');
      offs.push(host.on('flightEnd', (e) => { if (e.id === id) finish(e); }));
      // A scene replaced mid-flight disposes the camera without a flightEnd.
      offs.push(host.on('load', () => finish('ended')));
      task.signal.addEventListener('abort', onAbort);
      const already = seen.get(id);
      if (already) finish(already);
      else if (task.signal.aborted) finish('ended');
    });
  }

  class TaskImpl implements AgentTask {
    readonly id = ++taskSeq;
    readonly signal = new TaskSignal();
    readonly scene = sceneId();
    ended: AgentErrorCode | null = null;
    cameraTaken = false;
    clockTaken = false;
    /** The person's moves before this request began: earlier goals in those domains are theirs, but this request may still act. */
    takenBefore = { camera: false, time: false };
    /** A write of this task's is running: viewer notifications now are its own. */
    writing = false;
    get taken() { return { camera: this.cameraTaken || this.takenBefore.camera, time: this.clockTaken || this.takenBefore.time }; }
    /** The flight this task started and has not seen end; the only one its Stop may stop. */
    ownFlight: number | null = null;
    /** Outcome checks this request has made; bounded so a failing goal cannot loop. */
    goalChecks = 0;
    /** A required worker frame cannot be repaired by changing a query in this task. */
    eventFrameUnavailable = false;
    private sampledApproachComplete = false;
    private ranIntervalSearch = false;
    private readonly closestPairs = new Set<string>();
    private readonly closestPreflights = new Map<string, number>();
    private readonly extremaSubjects = new Set<string>();
    private readonly extremaFacts = new Map<string, HeightAnalysisFact>();
    private extremaPreflights = 0;
    private invalidExtremaInputs = 0;

    end(code: AgentErrorCode) {
      if (this.ended) return;
      this.ended = code;
      this.signal.abort();
      if (current === this) current = null;
    }

    cancel() {
      if (this.ended) return;
      // A flight this task started is its own work: stopping the task stops it,
      // where it is. One a person or a host started since is theirs, and so is
      // any flight when this task has none: Stop then ends the request only.
      // Nothing else this task did is undone.
      if (this.ownFlight !== null && attempt(() => host.getFlight())?.id === this.ownFlight) attempt(() => host.stopFlight());
      this.ownFlight = null;
      this.end('cancelled');
    }

    finish() {
      if (current === this) current = null;
      if (!this.ended) this.ended = 'cancelled';
    }

    private gate(def: AgentToolDef): AgentToolResult | null {
      if (this.ended === 'superseded') return { ok: false, code: 'superseded', error: 'a newer request replaced this one; nothing was done' };
      if (this.ended === 'stale') return { ok: false, code: 'stale', error: 'the scene changed since this request began; nothing was done' };
      if (this.ended) return { ok: false, code: 'cancelled', error: 'this request was stopped; nothing was done' };
      if (this.scene !== sceneId()) {
        this.end('stale');
        return { ok: false, code: 'stale', error: 'the scene changed since this request began; nothing was done' };
      }
      if (this.eventFrameUnavailable && ['runEventQuery', 'upsertEventQuery', 'findClosestApproach'].includes(def.name)) {
        return { ok: false, code: 'missing-dependency', error: 'Not run: Event Finder already encountered a non-retryable SPICE frame dependency in this request. Do not create or run another query. Follow the original failure recovery guidance if it matches the requested quantity, or report the event as uncomputed.' };
      }
      if (this.sampledApproachComplete && (def.effect === 'camera' || available().find(d => d.name === def.name)?.contract.writes.includes('time'))) return { ok: false, code: 'refused', error: 'The bounded sampled alternative is complete. Preserve its returned epoch/presentation or exploratory trace; do not add granular camera/time changes in this request. Report its sampling limits and unmet computed-event goal. A new user request can choose another interval or view.' };
      if (def.effect !== 'read' && !hasScene()) return { ok: false, code: 'no-scene', error: 'no scene is loaded' };
      if (available().find(d => d.name === def.name)?.contract.writes.includes('time') && this.clockTaken) {
        return { ok: false, code: 'interrupted', error: 'the person moved the clock during this request; leaving the time to them' };
      }
      if (def.effect === 'camera' && this.cameraTaken) {
        return { ok: false, code: 'interrupted', error: 'the person moved the camera during this request; leaving the view to them' };
      }
      return null;
    }

    async call(name: string, input: unknown, options?: { computedEventsOnly?: boolean }): Promise<AgentToolResult> {
      if (opts.omittedTools?.[name]) return { ok: false, code: 'refused', error: opts.omittedTools[name] };
      if (name === 'navigateToAnalysisResult') {
        const blocked = ['setTime','setPlaying','select','frameObject'].find(operation => opts.omittedTools?.[operation]);
        if (blocked) return { ok:false,code:'refused',error:`Result navigation requires ${blocked}: ${opts.omittedTools![blocked]}` };
      }
      const def = available().find((t) => t.name === name);
      if (!def) {
        const s = suggest(name, list().map((t) => t.name));
        return { ok: false, code: 'unknown-tool', error: `no tool ${JSON.stringify(name)} on this viewer${s ? ` (did you mean ${JSON.stringify(s)}?)` : ''}` };
      }
      input = normalizeInput(def.inputSchema, input ?? {});
      const problem = violation(def.inputSchema, input, 'input');
      if (problem) {
        const facts: HeightAnalysisFact[] = ['analyzeTrajectoryExtrema','findTrajectoryExtrema'].includes(name) && ++this.invalidExtremaInputs>=2
          ? [{kind:'height-analysis',status:'unavailable',metric:'unresolved',requested:0,completed:0,winner:null,message:'The requested height analysis did not execute: its inputs failed validation twice. No numerical result or viewer navigation is established.'}] : [];
        return { ok: false, code: 'invalid-input', error: problem, ...(facts.length?{facts,terminal:true as const}:{}) };
      }
      const refused = this.gate(def);
      if (refused) return refused;
      if ((def.effect === 'authoring' || def.requiresAuthoring) && !opts.allowAuthoring) return { ok: false, code: 'refused', error: 'Authoring permission is required.' };
      if (def.effect === 'export' && !opts.allowExport) return { ok: false, code: 'refused', error: 'Export permission is required.' };
      const args = (input ?? {}) as Input;

      if (name === 'discoverImagery' || name === 'addImagery') {
        try {
          if (name === 'discoverImagery') {
            const result = await host.discoverImagery!(args.object as string, args.source as ImageryDiscovery, { query: args.query as string | undefined, offset: args.offset as number | undefined, limit: 8, signal: this.signal });
            const late = this.gate(def);
            if (late) return late;
            return { ok: true, summary: 'Advertised imagery choices. Tile access is checked on add.',
              data: { products: result.products.slice(0, 8).map(product => ({ ...product, choices: product.choices.slice(0, 8), advertisedBounds: product.advertisedBounds?.slice(0, 4), wmtsGrids: product.wmtsGrids?.slice(0, 8) })),
                more: result.more, nextOffset: result.nextOffset, total: result.total } };
          }
          this.writing = true;
          const added = await VERBS.get(name)!.invoke(host, [args.object as string, args.json as string], this.signal) as ScriptImageryLayer;
          this.writing = false;
          const late = this.gate(def);
          if (late) return late;
          return judged(def, name, args, { summary: 'The layer was added to the scene imagery stack.', data: metadata.imageryLayer(added) });
        } catch (error) {
          this.writing = false;
          return this.gate(def) ?? { ok: false, code: 'failed', error: error instanceof Error ? error.message : String(error) };
        }
      }

      if (name === 'findEvent') {
        if (this.ranIntervalSearch) return { ok: false, code: 'refused', error: 'This request already ran its bounded interval search. Use the existing result.' };
        const present = args.present !== false;
        const blocked = ['upsertEventQuery', 'runEventQuery', 'getEventResultPage',
          ...(present ? ['presentEventResult', 'setTime', 'setPlaying'] : [])].find(operation => opts.omittedTools?.[operation]);
        if (blocked) return { ok: false, code: 'refused', error: `Interval search requires ${blocked}: ${opts.omittedTools![blocked]}` };
        try {
          const bodies = args.bodies as NonNullable<Parameters<NonNullable<ViewerControl['getEventSearchOptions']>>[0]>['bodies'];
          const kind = args.kind as string;
          const options = host.getEventSearchOptions?.({ kind, bodies });
          const definition = options?.kinds.find(k => k.kind === kind);
          if (!definition || !bodies || !host.upsertEventQuery || !host.getEventResultPage || present && !host.presentEventResult)
            return { ok: false, code: 'refused', error: 'Native interval search is unavailable.' };
          const names = Object.values(bodies);
          const objects = host.listObjects();
          if (definition.roles.some(role => role.required !== false && !Object.hasOwn(bodies, role.role))
            || names.some(n => !n || !objects.includes(n)) || new Set(names).size !== names.length)
            return { ok: false, code: 'invalid-input', error: 'Provide distinct, exact scene objects for the registry’s required participant roles.' };
          const explicit = args.start !== undefined || args.end !== undefined;
          const epoch = (v: unknown) => typeof v === 'string' ? etFromCalendarString(v) : typeof v === 'number' ? v : NaN;
          const suggested = options?.suggestedWindow;
          let window = explicit ? { start: epoch(args.start), end: epoch(args.end) } : suggested;
          const defaultSpan = definition.step * 100_000;
          if (!explicit && suggested && suggested.end - suggested.start > defaultSpan && defaultSpan > 0) {
            const start = Math.max(suggested.start, Math.min(host.getTime() - defaultSpan / 2, suggested.end - defaultSpan));
            window = { start, end: start + defaultSpan };
          }
          const coverage = options?.coverage;
          if (!window || !Number.isFinite(window.start) || !Number.isFinite(window.end) || window.start >= window.end
            || coverage?.status !== 'available' || !coverage.windows.some(w => w.start <= window.start && w.end >= window.end))
            return { ok: false, code: 'refused', error: 'The requested or suggested window lacks contiguous assessed coverage. Specify a covered interval; no search ran.' };
          if (!(definition.step > 0) || (window.end - window.start) / definition.step > 1e6)
            return { ok: false, code: 'refused', error: 'That window exceeds the native search work allowance. Specify a shorter interval.' };
          this.ranIntervalSearch = true;
          const id = `interval-${Date.now().toString(36)}-${++taskSeq}`;
          const scene = this.scene ?? undefined;
          const query = { id, kind, bodies, window, step: definition.step, abcorr: definition.abcorr, params: {} };
          if (!host.upsertEventQuery({ id, label: definition.label, enabled: true, visible: true, query }, { scene }))
            return { ok: false, code: 'failed', error: 'The viewer could not configure the event search.' };
          const run = await host.runEventQuery!(id, { scene, signal: this.signal, timeoutMs: 30000 });
          if (this.ended || this.scene !== sceneId()) return this.gate(def)!;
          if (run.status !== 'complete') return { ok: false, code: 'failed', error: 'The native interval search did not complete. No result was established.' };
          const page = reads.getEventResultPage({ query: id, limit: 1 });
          if (!page.ok) return page;
          const result = page.data as ReturnType<typeof eventPageMetadata>;
          if (result.status !== 'ready' && result.status !== 'no-results')
            return { ok: false, code: 'failed', error: 'The completed search no longer has a current result page.' };
          const reference = result.items[0]?.reference;
          if (reference && present && !this.cameraTaken && !this.clockTaken) {
            try { await this.call('presentEventResult', { reference }); } catch { /* The computed interval remains valid. */ }
          }
          if (this.ended || this.scene !== sceneId()) return this.gate(def)!;
          const data = { result, reference, present };
          const outcome = outcomeOf(def, args, data);
          const presentation = !present ? 'not-requested' : outcome.report?.status === 'met' ? 'verified' : 'incomplete';
          const facts = page.facts?.map(fact => fact.kind === 'event-result' && fact.interval
            ? { ...fact, interval: { ...fact.interval, presentation } } as const : fact);
          return { ok: true, data: { ...data, presentation }, outcome, facts,
            summary: `${page.summary} ${result.total} returned in the searched window. ${present && reference ? `Viewer presentation ${presentation}. ` : ''}Reuse the current result reference for a continuation without running the search again.` };
        } catch {
          return this.ended ? this.gate(def)! : { ok: false, code: 'failed', error: 'The native interval search was unavailable.' };
        }
      }

      if (name === 'findClosestApproach') {
        const pair = JSON.stringify([...[args.observer, args.target].sort(), args.extremum === 'farthest' ? 'farthest' : 'closest']);
        if (this.closestPairs.has(pair)) return { ok: false, code: 'refused', error: 'This pair already received its bounded closest-approach analysis in this request. Report its result or structured failure; do not change the window to evade it.' };
        if ((this.closestPreflights.get(pair) ?? 0) >= 2) return { ok: false, code: 'refused', error: 'Two preflight rejections for this pair; stop and report the unresolved input or coverage requirement.' };
        const blocked = ['upsertEventQuery','runEventQuery', ...(args.present === false ? [] : ['presentEventResult','setTime','setPlaying']), 'upsertProfile','sampleProfileData'].find(operation => opts.omittedTools?.[operation]);
        if (blocked) return { ok: false, code: 'refused', error: `Closest-approach analysis requires ${blocked}: ${opts.omittedTools![blocked]}` };
        // Reserve during the await; release only a confirmed no-search rejection.
        this.closestPairs.add(pair);
        this.writing = true;
        try {
          const response = await host.findClosestApproach!(args as unknown as ScriptClosestApproachRequest, { signal: this.signal, ...options });
          this.writing = false;
          if (!response.searchStarted && ['invalid-window','missing-coverage','coverage-unassessed','work-budget'].includes(response.reason ?? '')) {
            this.closestPairs.delete(pair);
            this.closestPreflights.set(pair, (this.closestPreflights.get(pair) ?? 0) + 1);
          }
          const late = this.gate(def);
          if (late) return late;
          if (response.status === 'interrupted') { this.clockTaken = true; this.cameraTaken = true; return { ok: false, code: 'interrupted', error: 'Analysis interrupted; leaving clock and camera to the person.' }; }
          if (response.reason === 'missing-dependency') this.eventFrameUnavailable = true;
          if (response.status === 'sampled') this.sampledApproachComplete = true;
          const facts: ResultFact[] = response.status === 'computed' ? [] : [{ kind: 'event-search-failure', reason: response.reason ?? response.status }];
          // Publish the actual search bounds, including separate windows around coverage gaps.
          for (const w of response.windows) facts.push({ kind: 'event-window', query: response.query, startUtc: etToDate(w.start).toISOString(), endUtc: etToDate(w.end).toISOString(), maxRangeKm: null });
          if (response.edgeMaximum) facts.push({ kind: 'range-edge', location: response.edgeMaximum.location, observer: args.observer as string, target: args.target as string, km: response.edgeMaximum.km, et: response.edgeMaximum.et, utc: etToDate(response.edgeMaximum.et).toISOString() });
          if (response.samples) facts.push(...(profileRead(response.samples).facts ?? []));
          if (response.result) facts.push(...(reads.getEventResultPage({ query: response.result.items[0].reference.query, order: (args as { extremum?: string }).extremum === 'farthest' ? 'range-descending' : 'range-ascending' }).facts ?? []));
          const data = { ...response, windowsUtc: response.windows.map(w => ({ start: etToDate(w.start).toISOString(), end: etToDate(w.end).toISOString() })), sampledView: response.sampledView ? compositionData(response.sampledView) : null, samples: response.samples ? { ...response.samples, samples: undefined, count: response.samples.samples.length } : null, result: response.result ? eventPageMetadata(response.result, metadata.text) : null,
            presentation: response.presentation ? { status: response.presentation.status, reference: response.presentation.reference, observation: eventVisualizationMetadata(response.presentation.observation) } : null };
          const sampleRead = response.samples ? profileRead(response.samples) : null;
          const base = { summary: `Closest-approach analysis ${response.status}${response.reason ? ` (${response.reason})` : ''}. Computed-event presentation verified: ${response.computedEventVerified}.${response.reason === 'missing-dependency' ? ' A required SPICE reference-frame dependency is unavailable; this does not establish absent trajectory data. Changing the time window, body IDs or frames will not repair it.' : ''} ${sampleRead?.ok ? sampleRead.summary : 'Report the actual searched windows, candidates and step limits. An executed search is final; at most one correction of a rejected preflight is allowed.'}`, data };
          return response.status === 'computed' ? { ...judged(def, name, args, base), facts } : { ok: true, ...base, outcome: outcomeOf(def, args, data), facts };
        } catch { return { ok: false, code: 'failed', error: 'Closest-approach analysis failed; no verified result.' }; }
        finally { this.writing = false; }
      }

      if (name === 'analyzeTrajectoryExtrema' || name === 'findTrajectoryExtrema') {
        const key = JSON.stringify([...(args.objects as string[])].sort());
        if (this.extremaSubjects.has(key) || this.extremaPreflights >= 2) return { ok: false, code: 'refused', terminal:true, error: 'Height analysis for these subjects is terminal in this request. Report the previous structured reason/result or ask the one datum question. Changing frames, metric, windows or solver cannot repair missing data or establish full coverage.', facts: this.extremaFacts.has(key) ? [this.extremaFacts.get(key)!] : [] };
        if (name === 'analyzeTrajectoryExtrema' && opts.omittedTools?.findTrajectoryExtrema) return { ok: false, code: 'refused', error: `Height analysis requires findTrajectoryExtrema: ${opts.omittedTools.findTrajectoryExtrema}` };
        this.extremaSubjects.add(key);
        measuredResults.clear();
        try {
          const options: TrajectoryAnalysisOptions = { signal: this.signal, onProgress: (fraction, work) => {
            if (this.gate(def)) return;
            // A UI observer cannot change execution or turn a valid search into a failure.
            try { opts.onProgress?.(this.id, name, fraction, work); } catch { /* Local observer only. */ }
          } };
          const taskResult = name === 'analyzeTrajectoryExtrema' ? await host.analyzeTrajectoryExtrema!(args as unknown as ScriptExtremaRequest, options) : null;
          const response = taskResult ? taskResult.response : await host.findTrajectoryExtrema!(args as unknown as TrajectoryExtremaQuery, options);
          const late = this.gate(def);
          if (late) return late;
          // One correction only for a rejected scope; a changed datum requires a new user turn.
          if (taskResult && !taskResult.started && taskResult.reason === 'invalid-scope') { this.extremaSubjects.delete(key); this.extremaPreflights++; }
          measuredResults.clear();
          for (const result of response?.results.slice(0,128) ?? []) measuredResults.set(result.id,{et:result.et,object:result.object,activityId:result.activityId});
          // Spans are shown from their verified start, as the native list does.
          for (const span of response?.intervals?.slice(0,128) ?? []) measuredResults.set(span.id,{et:span.start,object:span.object,activityId:span.activityId});
          const findMode = (taskResult?.query?.find ?? (args.find as string | undefined) ?? 'best') as 'best' | 'local' | 'above' | 'below';
          const spanSummary = response?.intervals ? { intervalsTotal: response.intervals.length, intervals: response.intervals.slice(0,16).map(metadata.trajectoryHeightInterval) } : {};
          if (taskResult) {
            const messages = {
              'ambiguous-metric': 'Elevation has no unique datum. Ask one precise question choosing an available reference-surface height or physical terrain clearance (AGL). No analysis ran.',
              'invalid-scope': 'The complete requested activity/window scope is invalid or unmatched; no partial subset was selected. Correct the scope once or explain the limitation.',
              'missing-subject': 'One or more requested subjects are absent or invalid; no analysis ran.',
              'ambiguous-body': 'The requested subjects/activities do not identify one reference body. Ask which body.',
              'unsupported-metric': 'This measurement lacks a compatible declared reference or versioned CPU terrain datum/frame/source. Do not infer that no physical geometry is loaded or substitute a different metric.',
              'data-unavailable': 'The analysis is supported, but relative-state or physical-terrain data did not cover the requested scope. Partial candidates do not establish a collection winner.',
              'work-budget': 'The requested scope exceeds the bounded numerical work available; no complete collection winner is established.',
              'invalid-threshold': 'Above/below spans need a finite thresholdKm; a local peak/valley filter is optional; highest/lowest takes no threshold. No analysis ran.',
            };
            const choices=taskResult.options.bodies.filter(b=>b.body===taskResult.body).flatMap(b=>b.metrics.filter(m=>m.available).map(m=>m.metric==='terrain-clearance'?`physical terrain clearance (AGL) on ${b.body}`:m.metric==='reference-ellipsoid-height'?`height above the ${b.body} reference ellipsoid`:`radial height above the ${b.body} reference sphere`));
            const budgetLimitedIntervals=response?.faults.filter(f=>f.code==='budget').length??0;
            const message = findMode !== 'best' && taskResult.started ? taskResult.message : taskResult.reason==='ambiguous-metric' ? `Which measurement do you mean: ${choices.join(' or ')}? These are compatible scene configurations; full interval coverage is not established, and no analysis or navigation has run.`
              : response?.results.length
              ? `${response.results.length}/${taskResult.scope.requested} intervals produced sampled candidates; ${taskResult.coverage.completeIntervals ?? taskResult.scope.completed} have complete temporal coverage${taskResult.coverage.endpointReconciledIntervals ? ` at source epoch encoding precision (${taskResult.coverage.endpointReconciledIntervals} intervals have disclosed Julian-date endpoint equivalences)` : ''}. ${taskResult.coverage.incompleteIntervals} have meaningful declared trajectory gaps, largest ${taskResult.coverage.maximumGapSeconds} seconds. ${taskResult.coverage.unavailableSampleIntervals??0} intervals have unavailable evaluated samples. ${taskResult.numerical?.completeIntervals??taskResult.scope.completed} completed numerical search. ${budgetLimitedIntervals} ${budgetLimitedIntervals===1?'interval exhausted its':'intervals exhausted their'} numerical allowance. The candidate compares ALL returned candidates, including partial intervals.${budgetLimitedIntervals ? ' A numerically limited interval could contain a higher value.' : ''} ${taskResult.winnerId ? 'Every requested interval has a sampled-complete result.' : 'No full-scope winner is established.'} No certified global error bound is established.`
              : taskResult.reason ? messages[taskResult.reason] : 'Every requested interval compared using sampled and locally refined extrema, with unknown global height error and source accuracy.';
            const winner = response?.results.find(r => r.id === taskResult.winnerId);
            const candidate = response?.results.find(r => r.id === taskResult.candidateId);
            const data = { status: taskResult.status, reason: taskResult.reason, message, started: taskResult.started,
              scope: { ...taskResult.scope, activityIds:taskResult.scope.activityIds.slice(0,4), activityIdsTotal:taskResult.scope.activityIds.length, activityIdsTruncated:taskResult.scope.activityIds.length>4 },
              options: extremaOptions(taskResult.options), winnerId: taskResult.winnerId, winner: winner ? metadata.trajectoryExtremum(winner) : null,
              candidate: candidate && !winner ? metadata.trajectoryExtremum(candidate) : null, coverage:taskResult.coverage, numerical:taskResult.numerical,
              candidateUse: candidate && !winner ? 'Best available candidate only. For a requested view you may show it with navigateToAnalysisResult, explicitly stating incomplete intervals/gaps and that no full-scope/global winner is established.' : null,
              // Bounded comparison inventory keeps all interval identities without returning 128 full reports.
              find: findMode, ...(findMode === 'local' ? { results: response?.results.slice(0,16).map(metadata.trajectoryExtremum) ?? [], resultsTotal: response?.results.length ?? 0 } : {}), ...spanSummary,
              // Highest/lowest compares one candidate per interval; multi-event modes report searched scope and matches instead.
              ...(findMode === 'best' ? { comparedCount: response?.results.length ?? 0,
                compared: response?.results.slice(0,1).map(r => ({ id:r.id, object:r.object, activityId:r.activityId, window:r.window, value:r.value, coverage:r.coverage })) ?? [] } : {}),
              budgetLimitedIntervals,budgetExhausted:budgetLimitedIntervals>0,
              faultsTotal: response?.faults.length ?? 0,
              faults: response?.faults.slice(0,3).map(f => ({ code:f.code, object:f.object, activityId:f.activityId, window:f.window })) ?? [],
              parameters: taskResult.query ? { metric:taskResult.query.metric, body:taskResult.query.body, frame:metadata.text(taskResult.query.frame), reference:taskResult.query.reference, sampling:taskResult.query.sampling, stepSeconds:taskResult.query.stepSeconds, timeToleranceSeconds:taskResult.query.timeToleranceSeconds, maxEvaluations:taskResult.query.maxEvaluations, ...(taskResult.query.find === 'local' ? { minProminenceKm:taskResult.query.minProminenceKm ?? 0.001 } : {}), collectionMaxEvaluations:1000000, maxIntervals:128 } : null };
            const fact: HeightAnalysisFact = { kind:'height-analysis', status:taskResult.status, message, requested:taskResult.scope.requested, completed:taskResult.scope.completed, metric:taskResult.query?.metric ?? args.metric as string,
              budgetLimitedIntervals,budgetExhausted:budgetLimitedIntervals>0,terrainSourceKnown:!!((winner??candidate)?.terrain?.id && (winner??candidate)?.terrain?.revision),
              numericalComplete:taskResult.numerical?.completeIntervals,temporalComplete:taskResult.coverage.completeIntervals,endpointReconciledIntervals:taskResult.coverage.endpointReconciledIntervals,unavailableSampleIntervals:taskResult.coverage.unavailableSampleIntervals,
              evaluated:findMode === 'best' ? response?.results.length ?? 0 : taskResult.scope.evaluated ?? 0,gapIntervals:taskResult.coverage.incompleteIntervals,maximumGapSeconds:taskResult.coverage.maximumGapSeconds,primaryId:taskResult.winnerId??taskResult.candidateId,
              sourceKind:candidate ? /estimated|reconstruct/i.test(candidate.source.description??'') ? 'estimated-reconstruction' : candidate.source.classification : undefined,
              candidate:candidate?{value:candidate.value,utc:candidate.utc,object:candidate.object,activityId:candidate.activityId}:null,
              winner: winner ? { value:winner.value, utc:winner.utc, object:winner.object, activityId:winner.activityId } : null };
            this.extremaFacts.set(key, fact);
            for (const entry of measuredResults.values()) entry.fact=fact;
            return { ok: true, summary: `Height task ${taskResult.status}. ${message} Do not repeat equivalent analysis.`, data, facts:[fact] };
          }
          if (!response) return { ok:false, code:'failed', error:'Height analysis returned no result.' };
          // Closed projection: provenance may contain private source paths.
          const data = { status: response.status, results: response.results.slice(0,128).map(metadata.trajectoryExtremum), ...(response.intervals ? { intervalsTotal: response.intervals.length, intervals: response.intervals.slice(0,128).map(metadata.trajectoryHeightInterval) } : {}), faults: response.faults.slice(0,128).map(f => ({ code: f.code, object: f.object, activityId: f.activityId, window: f.window ? {start:f.window.start,end:f.window.end} : undefined, message: 'Analysis unavailable, incomplete or interrupted; inspect the local result for details.' })) };
          const fact: HeightAnalysisFact = { kind:'height-analysis', status:response.status, metric:args.metric as string, requested:0, completed:response.results.filter(r=>r.coverage==='sampled-complete').length, winner:null,
            message: `Explicit height analysis ${response.status}; ${response.results.length} candidates. ${response.faults.some(f=>f.code==='invalid-query') ? 'The supplied metric/datum/frame/sampling query is invalid. Use the native task-level operation in a new request rather than guessing solver settings.' : 'Coverage and global height error are not certified. Report the returned faults or candidates; do not rerun an equivalent search.'}` };
          this.extremaFacts.set(key,fact);
          return { ok: true, summary: `Height analysis ${response.status}; ${response.intervals ? `${response.intervals.length} spans/touches` : `${response.results.length} results`}. Global height error unknown.`, data, facts:[fact] };
        } catch {
          const fact:HeightAnalysisFact={kind:'height-analysis',status:'unavailable',metric:args.metric as string,requested:0,completed:0,winner:null,message:'The height analysis failed before returning numerical evidence. No result or navigation is established; source availability must be checked in the viewer.'};
          this.extremaFacts.set(key,fact);
          return { ok: false, code: 'failed', terminal:true, error: fact.message, facts:[fact] };
        }
      }
      if (name === 'navigateToAnalysisResult') {
        const expected = measuredResults.get(args.resultId as string);
        if (!expected) return { ok:false,code:'refused',error:'Unknown or superseded analysis result. Run the analysis in this session before navigating.' };
        let done: boolean;
        this.writing=true;
        try { done = host.navigateToAnalysisResult!(args.resultId as string); }
        finally { this.writing=false; }
        if (!done) return { ok:false,code:'refused',error:'The result is unavailable or stale.' };
        const late = this.gate(def);
        if (late) return late;
        const observed = {et:host.getTime(),object:host.getSelected(),tracked:host.getTracked(),playing:host.isPlaying(),activityId:host.getSelectedActivity?.()?.id ?? null};
        const verified = !!expected && Math.abs(observed.et-expected.et)<1e-5 && observed.object===expected.object && observed.tracked===expected.object && !observed.playing && (!expected.activityId || observed.activityId===expected.activityId);
        if (!verified) return {ok:false,code:'failed',error:'The viewer did not report the measured epoch, vehicle, activity and paused playback after navigation.'};
        return { ...judged(def, name, args, { summary:'Selected and framed the measured vehicle at the observed result epoch.', data:{verified,observed:{...observed, et: expected.et}} }),
          ...(expected.fact?.primaryId===args.resultId ? {facts:[{...expected.fact!,shown:true}]} : {}) };
      }

      if (name === 'checkGoal' && ++this.goalChecks > 3) return { ok: false, code: 'refused', error: 'Three outcome checks already ran for this request. Report the observed state and the unmet part plainly.' };
      const read = reads[name];
      if (read) {
        try {
          return read(args);
        } catch (err) {
          if (name === 'checkGoal') return { ok: false, code: 'invalid-input', error: err instanceof Error ? err.message : String(err) };
          if (['getObjectState', 'getSpatialContext', 'projectGroundPoint', 'getProbePoint', 'listGeographicLayers', 'listGeographicFeatures'].includes(name)) return { ok: false, code: 'failed', error: 'Requested data could not be read; inspect the local viewer for source/frame details.' };
          return { ok: false, code: 'failed', error: err instanceof Error ? err.message : String(err) };
        }
      }

      const spec = VERBS.get(name)!;
      const values = spec.params.map(p => verbValue(p, p.name === 'reference' ? JSON.stringify(args[p.name]) : args[p.name]));
      while (values.length && values[values.length - 1] === undefined) values.pop();
      const text = statementText(spec, values);
      const statement: Statement = { line: 1, verb: name, args: values, text };

      // A camera call that starts a flight owns that flight, by id. Ends are
      // collected from before the call, so one told while it is still
      // returning is not lost.
      const flies = def.effect === 'camera' && name !== 'stopFlight';
      const seen = new Map<number, FlightEnd>();
      const offSeen = flies ? host.on('flightEnd', (e) => seen.set(e.id, e)) : () => {};
      let own: number | null = null;
      try {
        const before = flies ? attempt(() => host.getFlight())?.id : undefined;
        this.writing = true;
        const running = execute({ statements: [statement], source: text }, host, { signal: this.signal });
        // `execute` invokes the statement before its first await, so the call
        // has already run: a flight playing now that was not before is this
        // call's, and not one another command started meanwhile.
        const after = flies ? attempt(() => host.getFlight()) : null;
        if (after && after.id !== before) {
          own = after.id;
          this.ownFlight = own;
        }
        try {
          await running;
        } catch (err) {
          this.writing = false;
          const late = this.gate(def);
          if (late) return late;
          if (!(err instanceof ScriptRuntimeError)) return { ok: false, code: 'failed', error: String(err) };
          const p = err.problems[0];
          if (name === 'runEventQuery' && missingFrameDependency(p.message)) {
            this.eventFrameUnavailable = true;
            const query = attempt(() => host.getEventQueryInfo?.(args.id as string));
            const definition = query ? eventQueryMetadata(query, metadata.text).definition : null;
            return { ok: false, code: 'missing-dependency', data: { query: definition, alternative: definition?.kind === 'closest-approach' ? 'sampled-center-distance' : null },
              error: `Event Finder lacks a required SPICE frame dependency. non-retryable in this request; do not change IDs, frames or coverage. The event is uncomputed. ${definition?.kind === 'closest-approach' ? 'Center-distance profile samples may be an explicitly approximate alternative; they cannot establish surface clearance or touchdown.' : 'No numerical profile substitution is established for this event kind.'}` };
          }
          const code: AgentErrorCode = p.kind === 'cancelled' ? (this.ended ?? 'cancelled')
            : p.kind === 'unknown-target' ? 'refused'
              : 'failed';
          return { ok: false, code, error: p.message };
        }

        // An asynchronous host method may finish after a scene reload or Stop.
        // Never report that late result as completion in the new scene.
        this.writing = false;
        const late = this.gate(def);
        if (late) return late;

        if (own !== null) {
          const end = await awaitFlight(this, own, seen);
          if (end === 'ended') {
            const code = this.ended ?? 'stale';
            return { ok: false, code, error: code === 'stale' ? 'the scene changed during the flight' : `the flight was left where it was: this request was ${code}` };
          }
          const settled = this.gate(def);
          if (settled) return settled;
          if (end.outcome === 'interrupted') {
            return { ok: false, code: 'interrupted', error: `the person took over the camera before it reached ${end.target ?? 'the destination'}; leaving the view to them` };
          }
          if (end.outcome === 'stopped') return { ok: false, code: 'failed', error: `the flight to ${end.target ?? 'the destination'} was stopped by another camera command` };
          return judged(def, text, args, { summary: `${text}: arrived${end.target ? ` at ${end.target}` : ''}.`, completion: { kind: 'flight', id: own, outcome: 'arrived' } });
        }
        return judged(def, text, args, { summary: `${text}: done.` });
      } finally {
        this.writing = false;
        offSeen();
        if (this.ownFlight === own) this.ownFlight = null;
      }
    }
  }

  const begin = (): AgentTask => {
    current?.end('superseded');
    current = new TaskImpl();
    current.takenBefore = { ...idle };
    idle.camera = idle.time = false;
    return current;
  };

  return {
    inspect: describeScene,
    eventScopeContext: {
      scene: sceneId,
      objects: () => attempt(() => host.listObjects()) ?? [],
      activities: () => (attempt(() => host.listActivities?.()) ?? []).filter(a => opts.metadata?.publicValue?.(a.provenance.source) === true),
      computedEvent: reference => {
        const page = attempt(() => host.getEventResultPage?.(reference.query, { scene: reference.scene, limit: 100 }));
        return page?.status === 'ready' && page.query.definition?.id === reference.query ? page.items.find(({ reference: current }) =>
          current.scene === reference.scene && current.query === reference.query && current.id === reference.id &&
          current.revision === reference.revision)?.event : undefined;
      },
      rangeCoverage: (observer, target) => attempt(() => host.getEventSearchOptions?.({ kind: 'closest-approach', bodies: { observer, target } })),
    },
    verify: verifyAll,
    contractOf: name => available().find(d => d.name === name)?.contract ?? null,
    readable: method => readMethods().has(method) && has(host, method as keyof ViewerControl),
    preflight: (name, input, held) => {
      const def = available().find(d => d.name === name);
      if (!def?.contract.expect || !held.length) return null;
      try { return preconditionProblem(host, def.contract.expect((input ?? {}) as Input, host), held); } catch { return null; }
    },
    guides: namespace => available().filter(d => d.contract.guide && !opts.omittedTools?.[d.name] && (!namespace || d.contract.namespace === namespace)).map(d => ({ name: d.name, guide: d.contract.guide! })),
    list: () => list().filter(def => !opts.omittedTools?.[def.name]),
    begin,
    call: async (name, input) => {
      const task = begin();
      try {
        return await task.call(name, input);
      } finally {
        task.finish();
      }
    },
    cancel: () => current?.cancel(),
    dispose: () => {
      offFlight();
      offInput();
      offTime();
      offPlayback();
      offLoad();
      current?.end('cancelled');
    },
  };
}
