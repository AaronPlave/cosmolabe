/**
 * Which attitude (CK) structures a SPICE frame is defined through, read from
 * the catalog's text frame kernels (#471): so streamed analysis furnishes the
 * CK a site's body-fixed frame needs, and only that, rather than none (and a
 * frame that cannot be oriented) or a mission's whole attitude history.
 *
 * Follows SPICE's frame definitions: a CK frame (class 3) needs its class ID's
 * CK; a TK frame (class 4) needs whatever its relative frame needs; PCK,
 * inertial and built-in frames need no CK. A dynamic frame (class 5) is not
 * resolved here and is reported as such.
 */
import type { KernelManifest } from './kernel-residency';

export type KernelPool = Map<string, (number | string)[]>;

/** The `\begindata` assignments of a text kernel (`=` and `+=`), keyed by upper-cased name. */
export function parseTextKernel(text: string, pool: KernelPool = new Map()): KernelPool {
  let data = false;
  const blocks: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (t === '\\begindata') { data = true; continue; }
    if (t === '\\begintext') { data = false; continue; }
    if (data) blocks.push(line);
  }
  const body = blocks.join('\n');
  const assignment = /([A-Za-z0-9_\-+./:]+)\s*(\+?=)\s*(\([^)]*\)|'(?:[^']|'')*'|[^\s()]+)/g;
  for (let m: RegExpExecArray | null; (m = assignment.exec(body));) {
    const [, rawName, op, rawValue] = m;
    const name = rawName.toUpperCase();
    const inner = rawValue.startsWith('(') ? rawValue.slice(1, -1) : rawValue;
    const values: (number | string)[] = [];
    for (const v of inner.match(/'(?:[^']|'')*'|[^\s,]+/g) ?? []) {
      if (v.startsWith("'")) values.push(v.slice(1, -1).replace(/''/g, "'"));
      else { const n = Number(v.replace(/[dD]/, 'e')); values.push(Number.isFinite(n) ? n : v); }
    }
    pool.set(name, op === '+=' ? [...pool.get(name) ?? [], ...values] : values);
  }
  return pool;
}

/**
 * CK structure IDs `frame` is defined through, or why that cannot be told.
 * A frame the pool does not define (a built-in or PCK body frame) needs none.
 */
export function frameAttitudeStructures(pool: KernelPool, frame: string): { structures: number[] } | { unsupported: string } {
  const structures = new Set<number>();
  const seen = new Set<string>();
  let current: number | string = frame;
  for (let depth = 0; depth < 32; depth++) {
    const id: number = typeof current === 'number' ? current : Number(pool.get(`FRAME_${String(current).toUpperCase()}`)?.[0]);
    if (!Number.isFinite(id)) return { structures: [...structures] };
    if (seen.has(String(id))) return { unsupported: `${frame}'s frame definitions form a cycle.` };
    seen.add(String(id));
    const cls = Number(pool.get(`FRAME_${id}_CLASS`)?.[0]);
    const classId = Number(pool.get(`FRAME_${id}_CLASS_ID`)?.[0]);
    if (cls === 3) {
      if (!Number.isFinite(classId)) return { unsupported: `${frame} is a CK frame with no structure ID.` };
      structures.add(classId);
      // A CK segment's reference frame is not known before the CK is read; CK frames are
      // almost always stated relative to an inertial frame.
      return { structures: [...structures] };
    }
    if (cls === 4) {
      const relative: number | string | undefined = pool.get(`TKFRAME_${id}_RELATIVE`)?.[0] ?? pool.get(`TKFRAME_${String(current).toUpperCase()}_RELATIVE`)?.[0];
      if (relative === undefined) return { unsupported: `${frame} is a TK frame with no relative frame.` };
      current = relative;
      continue;
    }
    if (cls === 5) return { unsupported: `${frame} is a dynamic frame, which streamed site analysis does not resolve.` };
    return { structures: [...structures] };
  }
  return { unsupported: `${frame}'s frame chain is too deep.` };
}

/** The pool of the manifest's baseline text frame kernels, fetched once per manifest. */
const pools = new WeakMap<KernelManifest, Promise<KernelPool>>();
export function manifestFramePool(manifest: KernelManifest, manifestUrl: string, fetchText: (url: string) => Promise<string>): Promise<KernelPool> {
  let pool = pools.get(manifest);
  if (!pool) {
    pool = (async () => {
      const out: KernelPool = new Map();
      for (const k of manifest.kernels) {
        if (k.residency === 'temporal' || k.kind !== 'FK') continue;
        parseTextKernel(await fetchText(new URL(k.url, manifestUrl).href), out);
      }
      return out;
    })();
    pools.set(manifest, pool);
    pool.catch(() => pools.delete(manifest));
  }
  return pool;
}

/**
 * Whether `from` is fixed relative to `to` by its frame definitions alone: a
 * chain of TK (class 4) frames, each relative to the next, reaching `to`.
 * Such a relation holds at every epoch, kernels or not.
 */
export function fixedTkRelation(pool: KernelPool, from: string, to: string): boolean {
  const key = (f: number | string) => String(f).toUpperCase();
  const idOf = (f: number | string): number => typeof f === 'number' ? f : Number(pool.get(`FRAME_${key(f)}`)?.[0]);
  const target = key(to), targetId = idOf(to);
  let current: number | string = from;
  for (let depth = 0; depth < 32; depth++) {
    if (key(current) === target || (Number.isFinite(targetId) && idOf(current) === targetId)) return depth > 0;
    const id = idOf(current);
    if (!Number.isFinite(id) || Number(pool.get(`FRAME_${id}_CLASS`)?.[0]) !== 4) return false;
    const relative: number | string | undefined = pool.get(`TKFRAME_${id}_RELATIVE`)?.[0] ?? pool.get(`TKFRAME_${key(current)}_RELATIVE`)?.[0];
    if (relative === undefined) return false;
    current = relative;
  }
  return false;
}
