import { describe, expect, it } from 'vitest';
import { heightFromDisplay, heightToDisplay, heightUnitFor } from '../height-units';
import { formatKm } from '../event-query';

describe('metre or kilometre entry for altitude heights (#338 owner review)', () => {
  it('stores what is typed in metres as kilometres, and shows it back in metres', () => {
    expect(heightFromDisplay('2', 'm')).toBe('0.002');
    expect(heightToDisplay('0.002', 'm')).toBe('2');
    expect(heightFromDisplay('2', 'km')).toBe('2');
    expect(heightToDisplay('0.001', 'm')).toBe('1');
    expect(heightToDisplay('0.0003', 'm')).toBe('0.3');
    expect(heightFromDisplay('', 'm')).toBe('');
    expect(heightFromDisplay('abc', 'm')).toBe('abc');
  });
  it('reads low heights in metres and high ones in km', () => {
    expect(heightUnitFor('0.002')).toBe('m');
    expect(heightUnitFor('')).toBe('m');
    expect(heightUnitFor(undefined)).toBe('m');
    expect(heightUnitFor('2')).toBe('km');
  });
  it('shows a value that rounds to zero as 0.0 m without hiding a real negative clearance', () => {
    expect(formatKm(-0.00001)).toBe('0.0 m');
    expect(formatKm(-0)).toBe('0.0 m');
    expect(formatKm(-0.0003)).toBe('-0.3 m');
    expect(formatKm(-2)).toBe('-2.0 km');
    expect(formatKm(0.0123)).toBe('12.3 m');
  });
});
