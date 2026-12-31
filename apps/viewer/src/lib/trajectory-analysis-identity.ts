/** Shared event selection refuses stale numerical results, including timeline
 * and 3D marker clicks. Guards are local callbacks, never serialized. */
export type AnalysisResultGuard = (() => boolean) & {
  /** The run-wide part of the guard (scene, sources, item enabled), shared by
   * every result of one run, so a whole result list checks it once. */
  holds?: () => boolean;
};
export const analysisResultGuards = new Map<string, AnalysisResultGuard>();

/** One result's guard: its run still holds and the result is still listed. */
export function analysisResultGuard(holds: () => boolean, listed: () => boolean): AnalysisResultGuard {
  return Object.assign(() => holds() && listed(), { holds });
}

const idIndexes = new WeakMap<readonly { id: string }[], Map<string, number>>();
function indexOf(list: readonly { id: string }[]): Map<string, number> {
  let index = idIndexes.get(list);
  if (!index) {
    index = new Map(list.map((item, i) => [item.id, i]));
    idIndexes.set(list, index);
  }
  return index;
}

/** Whether a result list holds an id, without scanning the list each time:
 * thousands of guards each scanning thousands of results froze the viewer. */
export function listsId(list: readonly { id: string }[] | undefined, id: string): boolean {
  if (!list) return false;
  const at = indexOf(list).get(id);
  if (at !== undefined && list[at]?.id === id) return true;
  // A list changed in place: rebuild once and look again.
  const rebuilt = new Map(list.map((item, i) => [item.id, i]));
  idIndexes.set(list, rebuilt);
  const again = rebuilt.get(id);
  return again !== undefined && list[again]?.id === id;
}

/** Every measured result of a query is still current. A run's shared guard is
 * checked once rather than once per result, and each result's own listing is
 * true by construction because the list itself is being walked. */
export function measuredResultsCurrent(queryId: string, events: readonly { id: string; trajectoryAnalysis?: unknown; trajectoryInterval?: unknown }[]): boolean {
  const checked = new Set<() => boolean>();
  for (const event of events) {
    if (!(event.trajectoryAnalysis || event.trajectoryInterval)) continue;
    const guard = analysisResultGuards.get(`${queryId}/${event.id}`);
    if (!guard) return false;
    const run = guard.holds ?? guard;
    if (checked.has(run)) continue;
    if (!run()) return false;
    if (guard.holds) checked.add(run);
  }
  return true;
}
