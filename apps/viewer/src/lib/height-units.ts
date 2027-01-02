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

/**
 * One height field's entry state: the unit it is shown in once someone edits
 * or chooses it, and the exact text being typed. Without the draft, a value
 * such as "1." or "-" would be rewritten mid-keystroke; without pinning the
 * unit, typing 1000 in metres would flip the field to "1 km" while typing.
 */
export interface HeightField {
  /** Set by the first edit or an explicit choice; until then the unit follows the stored value. */
  unit?: HeightUnit;
  /** The text as typed, shown until the field loses focus or its unit changes. */
  draft?: string;
}

/** What the field shows for a stored kilometre value. */
export function heightFieldView(km: string | undefined, field: HeightField = {}): { unit: HeightUnit; text: string } {
  const unit = field.unit ?? heightUnitFor(km);
  return { unit, text: field.draft ?? heightToDisplay(km, unit) };
}

/** Someone typed `text`: the unit stays as shown, and the value is stored in km. */
export function heightFieldInput(text: string, km: string | undefined, field: HeightField = {}): { field: HeightField; km: string } {
  const unit = field.unit ?? heightUnitFor(km);
  return { field: { unit, draft: text }, km: heightFromDisplay(text, unit) };
}

/** Someone chose a unit: the same stored value is shown in it. */
export function heightFieldUnit(unit: HeightUnit): HeightField {
  return { unit };
}

/** The field lost focus: show the stored value in the pinned unit. */
export function heightFieldBlur(field: HeightField = {}): HeightField {
  return field.unit ? { unit: field.unit } : {};
}
