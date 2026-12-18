import { coverageAround, type StateAvailability } from '@cosmolabe/core';

/** The state product a notice is about. */
export type StateChannel = 'position' | 'attitude';

/** One labelled line inside a notice's collapsed details. */
export interface FaultDetail { readonly label: string; readonly value: string }

/**
 * One compact status line in the inspector (#43): a short headline for a
 * missing state product, with the explanation kept behind a disclosure.
 * Healthy state produces no notice at all.
 */
export interface StateNotice {
  readonly channel: StateChannel;
  /** What the readout is about: "Position" or "Pointing". */
  readonly label: string;
  /** A few words, shown by default. Never an engine error string. */
  readonly headline: string;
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
export type RenderedAttitudeFault = 'coverage' | 'pending' | 'unavailable' | 'error' | null | undefined;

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
    const reason = renderedAttitude === 'coverage' ? 'gap' : renderedAttitude;
    out.push({ channel: 'attitude', label: LABEL.attitude, headline: headline('attitude', reason), reason, details: [] });
  }
  return out;
}

function notice(channel: StateChannel, a: StateAvailability, formatEt: (et: number) => string): StateNotice {
  const reason = a.reason ?? 'unavailable';
  return { channel, label: LABEL[channel], headline: headline(channel, reason), reason, details: faultDetails(a, formatEt) };
}

/** The few words shown by default. Pending data reads differently from a real gap. */
export function headline(channel: StateChannel, reason: string): string {
  const data = channel === 'position' ? 'trajectory' : 'pointing';
  switch (reason) {
    case 'pending': return `Waiting for ${data} data`;
    case 'before-coverage':
    case 'after-coverage':
    case 'gap': return `Outside ${data} coverage`;
    case 'stale': return `${capitalize(data)} feed is not updating`;
    case 'disconnected': return `${capitalize(data)} feed disconnected`;
    case 'error': return `${LABEL[channel]} could not be resolved`;
    default: return `${LABEL[channel]} unavailable`;
  }
}

/**
 * The lines behind a notice: the plain reason, the coverage boundaries
 * nearest the epoch, the requested time, the loaded kernels around it (as
 * candidates, never as the evaluated source), the inputs a derived quantity
 * is missing, and the engine's own text last. Pure, so the inspector and
 * tests read the same text. `formatEt` renders an ET as the viewer does (UTC).
 */
export function faultDetails(a: StateAvailability, formatEt: (et: number) => string): FaultDetail[] {
  const out: FaultDetail[] = [];
  if (a.message) out.push({ label: 'Reason', value: a.message });
  if (a.coverage?.length && a.epoch !== undefined) {
    const { containing, before, after } = coverageAround(a.coverage, a.epoch);
    if (containing) out.push({ label: 'Coverage', value: `${formatEt(containing.start)} → ${formatEt(containing.end)}` });
    if (before) out.push({ label: 'Coverage ends', value: formatEt(before.end) });
    if (after) out.push({ label: before ? 'Coverage resumes' : 'Coverage starts', value: formatEt(after.start) });
  }
  if (!a.available && a.epoch !== undefined) out.push({ label: 'Requested', value: formatEt(a.epoch) });
  for (const [relation, label] of [
    ['covers-epoch', 'Loaded kernels covering this time'],
    ['last-before', 'Coverage ends in'],
    ['next-after', 'Coverage resumes in'],
  ] as const) {
    const names = (a.kernels ?? []).filter(k => k.relation === relation).map(k => k.kernel);
    if (names.length) out.push({ label, value: listNames(names) });
  }
  for (const d of a.dependencies ?? []) {
    out.push({
      label: `Needs ${d.body} ${d.channel === 'attitude' ? 'pointing' : 'position'}`,
      value: d.availability.message ?? headline(d.channel, d.availability.reason ?? ''),
    });
  }
  if (a.diagnostic) out.push({ label: 'Diagnostic', value: a.diagnostic });
  return out;
}

/**
 * A quiet line for a healthy answer, only where it carries a distinction a
 * reader acts on: predicted or exploratory data, or a part shown in its rest
 * pose. Plain "available" says nothing and gets no line.
 */
export function provenanceNote(a: StateAvailability | undefined): string | null {
  if (!a?.available) return null;
  if (a.fallbackFrame) return `Rest pose (${a.fallbackFrame})`;
  // Reconstructed and authoritative data are the normal case and need no word.
  const kind = a.classification === 'planned' ? 'Predicted'
    : a.classification === 'synthetic' || a.classification === 'exploratory' ? capitalize(a.classification) : null;
  if (a.authority === 'exploratory' && kind !== 'Exploratory') return kind ? `${kind} · exploratory` : 'Exploratory';
  return kind;
}

function listNames(names: readonly string[]): string {
  const shown = names.slice(0, MAX_KERNELS).join(', ');
  return names.length > MAX_KERNELS ? `${shown} +${names.length - MAX_KERNELS} more` : shown;
}

function capitalize(s: string): string { return s[0].toUpperCase() + s.slice(1); }
