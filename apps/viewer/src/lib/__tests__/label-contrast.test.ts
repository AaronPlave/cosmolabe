import { describe, expect, it } from 'vitest';
import { bandPaint, contrastRatio, hexRgb } from '../label-contrast';

const rgb = (css: string) => css.match(/\d+/g)!.map(Number) as [number, number, number];

describe('band label contrast', () => {
  it('puts light ink on a dim band and dark ink on a bright one', () => {
    expect(bandPaint('#8a96a8', 0.3).ink).toBe('#eef0f3');
    expect(bandPaint('#b69bd3', 1).ink).toBe('#101216');
    expect(bandPaint('#ffe066', 1).ink).toBe('#101216');
    expect(bandPaint('#1f3a93', 1).ink).toBe('#eef0f3');
  });
  it('keeps every label at accessible contrast with its actual fill, dim or current', () => {
    for (const c of ['#8a96a8', '#b69bd3', '#6cadd4', '#e0a060', '#5fbf7f', '#1f3a93', '#ffe066'])
      for (const s of [0.3, 1]) { // the strengths bands are drawn at
        const { fill, ink } = bandPaint(c, s);
        expect(contrastRatio(rgb(fill), hexRgb(ink)!)).toBeGreaterThanOrEqual(4.5);
      }
  });
  it('falls back to a neutral band for an unknown colour', () => {
    expect(bandPaint('not-a-colour', 0.3)).toEqual(bandPaint('#8a96a8', 0.3));
  });
});
