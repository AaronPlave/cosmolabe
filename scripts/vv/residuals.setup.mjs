// Vitest setup for residuals.config.mjs. Replaces the three numeric matchers
// with ones that keep the same limits and also remember the value of largest
// magnitude, separately for every test and every `expect` line. The printed
// source line says which quantity was compared, and the test which unit it has.
//
// Not seen: `toBeGreaterThan`, `expect.closeTo`, and a test's own comparison
// unless it calls `globalThis.recordResidual(quantity, value, bound)`.
import { afterAll, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const worst = new Map();
const sources = new Map();

/** The line of the test file that made the current comparison. */
function callSite() {
  const frame = new Error().stack.split('\n').map((line) => /((?:file:\/\/)?\/[^()\s]+\.test\.ts)(?:\?[^:]*)?:(\d+):\d+/.exec(line)).find(Boolean);
  if (!frame) return { at: 'unknown line', text: '' };
  const path = frame[1].replace(/^file:\/\//, '');
  if (!sources.has(path)) sources.set(path, readFileSync(path, 'utf8').split('\n'));
  return { at: `${relative(ROOT, path)}:${frame[2]}`, text: sources.get(path)[frame[2] - 1]?.trim() ?? '' };
}

function record(test, quantity, bound, value) {
  // As vitest's own matchers do, rather than let null or a string compare.
  if (typeof value !== 'number') throw new TypeError(`expected a number, received ${typeof value}`);
  const { at, text } = callSite();
  const key = [test, at, quantity ?? text, bound].join('\n');
  const seen = worst.get(key) ?? { test, at, quantity: quantity ?? text, bound, max: 0, n: 0 };
  if (Math.abs(value) > Math.abs(seen.max) || Number.isNaN(value)) seen.max = value;
  seen.n++;
  worst.set(key, seen);
}

globalThis.recordResidual = (quantity, value, bound) =>
  record(expect.getState().currentTestName, quantity, `<= ${bound}`, value);

expect.extend({
  toBeLessThan(value, bound) {
    record(this.currentTestName, undefined, `< ${bound}`, value);
    return { pass: value < bound, message: () => `expected ${value} to be less than ${bound}` };
  },
  toBeLessThanOrEqual(value, bound) {
    record(this.currentTestName, undefined, `<= ${bound}`, value);
    return { pass: value <= bound, message: () => `expected ${value} to be at most ${bound}` };
  },
  toBeCloseTo(value, expected, digits = 2) {
    const error = value === expected ? 0 : Math.abs(value - expected);
    const bound = 10 ** -digits / 2;
    record(this.currentTestName, undefined, `error < ${bound}`, error);
    return { pass: error < bound, message: () => `expected ${value} to be within ${bound} of ${expected}` };
  },
});

afterAll(() => {
  const rows = [...worst.values()].map(({ test, at, quantity, bound, max, n }) =>
    `worst ${max.toPrecision(4)} of ${n} | ${bound} | ${quantity}\n    ${test}\n    ${at}`);
  if (rows.length) console.info(rows.join('\n'));
});
