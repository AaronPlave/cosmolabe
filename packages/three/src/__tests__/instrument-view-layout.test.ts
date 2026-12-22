import { afterEach, describe, expect, it, vi } from 'vitest';
import { fitImageRect, InstrumentView, intersectRect } from '../InstrumentView.js';

describe('instrument image layout', () => {
  it('letterboxes a wide instrument and pillarboxes a tall one without changing its aspect', () => {
    expect(fitImageRect(400, 400, 2)).toEqual({ x: 0, y: 100, w: 400, h: 200 });
    expect(fitImageRect(400, 400, 0.5)).toEqual({ x: 100, y: 0, w: 200, h: 400 });
    const r = fitImageRect(437, 291, 1.37);
    expect(r.w / r.h).toBeCloseTo(1.37, 10);
  });

  it('clips the image to what is on screen, and to nothing when they miss', () => {
    expect(intersectRect({ x: -10, y: 5, w: 50, h: 50 }, { x: 0, y: 0, w: 30, h: 20 }))
      .toEqual({ x: 0, y: 5, w: 30, h: 15 });
    expect(intersectRect({ x: 0, y: 0, w: 10, h: 10 }, { x: 10, y: 0, w: 10, h: 10 })).toBeNull();
  });
});

describe('instrument image extent', () => {
  afterEach(() => vi.unstubAllGlobals());
  const view = (halfWidth: number, halfHeight: number) => {
    const element = () => ({ style: {}, appendChild() {}, insertBefore() {}, firstChild: null, textContent: '' });
    vi.stubGlobal('document', { createElement: element });
    const iv = new InstrumentView(element() as unknown as HTMLElement);
    const [x, y] = [halfWidth, halfHeight].map(d => Math.tan(d * Math.PI / 180));
    iv.setSensor({ body: { name: 'Camera', geometryData: {} } } as never,
      { shape: 'RECTANGLE', boresight: [0, 0, 1], bounds: [[x!, y!, 1], [-x!, y!, 1], [-x!, -y!, 1], [x!, -y!, 1]] });
    return iv;
  };

  it('keeps the true aspect of a framing camera', () => {
    const iv = view(30, 20);
    expect(iv.camera.aspect).toBeCloseTo(iv.fov![0] / iv.fov![1], 10);
  });

  it('draws the surroundings of a line sensor, whose own image is thinner than a pixel, and still reports its coverage', () => {
    const iv = view(0.000287, 1.44); // LROC NAC
    expect(iv.fov![0]).toBeCloseTo(0.000574, 6);
    expect(iv.fov![1]).toBeCloseTo(2.88, 2);
    expect(iv.viewFov[0]).toBe(iv.viewFov[1]);
    expect(iv.camera.aspect).toBe(1);
  });
});
