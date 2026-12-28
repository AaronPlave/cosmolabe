import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { AnnotationPass, setRenderPass } from '../RenderPass.js';
import { showAsIs } from '../DisplayResponse.js';

const LAYER = 6;
const mesh = (material: THREE.Material | THREE.Material[]) => new THREE.Mesh(new THREE.BufferGeometry(), material);
const lit = () => new THREE.MeshBasicMaterial();
const exact = () => new THREE.MeshBasicMaterial({ toneMapped: false });

/** Which objects each pass of one frame draws, and with which materials. */
function frame(pass: AnnotationPass, scene: THREE.Scene) {
  const seen = (mask: THREE.Layers) => {
    const list: [string, THREE.Material | THREE.Material[]][] = [];
    scene.traverseVisible(o => { if ((o as THREE.Mesh).isMesh && o.layers.test(mask)) list.push([o.name, (o as THREE.Mesh).material]); });
    return list;
  };
  const camera = new THREE.PerspectiveCamera();
  pass.begin(scene);
  camera.layers.set(0);
  const inScene = seen(camera.layers);
  let after: typeof inScene = [];
  const renderer = { toneMapping: THREE.CustomToneMapping, render: vi.fn(() => {
    expect(renderer.toneMapping).toBe(THREE.NoToneMapping);
    after = seen(camera.layers);
  }) };
  pass.draw(renderer as unknown as THREE.WebGLRenderer, scene, camera);
  expect(renderer.toneMapping).toBe(THREE.CustomToneMapping);
  expect(camera.layers.mask).toBe(1);
  pass.end();
  return { scene: inScene.map(e => e[0]), annotation: after.map(e => e[0]), inScene, after };
}

describe('render pass membership (#212)', () => {
  const setup = (...objects: THREE.Mesh[]) => { const scene = new THREE.Scene(); scene.add(...objects); return { scene, pass: new AnnotationPass(LAYER) }; };

  it('defaults to the material: exact colours are annotations, as-is photographs are not', () => {
    const photo = exact(); showAsIs(photo);
    const a = mesh(lit()), b = mesh(exact()), c = mesh(photo);
    a.name = 'lit'; b.name = 'line'; c.name = 'photo';
    const { scene, pass } = setup(a, b, c);
    const { scene: drawn, annotation } = frame(pass, scene);
    expect([drawn, annotation]).toEqual([['lit', 'photo'], ['line']]);
  });

  it('leaves no trace, so a material may change its intent and back', () => {
    const object = mesh(exact()); object.name = 'x'; object.layers.enable(3);
    const { mask } = object.layers;
    const { scene, pass } = setup(object);
    for (const annotation of [true, false, true]) {
      (object.material as THREE.Material).toneMapped = !annotation;
      expect(frame(pass, scene).annotation.length).toBe(annotation ? 1 : 0);
      expect(object.layers.mask).toBe(mask);
    }
  });

  it('obeys an explicit choice, and returns to the default', () => {
    const object = mesh(exact()); object.name = 'x';
    const { scene, pass } = setup(object);
    setRenderPass(object, 'scene'); expect(frame(pass, scene).scene).toEqual(['x']);
    (object.material as THREE.Material).toneMapped = true;
    setRenderPass(object, 'annotation'); expect(frame(pass, scene)).toMatchObject({ scene: [], annotation: ['x'] });
    setRenderPass(object, null); expect(frame(pass, scene)).toMatchObject({ scene: ['x'], annotation: [] });
  });

  it('draws a mesh with materials of both kinds in both passes, each group once', () => {
    const [a, b] = [lit(), exact()], all = [a, b], object = mesh(all); object.name = 'x';
    // Sharing the exact material must not hide it on an object that asked for the scene.
    const other = mesh(b); other.name = 'other'; setRenderPass(other, 'scene');
    const { scene, pass } = setup(object, other);
    const { inScene, after } = frame(pass, scene);
    const visible = (m: THREE.Material | THREE.Material[]) => (m as THREE.Material[]).map(x => x.visible);
    expect(visible(inScene[0][1])).toEqual([true, false]);
    expect(visible(after[0][1])).toEqual([false, true]);
    expect((inScene[1][1] as THREE.Material).visible).toBe(true);
    expect(object.material).toBe(all);
    expect(object.layers.mask).toBe(1);
  });

  it('restores after a pass that throws, and ignores hidden objects and other layers', () => {
    const object = mesh([lit(), exact()]), { material } = object, hidden = mesh(exact()), overlay = mesh(exact());
    hidden.visible = false; overlay.layers.set(2);
    const { scene, pass } = setup(object, hidden, overlay);
    pass.begin(scene);
    const renderer = { toneMapping: THREE.CustomToneMapping, render() { throw new Error('lost'); } };
    expect(() => pass.draw(renderer as unknown as THREE.WebGLRenderer, scene, new THREE.PerspectiveCamera())).toThrow('lost');
    expect(renderer.toneMapping).toBe(THREE.CustomToneMapping);
    pass.end();
    expect(object.material).toBe(material);
    expect([object, hidden, overlay].map(o => o.layers.mask)).toEqual([1, 1, 4]);
    expect(pass.active).toBe(false);
  });
});
