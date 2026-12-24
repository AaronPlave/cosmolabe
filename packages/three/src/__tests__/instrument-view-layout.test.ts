import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { boresightAxes, fitImageRect, InstrumentView, intersectRect } from '../InstrumentView.js';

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

describe('where an instrument looks', () => {
  const round = (v: readonly number[]) => v.map((x) => Math.round(x * 1e9) / 1e9 + 0);

  it('keeps +X right and +Y up for the usual +Z boresight', () => {
    const { right, up, boresight } = boresightAxes([0, 0, 2]);
    expect([right, up, boresight].map(round)).toEqual([[1, 0, 0], [0, 1, 0], [0, 0, 1]]);
  });

  it('follows a boresight along another axis, as Europa-UVS has', () => {
    const { right, up, boresight } = boresightAxes([1, 0, 0]);
    expect([right, up, boresight].map(round)).toEqual([[0, 0, -1], [0, 1, 0], [1, 0, 0]]);
    expect(round(boresightAxes([0, 1, 0]).boresight)).toEqual([0, 1, 0]);
  });
});

describe('the outline over the image', () => {
  it('lies where the camera sees each corner, for a lopsided field of view', () => {
    const cases = [
      { boresight: [0, 0, 1], bounds: [[0.01, -0.02, 1], [0.12, -0.02, 1], [0.12, 0.05, 1]] },
      // Europa-UVS: looks along +X, with a wider box at one end of its slit.
      { boresight: [1, 0, 0], bounds: [[1, -0.001, -0.065], [1, -0.003, 0.065], [1, 0.0005, 0.065]] },
    ] as const;
    // A turn that is not the identity, so that nothing agrees by accident.
    const turn = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(0.4, -0.9, 1.3)), e = turn.elements;
    const rotation = [e[0], e[4], e[8], e[1], e[5], e[9], e[2], e[6], e[10]];
    for (const fov of cases) {
      const element = () => ({ style: {}, textContent: '' });
      // No page here: only the camera and the outline are of interest.
      const view = Object.assign(Object.create(InstrumentView.prototype), {
        camera: new THREE.PerspectiveCamera(), options: { borderColor: '#fff' }, overlayDiv: element(), labelDiv: element(), fovDiv: element(),
      });
      const sensor = { body: { name: 'Camera' } };
      view.setSensor(sensor, { shape: 'POLYGON', ...fov });
      view.update(0, 1, () => [0, 0, 0], undefined, rotation);
      fov.bounds.forEach((corner, i) => {
        const seen = new THREE.Vector3(...corner).applyMatrix4(turn).project(view.camera);
        const [u, v] = view.outline.points[i];
        expect(u).toBeCloseTo((seen.x + 1) / 2, 2);
        expect(v).toBeCloseTo((1 - seen.y) / 2, 2);
      });
    }
  });
});
