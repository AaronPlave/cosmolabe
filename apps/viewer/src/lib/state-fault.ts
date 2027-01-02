import { coverageAround, type StateAvailability } from '@cosmolabe/core';

/** The state product a notice is about. */
export type StateChannel = 'position' | 'attitude';

/**
 * One labelled line inside a notice's collapsed details. `mono` marks a
 * timestamp or file name (monospace); prose is in the interface font.
 * `stack` puts a long free-form value under its label instead of beside it,
 * so it wraps in the panel's width rather than widening it.
 */
export interface FaultDetail { readonly label: string; readonly value: string; readonly mono: boolean; readonly stack?: boolean }

/**
 * One compact status line in the inspector (#43): a short headline for a
 * missing state product, with the explanation kept behind a disclosure.
 * Healthy state produces no notice at all.
 */
export interface StateNotice {
  readonly channel: StateChannel;
  /** What the readout is about: "Position" or "Pointing". */
  readonly label: string;
  /** The status, channel first: "Pointing unavailable", "Loading pointing", "Pointing failed to load". */
  readonly title: string;
  /** A few words on why, shown beside the title. Never an engine error string. */
  readonly headline: string;
  /**
   * How the notice reads: `loading` is quiet (data on its way), `failed` marks
   * data that exists but could not be loaded, `fault` everything else, such as
   * an expected gap in the source.
   */
  readonly tone: 'fault' | 'loading' | 'failed';
  readonly reason: string;
  /** Shown only when the notice is opened. Empty when there is nothing to add. */
  readonly details: readonly FaultDetail[];
}

/** How many kernel names to list per line before summarising the rest. */
const MAX_KERNELS = 2;

const LABEL: Record<StateChannel, string> = { position: 'Position', attitude: 'Pointing' };

/**
 * The renderer's own view of a body's attitude, for when the universe has no
 * structured answer (a rotation that is not coverage-aware but threw).
 */
export type RenderedAttitudeFault = 'coverage' | 'pending' | 'not-loaded' | 'failed' | 'unavailable' | 'error' | null | undefined;

/**
 * The notices for one body: at most one per state product, and none while it
 * is healthy. Attitude prefers the structured answer and falls back to the
 * renderer's reason, so the inspector never shows the same fault twice.
 */
export function stateNotices(
  state: { position: StateAvailability; attitude?: StateAvailability } | null | undefined,
  renderedAttitude: RenderedAttitudeFault,
  formatEt: (et: number) => string,
): StateNotice[] {
  const out: StateNotice[] = [];
  if (state && !state.position.available) out.push(notice('position', state.position, formatEt));
  if (state?.attitude && !state.attitude.available) out.push(notice('attitude', state.attitude, formatEt));
  else if (renderedAttitude) {
    const reason = renderedAttitude === 'coverage' ? 'gap' : renderedAttitude === 'failed' ? 'load-failed' : renderedAttitude;
    out.push({ channel: 'attitude', label: LABEL.attitude, ...status('attitude', reason), reason, details: [] });
  }
  return out;
}

function notice(channel: StateChannel, a: StateAvailability, formatEt: (et: number) => string): StateNotice {
  const reason = a.reason ?? 'unavailable';
  return { channel, label: LABEL[channel], ...status(channel, reason), reason, details: faultDetails(a, formatEt) };
}

/** The title, short reason and tone for a missing product. */
function status(channel: StateChannel, reason: string): Pick<StateNotice, 'title' | 'headline' | 'tone'> {
  const name = LABEL[channel];
  if (reason === 'pending') return { title: `Loading ${name.toLowerCase()}`, headline: '', tone: 'loading' };
  if (reason === 'not-loaded') return { title: `${name} not loaded`, headline: '', tone: 'fault' };
  if (reason === 'load-failed') return { title: `${name} failed to load`, headline: '', tone: 'failed' };
  const why = headline(reason);
  return { title: `${name} unavailable`, headline: why === 'Unavailable' ? '' : why, tone: 'fault' };
}

/** The few words shown by default, beside "Position" or "Pointing". Pending data reads differently from a real gap. */
export function headline(reason: string): string {
  switch (reason) {
    case 'pending': return 'Loading';
    case 'not-loaded': return 'Not loaded';
    case 'load-failed': return 'Load failed';
    case 'before-coverage': return 'Before coverage';
    case 'after-coverage': return 'After coverage';
    case 'gap': return 'Coverage gap';
    case 'stale': return 'Feed stale';
    case 'disconnected': return 'Feed disconnected';
    case 'error': return 'Error';
    case 'dependency': return 'Input missing';
    case 'unmodeled': return 'No model';
    default: return 'Unavailable';
  }
}

/** Free-form text longer than this goes under its label rather than beside it. */
const STACK_AT = 28;

/**
 * The lines behind a notice: the plain reason, the coverage boundaries
 * nearest the epoch, the requested time, the loaded kernels around it (as
 * candidates, never as the evaluated source), the inputs a derived quantity
 * is missing, and the engine's own text last. Times say UTC once, on the
 * first. Pure, so the inspector and tests read the same text. `formatEt`
 * renders an ET as the viewer does (`… UTC`).
 */
export function faultDetails(a: StateAvailability, formatEt: (et: number) => string): FaultDetail[] {
  const out: FaultDetail[] = [];
  let utc = true;
  const time = (et: number) => {
    const t = formatEt(et).replace(/ UTC$/, '');
    if (!utc) return t;
    utc = false;
    return `${t} UTC`;
  };
  const text = (label: string, value: string): FaultDetail => ({ label, value, mono: false, ...(value.length > STACK_AT ? { stack: true } : {}) });
  if (a.message) out.push(text('Reason', a.message));
  const { containing, before, after } = a.coverage?.length && a.epoch !== undefined ? coverageAround(a.coverage, a.epoch) : {};
  if (!a.available && a.epoch !== undefined) out.push({ label: 'Requested', value: time(a.epoch), mono: true });
  if (containing) out.push({ label: 'Covered', value: `${time(containing.start)} → ${time(containing.end)}`, mono: true, stack: true });
  if (before) out.push({ label: 'Ends', value: time(before.end), mono: true });
  if (after) out.push({ label: before ? 'Resumes' : 'Starts', value: time(after.start), mono: true });
  const kernelLine = (label: string, names: readonly string[]) => {
    if (names.length) out.push({ label, value: listNames(names), mono: true, ...(names.join(', ').length > STACK_AT ? { stack: true } : {}) });
  };
  const covering = (a.kernels ?? []).filter(k => k.relation === 'covers-epoch');
  // A streamed source says where each covering file is; an eager pool holds them all.
  kernelLine('Loading', covering.filter(k => k.residency === 'pending').map(k => k.kernel));
  kernelLine('Not loaded', covering.filter(k => k.residency === 'absent').map(k => k.kernel));
  kernelLine('Failed', covering.filter(k => k.residency === 'failed').map(k => k.kernel));
  kernelLine('Candidates', covering.filter(k => !k.residency || k.residency === 'resident').map(k => k.kernel));
  kernelLine('Ends in', (a.kernels ?? []).filter(k => k.relation === 'last-before').map(k => k.kernel));
  kernelLine(before ? 'Resumes in' : 'Starts in', (a.kernels ?? []).filter(k => k.relation === 'next-after').map(k => k.kernel));
  for (const d of a.dependencies ?? []) {
    out.push(text(`Needs ${d.body} ${d.channel === 'attitude' ? 'pointing' : 'position'}`, d.availability.message ?? headline(d.availability.reason ?? '')));
  }
  if (a.diagnostic) out.push({ label: 'Diagnostic', value: a.diagnostic, mono: true, stack: true });
  return out;
}

/**
 * A quiet line for a healthy answer, only where it carries a distinction a
 * reader acts on: the classification a source declares (reconstructed,
 * predicted, ...), exploratory data, or a part shown in its rest pose.
 * Plain "available" says nothing and gets no line.
 */
export function provenanceNote(a: StateAvailability | undefined): string | null {
  if (!a?.available) return null;
  if (a.fallbackFrame) return `Rest pose (${a.fallbackFrame})`;
  const kind = a.classification === 'planned' ? 'Predicted'
    : a.classification ? capitalize(a.classification) : null;
  if (a.authority === 'exploratory' && kind !== 'Exploratory') return kind ? `${kind} · exploratory` : 'Exploratory';
  return kind;
}

/**
 * The quiet lines for one body, by product. A product with a fault shown for
 * it, by the universe or the renderer, gets no healthy line beside it.
 */
export function provenanceNotes(
  state: { position: StateAvailability; attitude?: StateAvailability } | null | undefined,
  renderedAttitude: RenderedAttitudeFault,
): { label: string; note: string }[] {
  if (!state) return [];
  const rows: { label: string; note: string | null }[] = [
    { label: LABEL.position, note: provenanceNote(state.position) },
    { label: LABEL.attitude, note: renderedAttitude ? null : provenanceNote(state.attitude) },
  ];
  return rows.filter((r): r is { label: string; note: string } => r.note !== null);
}

function listNames(names: readonly string[]): string {
  const shown = names.slice(0, MAX_KERNELS).join(', ');
  return names.length > MAX_KERNELS ? `${shown} +${names.length - MAX_KERNELS} more` : shown;
}

function capitalize(s: string): string { return s[0].toUpperCase() + s.slice(1); }

