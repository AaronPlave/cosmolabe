import { beforeEach, describe, expect, it } from 'vitest';
import { vs, detachTimelineFollow, recenterOnPlayhead, resetScrubberZoom, setZoomDuration, jumpToEt } from '../viewer-state.svelte';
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

  it('a jump to a far-off overview event moves the window and leaves Follow off', () => {
    detachTimelineFollow();
    jumpToEt(8000);
    expect([vs.scrubMin, vs.scrubMax]).toEqual([7500, 8500]);
    expect(vs.followPlayhead).toBe(false);
    // Already in view: the window stays where it is.
    jumpToEt(7600);
    expect([vs.scrubMin, vs.scrubMax]).toEqual([7500, 8500]);
    expect(vs.followPlayhead).toBe(false);
  });

  it('a jump with Follow on leaves it on', () => {
    jumpToEt(8000);
    expect(vs.followPlayhead).toBe(true);
  });
});
