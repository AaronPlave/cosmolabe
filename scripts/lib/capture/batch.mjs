/** `capture.mjs batch`: many requests in one file, drawn one after another (docs/capture.md). */
import { stripAddresses } from './addresses.mjs';
import { asFailure, CaptureError, EXIT_CODES, failureResult, INCOMPLETE_BATCH, invalid } from './failure.mjs';
import { checkOutput, outputPaths } from './output.mjs';
import { checkOut, record, validateRequest } from './request.mjs';
import { CaptureSession } from './session.mjs';

const MAX_CAPTURES = 10_000;

/** Every entry checked, before any browser is started. Throws one error that names each bad entry. */
export function checkBatch(value, overwrite) {
  record(value, 'The batch', ['version', 'captures']);
  if (value.version !== 1) throw invalid(`Unsupported batch version ${JSON.stringify(value.version)}; this command reads version 1.`);
  if (!Array.isArray(value.captures) || !value.captures.length || value.captures.length > MAX_CAPTURES) throw invalid(`captures must be a list of 1 to ${MAX_CAPTURES} entries.`);
  const problems = [], entries = [], taken = new Map();
  value.captures.forEach((entry, index) => {
    try {
      const { out, request, fresh = false } = record(entry, 'The entry', ['out', 'request', 'fresh']);
      if (typeof fresh !== 'boolean') throw invalid('fresh must be true or false.');
      checkOut(out, 'out');
      const paths = outputPaths(out);
      if (taken.has(paths.sidecar)) throw invalid(`out: captures[${taken.get(paths.sidecar)}] writes the same files.`);
      taken.set(paths.sidecar, index);
      const checked = validateRequest(request);
      checkOutput(paths, overwrite);
      entries.push({ out, request: checked, fresh });
    } catch (err) {
      problems.push({ kind: 'request', name: `captures[${index}]`, message: asFailure(err).message });
    }
  });
  if (!problems.length) return entries;
  const more = problems.length > 1 ? ` (and ${problems.length - 1} more)` : '';
  throw new CaptureError('invalid-request', `Nothing was drawn. ${problems[0].name}: ${problems[0].message}${more}`, problems);
}

/**
 * @param {ReturnType<typeof checkBatch>} entries
 * @param {{ overwrite: boolean, stopOnFailure: boolean, signal: AbortSignal, log: (text: string) => void, print: (result: object) => void, limits?: object }} options
 * @returns {Promise<number>} the exit code
 */
export async function runBatch(entries, { overwrite, stopOnFailure, signal, log, print, limits }) {
  const session = new CaptureSession({ mode: 'batch', limits });
  let written = 0, failed = 0;
  try {
    for (const [index, { out, request, fresh }] of entries.entries()) {
      if (signal.aborted) break;
      try {
        const result = await session.take(request, { out, overwrite, fresh, signal, log: text => log(`[${index}] ${text}`) });
        written++;
        print({ index, ...result });
      } catch (err) {
        failed++;
        print({ index, ...stripAddresses(failureResult(asFailure(err))) });
        if (stopOnFailure) break;
      }
    }
  } finally {
    await session.close();
  }
  print({ summary: { captures: entries.length, written, failed, skipped: entries.length - written - failed } });
  if (signal.aborted) return EXIT_CODES.interrupted;
  return written === entries.length ? 0 : INCOMPLETE_BATCH;
}
