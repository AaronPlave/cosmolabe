import { describe, expect, it } from 'vitest';
import { faultDetails } from './state-fault';

// A readable stand-in for etToUtcString: ET as "day HH:MM UTC".
const fmt = (et: number) => `D${Math.floor(et / 100)} ${String(et % 100).padStart(2, '0')}:00 UTC`;

describe('faultDetails', () => {
  it('explains attitude past the end of its CK: window, epoch and kernel', () => {
    expect(faultDetails({
      available: false, reason: 'after-coverage', epoch: 127,
      coverage: [{ start: 82, end: 110 }],
      kernels: [{ kernel: '04183_04185ra.bc', coverage: [] }],
    }, fmt)).toEqual([
      { label: 'Coverage', value: 'D0 82:00 UTC → D1 10:00 UTC' },
      { label: 'Requested', value: 'D1 27:00 UTC' },
      { label: 'Source', value: '04183_04185ra.bc' },
    ]);
  });

  it('shows both sides of a gap, and the same day once', () => {
    expect(faultDetails({ available: false, reason: 'gap', epoch: 150, coverage: [{ start: 101, end: 120 }, { start: 160, end: 170 }] }, fmt))
      .toEqual([
        { label: 'Coverage before', value: 'D1 01:00 UTC → 20:00 UTC' },
        { label: 'Coverage after', value: 'D1 60:00 UTC → 70:00 UTC' },
        { label: 'Requested', value: 'D1 50:00 UTC' },
      ]);
  });

  it('shows the containing window and no epoch when available', () => {
    expect(faultDetails({ available: true, epoch: 105, coverage: [{ start: 101, end: 120 }] }, fmt))
      .toEqual([{ label: 'Coverage', value: 'D1 01:00 UTC → 20:00 UTC' }]);
  });

  it('summarises many kernels and lists missing inputs of a derived quantity', () => {
    expect(faultDetails({
      available: false, reason: 'dependency',
      kernels: ['a.bc', 'b.bc', 'c.bc'].map(kernel => ({ kernel, coverage: [] })),
      dependencies: [{ body: 'Saturn', channel: 'attitude', availability: { available: false, message: 'After IAU_SATURN CK coverage.' } }],
    }, fmt)).toEqual([
      { label: 'Source', value: 'a.bc, b.bc +1 more' },
      { label: 'Saturn attitude', value: 'After IAU_SATURN CK coverage.' },
    ]);
  });
});
