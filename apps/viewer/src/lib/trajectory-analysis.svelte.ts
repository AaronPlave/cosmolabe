/** Shared semantic operation for UI, typed scripts, embedding and Ask. */
import { InterpolatedStatesTrajectory, CompositeTrajectory, TLETrajectory, WaypointTrajectory, type TrajectoryAnalysisProvider, findTrajectoryExtrema as compute, validateTrajectoryExtremaQuery, universeTrajectoryAnalysisProvider, trajectoryExtremumEvent, trajectoryIntervalEvent, bodyFixedToGeodetic, HEIGHT_FIND_MODES, heightFindMode, DEFAULT_MIN_PROMINENCE_KM, type HeightFindMode, type TrajectoryExtremaQuery, type TrajectoryAnalysisOptions, type TrajectoryExtremaResponse } from '@cosmolabe/core';
import { analysis, createConfiguredEventQuery, setEventResults } from './analysis.svelte';
import { selectEvent, syncEventResultsInScene, removeConfiguredQuery, streamedSpiceName } from './event-finder.svelte';
import { getStreamedAnalysis } from './loader';
import { manifestObjectCoverage, streamedTrajectoryStates } from './streamed-trajectory-analysis';
import { AnalysisBudgetError } from './streamed-analysis';
import { analysisResultGuard, analysisResultGuards, listsId } from './trajectory-analysis-identity';
import { getRenderer, getSceneUniverse, sceneId, vs, asHostTimeChange, onViewerEvent } from './viewer-state.svelte';
import type { ScriptExtremaOptions, ScriptExtremaRequest, ScriptExtremaResult } from '@cosmolabe/control';
import { heightMetrics, resolveExtremaTask, type StreamedPreflightFailure } from './trajectory-task';

/**
 * A streamed catalog's provider (#338): SPICE vehicles' coverage, states and
 * provenance come from the manifest's own working sets (manifest per-object
 * SPK facts where the manifest declares them, otherwise the worker's SPK
 * coverage over the window), never from what playback has resident. Arc and
 * lifetime bounds still come from the catalog. Catalog-native objects keep the
 * resident provider. Null when the scene is not streamed.
 */
/** Settles with the work, or rejects as soon as the signal aborts, whether or not the work stops. */
function untilCancelled<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(new Error('Analysis cancelled before execution.'));
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}
export async function streamedAnalysisProvider(universe: import('@cosmolabe/core').Universe, revision: () => unknown, span: { start: number; end: number },
  objects: readonly string[], body: string, signal?: AbortSignal, frameName?: string): Promise<TrajectoryAnalysisProvider | null> {
  const streamed = getStreamedAnalysis();
  if (!streamed) return null;
  const spiceName = (name: string) => streamedSpiceName(universe.getBody(name));
  const bounded = Number.isFinite(span.start) && Number.isFinite(span.end) && span.start <= span.end;
  const viaWorker = new Set(bounded && spiceName(body) ? objects.filter(object => spiceName(object)) : []);
  // The search's frame closure (#361): every state read and the frame it is rotated into.
  const naif = (name: string) => { const b = universe.getBody(name), t = spiceName(name); return b?.naifId ?? (t && Number.isInteger(Number(t)) ? Number(t) : undefined); };
  const ids = [body, ...viaWorker].map(naif);
  const frame = frameName ?? universe.frames.bodyFixedFrameFor(body);
  const deps = { bodies: ids.filter((id): id is number => id !== undefined), frames: [frame],
    ...(ids.some(id => id === undefined) ? { unresolved: [`a NAIF id for ${[body, ...viaWorker].filter(n => naif(n) === undefined).join(', ')}`] } : {}) };
  const states = bounded && viaWorker.size ? streamedTrajectoryStates(streamed.plan, scope => streamed.search.search({ scope }), span, spiceName, deps) : null;
  // Wired before any coverage loads; an already-cancelled search loads nothing.
  signal?.addEventListener('abort', () => states?.cancel());
  const stopIfCancelled = () => { if (signal?.aborted) { states?.cancel(); throw new Error('Analysis cancelled before execution.'); } };
  stopIfCancelled();
  const known = new Map<string, readonly { start: number; end: number }[] | undefined>();
  for (const object of viaWorker) {
    stopIfCancelled();
    const target = spiceName(object)!;
    const id = universe.getBody(object)?.naifId ?? (Number.isInteger(Number(target)) ? Number(target) : undefined);
    known.set(target, (id !== undefined ? manifestObjectCoverage(streamed.plan, id) : undefined) ?? await untilCancelled(states!.coverage(target), signal));
  }
  stopIfCancelled();
  const resident = universeTrajectoryAnalysisProvider(universe, revision);
  const provider: TrajectoryAnalysisProvider = viaWorker.size
    ? universeTrajectoryAnalysisProvider(universe, revision, { spiceCoverage: target => known.get(target) })
    : resident;
  if (!viaWorker.size || !states) return provider;
  const position = resident.position, source = resident.source, coverage = provider.coverage, unknown = provider.coverageUnknown;
  provider.coverage = object => viaWorker.has(object) ? coverage?.(object) : resident.coverage?.(object);
  provider.coverageUnknown = object => viaWorker.has(object) ? !!unknown?.(object) : !!resident.coverageUnknown?.(object);
  provider.positions = (object, ets, b, frame) => viaWorker.has(object) ? states.positions(object, ets, b, frame) : Promise.resolve(ets.map(et => position(object, et, b, frame)));
  provider.position = (object, et, b, frame) => viaWorker.has(object) ? states.positions(object, [et], b, frame).then(r => r[0]) : position(object, et, b, frame);
  // Provenance names the manifest source, never the playback pool's residency.
  provider.source = (object, et) => viaWorker.has(object)
    ? { id: spiceName(object), revision: null, classification: 'unknown', description: `SPICE ${spiceName(object)} from ${STREAMED_HEIGHT_SOURCE_LABEL}` }
    : source(object, et);
  return provider;
}
export const STREAMED_HEIGHT_SOURCE_LABEL = 'the mission kernel manifest working sets';
export function getTrajectoryAnalysisOptions(objects?: string[], explicitBody?: string): ScriptExtremaOptions {
  const universe = getSceneUniverse();
  if (!universe) return { available: false, subjects: [], bodies: [], truncated: false };
  const all = objects ? objects.map(n => universe.getBody(n)).filter(b => !!b) : universe.getAllBodies().filter(b => universe.activities.list().some(a => a.enabled !== false && a.vehicle === b.name));
  const subjects = all.slice(0, 32).map(b => {
    const activities = universe.activities.list().filter(a => a.enabled !== false && a.vehicle === b.name);
    return { object: b.name, bodies: [...new Set(activities.length ? activities.map(a => a.body) : b.parentName ? [b.parentName] : [])], activities: activities.length, activityKinds: [...new Set(activities.map(a => a.kind))] };
  });
  const bodies = [...new Set([...subjects.flatMap(s => s.bodies), ...(explicitBody ? [explicitBody] : [])])].slice(0, 32).map(body => {
    const frame = universe.frames.bodyFixedFrameFor(body), availability = trajectoryMetricAvailability(body);
    return { body, frame, metrics: (Object.keys(heightMetrics) as (keyof typeof heightMetrics)[]).map(metric => ({ metric,
      available: availability[heightMetrics[metric]] === null, reason: availability[heightMetrics[metric]] ?? null })) };
  });
  return { available: true, subjects, bodies, truncated: all.length > subjects.length };
}

function cancelledBeforeExecution(request: ScriptExtremaRequest): ScriptExtremaResult {
  return { status: 'cancelled', reason: null, message: 'Analysis cancelled before execution.', started: false, body: null, query: null,
    scope: { requested: 0, completed: 0, activityIds: [] }, options: getTrajectoryAnalysisOptions(request.objects, request.body), response: null,
    winnerId: null, candidateId: null, coverage: { assessed: false, incompleteIntervals: 0, maximumGapSeconds: 0 } };
}

function supersededBeforeExecution(request: ScriptExtremaRequest): ScriptExtremaResult {
  return { ...cancelledBeforeExecution(request), message: 'A newer analysis request replaced this one before it started; nothing ran and the newer results stand.' };
}
function staleBeforeExecution(request: ScriptExtremaRequest): ScriptExtremaResult {
  return { ...cancelledBeforeExecution(request), status: 'stale', message: 'The catalog changed before this analysis started; nothing ran in the new catalog. Ask again to search it.' };
}

export async function analyzeTrajectoryExtrema(request: ScriptExtremaRequest, options: TrajectoryAnalysisOptions = {}): Promise<ScriptExtremaResult> {
  const universe = getSceneUniverse();
  // Bound to the catalog it started in: a catalog switch while preflight waits on
  // the worker cancels that work, and the query never starts in the new catalog.
  const scene = sceneId(), sameScene = () => sceneId() === scene && getSceneUniverse() === universe;
  // The newest request wins from the moment it is made, preflight included: this one
  // cancels any older routine still in preflight, and is itself superseded by any
  // later request before it clears results or hands its query to the solver.
  const generation = supersedeEarlierRequests(), newest = () => generation === requestGeneration;
  // Streamed preflight reads coverage from the manifest working sets, never the playback pool.
  // Its failure (an over-budget working set, unreadable kernels) is the routine's answer.
  const streamedNow = !!(universe && getStreamedAnalysis());
  let streamed: { body: string; provider: TrajectoryAnalysisProvider } | StreamedPreflightFailure | null = null;
  if (universe && streamedNow && Array.isArray(request.objects)) {
    const scope = request.scope;
    const matching = universe.activities.list().filter(a => a.enabled !== false && request.objects.includes(a.vehicle) && (!request.body || a.body === request.body)
      && (scope?.kind !== 'activities' || ((!scope.activityKind || a.kind === scope.activityKind) && (!scope.ids || scope.ids.includes(a.id)) && (!scope.window || a.start <= scope.window.end && a.end >= scope.window.start))));
    const spans = scope?.kind === 'windows' && Array.isArray(scope.windows) ? scope.windows
      : matching.map(a => ({ start: Math.max(a.start, scope?.kind === 'activities' ? scope.window?.start ?? a.start : a.start), end: Math.min(a.end, scope?.kind === 'activities' ? scope.window?.end ?? a.end : a.end) }));
    // The same central body preflight resolves: activities name theirs; explicit windows use the subject's parent.
    const body = request.body ?? (scope?.kind === 'windows' ? universe.getBody(request.objects[0] ?? '')?.parentName : matching[0]?.body);
    if (body && spans.length) {
      const span = { start: Math.min(...spans.map(w => w.start)), end: Math.max(...spans.map(w => w.end)) };
      // Cancellation reaches the worker before any coverage loads.
      const controller = new AbortController();
      if (options.signal?.aborted) controller.abort();
      else options.signal?.addEventListener?.('abort', () => controller.abort());
      if (controller.signal.aborted) return cancelledBeforeExecution(request);
      preflights.add(controller);
      try {
        const provider = await streamedAnalysisProvider(universe, () => universe, span, request.objects, body, controller.signal);
        streamed = provider ? { body, provider } : null;
      } catch (err) {
        if (!sameScene()) return staleBeforeExecution(request);
        if (!newest()) return supersededBeforeExecution(request);
        if (controller.signal.aborted || options.signal?.aborted) return cancelledBeforeExecution(request);
        streamed = err instanceof AnalysisBudgetError ? { failure: 'work-budget', message: `${err.message} Narrow the scope; no analysis ran.` }
          : { failure: 'data-unavailable', message: `The mission kernel working sets for this scope could not be read (${err instanceof Error ? err.message : String(err)}). No analysis ran.` };
      } finally {
        preflights.delete(controller);
      }
      if (!sameScene()) return staleBeforeExecution(request);
      if (!newest()) return supersededBeforeExecution(request);
      if (controller.signal.aborted || options.signal?.aborted) return cancelledBeforeExecution(request);
    }
  }
  const result = resolveExtremaTask(universe, request, getTrajectoryAnalysisOptions(request.objects, request.body), (name, metric) => {
    const body = universe?.getBody(name), mesh = getRenderer()?.getBodyMesh(name);
    if (metric === 'terrain-clearance') return mesh?.terrainDatum && mesh.terrainSourceId && mesh.terrainSourceRevision
      ? { reference: mesh.terrainDatum.referenceShape, terrain: { id: mesh.terrainSourceId, revision: mesh.terrainSourceRevision } } : null;
    if (metric === 'reference-ellipsoid-height') return body?.radii ? { reference: { kind: 'ellipsoid', radiiKm: body.radii } } : null;
    const shape = mesh?.terrainDatum?.referenceShape;
    const radius = body?.radii?.every(r => r === body.radii![0]) ? body.radii[0] : shape?.kind === 'sphere' ? shape.radiusKm : undefined;
    return radius ? { reference: { kind: 'sphere', radiusKm: radius } } : null;
  }, streamedNow ? body => !streamed ? { failure: 'data-unavailable', message: 'The mission kernel working sets for this scope could not be planned. No analysis ran.' }
    : 'failure' in streamed ? streamed
    : streamed.body === body ? streamed.provider
    : { failure: 'data-unavailable', message: `The mission kernel working sets were planned for ${streamed.body}, not ${body}. No analysis ran.` } : undefined);
  if (!result.query) return result;
  if (options.signal?.aborted) return { ...result, status: 'cancelled', message: 'Analysis cancelled before execution.' };
  if (!sameScene()) return staleBeforeExecution(request);
  if (!newest()) return supersededBeforeExecution(request);
  result.started = true;
  clearDirectResults();
  const response = await runAnalysis(result.query, options, undefined, { scene, universe, generation });
  result.response = response;
  result.status = response.status;
  // Stopped before it finished (cancelled, superseded or the catalog changed):
  // nothing is reported as a finding, and no data shortfall is implied.
  if (response.status === 'cancelled' || response.status === 'stale') {
    result.reason = null;
    result.message = response.status === 'stale'
      ? 'The catalog changed while this analysis ran; its results were discarded. Ask again to search the new catalog.'
      : 'The analysis was cancelled before it finished; no results are reported. Coverage gaps it had already seen are listed in its faults.';
    return result;
  }
  if ((request.find ?? 'best') !== 'best') {
    // Every local extremum or span is an answer; there is no single winner.
    // Scope counts describe the searched intervals, never the events they produced.
    const searched = response.searches ?? [], spans = response.intervals ?? [];
    const matches = request.find === 'local' ? response.results.length : spans.length;
    result.scope.evaluated = searched.length;
    result.scope.completed = searched.filter(s => s.coverage === 'sampled-complete').length;
    result.scope.matches = matches;
    result.coverage.completeIntervals = searched.filter(s => s.completeness.temporal === 'complete').length;
    result.coverage.unavailableSampleIntervals = searched.filter(s => s.completeness.unavailableSamples > 0).length;
    result.numerical = { completeIntervals: searched.filter(s => s.completeness.numerical === 'complete').length, budgetLimitedIntervals: searched.filter(s => s.completeness.numerical === 'budget-limited').length };
    result.status = response.status;
    result.reason = response.faults.some(f => f.code === 'budget') ? 'work-budget' : response.faults.length ? 'data-unavailable' : null;
    const found = request.find === 'local' ? `${matches} local ${request.extremum === 'maximum' ? 'peak' : 'valley'}${matches === 1 ? '' : 's'}`
      : `${spans.filter(s => s.kind === 'interval').length} spans ${request.find} ${request.thresholdKm} km (${spans.filter(s => s.coverage === 'partial').length} partial) and ${spans.filter(s => s.kind === 'touch').length} exact touches`;
    result.message = `${found} in ${result.scope.evaluated}/${result.scope.requested} searched intervals; ${result.scope.completed} searched completely.`
      + (result.scope.completed < result.scope.requested ? ` ${result.scope.requested - result.scope.completed} intervals had data gaps, unknown source coverage or numerical limits; their results are partial, never bridged across gaps, and more events could be unsearched there.` : '')
      + ' Sampled and locally refined, not certified; global height error unknown.';
    return result;
  }
  result.scope.evaluated=response.results.length;
  result.scope.completed = response.results.filter(r => r.coverage === 'sampled-complete').length;
  result.coverage.completeIntervals=response.results.filter(r=>r.completeness?.temporal==='complete').length;
  result.coverage.unavailableSampleIntervals=response.results.filter(r=>(r.completeness?.unavailableSamples??0)>0).length;
  result.numerical={completeIntervals:response.results.filter(r=>r.completeness?.numerical==='complete').length,budgetLimitedIntervals:response.faults.filter(f=>f.code==='budget').length};
  if (response.results.length) result.candidateId = response.results.reduce((a,b)=>(request.extremum==='maximum'?b.value>a.value:b.value<a.value)?b:a).id;
  const unknownCoverage = response.results.filter(r => r.completeness?.sourceCoverageUnknown).length;
  const complete = response.status === 'complete' && !response.faults.length && response.results.length === result.scope.requested && result.scope.completed === result.scope.requested;
  if (complete) result.winnerId = response.results.reduce((a, b) => (request.extremum === 'maximum' ? b.value > a.value : b.value < a.value) ? b : a).id;
  else if (response.status === 'complete') result.status = 'partial';
  result.reason = response.faults.some(f => f.code === 'budget') ? 'work-budget' : complete ? null : 'data-unavailable';
  result.message = complete ? 'Compared every requested interval using sampled and locally refined results. This is not a certified global extremum or telemetry accuracy bound.'
    : `${response.results.length}/${result.scope.requested} intervals produced candidates; ${result.coverage.completeIntervals} have complete temporal coverage at source epoch encoding precision${unknownCoverage ? ` and ${unknownCoverage} have unknown source coverage (sampled, but an undeclared gap could hide a higher value)` : ''}; ${result.numerical.budgetLimitedIntervals} reached numerical limits. Report these separately from unavailable samples and source accuracy. A limited interval could contain a higher value; no full-scope winner is established. Do not rerun equivalent analysis.`;
  return result;
}
let active: AbortController | null = null;
/** Routine preflights waiting on the analysis worker; a catalog change cancels them. */
const preflights = new Set<AbortController>();
const cancelPreflights = () => { for (const controller of preflights) controller.abort(); preflights.clear(); };
/** Bumped by every analysis request when it is made; a request that is no longer the newest never starts. */
let requestGeneration = 0;
function supersedeEarlierRequests(): number {
  cancelPreflights();
  return ++requestGeneration;
}
let sequence = 0;
const stored = new Map<string, {
  event: import('@cosmolabe/core').GeometryEvent;
  current: () => boolean;
}>();
const directItems = new Set<string>();
function clearDirectResults() {
  for (const id of directItems)
    removeConfiguredQuery(id);
  directItems.clear();
  for (const [id, entry] of stored)
    if (!analysis.items.some(item => item.id === entry.event.queryId)) {
      stored.delete(id);
      analysisResultGuards.delete(`${entry.event.queryId}/${id}`);
    }
}
onViewerEvent('unload', cancelPreflights);
// A deleted search releases its measured results and their guards at once,
// not at the next analysis (#338: thousands of results stayed in memory).
onViewerEvent('events', () => {
  const live = new Set(analysis.items.map(item => item.id));
  for (const [id, entry] of stored)
    if (!live.has(entry.event.queryId)) {
      stored.delete(id);
      analysisResultGuards.delete(`${entry.event.queryId}/${id}`);
    }
  for (const id of directItems) if (!live.has(id)) directItems.delete(id);
});
onViewerEvent('load', () => { cancelPreflights(); active?.abort(); stored.clear(); directItems.clear(); analysisResultGuards.clear(); });
export function findViewerTrajectoryExtrema(query: TrajectoryExtremaQuery, options: TrajectoryAnalysisOptions = {}): Promise<TrajectoryExtremaResponse> {
  const invalid = validateTrajectoryExtremaQuery(query);
  if (invalid)
    return Promise.resolve({ status: 'unavailable', results: [], faults: [invalid] });
  clearDirectResults();
  return runAnalysis(query, options);
}
async function runAnalysis(query: TrajectoryExtremaQuery, options: TrajectoryAnalysisOptions = {}, eventQuery?: import('@cosmolabe/core').EventQuery,
  /** The catalog a routine resolved this query in; it never runs in another. */
  origin?: { scene: number; universe: import('@cosmolabe/core').Universe | null; generation: number }): Promise<TrajectoryExtremaResponse> {
  if (origin && (sceneId() !== origin.scene || getSceneUniverse() !== origin.universe))
    return { status: 'stale', results: [], faults: [{ code: 'stale', message: 'The catalog changed before this analysis started.' }] };
  if (origin && origin.generation !== requestGeneration)
    return { status: 'cancelled', results: [], faults: [{ code: 'cancelled', message: 'A newer analysis request replaced this one before it started.' }] };
  // A direct request (Event Finder, typed host call) supersedes any routine still in preflight.
  if (!origin) supersedeEarlierRequests();
  const invalid = validateTrajectoryExtremaQuery(query);
  if (invalid)
    return { status: 'unavailable', results: [], faults: [invalid] };
  // Host-owned request/result objects must never mutate stored scene identity.
  query = JSON.parse(JSON.stringify(query));
  for (const [id, entry] of stored)
    if (entry.event.queryId === eventQuery?.id || !analysis.items.some(item => item.id === entry.event.queryId)) {
      stored.delete(id);
      analysisResultGuards.delete(`${entry.event.queryId}/${id}`);
    }
  active?.abort();
  const token = new AbortController();
  const abort = () => token.abort();
  active = token;
  const scene = sceneId(), universe = getSceneUniverse(), renderer = getRenderer();
  if (!universe || !renderer)
    return { status: 'unavailable', results: [], faults: [{ code: 'unavailable', message: 'No loaded scene.' }] };
  // Capture identities, not runtime cache revisions (loading finest grids must
  // not invalidate the operation that requested them).
  const activities = universe.activities.list(), kernels = vs.kernelCount, kernelRevision = vs.kernelRevision;
  const bodies = universe.getAllBodies().map(b => ({ body: b, trajectory: b.trajectory, rotation: b.rotation }));
  const frameDefinitions = universe.frames.definitions();
  const sameFrames = () => {
    const now = universe.frames.definitions();
    return now.length === frameDefinitions.length && now.every((definition, index) => frameDefinitions[index] === definition);
  };
  const terrainBody = renderer.getBodyMesh(query.body);
  const terrainRevision = terrainBody?.terrainSourceRevision;
  const terrainId = terrainBody?.terrainSourceId;
  // A streamed catalog reads SPICE states from the manifest's own working sets,
  // so results do not depend on what playback happens to have resident.
  const streamed = getStreamedAnalysis();
  const current = () => sceneId() === scene && getSceneUniverse() === universe && universe.getAllBodies().length === bodies.length && universe.activities.list() === activities && (!!streamed || (vs.kernelCount === kernels && vs.kernelRevision === kernelRevision))
    && sameFrames()
    && bodies.every(b => universe.getBody(b.body.name) === b.body && b.body.trajectory === b.trajectory && b.body.rotation === b.rotation)
    && (query.metric !== 'heightAbovePhysicalTerrain' || (getRenderer()?.getBodyMesh(query.body) === terrainBody && terrainBody?.terrainSourceRevision === terrainRevision && terrainBody?.terrainSourceId === terrainId));
  const span = eventConfiguration(query, activities).window ?? { start: NaN, end: NaN };
  let refused: string | null = null;
  // Cancellation reaches the worker before the working sets' coverage loads.
  if (options.signal?.aborted) token.abort();
  options.signal?.addEventListener?.('abort', abort);
  const provider = streamed
    ? await streamedAnalysisProvider(universe, () => current() ? token : null, span, query.objects, query.body, token.signal, query.frame)
      .catch(err => { refused = err instanceof AnalysisBudgetError ? err.message : null; return null; })
    : universeTrajectoryAnalysisProvider(universe, () => current() ? token : null);
  if (!provider) options.signal?.removeEventListener?.('abort', abort);
  if (!provider && (token.signal.aborted || options.signal?.aborted)) return { status: 'cancelled', results: [], faults: [] };
  if (!provider) return { status: 'unavailable', results: [], faults: [{ code: refused ? 'budget' : 'unavailable', message: refused ?? 'The mission kernel working sets for this window could not be read.' }] };
  provider.yield = () => new Promise(resolve => setTimeout(resolve, 0));
  provider.terrain = async (p, q, opts) => {
    const datum = terrainBody?.terrainDatum;
    if (opts.signal?.aborted || !terrainBody || !datum || terrainBody.terrainFrameAvailability?.kind !== 'available'
      || !terrainBody.terrainFrameAvailability.frame || !universe.frames.sameFrame(terrainBody.terrainFrameAvailability.frame, q.frame) || terrainId !== q.terrain?.id || terrainRevision !== q.terrain?.revision
      || !sameReference(datum.referenceShape, q.reference)
      || (datum.referenceShape.kind === 'sphere' ? datum.verticalDatum !== 'reference-sphere' || datum.heightConvention !== 'radial' : datum.verticalDatum !== 'ellipsoid' || datum.heightConvention !== 'geodetic-normal'))
      return null;
    const location = bodyFixedToGeodetic({ xKm: p[0], yKm: p[1], zKm: p[2] }, datum);
    const sample = await terrainBody.requestTerrainAnalysisSample(location.latDeg, location.lonDeg, opts.signal);
    if (!sample || sample.source.id !== q.terrain?.id || sample.source.version !== q.terrain.revision)
      return null;
    return { heightKm: sample.elevationKm, sourceUncertaintyKm: sample.source.uncertaintyKm ?? null };
  };
  try {
    const computeOptions: TrajectoryAnalysisOptions = { signal: { get aborted() { return token.signal.aborted || !!options.signal?.aborted; }, addEventListener: (_type, listener) => token.signal.addEventListener('abort', listener), removeEventListener: (_type, listener) => token.signal.removeEventListener('abort', listener) }, onProgress: (fraction, work) => {
        options.onProgress?.(fraction, work);
      } };
    let response: TrajectoryExtremaResponse;
    if (query.scope.kind === 'activities') {
      // Shared by native UI, routines, expert scripts and configured reruns.
      // Preserve source knots while preventing dense early activities from
      // consuming all work before later activities get a candidate. These are
      // numerical allowances, never an upper bound on unsearched heights.
      const scope=query.scope;
      const jobs=query.objects.flatMap(object=>activities.filter(a=>a.enabled!==false && a.vehicle===object && a.body===query.body && (!scope.ids || scope.ids.includes(a.id))
        && (!scope.activityKind || a.kind===scope.activityKind) && (!scope.window || a.start<=scope.window.end && a.end>=scope.window.start)));
      if (!jobs.length || jobs.length>128)
        return {status:'unavailable',results:[],faults:[{code:'unavailable',message:'No matching catalog intervals, or more than 128 intervals requested. Narrow the scope.'}]};
      response={status:'complete',results:[],...(query.find==='above'||query.find==='below'?{intervals:[]}:{}),searches:[],faults:[]};let evaluations=0;
      for (const object of query.objects)
        if (!jobs.some(a=>a.vehicle===object)) {
          response.status='partial';
          response.faults.push({code:'unavailable',object,message:'No matching catalog activity intervals for this object.'});
        }
      const position=provider.position, positions=provider.positions;
      provider.position=(...args)=>{evaluations++;return position(...args);};
      if (positions) provider.positions=(object,ets,...rest)=>{evaluations+=ets.length;return positions(object,ets,...rest);};
      for (const [i,a] of jobs.entries()) {
        if (!current() || computeOptions.signal?.aborted) { response={status:computeOptions.signal?.aborted?'cancelled':'stale',results:[],faults:[{code:computeOptions.signal?.aborted?'cancelled':'stale',message:'Collection cancelled or authoritative inputs changed.'}]};break; }
        const window={start:Math.max(a.start,scope.window?.start??a.start),end:Math.min(a.end,scope.window?.end??a.end)};
        const knots=provider.knots?.(a.vehicle,window).length??0;
        const budget=Math.min(1000000-evaluations,query.maxEvaluations??200000,Math.max(4096,Math.ceil(knots*8+(window.end-window.start)/query.stepSeconds)));
        if (budget<1) { response.status='partial';response.faults.push({code:'budget',object:a.vehicle,activityId:a.id,window,message:'Collection evaluation budget exhausted.'});continue; }
        options.onProgress?.(i/jobs.length,{completedIntervals:i,totalIntervals:jobs.length,evaluations});
        const before=evaluations;
        const part=await compute({...query,objects:[a.vehicle],scope:{...scope,ids:[a.id]},maxEvaluations:budget},provider,{...computeOptions,onProgress:(f,work)=>options.onProgress?.((i+f)/jobs.length,{completedIntervals:i+(work?.completedIntervals??0),totalIntervals:jobs.length,evaluations:before+(work?.evaluations??0)})});
        response.results.push(...part.results);response.intervals?.push(...part.intervals??[]);response.searches?.push(...part.searches??[]);response.faults.push(...part.faults);
        if (part.status==='cancelled'||part.status==='stale') { response=part;break; }
        if (part.status!=='complete') response.status='partial';
      }
      if (!response.results.length && !response.intervals?.length && response.status==='partial' && (query.find??'best')==='best') response.status='unavailable';
      const direction=query.extremum==='maximum'?1:-1;
      // Highest/lowest ranks candidates; local extrema and spans read in time order.
      if ((query.find??'best')==='best') response.results.sort((a,b)=>direction*(b.value-a.value)||a.et-b.et||a.object.localeCompare(b.object));
      else response.results.sort((a,b)=>a.et-b.et||a.object.localeCompare(b.object));
      response.intervals?.sort((a,b)=>a.start-b.start||a.end-b.end||a.object.localeCompare(b.object));
    } else response = await compute(query, provider, computeOptions);
    if (active !== token)
      return { status: 'cancelled', results: [], faults: [{ code: 'cancelled', message: 'Superseded by a newer analysis.' }] };
    if ((response.results.length || response.intervals?.length) && current()) {
      let queryId = eventQuery?.id;
      if (!queryId) {
        const mode = heightFindMode(query.extremum, query.find);
        const item = createConfiguredEventQuery(eventConfiguration(query, activities), `${mode === 'above' || mode === 'below' ? `${mode} ${query.thresholdKm} km` : mode}: ${query.metric}`, 'explicit');
        item.query.trajectoryAnalysis = query;
        directItems.add(item.id);
        queryId = item.id;
      }
      // One run-wide guard for all of this run's results (#338: thousands of results).
      const runQuery = queryId;
      const holds = () => current() && analysis.items.some(item => item.id === runQuery && item.enabled);
      const events: import('@cosmolabe/core').GeometryEvent[] = response.results.map(r => {
        r.id = `trajectory-analysis-${++sequence}`;
        const event = trajectoryExtremumEvent(r, queryId!);
        stored.set(r.id, { event, current });
        analysisResultGuards.set(`${queryId}/${r.id}`, analysisResultGuard(holds, () => listsId(analysis.eventResults[runQuery], r.id)));
        return event;
      });
      for (const span of response.intervals ?? []) {
        span.id = `trajectory-analysis-${++sequence}`;
        const event = trajectoryIntervalEvent(span, queryId!);
        stored.set(span.id, { event, current });
        analysisResultGuards.set(`${queryId}/${span.id}`, analysisResultGuard(holds, () => listsId(analysis.eventResults[runQuery], span.id)));
        events.push(event);
      }
      if (!eventQuery) {
        // The run's collection-level limits travel with its results.
        setEventResults(queryId, events, true, response.faults.map(f => ({ code: f.code === 'invalid-query' ? 'invalid-params' as const : 'unavailable' as const, message: f.message, ...(f.window ? { window: f.window } : {}) })));
        syncEventResultsInScene();
      }
    }
    return JSON.parse(JSON.stringify(response));
  }
  finally {
    options.signal?.removeEventListener?.('abort', abort);
    if (active === token)
      active = null;
  }
}
/** Instant cut to the actual measured vehicle: no deferred flight can retake
 * the camera after manual input/cancellation. Clock writes preserve host cause. */
export function navigateToAnalysisResult(id: string, host = false): boolean {
  const entry = stored.get(id);
  if (!entry || !entry.current() || !analysis.eventResults[entry.event.queryId]?.some(e => e.id === id) || !analysis.items.some(item => item.id === entry.event.queryId && item.enabled))
    return false;
  const navigate = () => {
    return selectEvent(entry.event) === true;
  };
  return host ? asHostTimeChange(navigate) : navigate();
}
/** Standard Event Finder requests resolve source defaults once, then execute the
 * exact same typed analysis used by embedding and Ask. */
export async function runTrajectoryEventQuery(eventQuery: import('@cosmolabe/core').EventQuery, options: TrajectoryAnalysisOptions): Promise<TrajectoryExtremaResponse> {
  if (eventQuery.trajectoryAnalysis)
    return runAnalysis(eventQuery.trajectoryAnalysis, options, eventQuery);
  const universe = getSceneUniverse();
  const bodyName = eventQuery.bodies.center!;
  const body = universe?.getBody(bodyName);
  const terrain = getRenderer()?.getBodyMesh(bodyName);
  const p = eventQuery.params ?? {};
  const unavailable = (message: string): TrajectoryExtremaResponse => ({ status: 'unavailable', results: [], faults: [{ code: 'unavailable', message }] });
  if (!body || !universe)
    return unavailable('The central body is unavailable.');
  const scope = String(p.scope ?? 'window');
  const activities = universe.activities.list().filter(a => a.enabled !== false && a.body === bodyName && (!eventQuery.bodies.observer || a.vehicle === eventQuery.bodies.observer)
    && (!p.activityKind || p.activityKind === 'all' || a.kind === p.activityKind)
    && (scope !== 'selected-activities' || (Array.isArray(p.activityIds) && p.activityIds.includes(a.id))) && a.start <= eventQuery.window.end && a.end >= eventQuery.window.start);
  if (scope !== 'window' && !activities.length)
    return unavailable('No explicit mission activities match this restriction and time window. Choose other activities or Time window.');
  const objects = eventQuery.bodies.observer ? [eventQuery.bodies.observer] : scope !== 'window' ? [...new Set(activities.map(a => a.vehicle))] : trajectoryCandidates(universe, bodyName, eventQuery.window);
  if (!objects.length)
    return unavailable('No objects have probeable relative states in this time window. Choose a trajectory object or another window.');
  const metric = p.metric as TrajectoryExtremaQuery['metric'];
  const mode = HEIGHT_FIND_MODES[(Object.hasOwn(HEIGHT_FIND_MODES, String(p.extremum)) ? p.extremum : 'maximum') as HeightFindMode];
  const threshold = mode.find === 'above' || mode.find === 'below' ? p.thresholdKm : mode.find === 'local' ? p.candidateThresholdKm : undefined;
  const prominence = mode.find === 'local' && typeof p.minProminenceKm === 'number' ? p.minProminenceKm : undefined;
  const datum = terrain?.terrainDatum;
  let reference: TrajectoryExtremaQuery['reference'];
  if (metric === 'heightAbovePhysicalTerrain') {
    if (!datum || !terrain?.terrainSourceId || !terrain.terrainSourceRevision)
      return unavailable('Physical terrain clearance is unavailable: a versioned CPU terrain source is required. Choose Radial height above reference sphere or Height above reference ellipsoid explicitly to search a reference surface.');
    reference = datum.referenceShape;
    if (p.radiusKm !== undefined && (reference.kind !== 'sphere' || p.radiusKm !== reference.radiusKm))
      return unavailable('The requested radius does not match the physical terrain datum.');
  }
  else if (metric === 'heightAboveReferenceEllipsoid') {
    if (!body.radii)
      return unavailable('No declared reference ellipsoid.');
    reference = { kind: 'ellipsoid', radiiKm: body.radii };
  }
  else {
    const radius = p.radiusKm ?? (body.radii && body.radii.every(r => r === body.radii![0]) ? body.radii[0] : datum?.referenceShape.kind === 'sphere' ? datum.referenceShape.radiusKm : undefined);
    if (typeof radius !== 'number')
      return unavailable('Specify a reference sphere radius for this body.');
    reference = { kind: 'sphere', radiusKm: radius };
  }
  const query: TrajectoryExtremaQuery = {
    objects,
    body: bodyName, frame: typeof p.frame === 'string' ? p.frame : universe.frames.bodyFixedFrameFor(bodyName),
    metric, extremum: mode.extremum, ...(mode.find !== 'best' ? { find: mode.find } : {}), ...(typeof threshold === 'number' ? { thresholdKm: threshold } : {}),
    ...(prominence !== undefined ? { minProminenceKm: prominence } : {}), reference,
    scope: scope === 'window' ? { kind: 'windows', windows: [eventQuery.window] } : { kind: 'activities', ids: activities.map(a => a.id), window: eventQuery.window },
    stepSeconds: eventQuery.step ?? .1, timeToleranceSeconds: Number(p.timeToleranceSeconds ?? .005),
    sampling: p.sampling === 'fixed' ? 'fixed' : 'adaptive',
    ...(metric === 'heightAbovePhysicalTerrain' ? { terrain: { id: typeof p.terrainId === 'string' ? p.terrainId : terrain!.terrainSourceId!, revision: typeof p.terrainRevision === 'string' ? p.terrainRevision : terrain!.terrainSourceRevision! } } : {}),
  };
  return runAnalysis(query, options, eventQuery);
}
/** Availability is shown before execution; choosing another datum is explicit. */
export function trajectoryMetricAvailability(bodyName?: string, frameOverride?: string, radiusOverride?: string): Record<string, string | null> {
  const universe = getSceneUniverse(), body = bodyName ? universe?.getBody(bodyName) : undefined;
  if (!body || !universe) return {};
  const terrain = getRenderer()?.getBodyMesh(body.name);
  const frame = frameOverride || universe.frames.bodyFixedFrameFor(body.name);
  const shape = terrain?.terrainDatum?.referenceShape;
  const datum = terrain?.terrainDatum;
  const terrainFrame = terrain?.terrainFrameAvailability;
  const compatible = shape?.kind === 'sphere' ? datum?.verticalDatum === 'reference-sphere' && datum?.heightConvention === 'radial' : shape?.kind === 'ellipsoid' && datum?.verticalDatum === 'ellipsoid' && datum?.heightConvention === 'geodetic-normal';
  return {
    heightAbovePhysicalTerrain: !terrain?.terrainSourceId || !terrain.terrainSourceRevision ? 'A versioned physical CPU terrain source is unavailable. Choose a labeled reference surface explicitly.'
      : !datum ? 'Physical terrain datum is missing. Declare its reference shape, vertical datum and height convention.'
        : !compatible ? `Physical terrain datum is unsupported: ${datum.verticalDatum}, ${datum.heightConvention}, ${shape?.kind}. Clearance requires reference-sphere/radial or ellipsoid/geodetic-normal heights.`
          : !terrainFrame?.frame ? `Physical terrain frame is missing. Declare the validated source frame before searching in ${frame}.`
            : terrainFrame.kind !== 'available' ? `Physical terrain frame ${terrainFrame.frame} is unavailable: ${terrainFrame.reason ?? 'source metadata has not been validated'}.`
              : !universe.frames.sameFrame(terrainFrame.frame, frame) ? `Physical terrain frame ${terrainFrame.frame} does not match analysis frame ${frame}. Choose the validated terrain frame.` : null,
    radialHeightAboveReferenceSphere: Number(radiusOverride) > 0 || (body.radii && body.radii.every(r => r === body.radii![0])) || shape?.kind === 'sphere' ? null : 'Set an explicit sphere radius in Advanced, or choose the declared ellipsoid.',
    heightAboveReferenceEllipsoid: body.radii && body.radii[0] === body.radii[1] && body.radii[2] <= body.radii[0] ? null : 'No supported oblate reference ellipsoid is declared.',
  };
}
function eventConfiguration(query: TrajectoryExtremaQuery, activities: readonly import('@cosmolabe/core').MissionActivity[]): import('@cosmolabe/core').EventQueryConfiguration {
  const scope = query.scope;
  const selected = scope.kind === 'activities' ? activities.filter(a => a.enabled!==false && query.objects.includes(a.vehicle) && a.body===query.body && (!scope.ids || scope.ids.includes(a.id))
    && (!scope.activityKind || a.kind===scope.activityKind) && (!scope.window || a.start<=scope.window.end && a.end>=scope.window.start)) : [];
  const windows = scope.kind === 'windows' ? scope.windows : selected.map(a => ({ start: Math.max(a.start,scope.window?.start??a.start), end: Math.min(a.end,scope.window?.end??a.end) }));
  return { kind: 'trajectory-extremum', bodies: { center: query.body, ...(query.objects.length === 1 ? { observer: query.objects[0] } : {}) },
    window: { start: Math.min(...windows.map(w => w.start)), end: Math.max(...windows.map(w => w.end)) }, step: query.stepSeconds, abcorr: 'NONE',
    params: { metric: query.metric, extremum: heightFindMode(query.extremum, query.find),
      ...(query.thresholdKm !== undefined ? { [query.find === 'local' ? 'candidateThresholdKm' : 'thresholdKm']: query.thresholdKm } : {}),
      ...(query.find === 'local' ? { minProminenceKm: query.minProminenceKm ?? DEFAULT_MIN_PROMINENCE_KM } : {}), scope: scope.kind === 'windows' ? 'window' : 'selected-activities',
      ...(scope.kind==='activities'?{activityIds:selected.map(a=>a.id),...(scope.activityKind?{activityKind:scope.activityKind}:{})}:{}),
      timeToleranceSeconds: query.timeToleranceSeconds, sampling: query.sampling ?? 'fixed', frame: query.frame,
      ...(query.reference.kind === 'sphere' ? { radiusKm: query.reference.radiusKm } : {}), ...(query.terrain ? { terrainId: query.terrain.id, terrainRevision: query.terrain.revision } : {}) } };
}
function sameReference(a: TrajectoryExtremaQuery['reference'], b: TrajectoryExtremaQuery['reference']): boolean {
  if (a.kind === 'sphere')
    return b.kind === 'sphere' && a.radiusKm === b.radiusKm;
  return b.kind === 'ellipsoid' && a.radiiKm.every((radius, index) => radius === b.radiiKm[index]);
}

/** Unqualified searches include declared vehicles and conservative legacy vehicle
 * evidence. Natural/unknown classifications are never inferred to be vehicles.
 * Unclassified sampled/TLE/surface mission objects qualify only without natural
 * body metadata. A bare fixed point or arbitrary ephemeris is ambiguous: name it
 * explicitly to search it. Explicit object requests bypass this discovery policy. */
function isTrajectoryVehicle(universe: import('@cosmolabe/core').Universe, body: import('@cosmolabe/core').Body): boolean {
  const classification = body.classification?.trim().toLowerCase();
  if (classification) return ['spacecraft', 'lander', 'rover', 'vehicle', 'orbiter', 'probe', 'hopper', 'helicopter'].includes(classification);
  if (body.mu !== undefined || body.mass !== undefined || body.radii || body.geometryType === 'Globe') return false;
  return !!body.surfaceTrajectory || universe.activities.list({ vehicle: body.name }).some(a => a.enabled !== false)
    || body.trajectory instanceof InterpolatedStatesTrajectory || body.trajectory instanceof CompositeTrajectory
    || body.trajectory instanceof TLETrajectory || body.trajectory instanceof WaypointTrajectory;
}

/** Candidate discovery uses vehicle evidence and relative state/coverage, not catalog parentage.
 * These probes establish eligibility only; the solver checks the entire scope. */
/**
 * A streamed SPICE object's coverage without the playback pool: the manifest's
 * per-object SPK facts, clipped to the object's arcs and lifetime; undefined
 * (unknown) when the manifest does not declare them or the scene is eager.
 */
function streamedManifestCoverage(universe: import('@cosmolabe/core').Universe, name: string): { start: number; end: number }[] | undefined {
  const streamed = getStreamedAnalysis(), body = universe.getBody(name), target = streamedSpiceName(body);
  if (!streamed || !body || !target) return undefined;
  const id = body.naifId ?? (Number.isInteger(Number(target)) ? Number(target) : undefined);
  const known = id !== undefined ? manifestObjectCoverage(streamed.plan, id) : undefined;
  if (!known) return undefined;
  return [...universeTrajectoryAnalysisProvider(universe, () => universe, { spiceCoverage: () => known }).coverage?.(name) ?? []];
}
export function trajectoryCandidates(universe: import('@cosmolabe/core').Universe, bodyName: string, window?: { start: number; end: number }): string[] {
  const provider = universeTrajectoryAnalysisProvider(universe, () => universe);
  const frame = universe.frames.bodyFixedFrameFor(bodyName);
  const streamed = getStreamedAnalysis() && streamedSpiceName(universe.getBody(bodyName));
  return universe.getAllBodies().filter(body => {
    if (body.name === bodyName || !isTrajectoryVehicle(universe, body)) return false;
    if (streamed && streamedSpiceName(body)) {
      // Streamed SPICE vehicles are eligible from declared manifest coverage, or
      // when it is unknown; playback residency never decides. The solver reads
      // their states in the worker and reports gaps it meets.
      const known = streamedManifestCoverage(universe, body.name);
      return !known || !window || known.some(w => w.start <= window.end && w.end >= window.start);
    }
    const coverage = provider.coverage?.(body.name);
    const intervals = window ? coverage ? coverage.map(w => ({ start: Math.max(w.start, window.start), end: Math.min(w.end, window.end) })).filter(w => w.start <= w.end) : [window] : coverage ?? [];
    return intervals.some(w => [w.start, (w.start + w.end) / 2, w.end].filter(Number.isFinite).some(et => {
      try { const p = provider.position(body.name, et, bodyName, frame); return p !== null && p.every(Number.isFinite) && Math.hypot(...p) > 0; }
      catch { return false; }
    }));
  }).map(body => body.name);
}
/** Finite source envelope, possibly containing gaps and disjoint vehicles.
 * It is not a guarantee of relative-state or terrain coverage. */
export function trajectorySourceWindow(bodyName?: string, object?: string): { start: number; end: number } | null {
  const universe = getSceneUniverse();
  if (!universe || !bodyName) return null;
  const objects = object ? [object] : trajectoryCandidates(universe, bodyName);
  const provider = universeTrajectoryAnalysisProvider(universe, () => universe);
  const streamed = getStreamedAnalysis();
  const windows = objects.flatMap(name => {
    if (!streamed || !streamedSpiceName(universe.getBody(name))) return provider.coverage?.(name) ?? [];
    // Streamed: declared per-object facts, else the manifest's position-kernel
    // span (an envelope to search within, not a coverage claim), clipped to
    // the object's catalog arcs and lifetime.
    const known = streamedManifestCoverage(universe, name);
    if (known) return known;
    const span = streamed.plan.span;
    return span ? [...universeTrajectoryAnalysisProvider(universe, () => universe, { spiceCoverage: () => [span] }).coverage?.(name) ?? []] : [];
  });
  if (!windows.length || windows.some(w => !Number.isFinite(w.start) || !Number.isFinite(w.end))) return null;
  return { start: Math.min(...windows.map(w => w.start)), end: Math.max(...windows.map(w => w.end)) };
}
