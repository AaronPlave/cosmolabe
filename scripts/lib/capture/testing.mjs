/** What the browser checks of the capture command share: running it as a host would, and comparing pictures. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import sharp from 'sharp';

/** Processes carrying `mark` in their environment: this capture's, whoever their parent is now. */
export function processesOf(mark) {
  if (process.platform !== 'linux') return [];
  return readdirSync('/proc').filter(pid => /^\d+$/.test(pid)).filter(pid => {
    try { return readFileSync(`/proc/${pid}/environ`, 'latin1').includes(mark); } catch { return false; }
  }).map(Number);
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
    let stdout = '', stderr = '', acted = false;
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => {
      stderr += d;
      if (during && !acted && when.test(stderr)) { acted = true; during(child, mark); }
    });
    child.on('error', fail);
    child.on('close', async code => {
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
