/**
 * Which frame, clock and attitude kernels a geometry search needs (#361).
 *
 * The geometry worker is furnished with ephemeris, leapseconds and text PCKs
 * only (`kernel-set.ts`), because a plain distance search reads nothing else.
 * That stops being true as soon as an SPK segment on the search's chain is
 * expressed in a non-inertial frame. Rosetta's bus origin (-226000) is given
 * relative to its centre of mass in ROS_SPACECRAFT, a CK frame, so even a
 * center-to-center distance from it needs the frame definition, the
 * spacecraft clock and the attitude that orients that frame. Without them the
 * worker answers "The number -226000 is not a recognized id-code for a
 * reference frame" for a query the fully furnished main thread answers.
 *
 * Loading every `.tf`, `.tsc` and `.bc` into the worker would fix that and
 * undo the reason the worker is narrowed in the first place: Rosetta's
 * articulation CKs alone are well over 100 MB compressed. So this works out
 * the closure a search actually needs, from the kernels themselves:
 *
 * 1. Walk the SPK chains of the bodies the search reads, over its window, and
 *    collect the frames of every segment those chains can use.
 * 2. For each non-inertial frame, add the text kernels that define it, and
 *    follow what its definition points at: a TK frame's relative frame, a
 *    dynamic or switch frame's frames, and for a CK frame the clock its
 *    attitude is tagged with and the C-kernels that carry its structure over
 *    the window -- whose own base frames are followed in turn.
 *
 * Nothing here is mission-specific, and a search whose chains stay inertial
 * (every planetary search) gets no extra kernel at all.
 *
 * What is read is a kernel's own content, measured when it was furnished and
 * carried on its entry like its coverage: frame definitions from a text
 * kernel's data, and structures and base frames from a CK's segment
 * descriptors. Kernels keep their furnish order, which is their precedence.
 */
import { coversWindow, KERNEL_WINDOW_PAD_SECONDS, type KernelWindow } from './geometry-kernels';

/** A value assigned in a text kernel: a number, or a string (quoted, or a `@` date). */
export type PoolValue = number | string;

/** One assignment from a text kernel's data sections. */
export interface PoolAssignment {
  readonly name: string;
  readonly values: readonly PoolValue[];
  /** `+=` appends to what earlier assignments set; `=` replaces it. */
  readonly append: boolean;
}

/**
 * The frame and clock assignments a text kernel makes, in the order it makes
 * them. Only variables that describe frames, CK metadata or spacecraft clocks
 * are kept -- a leapseconds kernel or a PCK's body constants are not needed to
 * decide a frame chain, and an IK's FOV definitions are not either.
 */
export type TextKernelFrames = readonly PoolAssignment[];

/** One CK structure a C-kernel carries. */
export interface CkStructure {
  /** CK structure id, e.g. -226000 for the Rosetta bus. */
  readonly id: number;
  /** Frames the structure's orientation is given relative to, in this file. */
  readonly references: readonly number[];
  /** TDB coverage in this file, or null when it could not be measured. */
  readonly coverage: readonly KernelWindow[] | null;
}

/** The facts this module needs about one furnished kernel. */
export interface FrameFacts {
  readonly name: string;
  /** Frame/clock assignments, for a text kernel. */
  readonly frames?: TextKernelFrames | null;
  /**
   * Structures carried, for a C-kernel. 'unreadable' for a CK whose structures
   * could not be listed, which is then offered to every CK frame: a file we
   * cannot judge is never one we drop.
   */
  readonly attitude?: readonly CkStructure[] | 'unreadable' | null;
}

/** What {@link measureAttitude} asks of a SPICE instance. */
export interface AttitudeSource {
  ckobj(filename: string): number[];
  ckSegments(filename: string): readonly { inst: number; reference: number }[];
  ckFileCoverage(filename: string, idcode: number): readonly KernelWindow[];
}

/**
 * The structures a furnished C-kernel orients, read from `spice` where it is
 * staged as `name`. Null for bytes that are not a CK; 'unreadable' when the
 * structures could not be listed.
 *
 * Coverage per structure is TDB through the CK's own clock, which needs that
 * clock furnished first; when it is not, coverage is null and the structure
 * counts as covering every window.
 */
export function measureAttitude(
  spice: AttitudeSource,
  name: string,
  bytes: ArrayBuffer | Uint8Array,
): readonly CkStructure[] | 'unreadable' | null {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (new TextDecoder().decode(view.subarray(0, 6)) !== 'DAF/CK') return null;
  try {
    const segments = spice.ckSegments(name);
    return spice.ckobj(name).map((id) => {
      let coverage: KernelWindow[] | null;
      try {
        coverage = spice.ckFileCoverage(name, id).map(({ start, end }) => ({ start, end }));
      } catch {
        coverage = null;
      }
      const references = [...new Set(segments.filter((g) => g.inst === id).map((g) => g.reference))];
      return { id, references, coverage };
    });
  } catch {
    return 'unreadable';
  }
}

/** One SPK segment, with the kernel it came from. */
export interface ChainSegment {
  readonly file: string;
  readonly body: number;
  readonly center: number;
  readonly frame: number;
  readonly start: number;
  readonly end: number;
}

const RELEVANT = /^(FRAME_|TKFRAME_|CK_|SCLK)/;

/** Built-in inertial frames have NAIF ids 1-21 and need no kernel at all. */
export function isInertialFrameId(id: number): boolean {
  return id >= 1 && id <= 21;
}

type Token =
  | { kind: 'word'; text: string }
  | { kind: 'string'; text: string }
  | { kind: '(' | ')' | '=' | '+=' };

function tokenize(data: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < data.length) {
    const c = data[i]!;
    if (/[\s,]/.test(c)) { i++; continue; }
    if (c === "'") {
      let text = '';
      i++;
      while (i < data.length) {
        if (data[i] === "'") {
          if (data[i + 1] === "'") { text += "'"; i += 2; continue; }
          i++;
          break;
        }
        text += data[i++];
      }
      out.push({ kind: 'string', text });
      continue;
    }
    if (c === '(' || c === ')' || c === '=') { out.push({ kind: c }); i++; continue; }
    if (c === '+' && data[i + 1] === '=') { out.push({ kind: '+=' }); i += 2; continue; }
    let text = '';
    while (i < data.length && !/[\s,()='"]/.test(data[i]!)) {
      // A trailing "+" before "=" is the append operator, not part of the name.
      if (data[i] === '+' && data[i + 1] === '=') break;
      text += data[i++];
    }
    out.push({ kind: 'word', text });
  }
  return out;
}

function value(token: Token): PoolValue | undefined {
  if (token.kind === 'string') return token.text;
  if (token.kind !== 'word') return undefined;
  const n = Number(token.text.replace(/[dD]/, 'E'));
  return Number.isFinite(n) && /^[+-]?[\d.]/.test(token.text) ? n : token.text;
}

/**
 * The frame and clock assignments in a text kernel's bytes, or null for a
 * file that is not a text kernel.
 *
 * Binary kernels (DAF, DAS) are recognised by their id word and never decoded:
 * they can be hundreds of megabytes. Anything else with a data section is a
 * text kernel, `KPL/` header or not -- CSPICE furnishes a headerless one, and
 * so must this. Only `\begindata` sections count: kernel documentation
 * routinely shows example assignments in its text sections.
 */
export function textKernelFrames(bytes: ArrayBuffer | Uint8Array): TextKernelFrames | null {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (/^(DAF\/|DAS\/|NAIF)/.test(new TextDecoder().decode(view.subarray(0, 4)))) return null;
  const text = new TextDecoder().decode(view);
  if (!/\\begindata/i.test(text)) return null;
  const out: PoolAssignment[] = [];
  for (const section of text.split(/\\begindata/i).slice(1)) {
    const tokens = tokenize(section.split(/\\begintext/i)[0]!);
    for (let i = 0; i < tokens.length; ) {
      const name = tokens[i];
      const op = tokens[i + 1];
      if (!name || name.kind !== 'word' || !op || (op.kind !== '=' && op.kind !== '+=')) { i++; continue; }
      const values: PoolValue[] = [];
      let j = i + 2;
      if (tokens[j]?.kind === '(') {
        j++;
        while (j < tokens.length && tokens[j]!.kind !== ')') {
          const v = value(tokens[j]!);
          if (v !== undefined) values.push(v);
          j++;
        }
        j++;
      } else if (tokens[j]) {
        const v = value(tokens[j]!);
        if (v !== undefined) values.push(v);
        j++;
      }
      if (RELEVANT.test(name.text)) out.push({ name: name.text, values, append: op.kind === '+=' });
      i = j;
    }
  }
  return out;
}

interface PoolEntry {
  values: PoolValue[];
  /** The kernels this variable's current value came from. */
  sources: Set<number>;
}

/** The merged pool of every furnished text kernel, as CSPICE would hold it. */
class FramePool {
  readonly vars = new Map<string, PoolEntry>();
  private readonly ids = new Map<string, number>();

  constructor(kernels: readonly FrameFacts[]) {
    kernels.forEach((kernel, index) => {
      for (const a of kernel.frames ?? []) {
        const entry = this.vars.get(a.name);
        if (a.append && entry) {
          entry.values.push(...a.values);
          entry.sources.add(index);
        } else {
          this.vars.set(a.name, { values: [...a.values], sources: new Set([index]) });
        }
      }
    });
    for (const [name, entry] of this.vars) {
      const named = /^FRAME_(-?\d+)_NAME$/.exec(name);
      if (named && typeof entry.values[0] === 'string') {
        this.ids.set(entry.values[0].toUpperCase(), Number(named[1]));
      }
    }
    for (const [name, entry] of this.vars) {
      if (!name.startsWith('FRAME_') || /^FRAME_-?\d+_/.test(name)) continue;
      if (entry.values.length === 1 && typeof entry.values[0] === 'number') {
        this.ids.set(name.slice('FRAME_'.length).toUpperCase(), entry.values[0]);
      }
    }
  }

  /** The id a kernel-defined frame name maps to, or null for one no kernel defines. */
  idOf(name: string): number | null {
    return this.ids.get(name.trim().toUpperCase()) ?? null;
  }

  nameOf(id: number): string | null {
    const v = this.vars.get(`FRAME_${id}_NAME`)?.values[0];
    return typeof v === 'string' ? v : null;
  }

  number(name: string): number | null {
    const v = this.vars.get(name)?.values[0];
    return typeof v === 'number' ? v : null;
  }

  /** Every variable describing frame `id`, under its id or its name. */
  frameVariables(id: number): [string, PoolEntry][] {
    const name = this.nameOf(id);
    const prefixes = [`FRAME_${id}_`, `TKFRAME_${id}_`];
    if (name) prefixes.push(`TKFRAME_${name}_`);
    const out: [string, PoolEntry][] = [];
    for (const [key, entry] of this.vars) {
      if (prefixes.some((p) => key.startsWith(p))) out.push([key, entry]);
      else if (name && key === `FRAME_${name}`) out.push([key, entry]);
    }
    return out;
  }

  /** Every variable describing spacecraft clock `clock` (a negative id). */
  clockVariables(clock: number): [string, PoolEntry][] {
    const suffix = `_${Math.abs(clock)}`;
    return [...this.vars].filter(([key]) => key.startsWith('SCLK') && key.endsWith(suffix)
      && /^SCLK[A-Z0-9_]*_\d+$/.test(key));
  }
}

/**
 * The non-inertial frames the SPK chains of `bodies` can read over `window`.
 *
 * A body's state comes from one of its segments, and that segment's center is
 * walked the same way until the chains meet; every segment frame met on the
 * way is a frame SPICE has to rotate through. This takes every segment of each
 * body that overlaps the padded window, rather than deciding which one wins
 * at each epoch -- a superset, so a frame a masked segment would have needed
 * can be included, but never one the search could reach and is missing.
 */
export function chainFrames(
  segments: readonly ChainSegment[],
  bodies: readonly number[],
  window: KernelWindow,
  pad = KERNEL_WINDOW_PAD_SECONDS,
): number[] {
  const byBody = new Map<number, ChainSegment[]>();
  for (const seg of segments) {
    if (!coversWindow([seg], window, pad)) continue;
    const list = byBody.get(seg.body);
    if (list) list.push(seg);
    else byBody.set(seg.body, [seg]);
  }
  const frames = new Set<number>();
  const seen = new Set<number>();
  const queue = [...bodies];
  while (queue.length) {
    const body = queue.pop()!;
    if (seen.has(body)) continue;
    seen.add(body);
    for (const seg of byBody.get(body) ?? []) {
      if (!isInertialFrameId(seg.frame)) frames.add(seg.frame);
      queue.push(seg.center);
    }
  }
  return [...frames].sort((a, b) => a - b);
}

/** What a search needs beyond its ephemeris, as the furnished kernels' indices. */
export interface FrameClosure {
  /** Indices into the kernel list, ascending (furnish order). */
  readonly kernels: readonly number[];
  /** Every non-inertial frame the closure visited. */
  readonly frames: readonly number[];
}

/**
 * The text kernels and C-kernels that frames `roots` depend on over `window`.
 *
 * `roots` are frame ids, or names a text kernel defines; a name no text kernel
 * defines is a built-in frame (IAU_EARTH, say), which the text PCK every worker
 * already holds serves. Returns indices into `kernels`, so a caller keeps its
 * own list and its order.
 */
export function frameClosure(
  kernels: readonly FrameFacts[],
  roots: readonly (number | string)[],
  window: KernelWindow,
  pad = KERNEL_WINDOW_PAD_SECONDS,
): FrameClosure {
  const pool = new FramePool(kernels);
  const needed = new Set<number>();
  const visited = new Set<number>();
  const queue: number[] = [];
  const enqueue = (root: number | string) => {
    const id = typeof root === 'number' ? root : pool.idOf(root);
    if (id !== null && !isInertialFrameId(id) && !visited.has(id)) queue.push(id);
  };
  roots.forEach(enqueue);

  while (queue.length) {
    const id = queue.pop()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const vars = pool.frameVariables(id);
    for (const [, entry] of vars) {
      for (const source of entry.sources) needed.add(source);
      // A TK frame's RELATIVE, a dynamic frame's base and axes frames, a
      // switch frame's members: whatever its definition names that is itself
      // a frame is part of its chain.
      for (const v of entry.values) if (typeof v === 'string' && v.toUpperCase() !== pool.nameOf(id)?.toUpperCase()) enqueue(v);
    }
    if (pool.number(`FRAME_${id}_CLASS`) !== 3) continue;

    // A CK frame: its orientation is the attitude of a CK structure, tagged
    // with a spacecraft clock. CK_<id>_SCLK overrides the default clock, which
    // is the structure id divided by 1000 (ckmeta_c's rule).
    const structure = pool.number(`FRAME_${id}_CLASS_ID`) ?? id;
    for (const key of [`CK_${structure}_SCLK`, `CK_${structure}_SPK`]) {
      for (const source of pool.vars.get(key)?.sources ?? []) needed.add(source);
    }
    const clock = pool.number(`CK_${structure}_SCLK`) ?? Math.trunc(structure / 1000);
    for (const [, entry] of pool.clockVariables(clock)) for (const source of entry.sources) needed.add(source);
    kernels.forEach((kernel, index) => {
      if (kernel.attitude === 'unreadable') { needed.add(index); return; }
      for (const s of kernel.attitude ?? []) {
        if (s.id !== structure) continue;
        if (s.coverage && !coversWindow(s.coverage, window, pad)) continue;
        needed.add(index);
        s.references.forEach(enqueue);
      }
    });
  }
  return { kernels: [...needed].sort((a, b) => a - b), frames: [...visited].sort((a, b) => a - b) };
}

/** A search's dependencies, as the event finder describes them. */
export interface SearchFrameInput {
  /** Bodies whose states the search reads, as NAIF ids. */
  readonly bodies: readonly number[];
  /** Frames the search reads directly (body-fixed frames, say), by name. */
  readonly frames?: readonly string[];
  readonly window: KernelWindow;
  /** Loaded SPK segments the search can use, with their files. */
  readonly segments: readonly ChainSegment[];
}

/**
 * The extra kernels (indices into `kernels`) a search needs for the frames its
 * chains and its own geometry read. Empty for a search whose chains stay
 * inertial and that reads no kernel-defined frame.
 */
export function searchFrameKernels(
  kernels: readonly FrameFacts[],
  input: SearchFrameInput,
  pad = KERNEL_WINDOW_PAD_SECONDS,
): FrameClosure {
  const roots: (number | string)[] = [
    ...chainFrames(input.segments, input.bodies, input.window, pad),
    ...(input.frames ?? []),
  ];
  if (roots.length === 0) return { kernels: [], frames: [] };
  return frameClosure(kernels, roots, input.window, pad);
}

const UNKNOWN_FRAME = /The number (-?\d+) is not a recognized id-code for a reference frame/i;
const NO_TRANSFORM =
  /insufficient information available to transform from reference frame (-?\d+) \(([^)]*)\) to reference frame (-?\d+) \(([^)]*)\)/i;
const AT_EPOCH = /At epoch ([^,]*?) TDB \(([^)]*)\)/i;

/**
 * A SPICE frame failure in terms of what is missing, or null for any other
 * message.
 *
 * SPICE reports these by frame number and transform, which says nothing about
 * whether the trajectory or the attitude ran out. The two cases a search can
 * meet are a frame no loaded kernel defines, and a frame whose orientation is
 * not available at some epoch -- for a CK frame, a gap in attitude coverage
 * while the position kernels still cover the time.
 */
export function describeFrameFailure(message: string): string | null {
  const unknown = UNKNOWN_FRAME.exec(message);
  if (unknown) {
    return `A position this search needs is expressed in reference frame ${unknown[1]}, and no loaded frame kernel defines that frame. Load the mission's frame kernel (FK) with the catalog.`;
  }
  const gap = NO_TRANSFORM.exec(message);
  if (gap) {
    const name = gap[2] && gap[2] !== gap[1] ? gap[2] : `frame ${gap[1]}`;
    const at = AT_EPOCH.exec(message);
    const when = at ? ` at ${at[2]!.trim()}` : '';
    return `A position this search needs is expressed in ${name}, and the orientation of ${name} is not available${when}. The trajectory covers that time but the loaded orientation data does not (for a spacecraft frame, its attitude kernels). Choose a window inside that coverage.`;
  }
  return null;
}
