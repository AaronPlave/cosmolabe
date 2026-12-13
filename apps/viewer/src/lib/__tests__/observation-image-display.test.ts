import { describe, expect, it, vi } from 'vitest';
import type { ObservationProjectionStatus } from '@cosmolabe/three';
import { imageDisplayAction, imageDisplayLabel, toggleSurfaceImage } from '../observation-image-display';
import { getRenderer, vs } from '../viewer-state.svelte';
import { observationControl } from '../observation-control.svelte';
import { observationProjectionControl } from '../observation-projection-control';

vi.mock('../viewer-state.svelte', () => ({ getRenderer: vi.fn(), vs: { observationImageMode: 'auto' } }));
vi.mock('../observation-control.svelte', () => ({ observationControl: { setObservationDisplayMode: vi.fn() } }));
vi.mock('../observation-projection-control', () => ({
  observationProjectionControl: { setObservationProjection: vi.fn(), showObservationImage: vi.fn() },
}));

const status = (patch: Partial<ObservationProjectionStatus> = {}): ObservationProjectionStatus =>
  ({ visible: true, state: 'ready', display: 'drawn', opacity: 1, displayWindow: { startEt: 1, endEt: 2 }, ...patch }) as ObservationProjectionStatus;

describe('observation surface imagery', () => {
  it.each([
    [{ visible: false, display: 'hidden' }, 'Hidden', 'Show on surface'],
    [{ display: 'outside-display-window' }, 'Outside time window', 'Show on surface'],
    [{ opacity: 0 }, 'Transparent', 'Hide image'],
    [{ state: 'loading', display: 'not-ready' }, 'Loading image', 'Hide image'],
    [{ state: 'unavailable', display: 'not-ready' }, 'Image unavailable', 'Hide image'],
    [{ display: 'outside-view' }, 'Outside view', 'Hide image'],
    [{ state: 'unavailable', reason: 'image-failed' }, 'Image failed', 'Retry image'],
    [{}, 'Visible', 'Hide image'],
  ] satisfies [Partial<ObservationProjectionStatus>, string, string][])('reports %j independently of the visibility action', (patch, label, action) => {
    const image = status(patch);
    expect(imageDisplayLabel(image, true)).toBe(label);
    expect(imageDisplayAction(image)).toBe(action);
  });

  it('restores the scene image channel and makes explicit Show persistent without disabling the image', () => {
    vs.observationImageMode = 'off';
    const image = status({ display: 'hidden' });
    vi.mocked(getRenderer).mockReturnValue({ observationProjections: { status: () => image } } as unknown as ReturnType<typeof getRenderer>);
    try {
      expect(imageDisplayLabel(image, true)).toBe('Images off for scene');
      expect(imageDisplayAction(image)).toBe('Show on surface');
      toggleSurfaceImage('observation', 'exposure', 'projection');
      expect(observationProjectionControl.showObservationImage).toHaveBeenCalledWith('observation', 'exposure');
      expect(observationControl.setObservationDisplayMode).toHaveBeenCalledWith('image', 'auto');
      expect(observationProjectionControl.setObservationProjection).toHaveBeenCalledWith('projection', { timeDisplay: 'always' });
    } finally {
      vs.observationImageMode = 'auto';
    }
  });
});
