/**
 * Event Finder kinds measured from a fixed surface site (#217 phase 2):
 * geometric horizon crossings, closest approaches and range windows.
 *
 * SPICE GF's distance and coordinate searches take a body as observer. A site
 * on a rotating body is not one (SPICE would need an SPK for it, or a
 * user-defined GF quantity, which the GF bindings here do not expose), so
 * these kinds sample the Point Probe geometry (`surfacePointTargetGeometry`)
 * and refine with the bounded scalar search in `scalar-search.ts`. The
 * quantity at every epoch is the one the inspector shows: the site's stored
 * body-fixed position, strict orientation provenance, reference-shape up,
 * geometric (no aberration) target center.
 */
import type { SurfacePointEndpoint } from '../../surface-point.js';
import {
  SCALAR_MAX_EVALUATIONS, edgeExtrema, estimateSurveySamples, findCrossings, findExtrema, intervalExtreme, isCovered, levelIntervals,
  recommendedSurveyStep, sampledRange, settleSurvey, surveyScalar,
  type LevelInterval, type ScalarBatch, type ScalarFunction, type ScalarSample, type ScalarSurvey,
} from '../../scalar-search.js';
import {
  groundTrackUnsupported, parseSurfaceSite, siteElevation, siteRange, siteScalar, siteScalarBatch, targetHeightKm, validateSurfaceSite,
  type ElevationReference, type SiteAnalysisHost, type SiteRangeMetric,
} from '../../site-geometry.js';
import type { SurfaceTargetGeometry, SurfaceTargetResult } from '../../surface-target.js';
import type { EventKind, EventKindContext, ResolvedEventQuery } from '../registry.js';
import type { EventMetric, EventParamSpec, EventSearchFault, GeometryEvent } from '../types.js';

export interface SiteHorizonParams {
  site?: SurfacePointEndpoint;
  reference?: ElevationReference;
  condition?: 'above' | 'below';
  /** Refinement tolerance, s. */
  toleranceS?: number;
}

export interface SiteClosestApproachParams {
  site?: SurfacePointEndpoint;
  metric?: SiteRangeMetric;
  scope?: 'local' | 'global';
  extremum?: 'minimum' | 'maximum';
  maxRangeKm?: number;
  toleranceS?: number;
}

export interface SiteRangeParams {
  site?: SurfacePointEndpoint;
  metric?: SiteRangeMetric;
  relation?: '<' | '>' | '=';
  distanceKm?: number;
  toleranceS?: number;
}

const SITE_PARAM: EventParamSpec = {
  kind: 'surface-site', key: 'site', label: 'Site',
  help: 'A fixed point on a body: the pinned Point Probe point or entered coordinates. Stored as body-fixed coordinates in the body’s frame.',
};
const TOLERANCE_PARAM: EventParamSpec = {
  kind: 'number', key: 'toleranceS', label: 'Refine to', unit: 's', min: 1e-6, default: 0.01, advanced: true,
  help: 'Each crossing or extremum is bracketed to this time tolerance. The step still governs which short events can be missed.',
};
const METRIC_PARAM: EventParamSpec = {
  kind: 'choice', key: 'metric', label: 'Distance', default: 'slant-range',
  options: [
    { value: 'slant-range', label: 'Slant range (site → target center)' },
    { value: 'ground-track', label: 'Ground-track distance (reference surface)' },
  ],
  help: 'Slant range is the 3D distance from the physical site. Ground-track distance is the reference-surface geodesic from the site to the target’s nearest-point subpoint (sphere/spheroid only). Neither is altitude or visibility.',
};
const NOT_VISIBILITY = 'Geometric only: no terrain/ridge masking, refraction or link budget. Results are sampled at the step and refined to the tolerance; events shorter than about one step can be missed.';

/** The query's site as the shared contract parses it (validation has already accepted it). */
function siteOf(query: ResolvedEventQuery<{ site?: SurfacePointEndpoint }>): SurfacePointEndpoint {
  const parsed = parseSurfaceSite(query.params?.site);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.site;
}

function siteName(site: SurfacePointEndpoint): string {
  return site.label ?? `${site.point.bodyName} ${fmtLat(site.point.latDeg)} ${fmtLon(site.point.lonDeg)}`;
}

function hostOf(ctx: EventKindContext): SiteAnalysisHost {
  if (!ctx.siteAnalysis) throw new Error('This host does not supply surface-site geometry.');
  return ctx.siteAnalysis;
}

async function survey(query: ResolvedEventQuery<{ toleranceS?: number }>, ctx: EventKindContext, f: ScalarFunction, batch?: ScalarBatch): Promise<ScalarSurvey> {
  const host = hostOf(ctx);
  const result = await surveyScalar(f, {
    window: query.window, step: query.step, toleranceS: query.params?.toleranceS ?? 0.01,
    signal: host.signal, onProgress: host.onProgress, batch, ...(host.locality ? { locality: host.locality } : {}),
  });
  if (result.aborted) throw new Error('Search cancelled.');
  return result;
}

/**
 * Reports what was not searched, after refinement: gaps the survey sampled,
 * gaps a refinement ran into between samples, and a spent budget. Call after
 * {@link settleSurvey}, so faults cover everything refinement found.
 */
function reportCoverage(ctx: EventKindContext, s: ScalarSurvey): void {
  for (const gap of s.gaps) {
    ctx.reportFault?.({ code: 'unavailable', message: `Not searched ${fmtSpan(gap.start, gap.end)}: ${gap.reason}`, window: { start: gap.start, end: gap.end } });
  }
  // A spent budget always leaves stretches it could not resolve, reported above
  // with their times; only report it bare when it somehow left none.
  if (s.budgetExhausted && !s.gaps.length) ctx.reportFault?.({ code: 'unavailable', message: 'The search reached its evaluation budget. Use a larger step or a shorter window.' });
}

/** Level crossings, touches and per-interval extremes, settled against refinement failures. */
async function levelSearch(s: ScalarSurvey, level: number, relation: '>' | '<', valueTolerance: number): Promise<{
  intervals: { window: LevelInterval; extreme: ScalarSample | null }[]; tangencies: { et: number; value: number }[];
}> {
  const kind = relation === '>' ? 'max' : 'min';
  // Every interior turning point is refined first: it is the evidence for each window's extreme.
  const turning = await findExtrema(s, kind);
  const found = await findCrossings(s, level, valueTolerance);
  settleSurvey(s);
  const covered = <T extends { et: number }>(x: T) => isCovered(s, x.et);
  const crossings = found.crossings.filter(covered);
  const refined = [...turning, ...found.turningPoints].filter(covered);
  const intervals = levelIntervals(s, level, relation, crossings).map(w => ({ window: w, extreme: intervalExtreme(s, w, kind, level, refined) }));
  return { intervals, tangencies: found.tangencies.filter(covered) };
}

/**
 * Refuses, before any evaluation, a window and step whose survey alone would
 * spend most of the evaluation budget, and says which step would fit.
 */
export function siteSurveyBudgetFault(window: { start: number; end: number } | undefined, step: number | undefined): EventSearchFault | undefined {
  if (!window || !(step! > 0) || !(window.end > window.start)) return undefined;
  const samples = estimateSurveySamples(window, step!);
  if (samples <= SCALAR_MAX_EVALUATIONS * 0.8) return undefined;
  const fit = recommendedSurveyStep(window);
  const n = (x: number) => Math.round(x).toLocaleString('en-US');
  return {
    code: 'invalid-params',
    message: `This window at a ${n(step!)} s step needs about ${n(samples)} samples; a search can evaluate ${n(SCALAR_MAX_EVALUATIONS)}. Use a step of ${n(fit)} s or more (about ${n(estimateSurveySamples(window, fit))} samples), or a shorter window.`,
  };
}

function validateCommon(query: { params?: { site?: unknown; toleranceS?: number }; step?: number; window?: { start: number; end: number } }): EventSearchFault | undefined {
  const invalid = validateSurfaceSite(query.params?.site);
  if (invalid) return { code: 'invalid-params', message: invalid };
  const budget = siteSurveyBudgetFault(query.window, query.step);
  if (budget) return budget;
  const tol = query.params?.toleranceS;
  if (tol !== undefined && (!Number.isFinite(tol) || tol <= 0 || (query.step !== undefined && tol > query.step)))
    return { code: 'invalid-params', message: 'Refinement tolerance must be positive and no larger than the step.' };
  return undefined;
}

/** Refuses a site whose frame does not turn with its body, over the searched window. */
async function preflightSite(query: ResolvedEventQuery<{ site?: SurfacePointEndpoint }>, ctx: EventKindContext): Promise<EventSearchFault | undefined> {
  const site = query.params?.site;
  const check = ctx.siteAnalysis?.checkSiteFrame;
  if (!site || !check) return undefined;
  const reason = await check.call(ctx.siteAnalysis, site, query.window);
  return reason ? { code: 'invalid-params', message: reason } : undefined;
}

function validateTarget(query: ResolvedEventQuery<{ site?: SurfacePointEndpoint }>): EventSearchFault | undefined {
  const site = query.params?.site;
  if (site && query.bodies.target === site.point.bodyName) return { code: 'invalid-params', message: 'The target must be a different body from the site’s own.', role: 'target' };
  return undefined;
}

/** Geometric horizon crossings and above/below-horizon windows from a surface site. */
export const siteHorizonKind: EventKind<SiteHorizonParams> = {
  kind: 'site-horizon',
  label: 'Horizon crossing (surface site)',
  engine: 'site-analysis',
  description: 'Windows when the target’s center (or limb) is geometrically above or below a surface site’s reference tangent plane — sunrise/sunset, Earthrise/Earthset, spacecraft passes. Each window’s ends are the refined crossings. Not terrain-masked visibility.',
  temporality: 'interval',
  roles: [{ role: 'target', label: 'Target', default: 'Sun' }],
  params: [
    SITE_PARAM,
    { kind: 'choice', key: 'condition', label: 'Find', default: 'above', options: [
      { value: 'above', label: 'Above the reference horizon' },
      { value: 'below', label: 'Below the reference horizon' },
    ] },
    { kind: 'choice', key: 'reference', label: 'Point on target', default: 'center', options: [
      { value: 'center', label: 'Center (geometric)' },
      { value: 'upper-limb', label: 'Upper limb (first/last contact)' },
      { value: 'lower-limb', label: 'Lower limb (whole disc)' },
    ], help: 'Center crossing is not sunrise as seen: the upper limb rises first. No refraction or dip is applied on any body.' },
    TOLERANCE_PARAM,
  ],
  primaryRole: 'target',
  defaultStep: 600,
  defaultAbcorr: 'NONE',
  fixedAbcorr: 'NONE',
  resultNotice: NOT_VISIBILITY,
  preflight: preflightSite,
  validate: (query) => validateCommon(query) ?? validateTarget(query as ResolvedEventQuery<SiteHorizonParams>)
    ?? (query.params?.condition !== undefined && !['above', 'below'].includes(query.params.condition) ? { code: 'invalid-params', message: 'Choose above or below.' } : undefined)
    ?? (query.params?.reference !== undefined && !['center', 'upper-limb', 'lower-limb'].includes(query.params.reference) ? { code: 'invalid-params', message: 'Choose the center or a limb.' } : undefined),
  run: async (query, ctx) => {
    const site = siteOf(query), target = query.bodies.target!, reference = query.params?.reference ?? 'center';
    const host = hostOf(ctx);
    const pick = (g: SurfaceTargetGeometry) => siteElevation(g, reference);
    const s = await survey(query, ctx, siteScalar(host, site, target, pick), siteScalarBatch(host, site, target, pick));
    const above = query.params?.condition !== 'below';
    // A turning point that stops within a thousandth of a degree of the horizon without crossing is a touch.
    const { intervals, tangencies } = await levelSearch(s, 0, above ? '>' : '<', 1e-3);
    reportCoverage(ctx, s);
    const where = siteName(site);
    const what = reference === 'center' ? `${target} center` : `${target} ${reference === 'upper-limb' ? 'upper' : 'lower'} limb`;
    const events: GeometryEvent[] = [];
    const geo = await geometriesAt(host, site, target, intervals.flatMap(({ window: w }) => [
      ...(w.startsAt === 'crossing' ? [w.start] : []), ...(w.endsAt === 'crossing' ? [w.end] : []),
    ]));
    for (const { window: w, extreme } of intervals) {
      const metrics: EventMetric[] = [
        { key: 'duration', label: 'Duration', value: w.end - w.start, unit: 's', precision: 0 },
        ...(extreme ? [{ key: above ? 'maxElevation' : 'minElevation', label: above ? 'Max elevation' : 'Min elevation', value: extreme.value, unit: 'deg', precision: 3 }] : []),
        ...await azimuthAt(geo, w.start, w.startsAt === 'crossing', above ? 'riseAzimuth' : 'setAzimuth', above ? 'Rise azimuth' : 'Set azimuth'),
        ...await azimuthAt(geo, w.end, w.endsAt === 'crossing', above ? 'setAzimuth' : 'riseAzimuth', above ? 'Set azimuth' : 'Rise azimuth'),
      ];
      const continuous = w.startsAt !== 'crossing' && w.endsAt !== 'crossing';
      events.push({
        id: ctx.nextEventId(), queryId: query.id, kind: query.kind, temporality: 'interval', start: w.start, end: w.end,
        bodies: { observer: site.point.bodyName, target },
        label: query.label ?? `${what} ${above ? 'above' : 'below'} reference horizon at ${where}`,
        state: continuous ? 'no-crossing' : w.startsAt !== 'crossing' ? `starts-at-${w.startsAt}` : w.endsAt !== 'crossing' ? `ends-at-${w.endsAt}` : 'crossings',
        metrics,
      });
    }
    for (const t of tangencies) {
      events.push({
        id: ctx.nextEventId(), queryId: query.id, kind: query.kind, temporality: 'instant', et: t.et,
        bodies: { observer: site.point.bodyName, target }, label: `${what} grazes the reference horizon at ${where}`, state: 'grazing',
        metrics: [{ key: 'elevation', label: 'Elevation', value: t.value, unit: 'deg', precision: 4 }],
      });
    }
    return events;
  },
  explainEmpty: async (query, ctx) => {
    const site = siteOf(query), target = query.bodies.target!, reference = query.params?.reference ?? 'center';
    const host = hostOf(ctx), pick = (g: SurfaceTargetGeometry) => siteElevation(g, reference);
    const s = await surveyScalar(siteScalar(host, site, target, pick), { window: query.window, step: query.step, signal: host.signal, batch: siteScalarBatch(host, site, target, pick) });
    const range = sampledRange(s);
    if (!range) return undefined;
    const above = query.params?.condition !== 'below';
    return `No crossing: the ${target} ${reference === 'center' ? 'center' : 'limb'} stays ${above ? 'below' : 'above'} the reference horizon over the searched window (sampled elevation ${range.min.value.toFixed(3)}° to ${range.max.value.toFixed(3)}°).`;
  },
};

type GeometryAt = (et: number) => Promise<SurfaceTargetResult>;

/**
 * The geometry at the epochs a result's metrics need, fetched together (one
 * round trip on a batched host) rather than one event at a time.
 */
async function geometriesAt(host: SiteAnalysisHost, site: SurfacePointEndpoint, target: string, ets: readonly number[]): Promise<GeometryAt> {
  const known = new Map<number, SurfaceTargetResult>();
  const unique = [...new Set(ets)];
  if (host.geometries && unique.length) (await host.geometries(site, target, unique)).forEach((g, i) => known.set(unique[i], g));
  return async et => known.get(et) ?? await host.geometry(site, target, et);
}

async function azimuthAt(geo: GeometryAt, et: number, isCrossing: boolean, key: string, label: string): Promise<EventMetric[]> {
  if (!isCrossing) return [];
  const g = await geo(et);
  return g.available && g.azimuthDeg !== null ? [{ key, label, value: g.azimuthDeg, unit: 'deg', precision: 3 }] : [];
}

/** Metrics every site range event carries: the chosen metric first, then the others for comparison. */
async function rangeMetrics(geo: GeometryAt, site: SurfacePointEndpoint, et: number, metric: SiteRangeMetric): Promise<EventMetric[]> {
  const g = await geo(et);
  if (!g.available) return [];
  const slant: EventMetric = { key: 'slantRange', label: 'Slant range', value: g.rangeKm, unit: 'km', precision: 3 };
  const ground = siteRange(site, g, 'ground-track');
  const track: EventMetric[] = typeof ground === 'number' ? [{ key: 'groundTrack', label: 'Ground-track distance', value: ground, unit: 'km', precision: 3 }] : [];
  const height = targetHeightKm(site, g);
  const extra: EventMetric[] = [
    { key: 'elevation', label: 'Center elevation', value: g.elevationDeg, unit: 'deg', precision: 3 },
    ...(height === undefined ? [] : [{ key: 'targetHeight', label: 'Target height above reference', value: height, unit: 'km', precision: 3 }]),
  ];
  return metric === 'slant-range' ? [slant, ...track, ...extra] : [...track, slant, ...extra];
}

function validateMetric(query: { params?: { metric?: string; site?: SurfacePointEndpoint } }): EventSearchFault | undefined {
  const metric = query.params?.metric;
  if (metric !== undefined && metric !== 'slant-range' && metric !== 'ground-track') return { code: 'invalid-params', message: 'Choose slant range or ground-track distance.' };
  if (metric === 'ground-track' && query.params?.site) {
    const why = groundTrackUnsupported(query.params.site);
    if (why) return { code: 'unavailable', message: why };
  }
  return undefined;
}

/** Closest (or farthest) approaches of a target to a fixed surface site. */
export const siteClosestApproachKind: EventKind<SiteClosestApproachParams> = {
  kind: 'site-closest-approach',
  label: 'Closest approach to a surface site',
  engine: 'site-analysis',
  description: 'Moments a spacecraft or body is nearest a fixed surface site — one result per pass — by 3D slant range from the physical site (default) or ground-track distance. Center-to-center distance is never substituted.',
  temporality: 'instant',
  roles: [{ role: 'target', label: 'Target' }],
  params: [
    SITE_PARAM,
    METRIC_PARAM,
    { kind: 'choice', key: 'scope', label: 'Find', default: 'local', options: [
      { value: 'local', label: 'Every local minimum (each pass)' },
      { value: 'global', label: 'Absolute extreme only (over searched coverage)' },
    ] },
    { kind: 'choice', key: 'extremum', label: 'Extremum', default: 'minimum', advanced: true, options: [
      { value: 'minimum', label: 'Closest' }, { value: 'maximum', label: 'Farthest' },
    ] },
    { kind: 'number', key: 'maxRangeKm', label: 'Max distance', unit: 'km', min: 0, required: false, help: 'Optional. Ignores approaches farther than this.' },
    TOLERANCE_PARAM,
  ],
  primaryRole: 'target',
  defaultStep: 60,
  defaultAbcorr: 'NONE',
  fixedAbcorr: 'NONE',
  resultNotice: 'Range does not imply visibility, pointing or access. Sampled at the step and refined to the tolerance; a pass shorter than about two steps can be missed.',
  preflight: preflightSite,
  validate: (query) => validateCommon(query) ?? validateTarget(query as ResolvedEventQuery<SiteClosestApproachParams>) ?? validateMetric(query)
    ?? (query.params?.maxRangeKm !== undefined && !(query.params.maxRangeKm > 0) ? { code: 'invalid-params', message: 'Max distance must be positive.' } : undefined),
  run: async (query, ctx) => {
    const site = siteOf(query), target = query.bodies.target!, metric = query.params?.metric ?? 'slant-range';
    const host = hostOf(ctx);
    const farthest = query.params?.extremum === 'maximum';
    const global = query.params?.scope === 'global';
    const pick = (g: SurfaceTargetGeometry) => siteRange(site, g, metric);
    const s = await survey(query, ctx, siteScalar(host, site, target, pick), siteScalarBatch(host, site, target, pick));
    const kind = farthest ? 'max' : 'min';
    let found = await findExtrema(s, kind);
    settleSurvey(s);
    found = found.filter(e => isCovered(s, e.et));
    // Stretch ends are taken after settling, so a stretch a refinement split has its new ends examined.
    if (global) found.push(...edgeExtrema(s, kind));
    reportCoverage(ctx, s);
    const max = query.params?.maxRangeKm;
    if (max !== undefined) found = found.filter(e => e.value <= max);
    if (global && found.length > 1) found = [found.reduce((a, b) => (farthest ? b.value > a.value : b.value < a.value) ? b : a)];
    // With gaps, the "absolute" extreme is only the best over what was searched.
    const partial = global && s.gaps.length > 0;
    const where = siteName(site);
    const events: GeometryEvent[] = [];
    const geo = await geometriesAt(host, site, target, found.map(e => e.et));
    for (const e of found) events.push({
      id: ctx.nextEventId(), queryId: query.id, kind: query.kind, temporality: 'instant' as const, et: e.et,
      bodies: { observer: site.point.bodyName, target },
      label: query.label ?? `${target} ${farthest ? 'farthest from' : 'closest to'} ${where}${partial ? ' (best over searched coverage)' : ''}`,
      ...(e.boundary ? { state: e.boundary === 'window' ? 'interval-boundary' : 'coverage-boundary' } : partial ? { state: 'best-over-coverage' } : {}),
      metrics: await rangeMetrics(geo, site, e.et, metric),
    });
    return events;
  },
};

/** Windows within (or beyond) a distance of a fixed surface site. */
export const siteRangeKind: EventKind<SiteRangeParams> = {
  kind: 'site-range',
  label: 'Distance from a surface site',
  engine: 'site-analysis',
  description: 'Windows when a target stays within (or beyond) a distance of a fixed surface site, with refined entry/exit times, duration and the extreme distance inside each window; or, for Exactly, the instants it crosses or touches that distance. An isolated touch of the threshold is reported as an instant.',
  roles: [{ role: 'target', label: 'Target' }],
  params: [
    SITE_PARAM,
    METRIC_PARAM,
    { kind: 'choice', key: 'relation', label: 'Condition', default: '<', options: [
      { value: '<', label: 'Within' }, { value: '>', label: 'Beyond' }, { value: '=', label: 'Exactly' },
    ] },
    { kind: 'number', key: 'distanceKm', label: 'Distance', unit: 'km', default: 1000, min: 0 },
    TOLERANCE_PARAM,
  ],
  primaryRole: 'target',
  defaultStep: 60,
  defaultAbcorr: 'NONE',
  fixedAbcorr: 'NONE',
  resultNotice: 'Range does not imply visibility, pointing or access. Sampled at the step and refined to the tolerance; a window shorter than about two steps can be missed.',
  preflight: preflightSite,
  validate: (query) => validateCommon(query) ?? validateTarget(query as ResolvedEventQuery<SiteRangeParams>) ?? validateMetric(query)
    ?? (query.params?.relation !== '<' && query.params?.relation !== '>' && query.params?.relation !== '=' ? { code: 'invalid-params', message: 'Choose within, beyond or exactly.' } : undefined)
    ?? (!(typeof query.params?.distanceKm === 'number' && query.params.distanceKm > 0 && Number.isFinite(query.params.distanceKm)) ? { code: 'invalid-params', message: 'Distance must be a positive number of km.' } : undefined),
  run: async (query, ctx) => {
    const site = siteOf(query), target = query.bodies.target!, metric = query.params?.metric ?? 'slant-range';
    const relation = query.params!.relation!, threshold = query.params!.distanceKm!;
    const host = hostOf(ctx);
    const pick = (g: SurfaceTargetGeometry) => siteRange(site, g, metric);
    const s = await survey(query, ctx, siteScalar(host, site, target, pick), siteScalarBatch(host, site, target, pick));
    const where = siteName(site);
    if (relation === '=') {
      // Exactly: the instants the distance crosses or touches the threshold, as for a body pair.
      const found = await findCrossings(s, threshold, 1e-3);
      // Refinement failures become gaps before anything is reported, and only
      // results inside what was actually searched survive.
      settleSurvey(s);
      reportCoverage(ctx, s);
      const covered = (et: number) => isCovered(s, et);
      const plateaus = found.plateaus.filter(p => covered(p.start) && covered(p.end));
      const onPlateau = (et: number) => plateaus.some(p => et >= p.start && et <= p.end);
      const label = query.label ?? `${target} at ${fmtKm(threshold)} of ${where}`;
      const instants = [
        ...found.crossings.filter(c => covered(c.et) && !onPlateau(c.et)).map(c => ({ et: c.et, state: c.direction === 'rising' ? 'receding' : 'approaching' })),
        ...found.tangencies.filter(t => covered(t.et) && !onPlateau(t.et)).map(t => ({ et: t.et, state: 'touch' })),
      ].sort((a, b) => a.et - b.et);
      const out: GeometryEvent[] = [];
      // Equal to the threshold over a stretch: one interval, not a touch or a miss.
      for (const p of plateaus) out.push({
        id: ctx.nextEventId(), queryId: query.id, kind: query.kind, temporality: 'interval', start: p.start, end: p.end,
        bodies: { observer: site.point.bodyName, target }, label, state: 'at-threshold',
        metrics: [{ key: 'threshold', label: 'Threshold', value: threshold, unit: 'km', precision: 3 }, { key: 'duration', label: 'Duration', value: p.end - p.start, unit: 's', precision: 1 }],
      });
      const geo = await geometriesAt(host, site, target, instants.map(i => i.et));
      for (const i of instants) out.push({
        id: ctx.nextEventId(), queryId: query.id, kind: query.kind, temporality: 'instant', et: i.et,
        bodies: { observer: site.point.bodyName, target }, label, state: i.state,
        metrics: [{ key: 'threshold', label: 'Threshold', value: threshold, unit: 'km', precision: 3 }, ...await rangeMetrics(geo, site, i.et, metric)],
      });
      return out;
    }
    // A turning point that stops within a metre of the threshold without crossing is an isolated touch.
    const { intervals, tangencies } = await levelSearch(s, threshold, relation, 1e-3);
    reportCoverage(ctx, s);
    const word = relation === '<' ? 'within' : 'beyond';
    const label = query.label ?? `${target} ${word} ${fmtKm(threshold)} of ${where}`;
    const events: GeometryEvent[] = [];
    for (const { window: w, extreme: best } of intervals) {
      events.push({
        id: ctx.nextEventId(), queryId: query.id, kind: query.kind, temporality: 'interval', start: w.start, end: w.end,
        bodies: { observer: site.point.bodyName, target }, label,
        state: w.startsAt !== 'crossing' && w.endsAt !== 'crossing' ? 'no-crossing' : w.startsAt !== 'crossing' ? `starts-at-${w.startsAt}` : w.endsAt !== 'crossing' ? `ends-at-${w.endsAt}` : 'crossings',
        metrics: [
          { key: 'threshold', label: 'Threshold', value: threshold, unit: 'km', precision: 3 },
          { key: 'duration', label: 'Duration', value: w.end - w.start, unit: 's', precision: 1 },
          ...(best ? [{ key: relation === '<' ? 'minRange' : 'maxRange', label: relation === '<' ? `Min ${metric === 'slant-range' ? 'slant range' : 'ground-track distance'}` : `Max ${metric === 'slant-range' ? 'slant range' : 'ground-track distance'}`, value: best.value, unit: 'km', precision: 3 }] : []),
        ],
      });
    }
    const geo = await geometriesAt(host, site, target, tangencies.map(t => t.et));
    for (const t of tangencies) {
      events.push({
        id: ctx.nextEventId(), queryId: query.id, kind: query.kind, temporality: 'instant', et: t.et,
        bodies: { observer: site.point.bodyName, target }, label: `${target} touches ${fmtKm(threshold)} of ${where}`, state: 'touch',
        metrics: await rangeMetrics(geo, site, t.et, metric),
      });
    }
    return events;
  },
  explainEmpty: async (query, ctx) => {
    const site = siteOf(query), target = query.bodies.target!, metric = query.params?.metric ?? 'slant-range';
    const host = hostOf(ctx), pick = (g: SurfaceTargetGeometry) => siteRange(site, g, metric);
    const s = await surveyScalar(siteScalar(host, site, target, pick), { window: query.window, step: query.step, signal: host.signal, batch: siteScalarBatch(host, site, target, pick) });
    const range = sampledRange(s);
    if (!range) return undefined;
    return `Over the searched window the sampled ${metric === 'slant-range' ? 'slant range' : 'ground-track distance'} runs ${fmtKm(range.min.value)} to ${fmtKm(range.max.value)}.`;
  },
};

function fmtKm(km: number): string {
  return km >= 1e4 ? `${Math.round(km).toLocaleString('en-US')} km` : `${Number(km.toPrecision(4))} km`;
}
function fmtLat(deg: number): string { return `${Math.abs(deg).toFixed(3)}°${deg < 0 ? 'S' : 'N'}`; }
function fmtLon(deg: number): string { return `${Math.abs(deg).toFixed(3)}°${deg < 0 ? 'W' : 'E'}`; }
function fmtSpan(start: number, end: number): string { return `ET ${start.toFixed(1)}–${end.toFixed(1)}`; }
