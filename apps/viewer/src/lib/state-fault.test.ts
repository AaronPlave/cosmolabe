import { describe, expect, it } from 'vitest';
import { faultDetails, provenanceNote, stateNotices } from './state-fault';

// A readable stand-in for etToUtcString: ET as "day HH:MM UTC".
const fmt = (et: number) => `D${Math.floor(et / 100)} ${String(et % 100).padStart(2, '0')}:00 UTC`;

describe('stateNotices', () => {
  it('says nothing for healthy state', () => {
    expect(stateNotices({ position: { available: true }, attitude: { available: true } }, null, fmt)).toEqual([]);
    expect(stateNotices(null, undefined, fmt)).toEqual([]);
  });

  it('gives one short headline per missing product, with details kept separate', () => {
    const [n] = stateNotices({
      position: { available: true },
      attitude: { available: false, reason: 'after-coverage', message: 'After CASSINI_SC_COORD CK coverage.', epoch: 127, coverage: [{ start: 82, end: 110 }] },
    }, 'coverage', fmt);
    expect(n).toMatchObject({ channel: 'attitude', label: 'Pointing', headline: 'Outside pointing coverage' });
    expect(n.details[0]).toEqual({ label: 'Reason', value: 'After CASSINI_SC_COORD CK coverage.' });
  });

  it('shows the renderer\'s attitude fault once when the universe has no structured answer', () => {
    const notices = stateNotices({ position: { available: true } }, 'error', fmt);
    expect(notices).toEqual([{ channel: 'attitude', label: 'Pointing', headline: 'Pointing could not be resolved', reason: 'error', details: [] }]);
  });

  it('tells pending data from a gap', () => {
    const pending = stateNotices({ position: { available: false, reason: 'pending' } }, null, fmt);
    const gap = stateNotices({ position: { available: false, reason: 'gap' } }, null, fmt);
    expect(pending[0].headline).toBe('Waiting for trajectory data');
    expect(gap[0].headline).toBe('Outside trajectory coverage');
  });
});

describe('faultDetails', () => {
  it('explains attitude past the end of its CK: reason, boundary, epoch and the kernel coverage ends in', () => {
    expect(faultDetails({
      available: false, reason: 'after-coverage', message: 'After CASSINI_SC_COORD CK coverage.', epoch: 127,
      coverage: [{ start: 82, end: 110 }],
      kernels: [{ kernel: '04183_04185ra.bc', coverage: [], relation: 'last-before' }],
    }, fmt)).toEqual([
      { label: 'Reason', value: 'After CASSINI_SC_COORD CK coverage.' },
      { label: 'Coverage ends', value: 'D1 10:00 UTC' },
      { label: 'Requested', value: 'D1 27:00 UTC' },
      { label: 'Coverage ends in', value: '04183_04185ra.bc' },
    ]);
  });

  it('gives both boundaries of a gap and the files they belong to', () => {
    expect(faultDetails({
      available: false, reason: 'gap', epoch: 150, coverage: [{ start: 101, end: 120 }, { start: 160, end: 170 }],
      kernels: [
        { kernel: 'recon.bc', coverage: [], relation: 'last-before' },
        { kernel: 'pred.bc', coverage: [], relation: 'next-after' },
      ],
    }, fmt)).toEqual([
      { label: 'Coverage ends', value: 'D1 20:00 UTC' },
      { label: 'Coverage resumes', value: 'D1 60:00 UTC' },
      { label: 'Requested', value: 'D1 50:00 UTC' },
      { label: 'Coverage ends in', value: 'recon.bc' },
      { label: 'Coverage resumes in', value: 'pred.bc' },
    ]);
  });

  it('calls kernels covering the epoch candidates, summarises many, and lists missing inputs and the diagnostic last', () => {
    expect(faultDetails({
      available: false, reason: 'dependency',
      kernels: ['a.bc', 'b.bc', 'c.bc'].map(kernel => ({ kernel, coverage: [], relation: 'covers-epoch' as const })),
      dependencies: [{ body: 'Saturn', channel: 'attitude', availability: { available: false, message: 'After IAU_SATURN CK coverage.' } }],
      diagnostic: 'SPICE(NOFRAMECONNECT)',
    }, fmt)).toEqual([
      { label: 'Loaded kernels covering this time', value: 'a.bc, b.bc +1 more' },
      { label: 'Needs Saturn pointing', value: 'After IAU_SATURN CK coverage.' },
      { label: 'Diagnostic', value: 'SPICE(NOFRAMECONNECT)' },
    ]);
  });
});

describe('provenanceNote', () => {
  it('only notes distinctions a reader acts on', () => {
    expect(provenanceNote({ available: true })).toBeNull();
    expect(provenanceNote({ available: true, classification: 'reconstructed' })).toBe('Reconstructed');
    expect(provenanceNote({ available: true, classification: 'planned' })).toBe('Predicted');
    expect(provenanceNote({ available: true, classification: 'planned', authority: 'exploratory' })).toBe('Predicted · exploratory');
    expect(provenanceNote({ available: true, fallbackFrame: 'ROS_SA+Y_ZERO' })).toBe('Rest pose (ROS_SA+Y_ZERO)');
    expect(provenanceNote({ available: false, reason: 'gap' })).toBeNull();
  });
});
