// Vitest setup for residuals.config.mjs. Replaces the three numeric matchers
// with ones that keep the same limits and also remember the value of largest
// magnitude that each test compared. Asymmetric matchers (`expect.closeTo`) and
// tests with their own comparison are not seen.
import { afterAll, expect } from 'vitest';

const worst = new Map();
function record(state, bound, value) {
  // As vitest's own matchers do, rather than let null or a string compare.
  if (typeof value !== 'number') throw new TypeError(`expected a number, received ${typeof value}`);
  const key = `${state.currentTestName} | ${bound}`;
  const seen = worst.get(key) ?? { max: 0, n: 0 };
  const max = Math.abs(value) > Math.abs(seen.max) || Number.isNaN(value) ? value : seen.max;
  worst.set(key, { max, n: seen.n + 1 });
}

expect.extend({
  toBeLessThan(value, bound) {
    record(this, `< ${bound}`, value);
    return { pass: value < bound, message: () => `expected ${value} to be less than ${bound}` };
  },
  toBeLessThanOrEqual(value, bound) {
    record(this, `<= ${bound}`, value);
    return { pass: value <= bound, message: () => `expected ${value} to be at most ${bound}` };
  },
  toBeCloseTo(value, expected, digits = 2) {
    const error = value === expected ? 0 : Math.abs(value - expected);
    const bound = 10 ** -digits / 2;
    record(this, `error < ${bound}`, error);
    return { pass: error < bound, message: () => `expected ${value} to be within ${bound} of ${expected}` };
  },
});

afterAll(() => {
  const rows = [...worst].map(([key, { max, n }]) => `${key} | worst ${max.toPrecision(4)} of ${n}`);
  if (rows.length) console.info(rows.join('\n'));
});
