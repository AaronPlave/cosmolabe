/**
 * Event finder state — the panel's reactive half.
 *
 * One search at a time: a form, its result, and which result is selected.
 * Everything kind-specific lives in the registered {@link EventKind}s, and
 * everything pure — building the query, formatting a metric — lives in
 * `event-query.ts`. What is left here is the wiring: choosing a GF provider,
 * the async run with its in-flight bookkeeping and cancellation, and turning a
 * selected event into simulation time plus a 3D highlight.
 *
 * Searches run in a SPICE worker of their own whenever the scene has one. That
 * is not an optimisation: CSPICE's GF routines are synchronous, so a search on
 * the main thread freezes the viewer — no camera, no scrubber, not even a
 * spinner — for as long as it runs, which a one-minute step over a multi-year
 * window makes seconds. It is a worker of its own rather than the trajectory
 * cache's so that cancelling a search may terminate it, and so that a long
 * search does not starve the cache builds queued behind it. The main-thread
 * provider stays as the fallback for scenes with no worker (test mode, and
 * kernels dropped onto a kernel-free catalog). A catalog with no kernels at all
 * cannot search; see `eventSearchUnavailable` in `event-availability.ts`.
 */
import {
  EventSearch,
  applyEventFocus,
  assessEventCoverage,
  eventGeometry,
  windowOutsideCoverage,
  builtinEventKinds,
  defaultParams,
  eventEnd,
  eventStart,
  focusForEvent,
  resolveEventQuery,
  MissionStateTrajectory,
  type ConfiguredEventQuery,
  type EtInterval,
  type EventKind,
  type EventQuery,
  type EventParticipants,
  type EventSearchFault,
  type EventMetric,
  type GeometryEvent,
  type GeometryFinderProvider,
  type AberrationCorrection,
  type CoverageAssessment,
  universeSiteAnalysis,
  sampledSiteAnalysis,
  groundTrackUnsupported, type SiteAnalysisHost, siteSurveyBudgetFault, parseSurfaceSite,
  type Universe,
  type EventGeometryDependencies,
} from '@cosmolabe/core';
import type { HeritageSpice } from '@cosmolabe/frames';
import { GeometrySearchCancelled, spiceAltitude, spiceAngle, spiceCoverageSource } from '@cosmolabe/three';

// Kept here for the viewer's coverage tests, which assess the playback pool.
export { spiceCoverageSource };
import { withCallProgress } from './event-search-progress';
import { siteAnalysisUnsupported } from './site-analysis-support';
import { distanceKind, type DistanceFind, type DistanceFrom } from './event-families';
import { geometryScopeForWindow, getGeometryWorker, getSpice, getStreamedAnalysis, getUniverse, searchScopeForWindow } from './loader';
import type { SearchDependencies } from './search-frame-closure';
import { searchDependenciesOf } from './search-kernels';
import { searchSpiceName, spiceNameForBody, streamedSpiceName, withSpiceNames } from './search-participants';
export { searchSpiceName, spiceNameForBody, streamedSpiceName, withSpiceNames };
import { AnalysisBudgetError, chunkedProvider } from './streamed-analysis';
import { siteAnalysisAttitude, siteFrameStructurallyFixed, streamedSiteSource } from './streamed-site-analysis';
import {
  activeEventAtTime,
  buildQuery,
  eventLaneRelation,
  eventQueryKindLabel,
  isDefaultEventLabel,
  metricSeekEt,
  eventCalloutLines,
  eventSceneAnnotationLines,
  formForKind,
  type EventQueryForm,
  type EventSortMode,
} from './event-query';
import {
  NO_KERNELS_MESSAGE,
  coverageWindow,
  eventSearchUnavailable,
  spiceEphemeris,
  spiceLightTime,
} from './event-availability';
import {
  analysis,
  analysisContext,
  eventKernelRevision,
  configuredItem,
  currentEventResultRun,
  createConfiguredEventQuery,
  moveConfiguredEventQuery,
  removeConfiguredItem,
  resetAnalysis,
  setConfiguredItemVisible,
  setConfiguredItemEnabled,
  setEventResults,
  immutableResults,
  updateConfiguredEventQuery,
} from './analysis.svelte';
import { matchSharedEvent, validateEventLinkState, type EventLinkState, type SharedEventQuery } from './event-link-state';
import { ViewStateError, type ScriptEventSearch } from '@cosmolabe/control';
import { faultMessage } from './event-query';
import { recordViewerLog } from './viewer-log.svelte';
import { getActivity, selectActivity, seekActivity } from './activity-control';
import { emit, etToUtcString, getRenderer, highlightBodies, onViewerEvent, selectBody, setTime, vs } from './viewer-state.svelte';
import { resettable } from './session.svelte';
import { activityEvent } from './mission-activities';
import { analysisResultGuards } from './trajectory-analysis-identity';
import { frameBody, setPlaying } from './viewer-state.svelte';
import { runTrajectoryEventQuery, trajectoryMetricAvailability } from './trajectory-analysis.svelte';
import { eventQuerySignature, resolveViewerEventQuery } from './event-query-signature';
import { cancelSitePick } from './site-picking.svelte';

/** The kinds the panel offers. Registered once; the picker reads this. */
const registry = builtinEventKinds();

export const EVENT_KINDS: EventKind<never>[] = registry.list();

/** The body of the site a site search's form holds, if it holds a valid one. */
function formSiteBody(form: EventQueryForm | null): string | undefined {
  if (!form?.params.site) return undefined;
  try {
    const parsed = parseSurfaceSite(JSON.parse(form.params.site));
    return parsed.ok ? parsed.site.point.bodyName : undefined;
  } catch { return undefined; }
}

/** Whether the form's target is not a sphere, so its limb (from the mean radius) is approximate. */
export function formTargetNonspherical(form: EventQueryForm | null): boolean {
  const r = form?.bodies.target ? getUniverse()?.getBody(form.bodies.target)?.radii : undefined;
  return !!r && (r[0] !== r[1] || r[1] !== r[2]);
}

/** Why the form's site has no ground-track distance (a triaxial or plate shape), or undefined. */
export function formGroundTrackUnsupported(form: EventQueryForm | null): string | undefined {
  if (!form?.params.site) return undefined;
  try {
    const parsed = parseSurfaceSite(JSON.parse(form.params.site));
    return parsed.ok ? groundTrackUnsupported(parsed.site) : undefined;
  } catch { return undefined; }
}

/** The attitude kernels a streamed site search's frame needs, from the form's site. */
function formSite(form: EventQueryForm) {
  try {
    const parsed = parseSurfaceSite(JSON.parse(form.params.site ?? 'null'));
    return parsed.ok ? parsed.site : null;
  } catch { return null; }
}

/** A streamed site host whose frame check also accepts a TK chain to the body's frame. */
function streamedHost(host: SiteAnalysisHost, plan: Parameters<typeof siteFrameStructurallyFixed>[0], universe: Universe): SiteAnalysisHost {
  return { ...host, checkSiteFrame: async (site, window) => host.checkSiteFrame?.(site, window, await siteFrameStructurallyFixed(plan, universe, site)) };
}

/** Display name → SPICE name for the scene that is up. */
function sceneSpiceName(name: string): string {
  return spiceNameForBody(getUniverse()?.getBody(name), name);
}

/** Display name → the SPICE name a search over the scene that is up uses, for its calls and its kernel plan. */
function currentSearchSpiceName(name: string): string {
  return searchSpiceName(getUniverse()?.getBody(name), name, !!getStreamedAnalysis());
}

/**
 * The viewer's SPICE instance as a GF provider.
 *
 * `HeritageSpice` already satisfies the GF half of the interface structurally,
 * which is the point of the boundary's signatures mirroring `gf*_c`. Only
 * `range`, `altitude` and `angle` are added: GF says *when* a distance condition held and
 * never *how far*, so the numbers a closest-approach result is about come from
 * one `spkpos` measured with SPICE's own `vnorm`, and one `subpnt` against the
 * target's ellipsoid — never a hand-rolled norm or projection.
 */
export function spiceGeometryFinder(spice: HeritageSpice): GeometryFinderProvider {
  return {
    gfdist: (target, abcorr, observer, relate, refval, adjust, step, cnfine) =>
      spice.gfdist(target, abcorr, observer, relate, refval, adjust, step, cnfine),
    gfsep: (t1, s1, f1, t2, s2, f2, abcorr, observer, relate, refval, adjust, step, cnfine) =>
      spice.gfsep(t1, s1, f1, t2, s2, f2, abcorr, observer, relate, refval, adjust, step, cnfine),
    gfpa: (target, illuminator, abcorr, observer, relate, refval, adjust, step, cnfine) =>
      spice.gfpa(target, illuminator, abcorr, observer, relate, refval, adjust, step, cnfine),
    gfoclt: (occtyp, front, fshape, fframe, back, bshape, bframe, abcorr, observer, step, cnfine) =>
      spice.gfoclt(occtyp, front, fshape, fframe, back, bshape, bframe, abcorr, observer, step, cnfine),
    gfposc: (target, frame, abcorr, observer, crdsys, coord, relate, refval, adjust, step, cnfine) =>
      spice.gfposc(target, frame, abcorr, observer, crdsys, coord, relate, refval, adjust, step, cnfine),
    // J2000 only has to be a frame every kernel set can chain to: the magnitude
    // of the observer→target vector does not depend on the frame it is
    // expressed in.
    range: (target, abcorr, observer, et) =>
      spice.vnorm(spice.spkpos(target, et, 'J2000', abcorr as AberrationCorrection, observer).position),
    altitude: (target, abcorr, observer, et) => spiceAltitude(spice, target, abcorr, observer, et),
    angle: (measurement, et) => spiceAngle(spice, measurement, et),
  };
}

/**
 * One search's provider, plus the means to abandon it.
 *
 * Cancellation is what makes a long search survivable rather than merely
 * non-freezing: a superseded or cancelled search stops making calls instead of
 * running to completion and having its answer thrown away.
 */
interface RunningSearch {
  signal?: AbortSignal;
  provider: GeometryFinderProvider;
  cancel(): void;
  /**
   * The whole search is over, however it ended.
   *
   * Said here because this is the only layer that knows: below it a search is
   * an unpredictable sequence of provider calls, and the last is
   * indistinguishable from the rest. The worker path uses it to decide when its
   * worker may be released.
   */
  finish(): void;
  readonly cancelled: boolean;
}

/**
 * Progress across the planned geometry calls of the search, or null when there is none
 * to be had.
 *
 * Null on the main-thread path: the fraction comes from CSPICE's own progress
 * reporter, which only the general GF entry points accept, and only the worker's
 * adapter calls those. A search without it shows an indeterminate spinner, which
 * is what every search showed before.
 */
export type SearchProgress = { readonly fraction: number } | null;

/** Same job/progress/cancel lifecycle; this provider is never used by the
 * registered numerical kind. No SPICE solver is substituted for catalog data. */
function beginNumericalSearch(): RunningSearch {
  const controller = new AbortController();
  const unavailable = (): never => { throw new Error('SPICE GF is unavailable for this numerical job.'); };
  return { signal: controller.signal, get cancelled() { return controller.signal.aborted; }, cancel() { controller.abort(); }, finish() {},
    provider: { gfdist: unavailable, gfsep: unavailable, gfoclt: unavailable, gfposc: unavailable } };
}

/**
 * The provider this search will use: the worker's when there is one, the main
 * thread's when there is not.
 *
 * The two answer identically — the worker runs the same heritage adapter over
 * the same kernels, with the arguments passed through untouched — so the choice
 * is about where the time is spent, not about what comes back.
 */
function beginSearch(
  spice: HeritageSpice,
  window: EtInterval,
  dependencies: () => EventGeometryDependencies | null | undefined = () => null,
  deps: SearchDependencies | null = null,
): RunningSearch {
  const streamed = getStreamedAnalysis();
  if (streamed) {
    // A streamed catalog (#440): never the playback pool. The search runs in
    // its own worker over working sets planned from the full manifest, chunk
    // by chunk when one window's kernels would not fit in one -- each holding
    // the attitude kernels its frame closure needs there (#361).
    let report: ((fraction: number) => void) | undefined;
    const run = chunkedProvider(
      streamed.plan,
      (scope) => streamed.search.search({ scope }),
      window,
      (fraction) => report?.(fraction),
      // The playback pool says nothing about these working sets, so each
      // chunk's coverage is assessed in its own worker, over its own kernels.
      { dependencies, formatEt: (et) => etToUtcString(et) },
      deps,
    );
    return {
      get cancelled() { return run.cancelled; },
      cancel: () => run.cancel(),
      finish() {},
      provider: withCallProgress(run.provider, (callback) => { report = callback; }),
    };
  }
  const worker = getGeometryWorker();
  if (worker) {
    // Only the search that owns the panel writes to it. A superseded search can
    // still report for a moment before it stops, and its progress is nobody's.
    let report: ((fraction: number) => void) | undefined;
    const search = worker.search({
      // The window is what decides which kernels the worker needs: an SPK whose
      // coverage misses it cannot contribute to the answer, and the geometry
      // worker holds its own copy of everything it is given. For a mission-length
      // catalog that is the difference between a second copy of the catalog and a
      // second copy of the two files this search can actually reach. Its
      // dependencies add the frame, clock and attitude kernels the search's
      // SPK chains pass through (#361), and only those.
      scope: geometryScopeForWindow(window, deps),
      onProgress: (progress) => {
        report?.(progress.fraction);
      },
    });
    return {
      get cancelled() { return search.cancelled; },
      cancel: () => search.cancel(),
      finish: () => search.finish(),
      provider: withCallProgress(search.provider, (callback) => { report = callback; }),
    };
  }

  // No worker: the calls block, and nothing can change that. Cancelling still
  // stops the *next* call, which is why the guard is here rather than only in
  // `runSearch` — a kind that searches an extremum inside each interval it
  // found would otherwise keep going after the user gave up.
  let cancelled = false;
  const base = spiceGeometryFinder(spice);
  const guard = <T extends (...args: never[]) => unknown>(fn: T): T =>
    ((...args: never[]) => {
      if (cancelled) throw new GeometrySearchCancelled();
      return fn(...args);
    }) as T;

  return {
    get cancelled() { return cancelled; },
    cancel() { cancelled = true; },
    // Nothing to release: these calls run on the main thread's own instance,
    // which the viewer keeps for as long as the scene is loaded.
    finish() {},
    provider: {
      gfdist: guard(base.gfdist),
      gfsep: guard(base.gfsep),
      gfpa: guard(base.gfpa!),
      gfoclt: guard(base.gfoclt),
      gfposc: guard(base.gfposc),
      range: guard(base.range!),
      altitude: guard(base.altitude!),
      angle: guard(base.angle!),
    },
  };
}

/**
 * {@link eventSearchUnavailable} for the scene and form that are up. Reactive on
 * the kernel count, the chosen bodies and the window, so dropping kernels onto a
 * scene or moving the window re-evaluates it.
 */
export function currentSearchUnavailable(): EventSearchFault | null {
  // This is read inside the form's derived state. Cache refresh belongs to
  // ensureCoverageCurrent's effect/search caller, never a reactive read.
  const kind = currentKind();
  const coverage = ef.form && (ef.coverageKernelCount !== vs.kernelCount || ef.coverageAbcorr !== searchAbcorr(kind))
    ? assessFor(kind, ef.form.bodies) : ef.coverage;
  return searchUnavailable(ef.form, kind, coverage);
}

function searchUnavailable(form: EventQueryForm | null, kind: EventKind<never>, coverage: CoverageAssessment | null, abcorr = searchAbcorr(kind)): EventSearchFault | null {
  if (kind.engine === 'site-analysis') {
    if (!getUniverse()) return { code: 'unavailable', message: 'Load a catalog first.' };
    const unsupported = siteAnalysisUnsupported([formSiteBody(form), form?.bodies.target]);
    if (unsupported) return { code: 'unavailable', message: unsupported };
    // A streamed catalog reads the site geometry from the mission's kernel
    // manifest (#471): the window has to lie inside it.
    const span = getStreamedAnalysis()?.plan.span;
    if (span && form && (form.startEt < span.start || form.endEt > span.end)) {
      return { code: 'unavailable', message: 'The search window extends beyond the mission\'s position kernels. Choose a window inside the mission.' };
    }
    // One pre-flight warning, before any evaluation: a step that fits the budget.
    return form ? siteSurveyBudgetFault({ start: form.startEt, end: form.endEt }, form.step) ?? null : null;
  }
  if (kind.engine === 'trajectory-analysis') {
    if (!getUniverse()) return { code:'unavailable',message:'Load a catalog with trajectory states first.' };
    const reason = trajectoryMetricAvailability(form?.bodies.center, form?.params.frame, form?.params.radiusKm)[form?.params.metric ?? ''];
    return reason ? { code:'unavailable',message:reason } : null;
  }
  // Searches run on SPICE kernels; a host-supplied state is not in them, and
  // is not quietly replaced by whatever the kernels hold under that name.
  const external = Object.values(form?.bodies ?? {}).find((name) => name && getUniverse()?.getBody(name)?.trajectory instanceof MissionStateTrajectory);
  if (external) {
    return {
      code: 'unavailable',
      message: `${external}'s state comes from a host mission-state source. Event searches run on SPICE kernels and cannot use it.`,
    };
  }
  const streamed = getStreamedAnalysis();
  if (streamed && form) {
    // The playback pool says nothing about the rest of the mission. Searches
    // are planned from the manifest, and each chunk's own working set is
    // assessed in its worker before that chunk is searched (see
    // `chunkedProvider`): a gap there refuses the search, naming the span.
    if (kind.kind === 'occultation') return { code: 'unavailable', message: 'Streamed occultation searches need body-fixed frame dependencies.' };
    // A catalog body is searched only through the SPICE object its trajectory
    // reads, so one the worker cannot reproduce is refused rather than
    // replaced by a same-named kernel object. A name the catalog does not
    // list (the picker's SPICE-only defaults, such as SUN) goes to SPICE as
    // it is, and each chunk's coverage check says whether its kernels know it.
    const unsupported = Object.values(form.bodies).find((name) => {
      if (!name) return false;
      const body = getUniverse()?.getBody(name);
      return !!body && !streamedSpiceName(body);
    });
    if (unsupported) return { code: 'unavailable', message: `${unsupported} has no supported SPICE trajectory for this streamed search.` };
    const span = streamed.plan.span;
    if (span && (form.startEt < span.start || form.endEt > span.end)) {
      return { code: 'unavailable', message: 'The search window extends beyond the mission\'s position kernels. Choose a window inside the mission.' };
    }
    return null;
  }
  const spice = getSpice();
  if (spice && vs.kernelCount > 0 && form && coverage?.exact && coverage.status !== 'unknown') {
    const outside = windowOutsideCoverage(
      { start: form.startEt, end: form.endEt }, coverage.windows,
    );
    if (coverage.status === 'available' && outside.length === 0) return null;
    return {
      code: 'unavailable',
      message: coverage.status === 'none'
        ? 'The loaded kernels have no usable range for this event search.'
        : 'The search window extends beyond the available range for this event. Choose a window inside one available range.',
    };
  }
  // An estimated interval was checked using the corrected search geometry.
  // The legacy per-body check uses geometric light time, which can disagree
  // near a spacecraft coverage edge. Recheck the actual calculation at this
  // window's edges (including GF's derivative margin) before applying it.
  if (spice && vs.kernelCount > 0 && form && coverage?.status === 'available'
    && windowOutsideCoverage({ start: form.startEt, end: form.endEt }, coverage.windows).length === 0) {
    const dependencies = geometryForBodies(kind, form.bodies, abcorr);
    if (dependencies) {
      try {
        const source = spiceCoverageSource(spice);
        for (const et of [form.startEt - 2, form.startEt, (form.startEt + form.endEt) / 2, form.endEt, form.endEt + 2]) {
          source.probe!(dependencies, et);
        }
        return null;
      } catch (cause) {
        return {
          code: 'unavailable',
          message: `SPICE could not evaluate this search window: ${cause instanceof Error ? cause.message : String(cause)} Choose another interval or a custom window.`,
        };
      }
    }
  }
  return eventSearchUnavailable(
    vs.kernelCount,
    form?.bodies ?? {},
    form ? { start: form.startEt, end: form.endEt } : null,
    (name) => (spice ? spiceEphemeris(spice, sceneSpiceName(name)) : 'unknown'),
    abcorr,
    (target, observer, et) =>
      spice ? spiceLightTime(spice, sceneSpiceName(target), sceneSpiceName(observer), et) : undefined,
  );
}

/**
 * The aberration correction a search of `kind` from the form will run with,
 * by the same precedence the run applies: the query's own (the form sets
 * none), then the analysis context's reference (`resolveEventQuery`), then the
 * kind's default (`EventSearch`). In the viewer that is the context's `LT+S`
 * for every kind, which is why the availability check must not assume `NONE`.
 *
 * Reads `analysis.reference` directly rather than through `analysisContext()`:
 * that builds the whole context, live playhead included, and the availability
 * check deriving from it would then re-run its SPICE lookups on every tick.
 */
export function searchAbcorr(kind: EventKind<never>): string {
  const configured = currentConfiguredQuery();
  if (kind.fixedAbcorr) return kind.fixedAbcorr;
  const explicit = configured?.query.kind === kind.kind ? configured.query.abcorr : undefined;
  return explicit ?? analysis.reference.abcorr ?? kind.defaultAbcorr ?? 'NONE';
}

/** Recompute the suggestion, for when kernels were furnished into the running scene. */
export function refreshCoverage(): void {
  syncCoverage();
}

/**
 * Recompute the suggestion if kernels changed since it was computed.
 *
 * The comparison is against the count stored with the suggestion itself, not
 * a watcher's memory, so it holds across the panel being closed: kernels
 * dropped while the Event Finder was unmounted are caught the moment it
 * mounts again (and before any search runs).
 */
export function ensureCoverageCurrent(): void {
  if (ef.form && (ef.coverageKernelCount !== vs.kernelCount
    || ef.coverageAbcorr !== searchAbcorr(currentKind()))) syncCoverage();
}

export const ef = $state({
  /** The kind being configured. */
  kind: EVENT_KINDS[0].kind,
  /** Bodies, params, window and step, as the form holds them. */
  form: null as EventQueryForm | null,
  /** True while a search is in flight. */
  running: false,
  /** Per-query terminal outcomes survive worker cleanup; newer generations replace them. */
  searchOutcomes: {} as Record<string, { generation: number; status: ScriptEventSearch['status'] }>,
  /** A permalink is rebuilding query results; not an editable draft yet. */
  restoring: false,
  /**
   * How far the running search's current geometry call has got, or null when
   * the path it is running on cannot say. See {@link SearchProgress}: it is the
   * fraction of one call's window, not of the search, so it can restart —
   * a determinate bar for the step, never a prediction of the whole.
   */
  progress: null as SearchProgress,
  /** Results of the last completed search, chronological. */
  events: [] as GeometryEvent[],
  /** Why the last search could not run. Null when it ran, even if it found nothing. */
  fault: null as EventSearchFault | null,
  /** True once a search has completed, so "no results" reads as an answer. */
  searched: false,
  /**
   * The selected result, or null: an id and the query it belongs to. Result
   * ids are unique only within a query, so the pair is the identity — and it
   * is independent of which query the form is editing (`configuredId`), so
   * opening another search to edit does not drop the selection.
   */
  selectedId: null as string | null,
  selectedQueryId: null as string | null,
  /** Shared transient preview from scene, result list, or timeline. */
  previewId: null as string | null,
  previewQueryId: null as string | null,
  /** Id and query of the occultation represented at the live playhead. */
  activeId: null as string | null,
  activeQueryId: null as string | null,
  /**
   * Display order. Chronological by default, since that is how a mission reads;
   * `metric` answers "which was the closest?" instead. Held here rather than in
   * the component so it survives the panel being closed and reopened.
   */
  sort: 'time' as EventSortMode,
  /** Why a search that ran found nothing, when the kind can say. */
  hint: null as string | null,
  /** True once the user has set the window themselves; stops it being re-derived. */
  windowPinned: false,
  /** How the window is presented in the Events panel. */
  windowSource: 'suggested' as 'suggested' | 'available' | 'visible' | 'catalog' | 'custom',
  /** Set when the default window was trimmed to the bodies' kernel coverage. */
  windowTrimmed: false,
  /**
   * The configured query the form is editing, or null for a draft. A draft is
   * not a saved search yet: it becomes one (a durable `ConfiguredEventQuery`,
   * with a timeline lane) when it is run. Zero searches is a valid state.
   */
  configuredId: null as string | null,
  /**
   * When the current query can actually be computed with the loaded kernels,
   * or null when that cannot be assessed (no kernels, bodies not yet chosen,
   * a kind that declares no geometry). See {@link assessEventCoverage}.
   */
  coverage: null as CoverageAssessment | null,
  /** `vs.kernelCount` when {@link coverage} was computed; see `ensureCoverageCurrent`. */
  coverageKernelCount: null as number | null,
  /** The search correction used for the current coverage assessment. */
  coverageAbcorr: null as string | null,
});
resettable(ef);

/** Guards against an earlier search landing after a later one. */
let inFlight = 0;
let sharedRestoreGeneration = 0;
/** The search currently running, so it can be stopped. */
let active: RunningSearch | null = null;
/** Event currently represented by the renderer's single explanatory overlay. */
let displayedOccultation: GeometryEvent | null = null;
let unsubscribeSceneMarkerClick: (() => void) | null = null;
let unsubscribeSceneMarkerHover: (() => void) | null = null;

export function previewEvent(event: GeometryEvent | null, boundary?: 'start' | 'end'): void {
  ef.previewId = event?.id ?? null;
  ef.previewQueryId = event?.queryId ?? null;
  if (!event) {
    getRenderer()?.setEventPreview(null);
    return;
  }
  const lines = eventCalloutLines(event, { boundary, utc: etToUtcString });
  getRenderer()?.setEventPreview(event, lines.join('\n'), boundary);
}

/** Whether `event` is the selected result. */
export function isSelectedEvent(event: Pick<GeometryEvent, 'id' | 'queryId'>): boolean {
  return ef.selectedId === event.id && ef.selectedQueryId === event.queryId;
}

/** The selected result among `events`, if it is there. */
export function selectedEventOf<T extends Pick<GeometryEvent, 'id' | 'queryId'>>(events: readonly T[]): T | undefined {
  return ef.selectedId == null ? undefined : events.find(isSelectedEvent);
}

export function eventSearchGeneration() { return inFlight; }
/** Only the currently owned search generation may publish a terminal outcome. */
export function recordEventSearchOutcome(id: string, generation: number, status: ScriptEventSearch['status']): void {
  if (generation !== inFlight || ef.configuredId !== id) return;
  ef.searchOutcomes[id] = { generation, status };
  emit('events', {});
}


export function setSelection(event: Pick<GeometryEvent, 'id' | 'queryId'> | null) {
  const before = selectedActivityId();
  ef.selectedId = event?.id ?? null;
  ef.selectedQueryId = event?.queryId ?? null;
  emit('events', {});
  const after = selectedActivityId();
  if (after !== before) emit('activitySelect', after);
}

/** The selected mission activity's ID, when the selection is one. */
function selectedActivityId(): string | null {
  return ef.selectedQueryId?.startsWith('activity:') ? ef.selectedId : selectedNumericalResult()?.activityId ?? null;
}
// Read the selected identity before applying validity guards: a stale source
// must clear that identity, rather than hiding it from the cleanup handler.
function selectedNumericalResult() {
  const event = ef.selectedQueryId ? analysis.eventResults[ef.selectedQueryId]?.find(event => event.id === ef.selectedId) : undefined;
  return event?.trajectoryAnalysis ?? event?.trajectoryInterval;
}

// An activity whose record went (its source was replaced or removed) is no
// longer selected — even if a record with the same ID arrives later, which is
// a different record and must be selected deliberately.
onViewerEvent('activities', () => {
  const id = selectedActivityId();
  if (id === null) return;
  const numerical = selectedNumericalResult();
  const still = numerical
    ? vs.activities.some(a => a.id === id && a.vehicle === numerical.object && a.body === numerical.body)
      && analysisResultGuards.get(`${ef.selectedQueryId}/${ef.selectedId}`)?.() === true
    : vs.activities.some((a) => a.id === id && activityEvent(a).queryId === ef.selectedQueryId);
  if (!still) setSelection(null);
});

/** Drops the selection if it belongs to query `id`: its results are going. */
function dropSelectionIn(id: string | null): boolean {
  if (id == null || ef.selectedQueryId !== id) return false;
  setSelection(null);
  return true;
}

export function syncEventResultsInScene(): void {
  const renderer = getRenderer();
  if (!renderer) return;
  const selected = selectedEventOf(analysisContext().eventResults) ?? null;
  // Brief: the global inspector carries the selection's full detail.
  const annotation = selected ? eventSceneAnnotationLines(selected).join('\n') : '';
  renderer.setEventResults(analysisContext().eventResults, selected, annotation);
}

function displayOccultation(event: GeometryEvent | null): void {
  const renderer = getRenderer();
  if (!renderer) return;
  // Result ids are positional within a search and may recur after a rerun.
  // Object identity distinguishes the newly minted result from the stale one.
  if (event === displayedOccultation) return;

  if (!event) {
    renderer.setOccultationGeometry(null);
    displayedOccultation = null;
    return;
  }

  const { observer, front, back } = event.bodies;
  const displayed = observer && front && back && renderer.setOccultationGeometry({
    observer,
    front,
    back,
    state: event.state,
    startEt: eventStart(event),
    endEt: eventEnd(event),
  });
  displayedOccultation = displayed ? event : null;
}

/**
 * Keep explanatory geometry attached to time, not to a stale result click.
 * Selection is only a tie-breaker for overlapping intervals; enabled cached
 * results appear automatically during playback and timeline scrubbing.
 */
export function syncOccultationGeometryAtTime(): GeometryEvent | undefined {
  const activeEvent = activeEventAtTime(
    analysisContext().eventResults.filter((event) => event.kind === 'occultation'),
    vs.et,
    ef.selectedId && ef.selectedQueryId ? { id: ef.selectedId, queryId: ef.selectedQueryId } : null,
  );
  const activeId = activeEvent?.id ?? null;
  const activeQueryId = activeEvent?.queryId ?? null;
  if (ef.activeId !== activeId) ef.activeId = activeId;
  if (ef.activeQueryId !== activeQueryId) ef.activeQueryId = activeQueryId;
  displayOccultation(activeEvent ?? null);
  return activeEvent;
}

/** The kind definition the form is currently configuring. */
export function currentKind(): EventKind<never> {
  return registry.get(ef.kind) ?? EVENT_KINDS[0];
}

const MAX_DEFAULT_SEARCH_SPAN = 2 * 365.25 * 86_400;
const MAX_OCCULTATION_DEFAULT_SEARCH_SPAN = 90 * 86_400;

/**
 * Keep an automatic search window interactive on century-scale kernels.
 * The full catalog remains available through the form's explicit `all` action.
 */
export function practicalSearchWindow(
  span: EtInterval,
  currentTime: number,
  maxSpan = MAX_DEFAULT_SEARCH_SPAN,
): EtInterval {
  const duration = span.end - span.start;
  if (!(duration > maxSpan)) return { ...span };

  const half = maxSpan / 2;
  const center = Math.max(span.start + half, Math.min(span.end - half, currentTime));
  return { start: center - half, end: center + half };
}

/** The practical default inside the catalog's full time span. */
function catalogWindow(): EtInterval {
  const span = vs.scrubBaseMax > vs.scrubBaseMin
    ? { start: vs.scrubBaseMin, end: vs.scrubBaseMax }
    : { start: vs.et, end: vs.et + 86_400 };
  const maxSpan = ef.kind === 'occultation'
    ? MAX_OCCULTATION_DEFAULT_SEARCH_SPAN
    : MAX_DEFAULT_SEARCH_SPAN;
  return practicalSearchWindow(span, vs.et, maxSpan);
}

/**
 * Whether the query `kind` would run with `bodies` can be computed, and when.
 *
 * Params are left to the kind's defaults: no built-in kind's geometry depends
 * on them, and the ones that will (an instrument, a frame) are a matter for
 * the kind's own `geometry`.
 */
function geometryForBodies(
  kind: EventKind<never>, bodies: EventParticipants, abcorr = searchAbcorr(kind), query?: EventQuery,
  toSpice: (name: string) => string = sceneSpiceName,
) {
  const geometry = eventGeometry(
    query ?? { id: 'coverage', kind: kind.kind, bodies, abcorr, window: { start: 0, end: 1 } },
    kind,
  );
  if (!geometry) return null;
  return {
    ...geometry,
    vectors: geometry.vectors.map((vector) => ({
      ...vector,
      target: toSpice(vector.target),
      observer: toSpice(vector.observer),
      ...(vector.readAt ? { readAt: { ...vector.readAt, target: toSpice(vector.readAt.target), observer: toSpice(vector.readAt.observer) } } : {}),
    })),
    radii: geometry.radii?.map(toSpice),
  };
}

/** A query's geometry in the SPICE names a streamed worker searches with. */
function streamedGeometry(query: EventQuery): EventGeometryDependencies | null {
  const kind = registry.get(query.kind);
  const geometry = kind ? eventGeometry(query, kind) : null;
  if (!geometry) return null;
  // The resolver the search's calls and its kernel plan use (#361).
  const name = (body: string) => searchSpiceName(getUniverse()?.getBody(body), body, true);
  return {
    ...geometry,
    vectors: geometry.vectors.map((vector) => ({
      ...vector,
      target: name(vector.target),
      observer: name(vector.observer),
      ...(vector.readAt ? { readAt: { ...vector.readAt, target: name(vector.readAt.target), observer: name(vector.readAt.observer) } } : {}),
    })),
    radii: geometry.radii?.map(name),
  };
}

/**
 * What the configured search will read over `window`, for deciding its kernels
 * (#361): the bodies of the resolved query's vectors, as NAIF ids, the frames
 * it reads, and the light time its corrections reach across. Bodies are named
 * by the same resolver the search's provider calls use. Null only when there
 * is no scene; anything the planner cannot resolve -- a participant, the
 * query, a kind without declared geometry -- is recorded as unresolved, which
 * selects every attitude, frame and clock kernel in reach rather than a
 * position-only set.
 *
 * This only selects kernels. Whether they answer is the search's own CSPICE
 * evaluation in the worker, which holds everything the selection could need.
 */
function searchDependencies(item: NonNullable<ReturnType<typeof syncConfiguredQuery>>, window: EtInterval): SearchDependencies | null {
  const spice = getSpice();
  if (!spice) return null;
  let deps: SearchDependencies;
  try {
    const query = resolveEventQuery(item, analysisContext());
    const kind = registry.get(query.kind);
    const geometry = kind
      ? geometryForBodies(kind, query.bodies, query.abcorr ?? searchAbcorr(kind), query, currentSearchSpiceName)
      : null;
    deps = geometry ? searchDependenciesOf(geometry, spice, window) : { bodies: [], unresolved: ['the search declares no geometry'] };
  } catch (err) {
    deps = { bodies: [], unresolved: [`the search's participants (${err instanceof Error ? err.message : String(err)})`] };
  }
  const closure = getStreamedAnalysis()?.plan.closure(window, deps) ?? searchScopeForWindow(window, deps).closure;
  if (closure?.incomplete.length) console.info('[Cosmolabe] Event search kernels chosen conservatively:', closure.incomplete.join('; '));
  return deps;
}

/**
 * A streamed search whose working sets cannot be split to fit the analysis
 * budget, as a fault before anything is loaded; null when it fits or
 * the scene is not streamed. The search plans its chunks again with its own
 * step and refuses the same way if that pad changes the answer.
 */
function budgetFault(window: EtInterval, deps: SearchDependencies | null): EventSearchFault | null {
  const streamed = getStreamedAnalysis();
  if (!streamed) return null;
  try {
    streamed.plan.chunks(window, deps ?? false, undefined, streamed.plan.pad);
    return null;
  } catch (err) {
    if (!(err instanceof AnalysisBudgetError)) throw err;
    return { code: 'unavailable', message: err.message, window: { start: err.window.start, end: err.window.end }, cause: err };
  }
}

function assessFor(kind: EventKind<never>, bodies: EventParticipants, abcorr = searchAbcorr(kind), query?: EventQuery, edgeMargin?: number): CoverageAssessment | null {
  // The playback pool is a partial inventory in a streamed scene.
  if (getStreamedAnalysis() && kind.engine !== 'trajectory-analysis') return null;
  const spice = getSpice();
  if (!spice) return null;
  const geometry = geometryForBodies(kind, bodies, abcorr, query);
  if (!geometry) return null;
  try {
    return assessEventCoverage(geometry, spiceCoverageSource(spice), {
      formatEt: (et) => etToUtcString(et),
      edgeMargin,
    });
  } catch {
    // An assessment that fails is not an assessment of "none": fall back to
    // the plain per-body coverage, as before there was one.
    return null;
  }
}

/** Non-mutating host inspection uses the same coverage/availability policy as the form. */
export function inspectEventQuery(query: EventQuery) {
  const kind = registry.get(query.kind);
  if (!kind) return { coverage: null, unavailable: { code: 'unknown-kind', message: 'Unknown event kind' } as EventSearchFault, frames: [] as readonly string[] };
  const abcorr = query.abcorr ?? kind.defaultAbcorr ?? 'NONE';
  const coverage = assessFor(kind, query.bodies, abcorr, query);
  const missing = kind.roles.find(role => role.required !== false && !query.bodies[role.role]);
  const base = formForKind(kind, query.window);
  const site = (query.params as { site?: unknown } | undefined)?.site;
  const form = { ...base, bodies: query.bodies, startEt: query.window.start, endEt: query.window.end,
    params: site ? { ...base.params, site: JSON.stringify(site) } : base.params };
  const unavailable = missing ? { code: 'missing-body' as const, message: `Missing ${missing.role}`, role: missing.role }
    : searchUnavailable(form, kind, coverage, abcorr);
  return { coverage, unavailable, frames: geometryForBodies(kind, query.bodies, abcorr, query)?.frames ?? [] };
}

/** Recompute the suggestion for the form as it now stands. */
function syncCoverage(): void {
  ef.coverage = ef.form ? assessFor(currentKind(), ef.form.bodies) : null;
  ef.coverageKernelCount = vs.kernelCount;
  ef.coverageAbcorr = searchAbcorr(currentKind());
}

/**
 * The usable window a default should use, clipped to `span`: the one holding
 * the current time if any does, else the one sharing most time with `span`.
 * Undefined when none overlaps.
 */
function bestUsableWithin(
  usable: readonly EtInterval[],
  span: EtInterval,
  now: number,
): EtInterval | undefined {
  let best: EtInterval | undefined;
  for (const w of usable) {
    const start = Math.max(w.start, span.start);
    const end = Math.min(w.end, span.end);
    if (!(end > start)) continue;
    if (start <= now && now <= end) return { start, end };
    if (!best || end - start > best.end - best.start) best = { start, end };
  }
  return best;
}

/**
 * The window a fresh form searches: the catalog span, trimmed to where the
 * query can actually be computed.
 *
 * With an assessment, that is the usable window overlapping the catalog span
 * most — one window, never an envelope across a gap. Without one, it falls
 * back to the chosen bodies' own SPK coverage.
 */
function defaultWindow(bodies: EventParticipants = {}): EtInterval {
  const span = catalogWindow();
  if (currentKind().engine === 'trajectory-analysis') return span;
  const spice = getSpice();
  if (!spice) return span;

  const assessment = assessFor(currentKind(), bodies);
  if (assessment?.status === 'available') {
    const best = bestUsableWithin(assessment.windows, span, vs.et);
    if (best) {
      ef.windowTrimmed = best.start > span.start || best.end < span.end;
      return best;
    }
  }

  // Under the correction the search will run with, so the default is a window
  // the availability check accepts rather than one it refuses on sight.
  const covered = coverageWindow(
    spice, bodies, span, sceneSpiceName, searchAbcorr(currentKind()),
    (target, observer, et) => spiceLightTime(spice, sceneSpiceName(target), sceneSpiceName(observer), et),
  );
  ef.windowTrimmed = covered.start > span.start || covered.end < span.end;
  return covered;
}

/**
 * The parts of the form's window that fall outside every usable window, so a
 * search can be warned about before it runs rather than after SPICE refuses.
 * Empty when the window is fine or there is no assessment to judge it by.
 */
export function windowOutsideUsable(): EtInterval[] {
  if (!ef.form || !ef.coverage || ef.coverage.status === 'unknown') return [];
  return windowOutsideCoverage({ start: ef.form.startEt, end: ef.form.endEt }, ef.coverage.windows);
}

/**
 * Fill From and To with one usable window. Nothing is searched, and the
 * window counts as the user's: they chose it.
 */
export function useAvailableWindow(index: number) {
  if (ef.restoring) return;
  ensureCoverageCurrent();
  const w = ef.coverage?.windows[index];
  if (!w) return;
  setWindow(w.start, w.end);
  ef.windowSource = 'available';
}

/**
 * Re-derives the window for the bodies now chosen, unless the user has set one.
 *
 * Picking the bodies is what determines which kernels matter, so the window
 * that suits them can only be known after the choice — but a window the user
 * typed is theirs and is never overwritten.
 */
function syncWindowToBodies() {
  if (!ef.form || ef.windowPinned) return;
  const { start, end } = defaultWindow(ef.form.bodies);
  ef.form.startEt = start;
  ef.form.endEt = end;
}

/** Builds the form for the current kind, carrying over what still applies. */
export function resetForm() {
  if (ef.restoring) return;
  const previous = ef.form ?? undefined;
  // A user-chosen time range is independent of event type. Preserve it when
  // switching kinds; automatic windows are re-derived so kind-specific limits
  // (such as occultation's shorter practical span) still take effect.
  const window = ef.windowPinned && previous
    ? { start: previous.startEt, end: previous.endEt }
    : defaultWindow(previous?.bodies);
  ef.form = formForKind(currentKind(), window, previous, vs.bodies.map((b) => b.name));
  if (!ef.windowPinned) ef.windowSource = 'suggested';
  syncWindowToBodies();
  syncConfiguredQuery();
  syncCoverage();
}

/** The configured item backing the current form, if it has been established. */
export function currentConfiguredQuery(): ConfiguredEventQuery | undefined {
  if (!ef.configuredId) return undefined;
  const item = configuredItem(ef.configuredId);
  return item?.type === 'event-query' ? item : undefined;
}

/**
 * Keep the editable form and the durable configured item on one identity.
 *
 * Editing a configured search updates it in place. A draft stays a draft —
 * only `persist` (running it) saves it as a search — so an open form
 * never materialises a search, or a lane, on its own.
 */
function syncConfiguredQuery(persist = false): ConfiguredEventQuery | undefined {
  if (!ef.form) return undefined;
  const kind = currentKind();
  const concrete = buildQuery(kind, ef.form, ef.configuredId ?? 'draft');
  const previous = currentConfiguredQuery();
  // Opening/running an existing numerical query must retain richer typed scopes
  // (multiple vehicles/windows) and its work cap. Only a changed form replaces
  // that definition. Compare through the same form normalization used on open.
  if (previous?.query.trajectoryAnalysis && kind.engine==='trajectory-analysis') {
    const restored=buildQuery(kind,configuredQueryForm(kind,previous),concrete.id);
    if (eventQuerySignature(concrete)===eventQuerySignature(restored))
      concrete.trajectoryAnalysis=previous.query.trajectoryAnalysis;
  }
  if (kind.engine === 'trajectory-analysis') concrete.abcorr = 'NONE';
  // A fixed-correction kind (surface-site searches) never carries over a
  // correction from the search it was switched from.
  else if (kind.fixedAbcorr) concrete.abcorr = kind.fixedAbcorr;
  // Nor does a fixed correction carry into the search switched to.
  else if (previous?.query.abcorr !== undefined && !registry.get(previous.query.kind)?.fixedAbcorr) concrete.abcorr = previous.query.abcorr;
  if (previous?.query.label !== undefined) concrete.label = previous.query.label;
  const { id: _id, ...query } = concrete;
  const previousKind = previous && registry.get(previous.query.kind);
  const customLabel = previous && previousKind && !isDefaultEventLabel(previous, previousKind.label) ? previous.label : undefined;
  // Angular kinds have three roles, so their bodies go in role order with
  // their roles ("Earth–Cassini from Sun"), not as an unlabelled list.
  const participants = query.kind === 'angular-separation' || query.kind === 'phase-angle'
    ? eventLaneRelation({ kind: query.kind, bodies: concrete.bodies })
    : Object.values(concrete.bodies).join(' / ');
  const label = concrete.label ?? customLabel ?? `${eventQueryKindLabel(query, kind.label)}: ${participants}`;

  let item = ef.configuredId
    ? updateConfiguredEventQuery(
      ef.configuredId,
      query,
      label,
      ef.windowPinned ? 'explicit' : 'automatic',
    )
    : undefined;
  if (!item && persist) {
    item = createConfiguredEventQuery(
      query,
      label,
      ef.windowPinned ? 'explicit' : 'automatic',
    );
    ef.configuredId = item.id;
  }

  // The currently edited relationship supplies defaults to other analysis
  // surfaces. Every configured item still carries overrides, so older items
  // and future comparison profiles do not get rewritten by this assignment.
  analysis.bodies = { ...concrete.bodies };
  return item;
}

export function setCurrentQueryVisible(visible: boolean) {
  if (ef.restoring) return;
  if (ef.configuredId) setConfiguredItemVisible(ef.configuredId, visible);
}

/** Every durable event search, in creation order, for the shared timeline controls. */
export function configuredEventQueries(): ConfiguredEventQuery[] {
  return analysis.items.filter((item): item is ConfiguredEventQuery => item.type === 'event-query');
}

/**
 * Enables or disables a search in the analysis. Disabling takes its results
 * out of the analysis, so a preview or selection of one of them goes too —
 * unlike hiding it from the timeline (`setConfiguredQueryVisible`), which
 * leaves the selection valid.
 */
export function setConfiguredQueryEnabled(id: string, enabled: boolean) {
  if (ef.restoring) return;
  setConfiguredItemEnabled(id, enabled);
  if (!enabled && ef.previewQueryId === id) previewEvent(null);
  if (!enabled && ef.selectedQueryId === id) {
    clearSelection();
    return;
  }
  syncEventResultsInScene();
}

export function setConfiguredQueryVisible(id: string, visible: boolean) {
  if (ef.restoring) return;
  setConfiguredItemVisible(id, visible);
}

/**
 * Removes a configured event search and everything tied to it: its item
 * and cached results (so its timeline lane goes too), a selection or preview
 * of one of its results, and — if it was the search being edited — the
 * form, which moves to an adjacent search or, with none left, stays as
 * an unsaved draft: zero searches is a valid state.
 */
function removeQuery(id: string) {
  const queries = configuredEventQueries();
  const index = queries.findIndex((query) => query.id === id);
  if (index < 0) return;
  if (ef.previewQueryId === id) previewEvent(null);
  if (dropSelectionIn(id)) highlightBodies([]);
  const wasCurrent = ef.configuredId === id;
  if (wasCurrent) cancelSitePick();
  if (wasCurrent) {
    active?.cancel();
    inFlight++;
    ef.configuredId = null;
  }
  delete ef.searchOutcomes[id];
  removeConfiguredItem(id);
  if (wasCurrent) {
    const next = queries[index + 1] ?? queries[index - 1];
    if (next) {
      openQuery(next.id);
      return;
    }
    // The last one: zero searches, and the form keeps the removed query's
    // settings as an unsaved draft rather than re-creating it.
    ef.events = [];
    ef.fault = null;
    ef.hint = null;
    ef.searched = false;
  }
  syncEventResultsInScene();
  syncOccultationGeometryAtTime();
}

// Restoring a shared link rebuilds these across awaits, so user edits (Event
// Finder, timeline lanes) are refused until it ends; the restore itself uses
// the unguarded `removeQuery` / `openQuery`.
export function removeConfiguredQuery(id: string) { if (!ef.restoring) removeQuery(id); }
export function openConfiguredQuery(id: string) { if (!ef.restoring) openQuery(id); }
export function moveEventQuery(id: string, delta: -1 | 1) { if (!ef.restoring) moveConfiguredEventQuery(id, delta); }

/**
 * Start a draft for another event search, without discarding this one. It
 * is saved when it runs. An existing selection stays.
 */
export function createNewSearch() {
  if (ef.restoring) return;
  cancelSitePick();
  previewEvent(null);
  active?.cancel();
  inFlight++;
  const previous = ef.form ?? undefined;
  ef.configuredId = null;
  ef.windowPinned = false;
  ef.windowSource = 'suggested';
  ef.form = formForKind(currentKind(), defaultWindow(previous?.bodies), previous, vs.bodies.map((b) => b.name));
  ef.events = [];
  ef.fault = null;
  ef.hint = null;
  ef.searched = false;
  syncWindowToBodies();
  syncConfiguredQuery();
  syncCoverage();
  syncEventResultsInScene();
  syncOccultationGeometryAtTime();
}

/** Reopen a configured search and its cached results for browsing or editing. */
function configuredQueryForm(kind: EventKind<never>, item: ConfiguredEventQuery): EventQueryForm {
  const window = item.query.window ?? catalogWindow();
  const form = formForKind(kind, window, undefined, vs.bodies.map((b) => b.name));
  form.bodies = { ...(item.query.bodies ?? {}) };
  form.params = Object.fromEntries(
    Object.entries(item.query.params ?? {}).map(([key, value]) => [key, value !== null && typeof value === 'object' ? JSON.stringify(value) : String(value)]),
  );
  for (const [key, value] of Object.entries(defaultParams(kind))) {
    if (form.params[key] === undefined) form.params[key] = String(value);
  }
  form.step = item.query.step ?? kind.defaultStep;
  return form;
}
function openQuery(id: string) {
  const item = configuredItem(id);
  if (!item || item.type !== 'event-query') return;
  const kind = registry.get(item.query.kind);
  if (!kind) return;

  cancelSearch();
  // A site pick waiting for the search being left must not set this one's site.
  cancelSitePick();
  inFlight++;
  ef.kind = kind.kind;
  const form=configuredQueryForm(kind,item);
  ef.form = form;
  ef.configuredId = id;
  // Rows, their explanation and their unsearched stretches (eventResultCompleteness)
  // all come from one validated run: a stale run (changed sources, scene or query)
  // restores none of them, so old rows never show without the warnings that qualified them.
  const run = currentEventResultRun(id);
  ef.events = run ? immutableResults(analysis.eventResults[id] ?? []) : [];
  ef.searched = !!run && (ef.searchOutcomes[id] ? ef.searchOutcomes[id].status === 'complete' : true);
  ef.fault = null;
  ef.hint = run?.hint ?? null;
  // Opening a search to edit leaves the selection alone: it may belong to
  // any query, and stays until it is cleared or replaced.
  // Old saved items have no provenance. Treat them as automatic: every
  // configured query stores a concrete window, so its mere presence cannot
  // mean the user explicitly pinned it.
  ef.windowPinned = item.windowMode === 'explicit';
  ef.windowSource = ef.windowPinned ? 'custom' : 'suggested';
  ef.windowTrimmed = false;
  syncCoverage();
  syncEventResultsInScene();
  syncOccultationGeometryAtTime();
}

/** Switches kind, keeping shared roles and params filled in. */
export function setKind(kind: string) {
  if (ef.restoring) return;
  if (!registry.has(kind)) return;
  cancelSitePick();
  ef.kind = kind;
  resetForm();
  // Search-step completeness belongs to the kind. In particular, carrying the
  // closest-approach default (1 hour) into occultation misses short partial
  // ingress/egress phases that the occultation kind's 10-second default finds.
  if (ef.form) {
    ef.form.step = currentKind().defaultStep;
    syncConfiguredQuery();
  }
  clearResults();
}

/**
 * Chooses a Distance-family mode (#471 review): the From and Find controls
 * pick one of the four distance kinds. Compatible inputs (target, window, a
 * surface site, the observer body) carry across; the kind's own parameters
 * reset; results are cleared. An unsupported combination changes nothing.
 */
export function setDistanceMode(from: DistanceFrom, find: DistanceFind) {
  if (ef.restoring || !ef.form) return;
  const next = distanceKind(from, find);
  if ('unavailable' in next) return;
  if (ef.form.params.site) carried.site = ef.form.params.site;
  if (ef.form.bodies.observer) carried.observer = ef.form.bodies.observer;
  if (ef.kind !== next.kind) setKind(next.kind);
  const form = ef.form as EventQueryForm | null;
  if (!form) return;
  // A site or observer set before switching to the other From comes back with it.
  if (currentKind().params?.some(p => p.key === 'site') && !form.params.site && carried.site) form.params.site = carried.site;
  if (currentKind().roles.some(r => r.role === 'observer') && !form.bodies.observer && carried.observer) form.bodies.observer = carried.observer;
  for (const [key, value] of Object.entries(next.params)) form.params[key] = value;
  syncConfiguredQuery();
  syncCoverage();
  clearResults();
}
const carried: { site?: string; observer?: string } = {};

export function setRole(role: string, body: string) {
  if (ef.restoring) return;
  if (!ef.form) return;
  if (body) ef.form.bodies[role as keyof typeof ef.form.bodies] = body;
  else delete ef.form.bodies[role as keyof typeof ef.form.bodies];
  syncWindowToBodies();
  syncConfiguredQuery();
  syncCoverage();
  clearResults();
}

export function setParam(key: string, value: string) {
  if (ef.restoring) return;
  if (!ef.form) return;
  ef.form.params[key] = value;
  syncConfiguredQuery();
  clearResults();
}

export function setWindow(startEt: number, endEt: number) {
  if (ef.restoring) return;
  if (!ef.form) return;
  ef.form.startEt = startEt;
  ef.form.endEt = endEt;
  // The user has now said what they want searched; stop second-guessing it.
  ef.windowPinned = true;
  ef.windowSource = 'custom';
  ef.windowTrimmed = false;
  syncConfiguredQuery();
  clearResults();
}

/** Drops a hand-set window and goes back to the default for the loaded coverage. */
export function resetWindow() {
  if (ef.restoring) return;
  ef.windowPinned = false;
  ef.windowSource = 'suggested';
  syncWindowToBodies();
  syncConfiguredQuery();
  clearResults();
}

export function setSort(mode: EventSortMode) {
  ef.sort = mode;
}

export function setStep(step: number) {
  if (ef.restoring) return;
  if (!ef.form) return;
  ef.form.step = step;
  syncConfiguredQuery();
  clearResults();
}

/**
 * Drops the previous result whenever the query changes.
 *
 * A results list that outlives the query that produced it is worse than an
 * empty one: the rows still look like answers, and nothing on screen says they
 * answer a question the form no longer asks. That applies to a result still on
 * its way as much as one already on screen, so a search in flight is abandoned
 * and its token retired here — otherwise editing the form mid-search leaves the
 * old answer to land afterwards, against a query nobody asked.
 */
function clearResults() {
  if (ef.configuredId) delete ef.searchOutcomes[ef.configuredId];
  previewEvent(null);
  active?.cancel();
  inFlight++;
  ef.events = [];
  ef.fault = null;
  ef.hint = null;
  ef.searched = false;
  dropSelectionIn(ef.configuredId);
  if (ef.configuredId) setEventResults(ef.configuredId, [], false);
  syncEventResultsInScene();
}

/** Runs the configured search, replacing the previous result. */
export async function runSearch() {
  if (!ef.form) resetForm();
  if (!ef.form) return;

  ensureCoverageCurrent();
  const spice = getSpice();
  const unavailable = currentSearchUnavailable();
  const numerical = currentKind().engine === 'trajectory-analysis' || currentKind().engine === 'site-analysis';
  if ((!spice && !numerical) || unavailable) {
    ef.events = [];
    ef.searched = false;
    ef.fault = unavailable ?? { code: 'unavailable', message: NO_KERNELS_MESSAGE };
    recordViewerLog('error', 'Event search', faultMessage(ef.fault), { showStatus: false });
    if (ef.configuredId) recordEventSearchOutcome(ef.configuredId, ++inFlight, 'failed');

    if (ef.configuredId) { setEventResults(ef.configuredId, [], false); dropSelectionIn(ef.configuredId); }
    syncEventResultsInScene();
    emit('events', {});
    return;
  }

  const item = syncConfiguredQuery(true);
  if (!item || !item.enabled) return;
  const searchWindow = { start: ef.form.startEt, end: ef.form.endEt };
  const deps = numerical ? null : searchDependencies(item, searchWindow);
  const tooLarge = numerical ? null : budgetFault(searchWindow, deps);
  if (tooLarge) {
    ef.events = [];
    ef.searched = false;
    ef.fault = tooLarge;
    recordViewerLog('error', 'Event search', faultMessage(tooLarge), { showStatus: false });
    recordEventSearchOutcome(item.id, ++inFlight, 'failed');
    setEventResults(item.id, [], false);
    dropSelectionIn(item.id);
    syncEventResultsInScene();
    emit('events', {});
    return;
  }
  previewEvent(null);
  // A search the user has replaced is work nobody wants done; stopping it also
  // frees the worker for the one they do want.
  active?.cancel();

  // Set once the query is resolved below; a streamed search reads it before
  // its first chunk runs.
  let geometry: EventGeometryDependencies | null = null;
  const siteUniverse = currentKind().engine === 'site-analysis' ? getUniverse() : null;
  const streamed = siteUniverse ? getStreamedAnalysis() : null;
  // A streamed catalog (#471): site geometry from the manifest's own working
  // sets in the analysis worker, never the playback slice.
  const searchSite = ef.form ? formSite(ef.form) : null;
  const streamedSite = streamed && siteUniverse
    ? streamedSiteSource(streamed.plan, (scope) => streamed.search.search({ scope }), { start: ef.form.startEt, end: ef.form.endEt },
      (name) => streamedSpiceName(siteUniverse.getBody(name)), searchSite ? siteAnalysisAttitude(streamed.plan, siteUniverse, searchSite) : false)
    : null;
  const base = numerical ? beginNumericalSearch()
    : beginSearch(spice!, searchWindow, () => geometry, deps);
  const running: RunningSearch = streamedSite ? {
    provider: base.provider, signal: base.signal,
    get cancelled() { return base.cancelled; },
    cancel() { streamedSite.cancel(); base.cancel(); },
    finish() { base.finish(); },
  } : base;
  active = running;
  const search = new EventSearch({
    registry,
    provider: withSpiceNames(running.provider, currentSearchSpiceName),
    trajectoryAnalysis: query => {
      const options = { signal: running.signal ?? { get aborted() { return running.cancelled; } }, onProgress: (fraction: number) => { if (active === running) ef.progress = { fraction }; } };
      return runTrajectoryEventQuery(query,options);
    },
    // Surface-site kinds (#217) evaluate the Point Probe geometry on the
    // scene itself: the same site, frames and availability as the inspector.
    ...(siteUniverse ? { siteAnalysis: {
      ...(streamedSite ? streamedHost(sampledSiteAnalysis(siteUniverse, streamedSite.source), streamed!.plan, siteUniverse) : universeSiteAnalysis(siteUniverse)),
      signal: running.signal ?? { get aborted() { return running.cancelled; } },
      onProgress: (fraction: number) => { if (active === running) { ef.progress = { fraction }; emit('events', {}); } },
    } } : {}),
    onProgress: (fraction) => {
      if (active === running) { ef.progress = { fraction }; emit('events', {}); }
    },
  });
  const token = ++inFlight;
  recordEventSearchOutcome(item.id, token, 'running');

  ef.running = true;
  ef.searched = false;
  ef.fault = null;
  ef.events = [];
  setEventResults(item.id, [], false);
  ef.progress = null;
  emit('events', {});
  dropSelectionIn(item.id);
  syncEventResultsInScene();
  try {
    // Resolution applies the shared context defaults but preserves this item's
    // explicit bodies/window, then enters the unchanged EventQuery boundary.
    const query = resolveViewerEventQuery(item, analysisContext());
    if (getStreamedAnalysis()) geometry = streamedGeometry(query);
    const kernels = eventKernelRevision(query.kind);
    const contextFrame = analysis.reference.frame;
    // The regular coverage check insets edges for GF. Use the unpadded
    // assessment only to identify source endpoints; it does not admit searches.
    const source = query.kind === 'closest-approach' && query.params?.extremum === 'maximum'
      ? assessFor(currentKind(), query.bodies, query.abcorr, query, 0) : null;
    const result = await search.run(query, source?.exact ? source.windows : undefined);
    if (kernels !== eventKernelRevision(query.kind) || contextFrame !== analysis.reference.frame || eventQuerySignature(query) !== eventQuerySignature(resolveViewerEventQuery(item, analysisContext()))) return;
    // A later search already answered, or this one was abandoned. Either way
    // there is nothing to show — and a cancelled search's provider error is
    // the cancellation, not a fault worth putting on screen.
    if (token !== inFlight || running.cancelled) return;

    if (result.ok) {
      // Highest/lowest ranks by value; peaks, valleys and spans read in time order.
      if (currentKind().engine === 'trajectory-analysis') ef.sort = query.params?.extremum === 'maximum' || query.params?.extremum === 'minimum' ? 'metric' : 'time';
      ef.events = immutableResults(result.events);
      // Only an empty result's explanation is shown; a kind's standing caveats are under its help,
      // and unsearched stretches show as Incomplete.
      const hint = result.events.length === 0 && !result.faults?.length ? result.hint ?? null : null;
      // Unsearched stretches and the explanation stay with the results (not in transient
      // panel state), so the list still says it is incomplete after switching away.
      setEventResults(item.id, result.events, true, result.faults, hint);
      ef.fault = null;
      ef.hint = hint;
    } else {
      ef.events = [];
      setEventResults(item.id, [], false);
      // The analysis budget's refusal is not SPICE's: say it as it is.
      const refused = result.fault.code === 'provider-error' && result.fault.cause instanceof AnalysisBudgetError;
      ef.fault = refused ? { ...result.fault, code: 'unavailable' } : result.fault;
      recordViewerLog('error', 'Event search', faultMessage(ef.fault), { showStatus: false });
      ef.hint = null;
    }
    ef.searched = result.ok;
    recordEventSearchOutcome(item.id, token, result.ok ? 'complete' : 'failed');
    syncEventResultsInScene();
  } finally {
    // Ownership of the spinner follows `active`, not the token: a search
    // abandoned by an edit to the form has had its token retired, and checking
    // that instead would leave "Searching…" on screen forever. A search
    // superseded by a *newer* one leaves both alone — the new one owns them.
    // Every search says it is done, including one superseded by a newer search:
    // the claim on the worker is this search's to release either way, and the
    // newer one has already made its own.
    running.finish();
    if (ef.searchOutcomes[item.id]?.status === 'running') recordEventSearchOutcome(item.id, token, 'cancelled');
    if (active === running) {
      active = null;
      ef.running = false;
      ef.progress = null;
      emit('events', {});
    }
  }
}

/**
 * Stops the running search.
 *
 * Every call it has not made yet stops, and on the worker path so does the one
 * CSPICE is executing right now — by terminating the geometry worker, which is
 * the one thing that stops synchronous wasm, since a worker blocked inside
 * CSPICE will not read its own message queue. So the executing call stops and
 * the next search does not queue behind an abandoned one.
 *
 * Terminating is survivable because searches have a worker of their own: the
 * trajectory caches are on another and are untouched. The next search rebuilds
 * it and re-furnishes, which is why cancelling one search and immediately
 * running another costs about a second.
 */
export function cancelSearch() {
  active?.cancel();
  if (ef.configuredId && ef.searchOutcomes[ef.configuredId]?.status === 'running') recordEventSearchOutcome(ef.configuredId, inFlight, 'cancelled');
}

/**
 * Selects a result: moves simulation time to it and identifies its bodies in
 * the 3D view.
 *
 * The mapping from event to time-and-bodies is `focusForEvent`'s, not the
 * panel's — every kind gets the same behavior, including the ones that do not
 * exist yet.
 */
export function selectEvent(event: GeometryEvent, anchor: 'start' | 'end' | 'middle' | number = 'start', options: { frame?: boolean } = {}) {
  // Height extrema and height spans share the same stale-source guards.
  const measured = event.trajectoryAnalysis ?? event.trajectoryInterval;
  if (measured && !analysisResultGuards.get(`${event.queryId}/${event.id}`)?.()) return false;
  if (measured) setPlaying(false);
  // Overview marks and shared inspectors use the same operations as scripts.
  // Stale activity projections never seek a fallback epoch.
  if (event.kind === 'mission-activity') {
    const activity = getActivity(event.id);
    if (!activity || !selectActivity(activity.id)) return;
    if (anchor === 'start' || anchor === 'end') seekActivity(activity.id, anchor);
    else setTime(typeof anchor === 'number' ? Math.max(activity.start, Math.min(anchor, activity.end)) : (activity.start + activity.end) / 2);
    return;
  }

  // Selecting inspects a result; it does not change which search the form
  // is editing. Editing is its own action (`openConfiguredQuery`, a lane
  // label). The selection is shown wherever it is, by the global inspector.
  selectEventForInspection(event);
  const focus = focusForEvent(event, typeof anchor === 'number' ? 'start' : anchor);
  if (typeof anchor === 'number') focus.et = Math.max(eventStart(event), Math.min(anchor, eventEnd(event)));
  applyEventFocus(focus, {
    setTime,
    selectBody,
    highlightBodies,
  });
  const framed = measured && options.frame !== false ? frameBody(measured.object) : true;
  syncEventResultsInScene();
  syncOccultationGeometryAtTime();
  return framed;
}

/**
 * Select `event` and seek to the instant one of its metrics was measured at —
 * the extreme angle inside a window — through the same path as any other seek
 * into an event. A metric with no instant of its own does nothing.
 */
export function seekToMetric(event: GeometryEvent, metric: EventMetric) {
  const et = metricSeekEt(event, metric);
  if (et === undefined) return false;
  selectEvent(event, et);
  return et;
}

/** Shared inspection path; never seeks or moves the camera. */
export function selectEventForInspection(event: GeometryEvent) {
  if ((event.trajectoryAnalysis ?? event.trajectoryInterval) && !analysisResultGuards.get(`${event.queryId}/${event.id}`)?.()) return;
  setSelection(event);
  highlightBodies(event.kind === 'mission-activity' && !event.bodies.target ? [] : focusForEvent(event).bodies);
  syncEventResultsInScene();
  syncOccultationGeometryAtTime();
}

/** Clears the selection and the highlight it applied. */
export function clearSelection() {
  setSelection(null);
  highlightBodies([]);
  syncEventResultsInScene();
  syncOccultationGeometryAtTime();
}

/** Capture definitions, the current draft, and a compact selected-event locator. */
export function captureSharedEvents(): EventLinkState | undefined {
  if (ef.running || ef.restoring) throw new ViewStateError('Wait for the event search to finish before sharing.');
  const configured = configuredEventQueries();
  if (configured.length === 0 && !ef.form) return undefined;
  const context = analysisContext();
  const queries: SharedEventQuery[] = configured.map((item, i) => {
    const query = resolveViewerEventQuery(item, context);
    const kind = registry.get(query.kind)!;
    return { query: { ...query, id: `shared-query-${i}`, step: query.step ?? kind.defaultStep, abcorr: kind.fixedAbcorr ?? query.abcorr ?? kind.defaultAbcorr ?? 'NONE' },
      label: item.label, enabled: item.enabled, visible: item.visible, windowMode: item.windowMode ?? 'automatic',
      searched: item.enabled && (item.id === ef.configuredId ? ef.searched : Object.prototype.hasOwnProperty.call(analysis.eventResults, item.id)) };
  });
  let current = ef.configuredId ? configured.findIndex(item => item.id === ef.configuredId) : -1;
  if (ef.form) {
    const kind = currentKind();
    const query = buildQuery(kind, ef.form, queries[current]?.query.id ?? 'shared-draft');
    query.abcorr = kind.fixedAbcorr ?? queries[current]?.query.abcorr ?? context.reference.abcorr ?? kind.defaultAbcorr ?? 'NONE';
    if (current >= 0) {
      if (queries[current].query.label !== undefined) query.label = queries[current].query.label;
      queries[current].query = query;
    }
    else {
      current = queries.length;
      queries.push({ query, label: kind.label, enabled: true, visible: true,
        windowMode: ef.windowPinned ? 'explicit' : 'automatic', searched: false, draft: true });
    }
  }
  const selected = selectedEventOf(context.eventResults);
  const queryIndex = selected ? configured.findIndex(item => item.id === selected.queryId) : -1;
  return validateEventLinkState({ version: 1, queries, current: current < 0 ? null : current,
    ...(selected && queryIndex >= 0 ? { selected: { query: queryIndex, temporality: selected.temporality,
      start: eventStart(selected), end: eventEnd(selected), ...(selected.state ? { state: selected.state } : {}) } } : {}) });
}

/** Rebuild results through the existing search path, without changing the
 * permalink's clock, camera or body selection when restoring event selection. */
export async function restoreSharedEvents(input: EventLinkState | undefined, signal?: AbortSignal): Promise<void> {
  const state = input ? validateEventLinkState(input) : undefined;
  if (signal?.aborted) return;
  cancelSitePick();
  // Validate scene references before replacing any current searches.
  for (const entry of state?.queries ?? []) {
    for (const body of Object.values(entry.query.bodies)) {
      if (!getUniverse()?.getBody(body!)) throw new ViewStateError(`Event context: body "${body}" is unavailable in this catalog.`);
    }
  }
  const generation = ++sharedRestoreGeneration;
  ef.restoring = true;
  const cancel = () => cancelSearch();
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    active?.cancel();
    inFlight++;
    previewEvent(null);
    clearSelection();
    for (const item of [...configuredEventQueries()]) removeQuery(item.id);
    ef.form = null;
    ef.configuredId = null;
    ef.events = [];
    ef.fault = null;
    ef.hint = null;
    ef.searched = false;
    ef.windowPinned = false;
    ef.windowSource = 'suggested';
    if (!state) return;
    const restored: (ConfiguredEventQuery | null)[] = [];
    for (const entry of state.queries) {
      if (signal?.aborted) return;
      if (entry.draft) { restored.push(null); continue; }
      const { id: _id, ...query } = entry.query;
      const item = createConfiguredEventQuery(query, entry.label, entry.windowMode);
      setConfiguredItemEnabled(item.id, entry.enabled);
      setConfiguredItemVisible(item.id, entry.visible);
      restored.push(item);
      openQuery(item.id);
      if (entry.searched && entry.enabled) {
        await runSearch();
        if (signal?.aborted) return;
        if (!ef.searched || ef.fault) throw new ViewStateError(`Event context: couldn't reproduce "${entry.label}": ${ef.fault ? faultMessage(ef.fault) : 'search did not complete'}.`);
      }
      updateConfiguredEventQuery(item.id, query, entry.label, entry.windowMode);
    }
    const current = state.current === null ? null : restored[state.current];
    if (current) openQuery(current.id);
    else {
      ef.configuredId = null;
      ef.form = null;
      ef.events = [];
      ef.searched = false;
      if (state.current !== null) {
        const draft = state.queries[state.current];
        const kind = registry.get(draft.query.kind)!;
        ef.kind = kind.kind;
        ef.form = formForKind(kind, draft.query.window);
        ef.form.bodies = { ...draft.query.bodies };
        ef.form.params = Object.fromEntries(Object.entries(draft.query.params ?? {}).map(([k, v]) => [k, v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v)]));
        ef.form.step = draft.query.step!;
        ef.windowPinned = draft.windowMode === 'explicit';
        ef.windowSource = ef.windowPinned ? 'custom' : 'suggested';
      }
    }
    if (state.selected) {
      const item = restored[state.selected.query]!;
      const event = matchSharedEvent(analysis.eventResults[item.id] ?? [], state.selected);
      setSelection(event);
      highlightBodies(focusForEvent(event).bodies);
    }
    syncEventResultsInScene();
    syncOccultationGeometryAtTime();
  } finally {
    signal?.removeEventListener('abort', cancel);
    if (generation === sharedRestoreGeneration) ef.restoring = false;
  }
}

/**
 * Discards everything tied to the scene that just went away.
 *
 * Results outlive nothing: they name bodies from the previous catalog, sit at
 * epochs the new one may not cover, and were computed against kernels that have
 * since been replaced. Left alone they would keep looking like answers. The
 * form goes too, since its bodies and window belong to the old catalog — but
 * the kind and the sort order are preferences rather than data, so they stay.
 */
export function resetForScene() {
  cancelSitePick();
  unsubscribeSceneMarkerClick?.();
  unsubscribeSceneMarkerClick = null;
  unsubscribeSceneMarkerHover?.();
  unsubscribeSceneMarkerHover = null;
  previewEvent(null);
  setSelection(null);
  // `clearResults` abandons the search in flight, which matters more here than
  // anywhere: the kernels it was running against are being replaced under it.
  clearResults();
  highlightBodies([]);
  displayOccultation(null);
  ef.form = null;
  ef.activeId = null;
  ef.activeQueryId = null;
  ef.windowPinned = false;
  ef.windowSource = 'suggested';
  ef.windowTrimmed = false;
  ef.configuredId = null;
  ef.searchOutcomes = {};
  ef.coverage = null;
  ef.coverageKernelCount = null;
  ef.coverageAbcorr = null;
  resetAnalysis();
}

// Scene loads are the only thing that replaces the kernels and the body list
// underneath a result set. Subscribed at module scope rather than from the
// panel: results have to be invalidated whether or not anyone has it open.
onViewerEvent('load', () => {
  resetForScene();
  unsubscribeSceneMarkerClick = getRenderer()?.events.on('event:click', ({ id, queryId, et }) => {
    const event = analysisContext().eventResults.find((item) => item.id === id && item.queryId === queryId);
    if (event) selectEvent(event, et);
  }) ?? null;
  unsubscribeSceneMarkerHover = getRenderer()?.events.on('event:hover', (hit) => {
    const event = hit ? analysisContext().eventResults.find((item) => item.id === hit.id && item.queryId === hit.queryId) : null;
    previewEvent(event ?? null, hit?.boundary);
  }) ?? null;
});

onViewerEvent('unload', resetForScene);
