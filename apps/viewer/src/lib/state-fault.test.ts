import { describe, expect, it } from 'vitest';
import { faultDetails, provenanceNote, provenanceNotes, stateNotices } from './state-fault';

// A readable stand-in for etToUtcString: ET as "day HH:00 UTC".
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
    expect(n).toMatchObject({ channel: 'attitude', label: 'Pointing', title: 'Pointing unavailable', headline: 'After coverage', tone: 'fault' });
    expect(n.details[0]).toMatchObject({ label: 'Reason', value: 'After CASSINI_SC_COORD CK coverage.', mono: false });
  });

  it("shows the renderer's attitude fault once when the universe has no structured answer", () => {
    const notices = stateNotices({ position: { available: true } }, 'error', fmt);
    expect(notices).toEqual([{ channel: 'attitude', label: 'Pointing', title: 'Pointing unavailable', headline: 'Error', tone: 'fault', reason: 'error', details: [] }]);
  });

  it('tells loading data, a failed load and a gap apart', () => {
    expect(stateNotices({ position: { available: false, reason: 'pending' } }, null, fmt)[0]).toMatchObject({ title: 'Loading position', tone: 'loading' });
    expect(stateNotices({ position: { available: true }, attitude: { available: false, reason: 'load-failed' } }, null, fmt)[0])
      .toMatchObject({ title: 'Pointing failed to load', tone: 'failed' });
    expect(stateNotices({ position: { available: false, reason: 'gap' } }, null, fmt)[0]).toMatchObject({ title: 'Position unavailable', headline: 'Coverage gap', tone: 'fault' });
    // No reason worth a word: the title says it all.
    expect(stateNotices({ position: { available: false } }, null, fmt)[0]).toMatchObject({ title: 'Position unavailable', headline: '' });
  });
});

describe('faultDetails', () => {
  it('explains attitude past the end of its CK, saying UTC once and keeping file names monospace', () => {
    expect(faultDetails({
      available: false, reason: 'after-coverage', message: 'After CASSINI_SC_COORD CK coverage.', epoch: 127,
      coverage: [{ start: 82, end: 110 }],
      kernels: [{ kernel: '04183_04185ra.bc', coverage: [], relation: 'last-before' }],
    }, fmt)).toEqual([
      { label: 'Reason', value: 'After CASSINI_SC_COORD CK coverage.', mono: false, stack: true },
      { label: 'Requested', value: 'D1 27:00 UTC', mono: true },
      { label: 'Ends', value: 'D1 10:00', mono: true },
      { label: 'Ends in', value: '04183_04185ra.bc', mono: true },
    ]);
  });

  it('gives both boundaries of a gap and the files they belong to', () => {
    expect(faultDetails({
      available: false, reason: 'gap', epoch: 150, coverage: [{ start: 101, end: 120 }, { start: 160, end: 170 }],
      kernels: [
        { kernel: 'recon.bc', coverage: [], relation: 'last-before' },
        { kernel: 'pred.bc', coverage: [], relation: 'next-after' },
      ],
    }, fmt).map(d => [d.label, d.value])).toEqual([
      ['Requested', 'D1 50:00 UTC'],
      ['Ends', 'D1 20:00'],
      ['Resumes', 'D1 60:00'],
      ['Ends in', 'recon.bc'],
      ['Resumes in', 'pred.bc'],
    ]);
  });

  it('calls kernels covering the epoch candidates, summarises many, and lists missing inputs and the diagnostic last', () => {
    expect(faultDetails({
      available: false, reason: 'dependency',
      kernels: ['a.bc', 'b.bc', 'c.bc'].map(kernel => ({ kernel, coverage: [], relation: 'covers-epoch' as const })),
      dependencies: [{ body: 'Saturn', channel: 'attitude', availability: { available: false, message: 'After IAU_SATURN CK coverage.' } }],
      diagnostic: 'SPICE(NOFRAMECONNECT)',
    }, fmt)).toEqual([
      { label: 'Candidates', value: 'a.bc, b.bc +1 more', mono: true },
      { label: 'Needs Saturn pointing', value: 'After IAU_SATURN CK coverage.', mono: false, stack: true },
      { label: 'Diagnostic', value: 'SPICE(NOFRAMECONNECT)', mono: true, stack: true },
    ]);
  });
});

describe('provenance', () => {
  it('only notes distinctions a reader acts on', () => {
    expect(provenanceNote({ available: true })).toBeNull();
    expect(provenanceNote({ available: true, classification: 'reconstructed' })).toBe('Reconstructed');
    expect(provenanceNote({ available: true, classification: 'planned' })).toBe('Predicted');
    expect(provenanceNote({ available: true, classification: 'planned', authority: 'exploratory' })).toBe('Predicted · exploratory');
    expect(provenanceNote({ available: true, fallbackFrame: 'ROS_SA+Y_ZERO' })).toBe('Rest pose (ROS_SA+Y_ZERO)');
    expect(provenanceNote({ available: false, reason: 'gap' })).toBeNull();
  });

  it('shows no healthy pointing line beside a renderer fault', () => {
    const state = { position: { available: true, classification: 'reconstructed' as const }, attitude: { available: true, classification: 'reconstructed' as const } };
    expect(provenanceNotes(state, null).map(r => r.label)).toEqual(['Position', 'Pointing']);
    expect(provenanceNotes(state, 'error').map(r => r.label)).toEqual(['Position']);
  });
});
