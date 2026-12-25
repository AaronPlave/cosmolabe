/**
 * One cancellable record-navigation operation for the whole timeline (#344
 * re-review): a step past a window-limited track's loaded span asks its
 * provider and can take a while. Every path (keys, the collapsed dock, the
 * expanded navigator, a host) runs through `runTimelineStep`, so there is one
 * generation, one busy state and one message, and a late answer never moves
 * the clock after something newer:
 *
 * - a newer step supersedes the older one;
 * - choosing or stepping to a record, focusing another track, a seek or a
 *   catalog change supersede it (`supersedeTimelineStep`);
 * - the provider's result is applied only while its signal is live, and the
 *   adapter checks the signal before it selects or seeks.
 */

export const timelineStep = $state({
  /** A provider step is in flight. */
  busy: false,
  /** The track it is on. */
  trackId: null as string | null,
  /** The clock when it started: a different clock means something newer. */
  startEt: null as number | null,
  /** The last outcome worth saying (no earlier record, a failure); null once cleared. */
  message: null as string | null,
  generation: 0,
});

let controller: AbortController | null = null;

/** Cancel the step in flight, if any; its result will be ignored. */
export function supersedeTimelineStep(): void {
  if (!controller) return;
  controller.abort();
  controller = null;
  timelineStep.busy = false;
  timelineStep.trackId = null;
  timelineStep.startEt = null;
}

export function clearTimelineStepMessage(): void {
  timelineStep.message = null;
}

/**
 * Run one provider step. `step` gets the signal and resolves true when it
 * found and applied a record, false when there is none that way.
 */
export async function runTimelineStep(
  trackId: string,
  startEt: number,
  step: (signal: AbortSignal) => Promise<boolean>,
  words: { none: string; failed: (e: unknown) => string },
): Promise<boolean> {
  supersedeTimelineStep();
  const current = controller = new AbortController();
  const generation = ++timelineStep.generation;
  timelineStep.busy = true;
  timelineStep.trackId = trackId;
  timelineStep.startEt = startEt;
  timelineStep.message = null;
  const live = () => !current.signal.aborted && generation === timelineStep.generation;
  try {
    const found = await step(current.signal);
    if (live() && !found) timelineStep.message = words.none;
    return live() && found;
  } catch (e) {
    if (live()) timelineStep.message = words.failed(e);
    return false;
  } finally {
    if (controller === current) {
      controller = null;
      timelineStep.busy = false;
      timelineStep.trackId = null;
      timelineStep.startEt = null;
    }
  }
}
