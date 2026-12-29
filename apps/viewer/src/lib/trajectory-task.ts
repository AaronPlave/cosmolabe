/** Resolve routine intent once, then use the existing numerical service. No solver here. */
import { assessTrajectoryCoverage, universeTrajectoryAnalysisProvider, type Universe, type TrajectoryAnalysisProvider, type TrajectoryExtremaQuery } from '@cosmolabe/core';
import type { ScriptExtremaOptions, ScriptExtremaRequest, ScriptExtremaResult } from '@cosmolabe/control';

/** Why a streamed catalog's working sets could not answer preflight. */
export interface StreamedPreflightFailure { failure: 'work-budget' | 'data-unavailable'; message: string }

export const heightMetrics = {
  'reference-sphere-height': 'radialHeightAboveReferenceSphere',
  'reference-ellipsoid-height': 'heightAboveReferenceEllipsoid',
  'terrain-clearance': 'heightAbovePhysicalTerrain',
} as const;

/** Pure preflight also used by tests. Scope counts include every matching native activity,
 * never a model-paged inventory. Unknown coverage is checked by the solver, not invented. */
export function resolveExtremaTask(universe: Universe | null, request: ScriptExtremaRequest, options: ScriptExtremaOptions,
  reference: (body: string, metric: keyof typeof heightMetrics) => { reference: TrajectoryExtremaQuery['reference']; terrain?: TrajectoryExtremaQuery['terrain'] } | null,
  /** A streamed catalog's provider: coverage from the manifest working sets, and no
   * probes of the playback pool (its states are read in the worker when the solver runs).
   * A failure here (an over-budget working set, unreadable kernels) is the answer: a
   * streamed catalog never falls back to what playback happens to have resident. */
  streamed?: (body: string, windows: readonly { object: string; start: number; end: number }[]) => TrajectoryAnalysisProvider | StreamedPreflightFailure): ScriptExtremaResult {
  const result: ScriptExtremaResult = { status: 'unavailable', reason: null, message: '', started: false, body:null, query: null,
    scope: { requested: 0, completed: 0, activityIds: [] }, options, response: null, winnerId: null, candidateId:null,
    coverage:{assessed:false,incompleteIntervals:0,maximumGapSeconds:0} };
  const fail = (reason: ScriptExtremaResult['reason'], message: string) => Object.assign(result, { reason, message });
  if (!universe || !request.objects.length || request.objects.length > 32 || new Set(request.objects).size !== request.objects.length || request.objects.some(n => !universe.getBody(n)))
    return fail('missing-subject', 'Choose existing distinct scene objects; no analysis ran.');
  const find = request.find ?? 'best';
  if (!['best', 'local', 'above', 'below'].includes(find)
    || (find === 'above' || find === 'below' ? typeof request.thresholdKm !== 'number' || !Number.isFinite(request.thresholdKm) || request.extremum !== (find === 'above' ? 'maximum' : 'minimum')
      : find === 'local' ? request.thresholdKm !== undefined && (typeof request.thresholdKm !== 'number' || !Number.isFinite(request.thresholdKm)) : request.thresholdKm !== undefined)
    || (request.minProminenceKm !== undefined && (find !== 'local' || typeof request.minProminenceKm !== 'number' || !Number.isFinite(request.minProminenceKm) || request.minProminenceKm < 0)))
    return fail('invalid-threshold', 'Above/below spans need a finite thresholdKm (above with maximum, below with minimum); a local peak/valley filter is optional; highest/lowest takes none; minProminenceKm is a non-negative height for local peaks/valleys only. No analysis ran.');
  const scope = request.scope;
  if (!scope || !['activities','windows'].includes(scope.kind)) return fail('invalid-scope', 'Choose activities or explicit windows.');
  if (scope.kind==='activities' && 'windows' in scope || scope.kind==='windows' && ['ids','activityKind','window'].some(k=>k in scope)) return fail('invalid-scope','Activity restrictions and explicit windows cannot be mixed.');
  if (scope.kind === 'windows' && (!Array.isArray(scope.windows) || !scope.windows.length || scope.windows.some(w => !Number.isFinite(w.start) || !Number.isFinite(w.end) || w.start > w.end))
    || scope.kind === 'activities' && (scope.window && (!Number.isFinite(scope.window.start) || !Number.isFinite(scope.window.end) || scope.window.start > scope.window.end) || scope.ids && new Set(scope.ids).size !== scope.ids.length))
    return fail('invalid-scope', 'Provide ordered finite windows and distinct activity IDs.');
  const activities = universe.activities.list().filter(a => a.enabled !== false && request.objects.includes(a.vehicle)
    && (!request.body || a.body === request.body) && (scope.kind !== 'activities' || (!scope.activityKind || a.kind === scope.activityKind)
      && (!scope.ids || scope.ids.includes(a.id)) && (!scope.window || a.start <= scope.window.end && a.end >= scope.window.start)));
  if (scope.kind === 'activities' && (!activities.length || request.objects.some(n => !activities.some(a => a.vehicle === n)) || scope.ids?.some(id => !activities.some(a => a.id === id))))
    return fail('invalid-scope', 'No complete match for the requested enabled activities and subjects. No partial subset was silently selected.');
  const bodies = request.body ? [request.body] : scope.kind === 'activities' ? [...new Set(activities.map(a => a.body))]
    : [...new Set(request.objects.map(n => universe.getBody(n)?.parentName).filter((n): n is string => !!n))];
  if (bodies.length !== 1 || !universe.getBody(bodies[0])) return fail('ambiguous-body', 'Choose the central reference body; the subjects/scope do not identify one body.');
  const body = bodies[0], bodyOptions = options.bodies.find(b => b.body === body);
  result.body=body;
  result.scope = { requested: scope.kind === 'activities' ? activities.length : scope.windows.length * request.objects.length,
    completed: 0, activityIds: scope.kind === 'activities' ? activities.map(a => a.id).slice(0, 128) : [] };
  if (result.scope.requested > 128) return fail('work-budget', 'More than 128 intervals requested; narrow the scope explicitly.');
  if (request.metric === 'elevation') {
    if (!bodyOptions?.metrics.some(m=>m.available)) return fail('data-unavailable','No compatible declared height measurement is available for this subject/scope.');
    result.status = 'clarification';
    return fail('ambiguous-metric', 'Elevation can mean reference-surface height or physical terrain clearance (AGL). Which available metric do you mean? Ask one question with the available alternatives; do not substitute a datum.');
  }
  const choice = bodyOptions?.metrics.find(m => m.metric === request.metric);
  if (!choice?.available) return fail(request.metric==='terrain-clearance' && !/unsupported/i.test(choice?.reason??'') ? 'data-unavailable' : 'unsupported-metric', choice?.reason ?? 'This metric has no compatible declared datum/frame/source in this scene. This does not establish absent surface geometry.');
  const resolved = reference(body, request.metric);
  if (!resolved || !bodyOptions) return fail('unsupported-metric', 'No compatible declared reference/source.');
  const windows = scope.kind === 'activities' ? activities.map(a => ({ object: a.vehicle, start: Math.max(a.start, scope.window?.start ?? a.start), end: Math.min(a.end, scope.window?.end ?? a.end) }))
    : request.objects.flatMap(object => scope.windows.map(w => ({ object, ...w })));
  const streamedResult = streamed?.(body, windows);
  if (streamedResult && 'failure' in streamedResult) return fail(streamedResult.failure, streamedResult.message);
  const workerProvider = streamedResult ?? null;
  const provider = workerProvider ?? universeTrajectoryAnalysisProvider(universe, () => universe);
  result.coverage.assessed = true;
  for (const w of windows) {
    const intervals = provider.coverage?.(w.object);
    if (!intervals) { result.coverage.assessed = false; continue; }
    const assessment=assessTrajectoryCoverage(w,intervals);
    if (assessment.temporal==='partial') result.coverage.incompleteIntervals++;
    result.coverage.maximumGapSeconds=Math.max(result.coverage.maximumGapSeconds,assessment.maximumGapSeconds);
    if (assessment.endpointReconciliations.length) result.coverage.endpointReconciledIntervals=(result.coverage.endpointReconciledIntervals??0)+1;

  }
  // These probes establish that execution is meaningful, not complete coverage.
  const anyState = windows.some(w => {
    const coverage=provider.coverage?.(w.object);
    const pieces=coverage ? coverage.map(p=>({start:Math.max(p.start,w.start),end:Math.min(p.end,w.end)})).filter(p=>p.start<=p.end) : [w];
    // Streamed: known worker/manifest coverage, or unknown coverage, is enough to run;
    // the solver reads the states and reports any gaps it meets.
    if (workerProvider) return pieces.length > 0;
    return pieces.some(p=>[p.start, (p.start+p.end)/2, p.end].some(et => {
    try { const p = (provider as ReturnType<typeof universeTrajectoryAnalysisProvider>).position(w.object, et, body, bodyOptions.frame); return !!p && p.every(Number.isFinite); } catch { return false; }
    }));
  });
  if (!anyState) return fail('data-unavailable', 'The analysis is supported, but no relative states can be read in the requested intervals/frame. Do not guess a different frame or datum.');
  result.query = { objects: request.objects, body, frame: bodyOptions.frame, metric: heightMetrics[request.metric], extremum: request.extremum,
    ...(find !== 'best' ? { find } : {}), ...(request.thresholdKm !== undefined ? { thresholdKm: request.thresholdKm } : {}),
    ...(request.minProminenceKm !== undefined ? { minProminenceKm: request.minProminenceKm } : {}), ...resolved,
    scope: scope.kind === 'activities' ? { ...scope, ids: activities.map(a => a.id) } : scope,
    stepSeconds: .1, timeToleranceSeconds: .005, sampling: 'adaptive', maxEvaluations: 200000 };
  result.message = 'Ready: native activity windows, declared datum/frame/source and bounded adaptive sampling. Global height error remains unknown.';
  return result;
}
