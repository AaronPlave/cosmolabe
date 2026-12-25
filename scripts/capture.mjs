#!/usr/bin/env node
/**
 * Save a scene or a synthetic instrument exposure as a picture (docs/capture.md).
 * Stdout is one JSON object; progress goes to stderr; the exit code says what happened.
 */
import { CaptureError } from './lib/capture/failure.mjs';
import { parseCommand, USAGE } from './lib/capture/request.mjs';
import { capture, stripAddresses } from './lib/capture/run.mjs';

const started = performance.now();
const log = text => process.stderr.write(`[${((performance.now() - started) / 1000).toFixed(1)}s] ${stripAddresses(text)}\n`);
const finish = (result, code) => process.stdout.write(`${JSON.stringify(result, null, 2)}\n`, () => process.exit(code));

const interruption = new AbortController();
for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(name, () => interruption.abort(new CaptureError('interrupted', `Stopped by ${name}.`)));
}

try {
  const { command, request, out, overwrite } = parseCommand(process.argv.slice(2));
  if (command === 'help') {
    process.stderr.write(`${USAGE}\n`);
    process.exit(0);
  }
  if (command === 'validate') finish({ status: 'valid', request: stripAddresses(request) }, 0);
  else finish(await capture(request, { out, overwrite, signal: interruption.signal, log }), 0);
} catch (err) {
  const failure = err instanceof CaptureError ? err : new CaptureError('draw-failed', err?.message ?? String(err));
  finish({ status: 'failed', error: { code: failure.code, message: stripAddresses(failure.message), missing: failure.missing } }, failure.exitCode);
}
