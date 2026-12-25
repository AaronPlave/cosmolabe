import { describe, expect, it } from 'vitest';
import { formatLatitude, formatLongitude } from '../SceneHit';

describe('surface coordinate formatting', () => {
  it('prints a value that rounds to zero as N/E, never 0° S or 0° W', () => {
    expect(formatLatitude(-1e-12, 4)).toBe('0.0000° N');
    expect(formatLongitude(-1e-12, 4)).toBe('0.0000° E');
    expect(formatLatitude(-0.5, 0)).toBe('1° S');
    expect(formatLatitude(-0.00004, 4)).toBe('0.0000° N');
    expect(formatLatitude(-12.5, 1)).toBe('12.5° S');
    expect(formatLongitude(-0.25, 2)).toBe('0.25° W');
  });
});
