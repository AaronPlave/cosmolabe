import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImageryBounds } from '@cosmolabe/control';
import { createImageryViewScan } from '../imagery-view-scan';

const candidates = Array.from({ length: 300 }, (_, i) => ({
  product: { id: String(i) },
  bounds: [i - 180, 0, i - 179, 1] as ImageryBounds,
  latitude: 'geodetic' as const,
}));

let workTime: number;
function pose(match: number) {
  return {
    overlaps: vi.fn(([west]: ImageryBounds) => {
      workTime += 4; // One product per batch, even when a snapshot arrives during the scan.
      return west + 180 === match;
    }),
  };
}

describe('Current View scan', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    workTime = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => workTime);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('publishes during motion and only scans the latest queued view', () => {
    const publish = vi.fn();
    const scan = createImageryViewScan(candidates, publish);
    const first = pose(3), skipped = pose(63), latest = pose(99);
    scan.update(first);
    vi.advanceTimersByTime(250);
    expect(publish).not.toHaveBeenCalled();
    scan.update(skipped);
    scan.update(latest);
    vi.advanceTimersByTime(50);
    expect(publish.mock.calls).toEqual([[new Set(['3'])]]);
    expect(skipped.overlaps).not.toHaveBeenCalled();

    // A later off-body view clears the matches, after the active pass publishes.
    scan.update(null);
    vi.runAllTimers();
    expect(publish.mock.calls).toEqual([[new Set(['3'])], [new Set(['99'])], [new Set()]]);
  });

  it('discards the active scan and queued pose if the search changes', () => {
    const publish = vi.fn();
    const scan = createImageryViewScan(candidates, publish);
    const active = pose(3), queued = pose(99);
    scan.update(active);
    vi.advanceTimersByTime(250);
    const visited = active.overlaps.mock.calls.length;
    expect(visited).toBeGreaterThan(0);
    expect(visited).toBeLessThan(candidates.length);
    scan.update(queued);
    scan.cancel();
    vi.runAllTimers();
    expect(active.overlaps).toHaveBeenCalledTimes(visited);
    expect(queued.overlaps).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });
});
