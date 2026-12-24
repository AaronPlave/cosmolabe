/**
 * Which CK structures a SPICE frame's orientation depends on, read from the
 * catalog's text frame kernels. Two consumers, with two resolvers:
 *
 * - **Streamed playback** (#457, `FrameDependencies`): so a streamed scene
 *   furnishes only the attitude kernels its active consumers need. Resolved
 *   conservatively, with the coverage manifest's CK reference frames:
 *   inertial and PCK (body-fixed) frames need no CK; a CK frame (class 3)
 *   needs its structure and whatever its segments are relative to,
 *   recursively; a TK frame (class 4) needs whatever its RELATIVE frame needs;
 *   anything the resolver cannot follow (a dynamic frame, a CK structure whose
 *   reference frames the manifest does not record, an unknown name) needs
 *   *every* CK, and the caller falls back to the full attitude working set.
 * - **Streamed site analysis** (#471, `frameAttitudeStructures`): so analysis
 *   furnishes the CK a site's body-fixed frame needs, and only that, rather
 *   than none (and a frame that cannot be oriented) or a mission's whole
 *   attitude history. A CK frame needs its class ID's CK; a TK frame needs
 *   whatever its relative frame needs; PCK, inertial and built-in frames need
 *   no CK. A dynamic frame (class 5) is reported as unsupported.
 */
import type { KernelManifest } from './kernel-residency';

/** Assignments in a text kernel's data sections: `NAME = value` or `NAME = ( values )`; `+=` appends. */
export function parseTextKernelData(text: string, into = new Map<string, (string | number)[]>()): Map<string, (string | number)[]> {
  if (!/^KPL\//.test(text)) return into;
  for (const section of text.split(/\\begindata/i).slice(1)) {
    const data = section.split(/\\begintext/i)[0]!;
    const re = /([A-Za-z0-9_\-+.]+)\s*(\+?=)\s*(\([^)]*\)|'(?:[^']|'')*'|[^\s]+)/g;
    for (const m of data.matchAll(re)) {
      const name = m[1]!.toUpperCase();
      const values = [...m[3]!.matchAll(/'((?:[^']|'')*)'|([^\s(),']+)/g)].map((v) =>
        v[1] !== undefined ? v[1].replace(/''/g, "'") : Number(v[2]!.replace(/[dD]/, 'e')));
      into.set(name, m[2] === '+=' ? [...(into.get(name) ?? []), ...values] : values);
    }
  }
  return into;
}

/** Built-in SPICE inertial frames (codes 1-21) and the IAU_ PCK family resolve without any CK. */
const BUILTIN_INERTIAL = new Set(['J2000', 'B1950', 'FK4', 'DE-118', 'DE-96', 'DE-102', 'DE-108', 'DE-111', 'DE-114', 'DE-122',
  'DE-125', 'DE-130', 'GALACTIC', 'DE-200', 'DE-202', 'MARSIAU', 'ECLIPJ2000', 'ECLIPB1950', 'DE-140', 'DE-142', 'DE-143', 'ICRF']);

export interface CkStructureRefs {
  /** Reference frame codes of the CK segments for a structure id; undefined when not recorded. */
  refsOf(structure: number): readonly number[] | undefined;
  /** Whether any manifest kernel carries this structure. */
  has(structure: number): boolean;
}

export class FrameDependencies {
  private readonly cache = new Map<string, ReadonlySet<number> | null>();

  constructor(
    private readonly pool: ReadonlyMap<string, readonly (string | number)[]>,
    private readonly cks: CkStructureRefs,
    /** CSPICE's own name lookup, for built-in frames the text kernels do not define. */
    private readonly namfrm?: (name: string) => number,
  ) {}

  private value(key: string): string | number | undefined {
    return this.pool.get(key.toUpperCase())?.[0];
  }

  private codeOf(name: string): number | undefined {
    const code = this.value(`FRAME_${name}`);
    if (typeof code === 'number') return code;
    const builtin = this.namfrm?.(name);
    return builtin ? builtin : undefined;
  }

  private nameOf(code: number): string | undefined {
    const name = this.value(`FRAME_${code}_NAME`);
    return typeof name === 'string' ? name.toUpperCase() : undefined;
  }

  /** CK structures `frame` depends on; null when every CK must be assumed. */
  structures(frame: string): ReadonlySet<number> | null {
    const key = frame.trim().toUpperCase();
    if (!this.cache.has(key)) this.cache.set(key, this.resolve(key, new Set()));
    return this.cache.get(key)!;
  }

  /** Union for several frames; null if any of them is unresolved. */
  union(frames: readonly string[]): ReadonlySet<number> | null {
    const out = new Set<number>();
    for (const f of frames) {
      const s = this.structures(f);
      if (!s) return null;
      for (const id of s) out.add(id);
    }
    return out;
  }

  private resolve(name: string, seen: Set<string>): Set<number> | null {
    if (BUILTIN_INERTIAL.has(name) || name.startsWith('IAU_')) return new Set();
    if (seen.has(name)) return null;
    seen.add(name);
    const code = this.codeOf(name);
    if (code === undefined) return null;
    const cls = this.value(`FRAME_${code}_CLASS`);
    if (cls === undefined) {
      // Built in but not defined in a text kernel: inertial (1-21) or a PCK frame.
      return code > 0 && code < 100_000 ? new Set() : null;
    }
    if (cls === 1 || cls === 2) return new Set();
    if (cls === 3) {
      const id = Number(this.value(`FRAME_${code}_CLASS_ID`) ?? code);
      const out = new Set<number>([id]);
      if (!this.cks.has(id)) return out;
      const refs = this.cks.refsOf(id);
      if (!refs) return null;
      for (const ref of refs) {
        const parent = this.nameOf(ref) ?? (BUILTIN_CODES.get(ref));
        if (!parent) return null;
        const deps = this.resolve(parent, new Set(seen));
        if (!deps) return null;
        for (const d of deps) out.add(d);
      }
      return out;
    }
    if (cls === 4) {
      const relative = this.value(`TKFRAME_${code}_RELATIVE`) ?? this.value(`TKFRAME_${name}_RELATIVE`);
      if (typeof relative !== 'string') return null;
      return this.resolve(relative.toUpperCase(), seen);
    }
    return null;
  }
}

/** Codes of the built-in inertial frames a CK segment may be relative to. */
const BUILTIN_CODES = new Map<number, string>([[1, 'J2000'], [2, 'B1950'], [3, 'FK4'], [17, 'ECLIPJ2000'], [18, 'ECLIPB1950']]);

/** Structure refs from a coverage manifest's CK entries (`ck: [{ id, refs }]`). */
export function manifestCkRefs(kernels: readonly { kind: string; ck?: readonly { id: number; refs?: readonly number[] }[] }[]): CkStructureRefs {
  const refs = new Map<number, Set<number> | null>();
  for (const k of kernels) {
    if (k.kind !== 'CK') continue;
    for (const c of k.ck ?? []) {
      const known = refs.get(c.id);
      if (!c.refs) refs.set(c.id, null);
      else if (known !== null) refs.set(c.id, new Set([...(known ?? []), ...c.refs]));
    }
  }
  return {
    has: (id) => refs.has(id),
    refsOf: (id) => {
      const r = refs.get(id);
      return r ? [...r] : undefined;
    },
  };
}

export { ckKernelWanted } from './kernel-residency';

// Streamed site analysis (#471).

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
