import { describe, expect, it } from 'vitest';
import { heightFieldBlur, heightFieldInput, heightFieldUnit, heightFieldView, heightFromDisplay, heightToDisplay, heightUnitFor, type HeightField } from '../height-units';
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

describe('a height field as the form drives it, keystroke by keystroke (#338 Jan 2 review)', () => {
  // The component's loop: show the view, take a keystroke, store km, show again.
  const typing = (start: string | undefined, keys: string, field: HeightField = {}) => {
    let km = start, state = field;
    const shown: { text: string; unit: string }[] = [];
    let text = '';
    for (const key of keys) {
      text = key === '\b' ? text.slice(0, -1) : text + key;
      const next = heightFieldInput(text, km, state);
      state = next.field; km = next.km;
      shown.push(heightFieldView(km, state));
    }
    return { km, state, shown };
  };
  it('keeps metres while typing past 1 km', () => {
    const r = typing(undefined, '1000');
    expect(r.shown.map(v => v.unit)).toEqual(['m', 'm', 'm', 'm']);
    expect(r.shown.map(v => v.text)).toEqual(['1', '10', '100', '1000']);
    expect(r.km).toBe('1');
    // After the field loses focus it still reads in metres, not as 1 km.
    expect(heightFieldView(r.km, heightFieldBlur(r.state))).toEqual({ unit: 'm', text: '1000' });
  });
  it('keeps km while typing below 1 km when the field started in km', () => {
    const r = typing('2', '0.5');
    expect(r.shown.every(v => v.unit === 'km')).toBe(true);
    expect(r.km).toBe('0.5');
  });
  it('shows a decimal, negative or emptied entry exactly as typed', () => {
    expect(typing(undefined, '1.').shown.at(-1)).toEqual({ unit: 'm', text: '1.' });
    expect(typing(undefined, '1.5').km).toBe('0.0015');
    const negative = typing(undefined, '-');
    expect(negative.shown[0]).toEqual({ unit: 'm', text: '-' });
    expect(typing(undefined, '-20').km).toBe('-0.02');
    const emptied = typing('0.5', '7\b');
    expect(emptied.shown.at(-1)).toEqual({ unit: 'm', text: '' });
    expect(emptied.km).toBe('');
  });
  it('converts only when someone chooses the other unit, keeping the stored km', () => {
    const r = typing(undefined, '1500');
    expect(r.km).toBe('1.5');
    expect(heightFieldView(r.km, heightFieldUnit('km'))).toEqual({ unit: 'km', text: '1.5' });
    expect(heightFieldView('0.0015', heightFieldUnit('km'))).toEqual({ unit: 'km', text: '0.0015' });
    expect(heightFieldView('1.5', heightFieldUnit('m'))).toEqual({ unit: 'm', text: '1500' });
  });
  it('starts a restored search in the unit its value reads best in', () => {
    expect(heightFieldView('0.5')).toEqual({ unit: 'm', text: '500' });
    expect(heightFieldView('2500')).toEqual({ unit: 'km', text: '2500' });
    expect(heightFieldView('')).toEqual({ unit: 'm', text: '' });
  });
});
