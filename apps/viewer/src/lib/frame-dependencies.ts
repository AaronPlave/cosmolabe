/**
 * Which CK structures a frame's orientation depends on (#457), so a streamed
 * scene furnishes only the attitude kernels its active consumers need.
 *
 * Resolved conservatively from the text kernels' frame definitions and the
 * coverage manifest's CK reference frames:
 *
 * - inertial and PCK (body-fixed) frames need no CK;
 * - a CK frame (class 3) needs its structure and whatever its segments are
 *   relative to, recursively;
 * - a TK frame (class 4) needs whatever its RELATIVE frame needs;
 * - anything the resolver cannot follow (a dynamic frame, a CK structure whose
 *   reference frames the manifest does not record, an unknown name) needs
 *   *every* CK: the caller falls back to the full attitude working set.
 */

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

/** Whether a manifest CK kernel can answer for any of `structures` (null: all are wanted). */
export function ckKernelWanted(k: { kind: string; ck?: readonly { id: number }[] }, structures: ReadonlySet<number> | null): boolean {
  if (k.kind !== 'CK' || !structures || !k.ck?.length) return true;
  return k.ck.some((c) => structures.has(c.id));
}
