/** `capture.mjs send`, `status` and `stop`: the other end of the service's socket. */
import { request as httpRequest } from 'node:http';
import { CaptureError } from './failure.mjs';
import { checkPrivate, socketPlace } from './socket.mjs';

const NOT_RUNNING = name => new CaptureError('not-running', `No capture service named ${JSON.stringify(name)} is running. Start one with: node scripts/capture.mjs serve${name === 'default' ? '' : ` --name ${name}`}`);

/** One call to the service. Throws the `CaptureError` it answers with, or that it is not running. */
export async function callService(name, method, path, { body, signal } = {}) {
  const place = socketPlace(name);
  try { checkPrivate(place.directory); } catch (err) { throw err.code === 'ENOENT' ? NOT_RUNNING(name) : err; }
  const value = await new Promise((done, fail) => {
    const request = httpRequest({ socketPath: place.path, method, path, agent: false, signal, headers: body ? { 'content-type': 'application/json' } : {} }, response => {
      const chunks = [];
      response.on('data', c => chunks.push(c)).on('error', fail).on('end', () => {
        try { done(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (err) { fail(err); }
      });
    });
    request.on('error', fail);
    request.end(body && JSON.stringify(body));
  }).catch(err => {
    if (signal?.aborted) throw signal.reason;
    if (['ENOENT', 'ECONNREFUSED'].includes(err.code)) throw NOT_RUNNING(name);
    throw new CaptureError('draw-failed', `The service ended before it answered: ${err.message}`);
  });
  if (value.status === 'failed') throw new CaptureError(value.error.code, value.error.message, value.error.missing);
  return value;
}
