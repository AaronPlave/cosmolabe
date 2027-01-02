import { expect, it } from 'vitest';
import { sensorsOn } from '../body-tools';

const bodies = [
  { name: 'Cassini' }, { name: 'Remote sensing pallet', parentName: 'Cassini' }, { name: 'ISS NAC', parentName: 'Remote sensing pallet' },
  { name: 'MIMI', parentName: 'Cassini' }, { name: 'Huygens' }, { name: 'DISR', parentName: 'Huygens' },
];

it('finds a body’s sensors however deep they hang, and a sensor’s own', () => {
  const sensors = ['ISS NAC', 'MIMI', 'DISR'];
  expect(sensorsOn('Cassini', bodies, sensors)).toEqual(['ISS NAC', 'MIMI']);
  expect(sensorsOn('ISS NAC', bodies, sensors)).toEqual(['ISS NAC']);
  expect(sensorsOn('Saturn', bodies, sensors)).toEqual([]);
});

it('ends on a parent cycle', () => {
  expect(sensorsOn('C', [{ name: 'A', parentName: 'B' }, { name: 'B', parentName: 'A' }], ['A'])).toEqual([]);
});
