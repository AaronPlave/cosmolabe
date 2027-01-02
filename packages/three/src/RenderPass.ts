import * as THREE from 'three';

/**
 * Which part of a frame draws an object of the main scene (#212).
 *
 * `scene`: into the light buffer. The exposure, haze and the display response
 * apply (a material marked with `showAsIs` keeps its own colours there).
 * `annotation`: on the canvas after the display step, with exact colours, hidden
 * by bodies and terrain in front of it, and by any model or site tile it overlaps.
 */
export type RenderPass = 'scene' | 'annotation';

/**
 * Say which pass draws `object` (not its children). Takes effect at the next
 * frame, in every view, and can be changed at any time. `null` returns to the
 * default: an object is an annotation when all its materials have
 * `toneMapped: false` and none is marked with `showAsIs`.
 */
export function setRenderPass(object: THREE.Object3D, pass: RenderPass | null): void {
  if (pass) object.userData.cosmolabePass = pass;
  else delete object.userData.cosmolabePass;
}

const keepsColour = (m: THREE.Material) => !m.toneMapped && !m.userData.cosmolabeAsIs;

const HIDDEN = new THREE.MeshBasicMaterial({ visible: false });

/**
 * Routes a frame's annotations to a layer of their own and back. Nothing outlasts
 * the frame: between frames every object is on the layers its owner gave it, so
 * a change of material, intent or layers needs no notice.
 */
export class AnnotationPass {
  private readonly moved: THREE.Object3D[] = [];
  /** Meshes with materials for both passes: drawn in each, with the other's groups hidden. */
  private readonly mixed: { mesh: THREE.Mesh; all: THREE.Material[]; scene: THREE.Material[]; annotation: THREE.Material[] }[] = [];

  constructor(private readonly layer: number) {}

  /** Whether this frame has anything to draw in the annotation pass. */
  get active(): boolean { return this.moved.length > 0 || this.mixed.length > 0; }

  /** Before the frame's first view. */
  begin(scene: THREE.Object3D): void {
    this.end();
    scene.traverseVisible(object => {
      const mesh = object as THREE.Mesh, { material } = mesh;
      if (!material || (object.layers.mask & 1) === 0) return;
      const pass = object.userData.cosmolabePass as RenderPass | undefined;
      if (pass === 'scene') return;
      const materials = Array.isArray(material) ? material : [material];
      if (pass === 'annotation' || (materials.length > 0 && materials.every(keepsColour))) {
        object.layers.disable(0);
        this.moved.push(object);
      } else if (materials.some(keepsColour)) {
        const only = (annotation: boolean) => materials.map(m => (keepsColour(m) === annotation ? m : HIDDEN));
        const entry = { mesh, all: materials, scene: only(false), annotation: only(true) };
        this.mixed.push(entry);
        mesh.material = entry.scene;
      } else return;
      object.layers.enable(this.layer);
    });
  }

  /** Draw the annotations of `scene`, without exposure, on the bound target. */
  draw(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera): void {
    if (!this.active) return;
    const { mask } = camera.layers;
    const { toneMapping } = renderer;
    for (const { mesh, annotation } of this.mixed) mesh.material = annotation;
    camera.layers.set(this.layer);
    renderer.toneMapping = THREE.NoToneMapping;
    try {
      renderer.render(scene, camera);
    } finally {
      renderer.toneMapping = toneMapping;
      camera.layers.mask = mask;
      for (const entry of this.mixed) entry.mesh.material = entry.scene;
    }
  }

  /** After the frame's last view, also when it failed. */
  end(): void {
    for (const object of this.moved) {
      object.layers.enable(0);
      object.layers.disable(this.layer);
    }
    for (const { mesh, all, scene } of this.mixed) {
      mesh.layers.disable(this.layer);
      if (mesh.material === scene) mesh.material = all; // Unless replaced while drawing.
    }
    this.moved.length = this.mixed.length = 0;
  }
}
