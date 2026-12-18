import { coverageAround, type CoverageInterval, type StateAvailability } from '@cosmolabe/core';

/** One labelled line under an availability row in the inspector. */
export interface FaultDetail { readonly label: string; readonly value: string }

/** How many kernel names to list before summarising the rest. */
const MAX_KERNELS = 2;

/**
 * The lines that explain a state answer (#43): the coverage window the epoch
 * falls in or outside of, the epoch itself when unavailable, the kernels that
 * supply (or would have supplied) the product, and the inputs a derived
 * quantity is missing. Pure, so the inspector and tests read the same text.
 *
 * `formatEt` renders an ET as the viewer does elsewhere (UTC).
 */
export function faultDetails(a: StateAvailability, formatEt: (et: number) => string): FaultDetail[] {
  const out: FaultDetail[] = [];
  const span = (c: CoverageInterval) => formatSpan(c, formatEt);
  if (a.coverage?.length && a.epoch !== undefined) {
    const { containing, before, after } = coverageAround(a.coverage, a.epoch);
    if (containing) out.push({ label: 'Coverage', value: span(containing) });
    else if (before && after) {
      out.push({ label: 'Coverage before', value: span(before) });
      out.push({ label: 'Coverage after', value: span(after) });
    } else if (after) out.push({ label: 'Coverage', value: span(after) });
    else if (before) out.push({ label: 'Coverage', value: span(before) });
  }
  if (!a.available && a.epoch !== undefined) out.push({ label: 'Requested', value: formatEt(a.epoch) });
  if (a.kernels?.length) {
    const names = a.kernels.map(k => k.kernel);
    const shown = names.slice(0, MAX_KERNELS).join(', ');
    out.push({ label: 'Source', value: names.length > MAX_KERNELS ? `${shown} +${names.length - MAX_KERNELS} more` : shown });
  }
  for (const d of a.dependencies ?? []) {
    out.push({ label: `${d.body} ${d.channel}`, value: d.availability.message ?? 'Unavailable' });
  }
  return out;
}

/** `start → end`, dropping the end's date when both fall on the same day. */
function formatSpan(c: CoverageInterval, formatEt: (et: number) => string): string {
  const start = formatEt(c.start);
  const end = formatEt(c.end);
  const [startDay] = start.split(' ');
  const [endDay, ...endRest] = end.split(' ');
  return startDay === endDay && endRest.length ? `${start} → ${endRest.join(' ')}` : `${start} → ${end}`;
}
