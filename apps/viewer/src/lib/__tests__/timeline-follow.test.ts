import { beforeEach, describe, expect, it } from 'vitest';
import { vs, detachTimelineFollow, recenterOnPlayhead, resetScrubberZoom, setZoomDuration, followTimelinePlayhead } from '../viewer-state.svelte';
import { panTimelineByPixels } from '../timeline.svelte';

/** Follow playhead (#344): on until a deliberate manual pan or zoom. */
describe('timeline follow', () => {
  beforeEach(() => {
    vs.scrubBaseMin = 0;
    vs.scrubBaseMax = 10_000;
    vs.scrubMin = 1000;
    vs.scrubMax = 2000;
    vs.et = 1500;
    vs.followPlayhead = true;
  });

  it('detaches on a manual pan', () => {
    panTimelineByPixels(100, 1000);
    expect(vs.followPlayhead).toBe(false);
  });

  it('recentres on the playhead, keeping the span, and follows again', () => {
    detachTimelineFollow();
    vs.et = 6000;
    recenterOnPlayhead();
    expect(vs.followPlayhead).toBe(true);
    expect(vs.scrubMin).toBe(5500);
    expect(vs.scrubMax).toBe(6500);
  });

  it('follows again after a named range or the whole mission', () => {
    detachTimelineFollow();
    setZoomDuration(3600);
    expect(vs.followPlayhead).toBe(true);
    detachTimelineFollow();
    resetScrubberZoom();
    expect(vs.followPlayhead).toBe(true);
    expect([vs.scrubMin, vs.scrubMax]).toEqual([0, 10_000]);
  });

  it('can follow again without moving the window (a deliberate seek)', () => {
    detachTimelineFollow();
    followTimelinePlayhead();
    expect(vs.followPlayhead).toBe(true);
    expect([vs.scrubMin, vs.scrubMax]).toEqual([1000, 2000]);
  });
});
