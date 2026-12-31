import { describe, expect, it } from 'vitest';
import { bufferLimitNote, formatDuration, humanDuration, pickUnit } from './trajectory-display';

describe('trajectory display (#349)', () => {
  it('shows short durations in seconds or minutes, without floating-point residue', () => {
    // Bennu proximity trails are minutes long.
    expect(pickUnit(300)).toBe('min');
    expect(formatDuration(300, 'min')).toBe('5');
    expect(pickUnit(90)).toBe('s');
    expect(formatDuration(90, 's')).toBe('90');
    expect(formatDuration(7199.99, 'h')).toBe('2');
    expect(formatDuration(300, 'h')).toBe('0.0833');
    expect(formatDuration(0.36, 'h')).toBe('0.0001');
    expect(formatDuration(0.036, 'h')).toBe('0.00001');
    expect(humanDuration(400 * 86400)).toBe('400 d');
    expect(humanDuration(45 * 60)).toBe('45 min');
  });

  it('notes the streamed buffer only when it cuts this object\'s own path', () => {
    const limit = 400 * 86400;
    // Saturn: a 10-year trail from an eager ephemeris is not limited by the stream.
    expect(bufferLimitNote({ streamedTrajectory: false, limitSeconds: limit, past: 5 * 3.156e7, future: 5 * 3.156e7 })).toBeNull();
    // A streamed spacecraft within the limit: nothing to say.
    expect(bufferLimitNote({ streamedTrajectory: true, limitSeconds: limit, past: 10 * 86400, future: 10 * 86400 })).toBeNull();
    // A streamed spacecraft asking for more: the side that is cut.
    expect(bufferLimitNote({ streamedTrajectory: true, limitSeconds: limit, past: 600 * 86400, future: 10 * 86400 }))
      .toBe('The past beyond 400 d is cut by the streamed kernel buffer for this object.');
    expect(bufferLimitNote({ streamedTrajectory: true, limitSeconds: null, past: 600 * 86400, future: 600 * 86400 })).toBeNull();
  });
});
