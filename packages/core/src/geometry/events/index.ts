export type {
  EtInterval,
  EtSeconds,
  EventMetric,
  EventParamSpec,
  EventParticipants,
  EventQuery,
  EventRole,
  EventRoleSpec,
  EventSearchFault,
  EventSearchFaultCode,
  EventSearchResult,
  EventTemporality,
  GeometryEvent,
  InstantEvent,
  IntervalEvent,
} from './types.js';
export {
  EVENT_ROLES,
  compareEvents,
  eventBodies,
  eventDuration,
  eventEnd,
  eventMidpoint,
  eventStart,
  isIntervalEvent,
} from './types.js';

export type {
  AngleMeasurement,
  Awaitable,
  CspiceWasmGeometryFinder,
  GeometryFinderProvider,
} from './provider.js';
export { angleBetween, cspiceWasmGeometryFinder } from './provider.js';

export type { EventKind, EventKindContext, ResolvedEventQuery } from './registry.js';
export { EventKindRegistry, defaultParams, requiredRoles } from './registry.js';

export type {
  AngleRelation,
  AngularSeparationParams,
  ClosestApproachParams,
  DistanceRangeParams,
  OccultationParams,
  OccultationState,
  HeightFindMode,
  PhaseAngleParams,
  SiteClosestApproachParams,
  SiteHorizonParams,
  SiteRangeParams,
} from './kinds/index.js';
export {
  BUILTIN_EVENT_KINDS,
  altitudeAt,
  angularSeparationKind,
  builtinEventKinds,
  closestApproachKind,
  distanceRangeKind,
  occultationKind,
  phaseAngleKind,
  rangeAt,
  rangeExtremum,
  rangeMetric,
  registerBuiltinEventKinds,
  HEIGHT_FIND_MODES,
  heightFindMode,
  siteClosestApproachKind,
  siteHorizonKind,
  siteRangeKind,
  siteSurveyBudgetFault,
} from './kinds/index.js';

export type { EventSearchOptions } from './search.js';
export { EventSearch, eventGeometry } from './search.js';

export type {
  CoverageAssessment,
  CoverageAssessmentOptions,
  CoverageSource,
  EventGeometryDependencies,
  EventGeometryVector,
  SpkSegmentInfo,
} from './coverage.js';
export { assessEventCoverage, windowOutsideCoverage } from './coverage.js';

export type { EventFocus, EventFocusAnchor, EventFocusTarget } from './focus.js';
export {
  applyEventFocus,
  eventNearest,
  eventOverlaps,
  eventTimelineSpan,
  focusForEvent,
} from './focus.js';

export type { EncounterClass } from './encounter.js';
export { classifyApproach, SPHERE_OF_INFLUENCE_KM } from './encounter.js';
