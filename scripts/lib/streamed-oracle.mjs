/**
 * Is a streamed kernel set the same as the full stack it was made from? The full
 * stack is loaded into one CSPICE. Another holds only what the viewer's planner
 * asks for at each epoch, changed from one epoch to the next with the viewer's
 * own load and unload order. Every answer has to match to the last bit, and so
 * does every refusal (#410).
 */
import { createSpiceBindings } from 'cspice-wasm';
import { DEFAULT_RESIDENCY_POLICY, planResidency, reconcileOps } from '../../apps/viewer/src/lib/kernel-residency.ts';

/** A CSPICE that follows the planner. `read(kernel)` gives a manifest kernel's bytes. */
export async function streamedPool(manifest, read) {
  const spice = await createSpiceBindings();
  const byName = new Map(manifest.kernels.map(k => [k.name, k]));
  let loaded = [];
  return {
    spice,
    get loaded() { return loaded; },
    /** Hold what `et` needs: the required kernels, and those of the trail when `trail` is [seconds before, after]. */
    seek(et, trail) {
      const policy = trail ? { ...DEFAULT_RESIDENCY_POLICY, temporalByteBudget: Infinity, minPrefetchSeconds: 0, spkSpan: () => trail } : DEFAULT_RESIDENCY_POLICY;
      const target = planResidency(manifest, et, 0, new Set(), policy);
      const next = trail ? target.wanted : target.required;
      const { unload, furnish } = reconcileOps(loaded, next, n => byName.get(n).order);
      for (const n of unload) spice.unload(n);
      for (const n of furnish) spice.furnsh(n, read(byName.get(n)));
      loaded = next;
      return next.map(n => byName.get(n));
    },
  };
}

/** The answer, or the kind of refusal: a missing state or frame is a result too. */
export function answer(query) {
  try { return JSON.stringify(query()); } catch (error) { return `refused: ${error.shortMessage ?? error.message}`; }
}

/**
 * Compare at `epochs`, in the order given. `queries` are `[name, (spice, et) => value]`.
 * Returns counts and up to `limit` differences.
 */
export function compareAt(eager, pool, epochs, queries, limit = 20) {
  const differences = [];
  let answers = 0, refusals = 0, wrong = 0;
  for (const et of epochs) {
    pool.seek(et);
    for (const [name, query] of queries) {
      const want = answer(() => query(eager, et)), got = answer(() => query(pool.spice, et));
      answers++;
      if (want.startsWith('refused')) refusals++;
      if (want !== got && ++wrong <= limit) differences.push({ et, query: name, eager: want.slice(0, 200), streamed: got.slice(0, 200) });
    }
  }
  return { epochs: epochs.length, answers, refusals, wrong, differences };
}

/**
 * Compare the trail the viewer draws at each of `epochs`: `trailAt(et)` is
 * [seconds before, after], and the pool holds what the planner keeps for it.
 */
export function compareTrails(eager, pool, epochs, trailAt, [start, end], queries, points = 80, limit = 20) {
  const differences = [];
  let answers = 0, refusals = 0, wrong = 0;
  for (const et of epochs) {
    const [before, after] = trailAt(et);
    pool.seek(et, [before, after]);
    const from = Math.max(start, et - before), to = Math.min(end, et + after);
    for (let i = 0; i <= points; i++) for (const [name, query] of queries) {
      const at = i === points ? to : from + (to - from) * i / points;
      const want = answer(() => query(eager, at)), got = answer(() => query(pool.spice, at));
      answers++;
      if (want.startsWith('refused')) refusals++;
      if (want !== got && ++wrong <= limit) differences.push({ clock: et, et: at, query: name, eager: want.slice(0, 200), streamed: got.slice(0, 200) });
    }
  }
  return { epochs: epochs.length, answers, refusals, wrong, differences };
}

/** Epochs where a mistake would show: both sides of every kernel's edges and of pointing gaps, plus evenly spread ones. */
export function hardEpochs(manifest, [start, end], { spread = 400, gaps = 60 } = {}) {
  const out = [];
  for (const k of manifest.kernels) {
    if (k.residency === 'temporal') for (const [a, b] of k.coverage) for (const e of [a, b]) out.push(e - 1, e - 1e-3, e, e + 1e-3, e + 1);
    for (const c of k.ck ?? []) {
      const step = Math.max(1, Math.floor(c.windows.length / gaps));
      for (let i = 0; i < c.windows.length; i += step) for (const e of c.windows[i]) out.push(e - 0.5, e, e + 0.5);
      // Both long gaps and short ones: the middle of each sampled gap.
      for (let i = step; i < c.windows.length; i += step) out.push((c.windows[i - 1][1] + c.windows[i][0]) / 2);
    }
  }
  for (let i = 0; i < spread; i++) out.push(start + (end - start) * ((i + 0.5) * 0.6180339887498949 % 1));
  return [...new Set(out)].filter(et => et >= start && et <= end).sort((a, b) => a - b);
}
