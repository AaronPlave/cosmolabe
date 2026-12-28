/**
 * Where a service listens: a Unix socket in a folder only this account can
 * open. The folder does not depend on the environment, so that a service is
 * found from any shell, and it is short because socket paths may have no more
 * than 103 bytes on macOS.
 */
import { lstatSync, mkdirSync, openSync, closeSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { CaptureError, invalid } from './failure.mjs';

const STARTING_MS = 10_000;

export function socketPlace(name) {
  if (process.platform === 'win32') throw invalid('The capture service runs on Linux and macOS. On Windows, use batch.');
  if (!/^[\w-]{1,32}$/.test(name)) throw invalid('--name takes 1 to 32 letters, digits, - and _.');
  const directory = `/tmp/cosmolabe-${process.getuid()}`;
  return { directory, path: `${directory}/${name}.sock` };
}

/** Refuse a folder that another account owns, can read or has replaced with a link. */
export function checkPrivate(directory) {
  const at = lstatSync(directory);
  if (!at.isDirectory() || at.uid !== process.getuid() || (at.mode & 0o077) !== 0) {
    throw new CaptureError('invalid-request', `${directory} must be a folder that only your account can open (mode 700). It is not, so no service is started or used there.`);
  }
}

/** Whether something answers on the socket. */
export const answers = path => new Promise((done, fail) => {
  const socket = connect(path);
  socket.once('connect', () => { socket.destroy(); done(true); });
  socket.once('error', err => (['ECONNREFUSED', 'ENOENT'].includes(err.code) ? done(false) : fail(err)));
});

/**
 * Listen on the service's socket. One left by a service that was killed is
 * removed, but only once nothing answers on it.
 */
export async function listenPrivately(server, { directory, path }) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  checkPrivate(directory);
  // Between "nothing answers" and "listening", a second service could take the first one's socket away.
  const lock = `${path}.starting`;
  try {
    closeSync(openSync(lock, 'wx', 0o600));
  } catch (err) {
    if (err.code !== 'EEXIST' || Date.now() - lstatSync(lock).mtimeMs < STARTING_MS) throw invalid('Another service of this name is starting.');
  }
  try {
    if (await answers(path)) throw invalid('A service of this name is already running. Give this one another --name, or stop that one.');
    rmSync(path, { force: true });
    const mask = process.umask(0o177);
    try {
      await new Promise((done, fail) => { server.once('error', fail); server.listen(path, () => { server.off('error', fail); done(); }); });
    } finally { process.umask(mask); }
  } finally {
    rmSync(lock, { force: true });
  }
}
