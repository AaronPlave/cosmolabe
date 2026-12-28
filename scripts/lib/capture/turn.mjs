/** The time one picture has, and whatever ends it early. */
import { CaptureError } from './failure.mjs';

/**
 * @param {number} timeoutS counted from now
 * @param {AbortSignal} signal aborts with a `CaptureError` as its reason
 */
export function startTurn(timeoutS, signal) {
  const started = performance.now();
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(new CaptureError('timed-out', `Nothing was finished within ${timeoutS} s.`)), timeoutS * 1000);
  const interrupted = () => stop.abort(signal.reason);
  signal.addEventListener('abort', interrupted, { once: true });
  if (signal.aborted) interrupted();
  return {
    signal: stop.signal,
    fail: reason => stop.abort(reason),
    /** The work, or whatever ends it first. */
    until(work) {
      let onAbort;
      const ended = new Promise((_, fail) => {
        onAbort = () => fail(stop.signal.reason);
        if (stop.signal.aborted) onAbort();
        else stop.signal.addEventListener('abort', onAbort);
      });
      return Promise.race([work, ended]).finally(() => stop.signal.removeEventListener('abort', onAbort));
    },
    elapsedMs: () => performance.now() - started,
    /** The page gives up a little earlier than this process, so that it can still say what was missing. */
    pageBudgetMs: () => Math.max(0, timeoutS * 1000 - (performance.now() - started) - 1500),
    stopTimer: () => clearTimeout(timer),
    end() {
      clearTimeout(timer);
      signal.removeEventListener('abort', interrupted);
    },
  };
}
