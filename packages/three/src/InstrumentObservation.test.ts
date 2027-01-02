import { describe, expect, it, vi } from 'vitest';
import { PerspectiveCamera, Vector3 } from 'three';
import { UniverseRenderer } from './UniverseRenderer.js';

function fixture() {
  const r = Object.create(UniverseRenderer.prototype) as any;
  const iv = { active: true, sensorName: 'NAC', fullScreen: false, pointing: 'none', unavailableReason: null as string | null,
    camera: { position: new Vector3(), getWorldDirection: () => new Vector3(), far: 1 },
    fov: [1, 1], viewFov: [1, 1], imageRect: null, measure: () => true,
    update() { this.pointing = 'target'; this.unavailableReason = null; },
    setStatus() {}, presentUnavailable() {},
    markUnavailable(reason: string) { this.pointing = 'unavailable'; this.unavailableReason = reason; } };
  const sf = { body: { name: 'NAC' }, present: true };
  Object.assign(r, { instrumentView: iv, instrumentObservedEt: null, instrumentObservedPointing: 'none',
    instrumentObservedUnavailable: null, instrumentRenderError: null, sensorFrustums: new Map([['NAC', sf]]),
    universe: { getBody: () => undefined }, timeController: { et: 10 }, scaleFactor: 1,
    renderer: { domElement: {} }, bodyMeshes: new Map(), renderInstrumentScene: vi.fn(),
    _sensorClipping: { imageCenter: () => ({ hit: null, unavailable: false }) } });
  const draw = (et: number) => {
    r.timeController.et = et;
    const view = r.prepareInstrumentFeed(et, undefined, () => [0, 0, 0]);
    r.renderInstrumentFeed(et, view);
  };
  return { r, iv, sf, draw };
}

describe('instrument observation versus independent playback clock', () => {
  it('keeps last rendered physical pointing and its epoch between clock and renderer RAFs', () => {
    const { r, draw } = fixture();
    draw(10);
    expect(r.getInstrumentViewInfo()).toMatchObject({ pointing: 'target', pointingUnavailable: null, observedEt: 10, fresh: true });
    r.timeController.et = 11;
    expect(r.getInstrumentViewInfo()).toMatchObject({ pointing: 'target', pointingUnavailable: null, observedEt: 10, fresh: false });
    draw(11);
    expect(r.getInstrumentViewInfo()).toMatchObject({ observedEt: 11, fresh: true });
  });

  it('publishes only after a successful draw and leaves a failed render explicitly stale', () => {
    const { r, draw } = fixture();
    draw(10);
    r.renderInstrumentScene = () => {
      expect(r.getInstrumentViewInfo().observedEt).toBe(10);
      throw new Error('GPU draw failed');
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try { draw(11); } finally { warn.mockRestore(); }
    expect(r.getInstrumentViewInfo()).toMatchObject({ pointing: 'target', observedEt: 10, fresh: false,
      renderError: 'Instrument frame could not be rendered.' });
  });

  it('records a real state/attitude failure at the attempted epoch, then recovers', () => {
    const { r, sf, draw } = fixture();
    sf.present = false;
    draw(10);
    expect(r.getInstrumentViewInfo()).toMatchObject({ pointing: 'unavailable', observedEt: 10, fresh: true,
      pointingUnavailable: 'NAC or its spacecraft has no state or attitude at this time.' });
    sf.present = true; draw(11);
    expect(r.getInstrumentViewInfo()).toMatchObject({ pointing: 'target', pointingUnavailable: null, observedEt: 11, fresh: true });
  });

  it('says when the surface at the image centre is on the night side or still loading', () => {
    const { r, iv, draw } = fixture();
    const setStatus = vi.spyOn(iv, 'setStatus' as never);
    const moon = { position: new Vector3(0, 0, -10), surfaceRefining: false };
    r.bodyMeshes = new Map<string, unknown>([['Moon', moon], ['Sun', { position: new Vector3(0, 0, 1000) }]]);
    r._sensorClipping.imageCenter = () => ({ hit: { candidateId: 'Moon', surfaceDistanceKm: 9 }, unavailable: false });
    iv.camera = new PerspectiveCamera() as never; // at the origin, looking at -z
    draw(10);
    expect(r.getInstrumentViewInfo().sunElevationDeg).toBeCloseTo(90, 6);
    moon.surfaceRefining = true; draw(11);
    expect(r.getInstrumentViewInfo().surfaceRefining).toBe(true);
    expect(setStatus).toHaveBeenLastCalledWith('Loading surface…');
    r.bodyMeshes.get('Sun').position.set(0, 0, -1000); draw(12);
    expect(r.getInstrumentViewInfo().sunElevationDeg).toBeCloseTo(-90, 6);
    expect(setStatus).toHaveBeenLastCalledWith('Sun 90° below horizon');
  });

  it("restores every body's main-view surface state when an instrument draw fails", () => {
    const { r, iv } = fixture();
    delete r.renderInstrumentScene;
    const calls: string[] = [], main = { name: 'main' };
    const body = (name: string) => ({ beginSurfaceView: (c: unknown) => calls.push(`begin ${name} ${c === iv.camera}`),
      endSurfaceView: (c: unknown) => calls.push(`end ${name} ${c === main}`) });
    Object.assign(r, { camera: main, updateAtmospheres: () => {}, showForInstrument: () => () => calls.push('main view shown'), starField: null, bodyMeshes: new Map([['Moon', body('Moon')], ['Bennu', body('Bennu')]]) });
    (iv as Record<string, unknown>).render = () => { throw new Error('GPU draw failed'); };
    expect(() => r.renderInstrumentScene()).toThrow('GPU draw failed');
    expect(calls).toEqual(['begin Moon true', 'begin Bennu true', 'main view shown', 'end Moon true', 'end Bennu true']);
  });
});
