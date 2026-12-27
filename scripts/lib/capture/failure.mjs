/** Why a capture ended without a picture, and the exit code that says so (docs/capture.md). */
export const EXIT_CODES = { 'invalid-request': 2, unavailable: 3, 'timed-out': 4, 'draw-failed': 5, 'not-running': 7, 'queue-full': 7, interrupted: 130 };
/** A batch that ran, with some of its pictures not written. */
export const INCOMPLETE_BATCH = 6;

export class CaptureError extends Error {
  /** @param {keyof typeof EXIT_CODES} code @param {{kind: string, name: string, message: string}[]} [missing] */
  constructor(code, message, missing = []) {
    super(message);
    this.code = code;
    this.missing = missing;
  }

  get exitCode() { return EXIT_CODES[this.code]; }
}

export const invalid = message => new CaptureError('invalid-request', message);
/** Any error as a `CaptureError`. */
export const asFailure = err => (err instanceof CaptureError ? err : new CaptureError('draw-failed', (err?.message ?? String(err)).split('\n')[0]));
/** What a failure looks like on stdout and over the service's socket. */
export const failureResult = failure => ({ status: 'failed', error: { code: failure.code, message: failure.message, missing: failure.missing } });
