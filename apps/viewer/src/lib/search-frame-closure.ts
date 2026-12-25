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
 * This module selects the kernels a search *might* read, from facts about the
 * kernels rather than mission rules. It is shared by the eager loader (facts
 * measured from furnished kernels) and streamed analysis (facts from the
 * offline manifest), which differ only in where the facts come from.
 *
 * ## A selection, never a verdict
 *
 * The result is a superset: every kernel SPICE could read for the search,
 * possibly more. It is never used to say a search cannot run. Whether the
 * selected kernels answer is CSPICE's call, made by the search itself in the
 * worker, which then holds everything the fully furnished instance would have
 * used. Over-approximations are deliberate and cost only bytes:
 *
 * - every body's chain is walked to the solar-system barycenter, although
 *   SPICE stops at the node a target and observer share;
 * - every frame a switch frame (class 6) lists is followed, although SPICE uses
 *   the first that answers;
 * - chains are walked over the window padded by the larger of `pad` and the
 *   search's light time added to `pad`, so the epochs aberration corrections
 *   move a state to are covered.
 *
 * ## What is followed
 *
 * 1. **SPK chains.** For each body the search reads, the segments SPICE could
 *    select over the window, highest priority first, then each one's center the
 *    same way. A segment is passed over only where one SPICE certainly prefers
 *    covers it: a later kernel, or a later descriptor in the same file *when the
 *    facts record descriptor order* (`spkOrdered`). Facts that are a set of
 *    chains -- the manifest's grouped `spk` -- mask nothing within their file.
 *    Every non-inertial frame met is required over the span it may be used.
 * 2. **Frames**, by class (`FRAME_<id>_CLASS`), from the merged text-kernel pool:
 *    - inertial (built in, 1-21): nothing.
 *    - built-in body-fixed frames (IAU_*, ITRF93), and PCK frames (class 2):
 *      the defining text kernels, and binary PCKs that cover the span.
 *    - CK (class 3): the defining text kernels, the clock its attitude is
 *      tagged with (`CK_<id>_SCLK`, else id/1000) and the text kernels defining
 *      that clock, and every C-kernel carrying the structure over the span; the
 *      frames those segments are relative to are then followed in turn.
 *    - TK (4), dynamic (5), switch (6) and any other class: the defining text
 *      kernels and every frame its definition names; bodies it names (a
 *      dynamic frame's observer and target, any frame's center) are walked as
 *      in 1, so their frames come too.
 * 3. **Unknown facts select everything.** Anything the facts cannot rule out
 *    could depend on anything: a participant the planner could not resolve to
 *    a body, an SPK whose chains are not recorded, a binary
 *    kernel whose type is not known (a legacy `NAIF/DAF` file CSPICE has not
 *    identified), a text kernel that could not be read (it may redefine any
 *    frame, structure or clock), a C-kernel whose structures or base frames are
 *    not recorded. When the closure meets one it stops reasoning and selects
 *    every C-kernel, binary PCK, text kernel and unidentified kernel that can
 *    reach the padded window ({@link FrameClosure.everything}), and says why in
 *    {@link FrameClosure.incomplete}.
 *
 * Instrument kernels are not followed: no search a worker runs reads an FOV.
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

/** One SPK segment, or one merged window of a chain: whose state, relative to what, in which frame, when. */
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
  /**
   * SPK, CK, binary PCK, text kernel, a kind that cannot matter to a frame
   * chain (DSK, EK, ...), or UNKNOWN: a kernel whose type is not established,
   * which could be any of them.
   */
  readonly kind: 'SPK' | 'CK' | 'BPCK' | 'TEXT' | 'OTHER' | 'UNKNOWN';
  /** File-level coverage, or null when unknown/not applicable. */
  readonly coverage: readonly KernelWindow[] | null;
  readonly spk?: readonly SpkChainFact[] | Unknown;
  /**
   * True when `spk` lists the file's descriptors one by one in DAF order, so a
   * later one is known to win over an earlier one. Otherwise `spk` is a set.
   */
  readonly spkOrdered?: boolean;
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
  /**
   * The longest one-way light time, in seconds, between bodies the search
   * reads with an aberration correction: how far a corrected state's epoch can
   * be from the search epoch. Added to the pad.
   */
  readonly lightTime?: number;
  /**
   * Participants or reads the planner could not resolve, in words. Any entry
   * selects everything: an unknown body could be on any chain.
   */
  readonly unresolved?: readonly string[];
}

export interface FrameClosure {
  /** Indices into the kernel list, ascending (furnish order). */
  readonly kernels: readonly number[];
  /** Non-inertial frames the search depends on, with the span each is needed over. */
  readonly frames: readonly { id: number; name: string | null; spans: readonly KernelWindow[] }[];
  /** Why unknown facts forced the closure to select everything, in words. Empty when the facts decided it. */
  readonly incomplete: readonly string[];
  /** Whether it selected every attitude, PCK, text and unidentified kernel that can reach the window. */
  readonly everything: boolean;
}

/**
 * Everything several reads depend on, as one: the union of their bodies and
 * frames and the longest light time. False when none of them is known, which
 * selects a position-only working set as an unknown single read would.
 */
export function mergeDependencies(list: readonly (SearchDependencies | null)[]): SearchDependencies | false {
  const known = list.filter((d): d is SearchDependencies => d !== null);
  if (known.length === 0) return false;
  const lightTime = Math.max(0, ...known.map((d) => d.lightTime ?? 0));
  const unresolved = [...new Set(known.flatMap((d) => d.unresolved ?? []))];
  return {
    bodies: [...new Set(known.flatMap((d) => d.bodies))],
    frames: [...new Set(known.flatMap((d) => d.frames ?? []))],
    ...(lightTime > 0 ? { lightTime } : {}),
    ...(unresolved.length ? { unresolved } : {}),
  };
}

const RELEVANT = /^(FRAME_|TKFRAME_|CK_|SCLK)/;
const SSB = 0;

/** Built-in inertial frames have NAIF ids 1-21 and need no kernel at all. */
export function isInertialFrameId(id: number): boolean {
  return id >= 1 && id <= 21;
}

// ── Interval arithmetic over sorted, disjoint windows ─────────────────────────
//
// Coverage is closed: a single instant ({ start: t, end: t }) is a window -- a
// CK with one discrete record, or a read at exactly one epoch, is coverage like
// any other. Taking a window away leaves what is next to it open at the cut, so
// a segment SPICE prefers masks an earlier one exactly over its own closed
// coverage and no further.

type Span = { start: number; end: number; startOpen?: boolean; endOpen?: boolean };

const nonEmpty = (w: Span) => w.start < w.end || (w.start === w.end && !w.startOpen && !w.endOpen);
/** Starts earlier: a closed start before an open one at the same instant. */
const startsBefore = (a: Span, b: Span) => a.start - b.start || Number(!!a.startOpen) - Number(!!b.startOpen);

function normalize(list: readonly Span[]): Span[] {
  const sorted = list.filter(nonEmpty).map((w) => ({ ...w })).sort(startsBefore);
  const out: Span[] = [];
  for (const w of sorted) {
    const last = out[out.length - 1];
    const joins = last && (w.start < last.end || (w.start === last.end && !(w.startOpen && last.endOpen)));
    if (!joins) { out.push(w); continue; }
    if (w.end > last.end) { last.end = w.end; last.endOpen = w.endOpen; }
    else if (w.end === last.end) last.endOpen = !!last.endOpen && !!w.endOpen;
  }
  return out;
}

function intersectOne(a: Span, b: Span): Span {
  const start = Math.max(a.start, b.start);
  const end = Math.min(a.end, b.end);
  return {
    start, end,
    startOpen: (a.start === start && !!a.startOpen) || (b.start === start && !!b.startOpen),
    endOpen: (a.end === end && !!a.endOpen) || (b.end === end && !!b.endOpen),
  };
}

function intersect(a: readonly Span[], b: readonly Span[]): Span[] {
  const out: Span[] = [];
  for (const x of a) for (const y of b) {
    const w = intersectOne(x, y);
    if (nonEmpty(w)) out.push(w);
  }
  return normalize(out);
}

/** `a` without what `b` covers, open where a piece of `b` was cut away. */
function subtract(a: readonly Span[], b: readonly Span[]): Span[] {
  let pieces = a.map((w) => ({ ...w }));
  for (const c of b) {
    pieces = pieces.flatMap((p) => {
      if (!nonEmpty(intersectOne(p, c))) return [p];
      const left: Span = { start: p.start, startOpen: p.startOpen, end: c.start, endOpen: !c.startOpen };
      const right: Span = { start: c.end, startOpen: !c.endOpen, end: p.end, endOpen: p.endOpen };
      return [left, right].filter(nonEmpty);
    });
  }
  return normalize(pieces);
}

const union = (a: readonly Span[], b: readonly Span[]) => normalize([...a, ...b]);
const overlaps = (coverage: readonly Span[] | null, spans: readonly Span[]) =>
  coverage === null || intersect(normalize(coverage), normalize(spans)).length > 0;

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
  /** Higher wins. Equal ranks are segments whose relative precedence is unknown. */
  readonly rank: number;
}

/** Keys whose value names a body, in any frame definition. */
const BODY_KEY = /_(OBSERVER|TARGET|CENTER|BODY)$/;

/**
 * The text kernels, C-kernels and binary PCKs that a search reading `deps`
 * over `window` may need beyond its position kernels, as indices into
 * `kernels` (furnish order). A superset by construction; see the module notes.
 */
export function frameClosure(
  kernels: readonly DependencyKernel[],
  deps: SearchDependencies,
  window: KernelWindow,
  env: DependencyEnvironment,
  pad = KERNEL_WINDOW_PAD_SECONDS,
): FrameClosure {
  const reach = pad + Math.max(0, deps.lightTime ?? 0);
  const padded: Span[] = [{ start: window.start - reach, end: window.end + reach }];
  const pool = new FramePool(kernels);
  const needed = new Set<number>();
  const incomplete = new Set<string>();
  let everything = false;

  /** Unknown facts: select every kernel that could be on any chain, and stop reasoning. */
  const selectEverything = (reason: string) => {
    incomplete.add(reason);
    if (everything) return;
    everything = true;
    kernels.forEach((k, i) => {
      if ((k.kind === 'CK' || k.kind === 'BPCK' || k.kind === 'TEXT' || k.kind === 'UNKNOWN') && overlaps(k.coverage, padded)) needed.add(i);
    });
  };
  const result = (frameSpans: Map<number, Span[]>): FrameClosure => ({
    kernels: [...needed].sort((a, b) => a - b),
    frames: [...frameSpans].map(([id, spans]) => ({ id, name: pool.nameOf(id), spans: spans.map(({ start, end }) => ({ start, end })) }))
      .sort((a, b) => a.id - b.id),
    incomplete: [...incomplete],
    everything,
  });

  if (deps.unresolved?.length) {
    selectEverything(`the search could not be planned from its participants: ${deps.unresolved.join('; ')}`);
  }

  // Segments in SPICE's priority order: later kernel first; within a file,
  // later descriptor first when the order is known, otherwise all equal.
  const byBody = new Map<number, Segment[]>();
  kernels.forEach((k, index) => {
    const reaches = overlaps(k.coverage, padded);
    if (k.kind === 'UNKNOWN' && reaches) {
      selectEverything(`${k.name} is a kernel of unknown type, which could hold position or attitude data in any frame`);
    }
    if (k.kind !== 'SPK') return;
    if (k.spk === 'unknown' || k.spk === undefined) {
      if (reaches) selectEverything(`${k.name} has no recorded segment frames, so any frame could be on its chains`);
      return;
    }
    k.spk.forEach((s, i) => {
      const seg = { ...s, rank: index * 1e7 + (k.spkOrdered ? i + 1 : 0) };
      const list = byBody.get(s.body);
      if (list) list.push(seg);
      else byBody.set(s.body, [seg]);
    });
  });
  if (everything) return result(new Map());
  for (const list of byBody.values()) list.sort((a, b) => b.rank - a.rank);

  const addAll = (test: (k: DependencyKernel) => boolean, spans: readonly Span[]) =>
    kernels.forEach((k, i) => { if (test(k) && overlaps(k.coverage, spans)) needed.add(i); });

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
    const segments = byBody.get(body) ?? [];
    let open = fresh;
    for (let g = 0; g < segments.length && open.length > 0;) {
      // One rank at a time: segments of equal rank may each be the one used.
      const rank = segments[g]!.rank;
      let claimed: Span[] = [];
      for (; g < segments.length && segments[g]!.rank === rank; g++) {
        const seg = segments[g]!;
        const pieces = intersect(open, [{ start: seg.start, end: seg.end }]);
        if (pieces.length === 0) continue;
        claimed = union(claimed, pieces);
        needFrame(seg.frame, pieces);
        walkBody(seg.center, pieces);
      }
      open = subtract(open, claimed);
    }
  };

  const resolveFrame = (v: PoolValue): number | null => {
    if (typeof v === 'number') return null;
    const own = pool.idOf(v);
    if (own !== null) return own;
    const id = env.frameId?.(v);
    return id ? id : null;
  };
  const unreadableTexts = () =>
    pool.unknown.length > 0 &&
    (selectEverything(`text kernels that could not be read (${pool.unknown.map((i) => kernels[i]!.name).join(', ')}) could define or redefine any frame, structure or clock`), true);

  for (const body of deps.bodies) walkBody(body, padded);
  for (const f of deps.frames ?? []) {
    if (unreadableTexts()) return result(frameSpans);
    const id = typeof f === 'number' ? f : resolveFrame(f);
    // A frame nobody defines: nothing to select, and the search says so itself.
    if (id !== null) needFrame(id, padded);
  }

  const processed = new Map<number, Span[]>();
  while (frameQueue.length && !everything) {
    const frame = frameQueue.pop()!;
    const spans = frameSpans.get(frame)!;
    const fresh = subtract(spans, processed.get(frame) ?? []);
    if (fresh.length === 0) continue;
    processed.set(frame, spans);
    if (unreadableTexts()) break;

    const vars = pool.frameVariables(frame);
    if (vars.length === 0) {
      // Built in and not inertial: a body-fixed frame, oriented by a PCK.
      // Unknown to everyone: nothing selects it, and SPICE will say so.
      if (env.frameKnown?.(frame)) addAll((k) => k.kind === 'BPCK', fresh);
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
        // A body the definition names: its chain may be read to build the frame.
        const body = typeof v === 'string' ? (BODY_KEY.test(key) ? env.bodyId(v) : cls === 5 ? env.bodyId(v) : null)
          : BODY_KEY.test(key) ? v : null;
        if (body !== null && Number.isInteger(body)) walkBody(body, fresh);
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
    for (const [, entry] of pool.clockVariables(clock)) for (const source of entry.sources) needed.add(source);

    kernels.forEach((k, index) => {
      if (k.kind !== 'CK' || everything) return;
      if (k.ck === 'unknown' || k.ck === undefined) {
        // It may carry this structure, relative to anything.
        if (overlaps(k.coverage, fresh)) selectEverything(`${k.name} has no recorded structures, so it may orient ${pool.nameOf(frame) ?? frame} relative to any frame`);
        return;
      }
      for (const s of k.ck) {
        if (s.id !== structure) continue;
        const coverage = env.ckCoverage ? env.ckCoverage(index, structure) : s.coverage;
        if (!overlaps(coverage, fresh)) continue;
        needed.add(index);
        if (s.references === 'unknown') {
          selectEverything(`${k.name} does not record the base frames of structure ${structure}, so any frame could follow it`);
          return;
        }
        const where = coverage === null ? fresh : intersect(fresh, normalize(coverage));
        for (const r of s.references) needFrame(r, where.length ? where : fresh);
      }
    });
  }

  return result(frameSpans);
}
