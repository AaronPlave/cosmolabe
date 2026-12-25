/** Why a capture ended without a picture, and the exit code that says so (docs/capture.md). */
export const EXIT_CODES = { 'invalid-request': 2, unavailable: 3, 'timed-out': 4, 'draw-failed': 5, interrupted: 130 };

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
