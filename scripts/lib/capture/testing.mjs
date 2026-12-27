/** What the browser checks of the capture command share: running it as a host would, and comparing pictures. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import sharp from 'sharp';

/** Of each mark, the processes seen so far, by when they started: a number may be given to another later. */
const seen = new Map();
/** Parent and start of a process, or null when it has ended. */
function processOf(pid) {
  try {
    const [state, parent, ...rest] = readFileSync(`/proc/${pid}/stat`, 'latin1').replace(/^.*\) /s, '').split(' ');
    return state === 'Z' || state === 'X' ? null : { parent: Number(parent), start: rest[17] };
  } catch { return null; }
}
/**
 * The processes with `mark` in their environment, their descendants, and any of those seen before that still run.
 * Chromium's own children overwrite their environment, and outlive their parent without its number.
 */
export function processesOf(mark) {
  if (process.platform !== 'linux') return [];
  const known = seen.get(mark) ?? seen.set(mark, new Map()).get(mark);
  const all = new Map(readdirSync('/proc').filter(pid => /^\d+$/.test(pid)).map(pid => [Number(pid), processOf(pid)]).filter(([, p]) => p));
  for (const [pid, start] of known) if (all.get(pid)?.start !== start) known.delete(pid);
  const add = pid => { known.set(pid, all.get(pid).start); };
  for (const pid of all.keys()) try { if (readFileSync(`/proc/${pid}/environ`, 'latin1').includes(mark)) add(pid); } catch { /* it has ended */ }
  for (let size = -1; size !== known.size;) {
    size = known.size;
    for (const [pid, { parent }] of all) if (known.has(parent)) add(pid);
  }
  return [...known.keys()];
}
/** Keep looking, so that what a mark starts is known also once its parent has ended. Returns what stops it. */
export function follow(mark) {
  const timer = setInterval(() => processesOf(mark), 250);
  return () => clearInterval(timer);
}
export const executable = pid => { try { return readlinkSync(`/proc/${pid}/exe`); } catch { return ''; } };
export const gone = async mark => {
  for (let i = 0; i < 40; i++) {
    if (!processesOf(mark).length) return true;
    await new Promise(done => setTimeout(done, 50));
  }
  return false;
};

/** Run the command as a host would. `during(child, mark)` runs once stderr matches `when`. */
export function run(args, { input, when, during } = {}) {
  const mark = `COSMOLABE_CAPTURE_TEST=${randomUUID()}`;
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ['scripts/capture.mjs', ...args], { env: { ...process.env, COSMOLABE_CAPTURE_TEST: mark.split('=')[1] } });
    const unfollow = follow(mark);
    let stdout = '', stderr = '', acted = false;
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => {
      stderr += d;
      if (during && !acted && when.test(stderr)) { acted = true; during(child, mark); }
    });
    child.on('error', err => { unfollow(); fail(err); });
    child.on('close', async code => {
      unfollow();
      let json = null;
      try { json = JSON.parse(stdout); } catch { /* reported by the caller's assertions */ }
      done({ code, json, stdout, stderr, clean: await gone(mark) });
    });
    child.stdin.end(input ?? '');
  });
}

export async function pixels(png) {
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}
/** Largest channel difference, and the share of pixels that differ by more than 2. */
export function difference(a, b) {
  assert.deepEqual([a.width, a.height], [b.width, b.height]);
  let max = 0, changed = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    const d = Math.max(Math.abs(a.data[i] - b.data[i]), Math.abs(a.data[i + 1] - b.data[i + 1]), Math.abs(a.data[i + 2] - b.data[i + 2]));
    max = Math.max(max, d);
    if (d > 2) changed++;
  }
  return { max, changed: changed / (a.width * a.height) };
}
