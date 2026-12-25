/**
 * Readable label colour on a timeline band (#344 re-review). A band is drawn
 * as an opaque blend of its colour into the dark chrome, and its label takes
 * whichever of dark or light ink contrasts more with that actual fill, so a
 * label is never dimmed with its band and never grey on grey-blue.
 */

/** The dark chrome a band is blended into. */
export const CHROME_SURFACE = '#0c0d10';
const DARK_INK = '#101216';
const LIGHT_INK = '#eef0f3';

export function hexRgb(color: string): [number, number, number] | null {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim());
  if (!m) return null;
  const h = m[1]!.length === 3 ? [...m[1]!].map(c => c + c).join('') : m[1]!;
  return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16)) as [number, number, number];
}

/** WCAG relative luminance of an sRGB colour. */
export function luminance([r, g, b]: readonly [number, number, number]): number {
  const lin = (c: number) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

export function contrastRatio(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * The opaque fill of `color` at `strength` (0–1) over the chrome, and the ink
 * that reads best on it. An unparseable colour falls back to a neutral grey.
 */
export function bandPaint(color: string | undefined, strength: number, surface = CHROME_SURFACE): { fill: string; ink: string } {
  const c = hexRgb(color ?? '') ?? hexRgb('#8a96a8')!;
  const s = hexRgb(surface)!;
  const t = Math.max(0, Math.min(1, strength));
  const fill = c.map((v, i) => Math.round(v * t + s[i]! * (1 - t))) as [number, number, number];
  const dark = hexRgb(DARK_INK)!, light = hexRgb(LIGHT_INK)!;
  const ink = contrastRatio(fill, dark) >= contrastRatio(fill, light) ? DARK_INK : LIGHT_INK;
  return { fill: `rgb(${fill.join(' ')})`, ink };
}
