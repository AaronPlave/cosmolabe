import { EventKindRegistry } from '../registry.js';
import { closestApproachKind } from './closest-approach.js';
import { distanceRangeKind } from './distance-range.js';
import { angularSeparationKind } from './angular-separation.js';
import { phaseAngleKind } from './phase-angle.js';
import { occultationKind } from './occultation.js';
import { trajectoryExtremumKind } from './trajectory-extremum.js';
import { siteClosestApproachKind, siteHorizonKind, siteRangeKind } from './site.js';
export { trajectoryExtremumKind, HEIGHT_FIND_MODES, heightFindMode, type HeightFindMode } from './trajectory-extremum.js';

export type { ClosestApproachParams } from './closest-approach.js';
export { closestApproachKind } from './closest-approach.js';
export type { DistanceRangeParams } from './distance-range.js';
export { distanceRangeKind } from './distance-range.js';
export type { OccultationParams, OccultationState } from './occultation.js';
export { occultationKind } from './occultation.js';
export type { AngularSeparationParams } from './angular-separation.js';
export { angularSeparationKind } from './angular-separation.js';
export type { PhaseAngleParams } from './phase-angle.js';
export { phaseAngleKind } from './phase-angle.js';
export type { AngleRelation } from './angle-search.js';
export type { SiteClosestApproachParams, SiteHorizonParams, SiteRangeParams } from './site.js';
export { siteClosestApproachKind, siteHorizonKind, siteRangeKind, siteSurveyBudgetFault } from './site.js';
export { altitudeAt, rangeAt, rangeExtremum, rangeMetric } from './range-metrics.js';

/**
 * The event kinds Cosmolabe ships, in the order a picker should offer them.
 *
 * Distance searches use `gfdist`; eclipse/occultation uses `gfoclt`; angular
 * separation uses `gfsep` and phase angle `gfpa`. Future FOV and latitude-crossing
 * capabilities are further entries in this list, not further subsystems.
 */
export const BUILTIN_EVENT_KINDS = [closestApproachKind, distanceRangeKind, occultationKind, angularSeparationKind, phaseAngleKind, trajectoryExtremumKind, siteHorizonKind, siteClosestApproachKind, siteRangeKind] as const;

/** A registry holding the built-in kinds — the usual starting point. */
export function builtinEventKinds(): EventKindRegistry {
  return registerBuiltinEventKinds(new EventKindRegistry());
}

/** Adds the built-in kinds to an existing registry, e.g. beside app-specific ones. */
export function registerBuiltinEventKinds(registry: EventKindRegistry): EventKindRegistry {
  // Registered one by one rather than in a loop over BUILTIN_EVENT_KINDS: each
  // kind carries its own params type, and a loop would erase them all to a cast.
  registry.register(closestApproachKind);
  registry.register(distanceRangeKind);
  registry.register(occultationKind);
  registry.register(angularSeparationKind);
  registry.register(phaseAngleKind);
  registry.register(trajectoryExtremumKind);
  registry.register(siteHorizonKind);
  registry.register(siteClosestApproachKind);
  registry.register(siteRangeKind);
  return registry;
}
