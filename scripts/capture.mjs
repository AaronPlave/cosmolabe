#!/usr/bin/env node
/**
 * Save scenes and synthetic instrument exposures as pictures (docs/capture.md).
 * Stdout is one JSON object, or one per line where there are several; progress
 * goes to stderr; the exit code says what happened.
 */
import { resolve } from 'node:path';
import { checkBatch, runBatch } from './lib/capture/batch.mjs';
import { callService } from './lib/capture/client.mjs';
import { asFailure, CaptureError, failureResult } from './lib/capture/failure.mjs';
import { parseCommand, USAGE } from './lib/capture/request.mjs';
import { capture, stripAddresses } from './lib/capture/run.mjs';
import { exitCodeOf, serve } from './lib/capture/service.mjs';

const started = performance.now();
const log = text => process.stderr.write(`[${((performance.now() - started) / 1000).toFixed(1)}s] ${stripAddresses(text)}\n`);
const print = result => process.stdout.write(`${JSON.stringify(result)}\n`);
/** Exit once stdout has taken everything. */
const exit = code => process.stdout.write('', () => process.exit(code));
const finish = (result, code) => process.stdout.write(`${JSON.stringify(result, null, 2)}\n`, () => process.exit(code));

const interruption = new AbortController();
const { signal } = interruption;
for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(name, () => interruption.abort(new CaptureError('interrupted', `Stopped by ${name}.`)));
}

try {
  const { command, request, out, overwrite, ...rest } = parseCommand(process.argv.slice(2));
  switch (command) {
    case 'help':
      process.stderr.write(`${USAGE}\n`);
      process.exit(0);
      break;
    case 'validate':
      finish({ status: 'valid', request: stripAddresses(request) }, 0);
      break;
    case 'batch':
      exit(await runBatch(checkBatch(rest.batch, overwrite), { overwrite, stopOnFailure: rest.stopOnFailure, signal, log, print }));
      break;
    case 'serve':
      await serve({ ...rest, signal, log, ready: print });
      exit(exitCodeOf(signal));
      break;
    case 'send':
      finish(await callService(rest.name, 'POST', '/captures', { signal, body: { out: resolve(out), request, overwrite, cwd: process.cwd() } }), 0);
      break;
    case 'status':
      finish(await callService(rest.name, 'GET', '/status', { signal }), 0);
      break;
    case 'stop':
      finish(await callService(rest.name, 'POST', '/stop', { signal }), 0);
      break;
    default:
      finish(await capture(request, { out, overwrite, signal, log }), 0);
  }
} catch (err) {
  const failure = asFailure(err);
  finish(stripAddresses(failureResult(failure)), failure.exitCode);
}
