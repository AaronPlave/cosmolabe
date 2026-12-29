/**
 * Unit-aware entry for the height fields of altitude searches. The query and
 * shared views keep kilometres; people flying a few metres off the ground can
 * type metres instead of doing the arithmetic.
 */
export type HeightUnit = 'm' | 'km';

/** The unit a stored kilometre value reads best in: metres below 1 km, and for an empty field. */
export function heightUnitFor(km: string | undefined): HeightUnit {
  const value = Number(km);
  return km === undefined || km.trim() === '' || !Number.isFinite(value) || Math.abs(value) < 1 ? 'm' : 'km';
}

/** A stored kilometre value as typed in `unit`. Empty stays empty. */
export function heightToDisplay(km: string | undefined, unit: HeightUnit): string {
  if (km === undefined || km.trim() === '') return '';
  const value = Number(km);
  if (!Number.isFinite(value)) return km;
  return unit === 'm' ? String(Number((value * 1000).toPrecision(12))) : String(value);
}

/** What someone typed in `unit`, stored as kilometres. Empty or unparsable text is kept for validation to explain. */
export function heightFromDisplay(text: string, unit: HeightUnit): string {
  if (text.trim() === '') return '';
  const value = Number(text);
  if (!Number.isFinite(value)) return text;
  return unit === 'm' ? String(Number((value / 1000).toPrecision(12))) : String(value);
}
