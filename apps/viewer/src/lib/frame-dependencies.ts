/**
 * Which frame, clock and attitude kernels a geometry search needs (#361).
 *
 * Analysis workers are furnished with position kernels (SPK), leapseconds and
 * text PCKs, because a plain distance search reads nothing else -- as long as
 * every SPK segment on the search's chains is expressed in an inertial frame.
 * Rosetta's bus origin (-226000) is not: it is placed relative to the centre of
 * mass in ROS_SPACECRAFT, a CK frame, so even a center-to-center distance from
 * it needs that frame's definition, the spacecraft clock and the attitude that
 * orients it. Loading every attitude kernel instead would undo the reason the
 * workers are narrowed; Rosetta's articulation CKs alone are over 100 MB.
 *
 * This module decides the closure a search actually needs, from facts about
 * the kernels rather than mission rules. It is shared by the eager loader
 * (facts measured from furnished kernels) and streamed analysis (facts from
 * the offline manifest), which differ only in where the facts come from.
 *
 * ## What is followed, and how far
 *
 * 1. **SPK chains.** For each body the search reads, the segments SPICE would
 *    select over the window -- highest priority first, as `spkgeo` does -- and
 *    then each selected segment's center the same way, down to the solar-system
 *    barycenter. Every non-inertial frame met is required over the span where
 *    the segment that uses it is the one selected.
 * 2. **Frames**, by class (`FRAME_<id>_CLASS`), from the merged text-kernel pool:
 *    - inertial (built in, 1-21): nothing.
 *    - built-in body-fixed frames (IAU_*, ITRF93): orientation comes from the
 *      text PCK every worker holds, or from a binary PCK, so binary PCKs that
 *      cover the span are added.
 *    - PCK (class 2): the defining text kernels and binary PCKs, as above.
 *    - CK (class 3): the defining text kernels, the clock its attitude is
 *      tagged with (`CK_<id>_SCLK`, else id/1000) and the text kernels defining
 *      that clock, and every C-kernel carrying the structure that covers the
 *      span (all of them, since furnish order decides precedence); the frame
 *      each of those segments is relative to is then followed in turn.
 *    - TK (4), switch (6), and any other class: the defining text kernels, and
 *      every frame its definition names.
 *    - dynamic (5): as TK, plus every body its definition names (observers,
 *      targets, its center), whose SPK chains are walked as in 1 -- so a
 *      dynamic frame's own position dependencies bring their frames too.
 * 3. **Unknown facts are never read as "nothing needed".** A text kernel whose
 *    data could not be read is added whenever a frame definition is looked up;
 *    a C-kernel whose structures or base frames are unknown is added whenever a
 *    CK frame is followed; an SPK whose chains are unknown (an older manifest)
 *    makes the closure include every C-kernel and binary PCK covering the
 *    window. Each such fallback is recorded in {@link FrameClosure.incomplete}.
 *
 * Instrument kernels are not followed: no search a worker runs reads an FOV.
 *
 * Unavailable dependencies -- a frame no loaded kernel defines, or attitude
 * missing for part of the span a selected segment needs it -- are reported as
 * such, with the frame and the span, so a search can say so before SPICE fails
 * with a frame number. They are only reported where the facts prove them.
 */
import { KERNEL_WINDOW_PAD_SECONDS, type KernelWindow } from './geometry-kernels';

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
 * The frame and clock assignments a text kernel makes, in order. Only variables
 * that describe frames, CK metadata or spacecraft clocks are kept.
 */
export type TextKernelFrames = readonly PoolAssignment[];

/** A fact that could not be established. Never read as "nothing needed". */
export type Unknown = 'unknown';

/** One SPK segment (or merged chain window): whose state, relative to what, in which frame, when. */
export interface SpkChainFact {
  readonly body: number;
  readonly center: number;
  readonly frame: number;
  readonly start: number;
  readonly end: number;
}

/** One CK structure a C-kernel carries. */
export interface CkStructure {
  /** CK structure id, e.g. -226000 for the Rosetta bus. */
  readonly id: number;
  /** Frames its orientation is relative to, in this file; 'unknown' when not recorded. */
  readonly references: readonly number[] | Unknown;
  /** TDB coverage in this file, or null when it could not be measured. */
  readonly coverage: readonly KernelWindow[] | null;
}

/** What the closure needs to know about one kernel. */
export interface DependencyKernel {
  readonly name: string;
  /** SPK, CK, binary PCK, text kernel, or anything else (DSK, ...). */
  readonly kind: 'SPK' | 'CK' | 'BPCK' | 'TEXT' | 'OTHER';
  /** File-level coverage, or null when unknown/not applicable. */
  readonly coverage: readonly KernelWindow[] | null;
  readonly spk?: readonly SpkChainFact[] | Unknown;
  readonly ck?: readonly CkStructure[] | Unknown;
  readonly frames?: TextKernelFrames | Unknown;
}

/** What the closure asks of the SPICE instance that names things. */
export interface DependencyEnvironment {
  /** NAIF body id for a name (or an id written as a number), or null. */
  bodyId(name: string): number | null;
  /** Frame id for a name CSPICE knows (built in, or from the loaded pool), or null. */
  frameId?(name: string): number | null;
  /** Whether CSPICE knows frame `id` at all. */
  frameKnown?(id: number): boolean;
  /**
   * TDB coverage of CK structure `structure` in kernel `index`, measured
   * against the final clock pool. Defaults to the kernel's recorded coverage.
   * Null means "could not be measured", which is treated as covering.
   */
  ckCoverage?(index: number, structure: number): readonly KernelWindow[] | null;
}

/** What a search reads. */
export interface SearchDependencies {
  /** Bodies whose states the search reads, as NAIF ids. */
  readonly bodies: readonly number[];
  /** Frames the search reads directly (body-fixed frames, say), by name or id. */
  readonly frames?: readonly (string | number)[];
}

/** A dependency that the facts prove unavailable. */
export interface UnavailableDependency {
  readonly frame: number;
  readonly name: string | null;
  /** `undefined-frame`: no loaded kernel defines it. `no-orientation`: no attitude/orientation over `gaps`. */
  readonly reason: 'undefined-frame' | 'no-orientation';
  /** Where the search needs it and it is missing, inside the search window. */
  readonly gaps: readonly KernelWindow[];
}

export interface FrameClosure {
  /** Indices into the kernel list, ascending (furnish order). */
  readonly kernels: readonly number[];
  /** Non-inertial frames the search depends on, with the span each is needed over. */
  readonly frames: readonly { id: number; name: string | null; spans: readonly KernelWindow[] }[];
  readonly unavailable: readonly UnavailableDependency[];
  /** Where unknown facts forced a conservative superset, in words. Empty when the closure is exact. */
  readonly incomplete: readonly string[];
}

const RELEVANT = /^(FRAME_|TKFRAME_|CK_|SCLK)/;
const SSB = 0;

/** Built-in inertial frames have NAIF ids 1-21 and need no kernel at all. */
export function isInertialFrameId(id: number): boolean {
  return id >= 1 && id <= 21;
}

// ── Interval arithmetic over sorted, disjoint windows ─────────────────────────

type Span = { start: number; end: number };

function normalize(list: readonly Span[]): Span[] {
  const sorted = list.filter((w) => w.end >= w.start).map((w) => ({ start: w.start, end: w.end }))
    .sort((a, b) => a.start - b.start);
  const out: Span[] = [];
  for (const w of sorted) {
    const last = out[out.length - 1];
    if (last && w.start <= last.end) last.end = Math.max(last.end, w.end);
    else out.push(w);
  }
  return out;
}

function intersect(a: readonly Span[], b: readonly Span[]): Span[] {
  const out: Span[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const start = Math.max(a[i]!.start, b[j]!.start);
    const end = Math.min(a[i]!.end, b[j]!.end);
    if (end > start) out.push({ start, end });
    if (a[i]!.end < b[j]!.end) i++;
    else j++;
  }
  return out;
}

function subtract(a: readonly Span[], b: readonly Span[]): Span[] {
  const out: Span[] = [];
  for (const w of a) {
    let pieces: Span[] = [{ ...w }];
    for (const c of b) {
      if (c.end <= w.start || c.start >= w.end) continue;
      pieces = pieces.flatMap((p) => {
        if (c.end <= p.start || c.start >= p.end) return [p];
        const keep: Span[] = [];
        if (c.start > p.start) keep.push({ start: p.start, end: c.start });
        if (c.end < p.end) keep.push({ start: c.end, end: p.end });
        return keep;
      });
    }
    out.push(...pieces.filter((p) => p.end > p.start));
  }
  return out;
}

const union = (a: readonly Span[], b: readonly Span[]) => normalize([...a, ...b]);
const overlaps = (coverage: readonly Span[] | null, spans: readonly Span[]) =>
  coverage === null || intersect(normalize(coverage), spans).length > 0;

// ── Text kernels ──────────────────────────────────────────────────────────────

type Token =
  | { kind: 'word'; text: string }
  | { kind: 'string'; text: string }
  | { kind: '(' | ')' | '=' | '+=' };

/** Tokenize one data section. Every branch consumes at least one character. */
function tokenize(data: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < data.length) {
    const c = data[i]!;
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === ',' || c === '\f' || c === '\v') { i++; continue; }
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
    const start = i;
    while (i < data.length && !/[\s,()=']/.test(data[i]!)) {
      // A trailing "+" before "=" is the append operator, not part of the name.
      if (data[i] === '+' && data[i + 1] === '=' && i > start) break;
      i++;
    }
    if (i === start) i++; // never stall, whatever the character
    out.push({ kind: 'word', text: data.slice(start, i) });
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
 * The `\begindata` sections of a text kernel. A directive counts only alone on
 * its line (leading and trailing blanks allowed), as CSPICE reads it -- a
 * mention of `\begindata` inside documentation text is not one.
 */
function dataSections(text: string): string[] {
  const sections: string[] = [];
  let current: string[] | null = null;
  for (const line of text.split(/\r\n|\r|\n/)) {
    const directive = line.trim().toLowerCase();
    if (directive === '\\begindata') {
      if (current) sections.push(current.join('\n'));
      current = [];
      continue;
    }
    if (directive === '\\begintext') {
      if (current) sections.push(current.join('\n'));
      current = null;
      continue;
    }
    current?.push(line);
  }
  if (current) sections.push(current.join('\n'));
  return sections;
}

/**
 * The frame and clock assignments in a kernel's bytes: null for a binary
 * kernel (DAF, DAS -- recognised by its id word and never decoded) or text with
 * no data section, 'unknown' for text whose data could not be read.
 *
 * Linear in the input: every tokenizer branch advances.
 */
export function textKernelFrames(bytes: ArrayBuffer | Uint8Array): TextKernelFrames | Unknown | null {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (/^(DAF\/|DAS\/|NAIF)/.test(new TextDecoder().decode(view.subarray(0, 4)))) return null;
  try {
    const sections = dataSections(new TextDecoder().decode(view));
    if (sections.length === 0) return null;
    const out: PoolAssignment[] = [];
    for (const section of sections) {
      const tokens = tokenize(section);
      let i = 0;
      while (i < tokens.length) {
        const name = tokens[i]!;
        const op = tokens[i + 1];
        if (name.kind !== 'word' || !op || (op.kind !== '=' && op.kind !== '+=')) { i++; continue; }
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
        } else if (j < tokens.length) {
          const v = value(tokens[j]!);
          if (v !== undefined) values.push(v);
          j++;
        }
        if (RELEVANT.test(name.text)) out.push({ name: name.text, values, append: op.kind === '+=' });
        i = Math.max(j, i + 1);
      }
    }
    return out;
  } catch {
    return 'unknown';
  }
}

interface PoolEntry {
  values: PoolValue[];
  /** The kernels this variable's current value came from. */
  sources: Set<number>;
}

/** The merged pool of every text kernel, as CSPICE would hold it after furnishing them in order. */
class FramePool {
  readonly vars = new Map<string, PoolEntry>();
  /** Text kernels whose content is unknown. */
  readonly unknown: number[] = [];
  private readonly ids = new Map<string, number>();

  constructor(kernels: readonly DependencyKernel[]) {
    kernels.forEach((kernel, index) => {
      if (kernel.frames === 'unknown') { this.unknown.push(index); return; }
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
      if (named && typeof entry.values[0] === 'string') this.ids.set(entry.values[0].trim().toUpperCase(), Number(named[1]));
    }
    for (const [name, entry] of this.vars) {
      if (!name.startsWith('FRAME_') || /^FRAME_-?\d+_/.test(name)) continue;
      if (entry.values.length === 1 && typeof entry.values[0] === 'number') {
        this.ids.set(name.slice('FRAME_'.length).toUpperCase(), entry.values[0]);
      }
    }
  }

  idOf(name: string): number | null {
    return this.ids.get(name.trim().toUpperCase()) ?? null;
  }

  nameOf(id: number): string | null {
    const v = this.vars.get(`FRAME_${id}_NAME`)?.values[0];
    return typeof v === 'string' ? v.trim() : null;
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
      else if (name && key.toUpperCase() === `FRAME_${name.toUpperCase()}`) out.push([key, entry]);
    }
    return out;
  }

  /** Every variable describing spacecraft clock `clock` (a negative id). */
  clockVariables(clock: number): [string, PoolEntry][] {
    const suffix = `_${Math.abs(clock)}`;
    return [...this.vars].filter(([key]) => key.startsWith('SCLK') && key.endsWith(suffix) && /^SCLK[A-Z0-9_]*_\d+$/.test(key));
  }
}

// ── The closure ───────────────────────────────────────────────────────────────

interface Segment extends SpkChainFact {
  readonly priority: number;
}

/**
 * The text kernels, C-kernels and binary PCKs that a search reading `deps`
 * over `window` needs beyond its position kernels, as indices into `kernels`
 * (furnish order). SPK chains are walked over the window padded by `pad`.
 */
export function frameClosure(
  kernels: readonly DependencyKernel[],
  deps: SearchDependencies,
  window: KernelWindow,
  env: DependencyEnvironment,
  pad = KERNEL_WINDOW_PAD_SECONDS,
): FrameClosure {
  const padded: Span[] = [{ start: window.start - pad, end: window.end + pad }];
  const searched: Span[] = [{ start: window.start, end: window.end }];
  const pool = new FramePool(kernels);
  const needed = new Set<number>();
  const incomplete = new Set<string>();
  const unavailable: UnavailableDependency[] = [];

  // Segments in SPICE's priority order: later kernel first, later segment first.
  const byBody = new Map<number, Segment[]>();
  const unknownChains: string[] = [];
  kernels.forEach((k, index) => {
    if (k.kind !== 'SPK') return;
    if (k.spk === 'unknown' || k.spk === undefined) {
      if (overlaps(k.coverage, padded)) unknownChains.push(k.name);
      return;
    }
    k.spk.forEach((s, i) => {
      const seg = { ...s, priority: index * 1e6 + i };
      const list = byBody.get(s.body);
      if (list) list.push(seg);
      else byBody.set(s.body, [seg]);
    });
  });
  for (const list of byBody.values()) list.sort((a, b) => b.priority - a.priority);

  const addAll = (test: (k: DependencyKernel) => boolean, spans: readonly Span[]) =>
    kernels.forEach((k, i) => { if (test(k) && overlaps(k.coverage, spans)) needed.add(i); });
  const addAllTexts = () => kernels.forEach((k, i) => { if (k.kind === 'TEXT') needed.add(i); });

  if (unknownChains.length) {
    // An SPK whose segment frames are not recorded could hold a segment in any
    // frame: without its facts, nothing proves a C-kernel is not needed.
    incomplete.add(`position kernels without recorded segment frames (${unknownChains.join(', ')}): every attitude and binary PCK kernel covering the window is included`);
    addAll((k) => k.kind === 'CK' || k.kind === 'BPCK', padded);
    addAllTexts();
  }

  const frameSpans = new Map<number, Span[]>();
  const frameQueue: number[] = [];
  const bodyDone = new Map<number, Span[]>();

  const needFrame = (frame: number, spans: readonly Span[]) => {
    if (isInertialFrameId(frame) || spans.length === 0) return;
    const before = frameSpans.get(frame);
    const after = union(before ?? [], spans);
    if (before && subtract(after, before).length === 0) return;
    frameSpans.set(frame, after);
    frameQueue.push(frame);
  };

  const walkBody = (body: number, spans: readonly Span[]) => {
    if (body === SSB) return;
    const fresh = subtract(normalize(spans), bodyDone.get(body) ?? []);
    if (fresh.length === 0) return;
    bodyDone.set(body, union(bodyDone.get(body) ?? [], fresh));
    let open = fresh;
    for (const seg of byBody.get(body) ?? []) {
      if (open.length === 0) break;
      const pieces = intersect(open, [{ start: seg.start, end: seg.end }]);
      if (pieces.length === 0) continue;
      open = subtract(open, pieces);
      needFrame(seg.frame, pieces);
      walkBody(seg.center, pieces);
    }
  };

  const resolveFrame = (v: PoolValue): number | null => {
    if (typeof v === 'number') return null;
    const own = pool.idOf(v);
    if (own !== null) return own;
    const id = env.frameId?.(v);
    return id ? id : null;
  };
  const includeUnknownTexts = () => {
    if (pool.unknown.length === 0) return;
    for (const i of pool.unknown) needed.add(i);
    incomplete.add('text kernels whose data could not be read are included wherever a frame definition is looked up');
  };

  for (const body of deps.bodies) walkBody(body, padded);
  for (const f of deps.frames ?? []) {
    const id = typeof f === 'number' ? f : resolveFrame(f);
    if (id !== null) {
      needFrame(id, padded);
    } else {
      includeUnknownTexts();
      if (pool.unknown.length === 0) unavailable.push({ frame: 0, name: String(f), reason: 'undefined-frame', gaps: searched });
    }
  }

  const processed = new Map<number, Span[]>();
  while (frameQueue.length) {
    const frame = frameQueue.pop()!;
    const spans = frameSpans.get(frame)!;
    const fresh = subtract(spans, processed.get(frame) ?? []);
    if (fresh.length === 0) continue;
    processed.set(frame, spans);

    // An unreadable text kernel could define or redefine any frame.
    includeUnknownTexts();
    const vars = pool.frameVariables(frame);
    if (vars.length === 0) {
      if (env.frameKnown?.(frame)) {
        // Built in and not inertial: a body-fixed PCK frame.
        addAll((k) => k.kind === 'BPCK', fresh);
      } else if (pool.unknown.length === 0) {
        const gaps = intersect(fresh, searched);
        if (gaps.length) unavailable.push({ frame, name: null, reason: 'undefined-frame', gaps });
      }
      continue;
    }
    for (const [, entry] of vars) for (const source of entry.sources) needed.add(source);
    const ownName = pool.nameOf(frame)?.toUpperCase();
    const cls = pool.number(`FRAME_${frame}_CLASS`);

    for (const [key, entry] of vars) {
      for (const v of entry.values) {
        if (typeof v === 'string' && v.trim().toUpperCase() === ownName) continue;
        const id = resolveFrame(v);
        if (id !== null && id !== frame) { needFrame(id, fresh); continue; }
        if (cls === 5) {
          // A dynamic frame is built from states of the bodies it names.
          const isBodyKey = /(OBSERVER|TARGET|CENTER|BODY)$/.test(key);
          const body = typeof v === 'string' ? env.bodyId(v) : isBodyKey ? v : null;
          if (body !== null) walkBody(body, fresh);
        }
      }
    }

    if (cls === 2) addAll((k) => k.kind === 'BPCK', fresh);
    if (cls !== 3) continue;

    // A CK frame: the attitude of a CK structure, tagged with a spacecraft clock.
    const structure = pool.number(`FRAME_${frame}_CLASS_ID`) ?? frame;
    for (const key of [`CK_${structure}_SCLK`, `CK_${structure}_SPK`]) {
      for (const source of pool.vars.get(key)?.sources ?? []) needed.add(source);
    }
    const clock = pool.number(`CK_${structure}_SCLK`) ?? Math.trunc(structure / 1000);
    const clockVars = pool.clockVariables(clock);
    for (const [, entry] of clockVars) for (const source of entry.sources) needed.add(source);

    let covered: Span[] = [];
    let coverageUnknown = false;
    kernels.forEach((k, index) => {
      if (k.kind !== 'CK') return;
      if (k.ck === 'unknown' || k.ck === undefined) {
        if (overlaps(k.coverage, fresh)) {
          needed.add(index);
          coverageUnknown = true;
          incomplete.add('attitude kernels with unrecorded structures are included for every CK frame');
        }
        return;
      }
      for (const s of k.ck) {
        if (s.id !== structure) continue;
        const coverage = env.ckCoverage ? env.ckCoverage(index, structure) : s.coverage;
        if (!overlaps(coverage, fresh)) continue;
        needed.add(index);
        if (coverage === null) coverageUnknown = true;
        else covered = union(covered, coverage);
        if (s.references === 'unknown') {
          // Relative to an unrecorded frame: any CK covering the span might
          // orient it, so take them all rather than guess.
          addAll((other) => other.kind === 'CK' || other.kind === 'BPCK', fresh);
          addAllTexts();
          coverageUnknown = true;
          incomplete.add('attitude kernels with unrecorded base frames: every attitude kernel covering the window is included');
        } else {
          const where = coverage === null ? fresh : intersect(fresh, normalize(coverage));
          for (const r of s.references) needFrame(r, where);
        }
      }
    });
    if (!coverageUnknown) {
      const gaps = subtract(intersect(fresh, searched), covered);
      if (gaps.length) unavailable.push({ frame, name: pool.nameOf(frame), reason: 'no-orientation', gaps });
    }
  }

  return {
    kernels: [...needed].sort((a, b) => a - b),
    frames: [...frameSpans].map(([id, spans]) => ({ id, name: pool.nameOf(id), spans })).sort((a, b) => a.id - b.id),
    unavailable,
    incomplete: [...incomplete],
  };
}

/**
 * A short, user-facing account of an unavailable dependency. The detail (frame
 * id, every gap) belongs in the fault's cause, not in this line.
 */
export function describeUnavailable(u: UnavailableDependency, formatEt: (et: number) => string): string {
  const frame = u.name ?? (u.frame ? `frame ${u.frame}` : 'a frame');
  if (u.reason === 'undefined-frame') {
    return `This search needs ${frame}, and no loaded kernel defines it.`;
  }
  const first = u.gaps[0]!;
  const more = u.gaps.length > 1 ? ` (and ${u.gaps.length - 1} more gap${u.gaps.length > 2 ? 's' : ''})` : '';
  return `This search needs the orientation of ${frame}, which the loaded attitude data does not cover from ${formatEt(first.start)} to ${formatEt(first.end)}${more}. Choose a window inside the attitude coverage.`;
}
