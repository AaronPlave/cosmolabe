import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { DISPLAY_RESPONSE_GLSL } from './DisplayResponse.js';
import { allocateTargets } from './SceneBuffer.js';
import { isLine, isMesh, isPoints, isSprite } from './internal/three-typeguards.js';

/**
 * Layer reserved for bloom-eligible objects (engine plumes, glowing instruments).
 * Objects on this layer are rendered into the bloom offscreen target and produce a
 * glow that is additively composited over the main canvas.
 *
 * Use `mesh.layers.enable(BLOOM_LAYER)` to opt in (the mesh stays visible in its
 * normal layer too).
 */
export const BLOOM_LAYER = 3;

export interface BloomConfig {
  /** Whether the bloom pass runs. Default true. */
  enabled?: boolean;
  /** Bloom intensity multiplier. Default 0.8. */
  strength?: number;
  /** Bloom blur radius. Default 0.4. */
  radius?: number;
  /** Luminance threshold below which fragments don't bloom. Default 0.5 — only the brightest
   *  parts of emissive objects glow, leaving the disk gradient visible. */
  threshold?: number;
  /**
   * Bloom target resolution as a fraction of the drawing buffer, in (0, 1].
   * Default 1. Bloom is a blur, so a constrained device can render it at half
   * resolution and composite it with linear filtering for a quarter of the
   * half-float target memory (#88).
   */
  resolutionScale?: number;
}

/**
 * Selective bloom overlay.
 *
 * Renders the full scene into an offscreen target with all non-{@link BLOOM_LAYER}
 * meshes temporarily swapped to a flat black material — this way the blacked-out
 * geometry still writes depth and properly occludes bloom-layer objects (e.g.
 * Earth correctly hides the Sun when it's behind). UnrealBloomPass then blooms
 * only the bright (non-black) pixels, and the result is additively composited
 * over the host canvas.
 *
 * The host renderer's existing multi-pass pipeline is untouched.
 */
export class BloomEffect {
  enabled: boolean;

  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly bloomComposer: EffectComposer;
  private readonly renderPass: RenderPass;
  private readonly bloomPass: UnrealBloomPass;
  /** Whether the targets fit at this size; null before anything needed them. */
  private fits: boolean | null = null;
  // Drawing-buffer size the composer is allocated for, in device pixels.
  private readonly bufferSize = new THREE.Vector2();

  private readonly darkMaterial = new THREE.MeshBasicMaterial({ color: 0x000000, toneMapped: false });
  private readonly originalMaterials = new Map<string, THREE.Material | THREE.Material[]>();
  private readonly forcedVisibleMeshes: THREE.Mesh[] = [];
  private readonly hiddenNonMesh: THREE.Object3D[] = [];

  /** Composer size as a fraction of the drawing buffer. */
  readonly resolutionScale: number;
  private readonly compositeScene: THREE.Scene;
  private readonly compositeCamera: THREE.OrthographicCamera;
  private readonly compositeMaterial: THREE.ShaderMaterial;
  private readonly compositeQuad: THREE.Mesh;

  constructor(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.Camera,
    _width: number,
    _height: number,
    config: BloomConfig = {},
  ) {
    this.renderer = renderer;
    this.scene = scene;
    this.enabled = config.enabled ?? true;
    const scale = config.resolutionScale;
    this.resolutionScale = typeof scale === 'number' && Number.isFinite(scale) && scale > 0 ? Math.min(1, scale) : 1;

    // The composer works in device pixels at ratio 1, sized from the renderer's
    // drawing buffer, so its targets always match the canvas it composites
    // onto — including a backing store fitted to the device-pixel box.
    renderer.getDrawingBufferSize(this.bufferSize);
    const { width, height } = this.scaledSize(this.bufferSize.x, this.bufferSize.y);
    const renderTarget = new THREE.WebGLRenderTarget(width, height, {
      type: THREE.HalfFloatType,
      magFilter: THREE.LinearFilter,
      minFilter: THREE.LinearFilter,
      depthBuffer: true,
      stencilBuffer: false,
    });

    this.bloomComposer = new EffectComposer(renderer, renderTarget);
    this.bloomComposer.setPixelRatio(1);
    this.bloomComposer.renderToScreen = false;

    this.renderPass = new RenderPass(scene, camera);
    this.renderPass.clearColor = new THREE.Color(0, 0, 0);
    this.renderPass.clearAlpha = 1;
    this.bloomComposer.addPass(this.renderPass);

    this.bloomPass = new UnrealBloomPass(
      new THREE.Vector2(width, height),
      config.strength ?? 0.8,
      config.radius ?? 0.4,
      config.threshold ?? 0.5,
    );
    this.bloomComposer.addPass(this.bloomPass);

    this.compositeScene = new THREE.Scene();
    this.compositeCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.compositeMaterial = new THREE.ShaderMaterial({
      uniforms: {
        bloomTex: { value: this.bloomComposer.renderTarget2.texture },
        displayExposure: { value: 1 },
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D bloomTex;
        uniform float displayExposure;
        ${DISPLAY_RESPONSE_GLSL}
        varying vec2 vUv;
        void main() {
          // Scene-linear glow through the shared exposure and response, then added in display
          // space without sRGB encoding: a documented exception that keeps the glow's look.
          vec4 glow = texture2D(bloomTex, vUv);
          gl_FragColor = vec4(cosmolabeDisplayResponse(glow.rgb * displayExposure), glow.a);
        }
      `,
      toneMapped: false,
      blending: THREE.AdditiveBlending,
      depthTest: false,
      depthWrite: false,
      transparent: true,
    });
    this.compositeQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.compositeMaterial);
    this.compositeQuad.frustumCulled = false;
    this.compositeScene.add(this.compositeQuad);
  }

  /**
   * Follow the renderer's drawing buffer after a resize or DPR change. The
   * arguments (CSS size) are ignored; the buffer already accounts for them.
   * A no-op, with no reallocation, when the buffer size is unchanged.
   */
  setSize(_width?: number, _height?: number): void {
    const { x, y } = this.renderer.getDrawingBufferSize(_buffer);
    if (x === this.bufferSize.x && y === this.bufferSize.y) return;
    this.bufferSize.set(x, y);
    // Sizes both targets and every pass (the bloom mip chain) in device pixels.
    const { width, height } = this.scaledSize(x, y);
    this.bloomComposer.setSize(width, height);
    this.fits = null;
  }

  /** True when the targets did not fit in memory: nothing glows until the next size or `retry`. */
  get outOfMemory(): boolean { return this.fits === false; }
  retry(): void { if (this.fits === false) this.fits = null; }

  private allocate(): boolean {
    const { bloomPass, bloomComposer } = this;
    return this.fits ??= allocateTargets(this.renderer, [bloomComposer.renderTarget1, bloomComposer.renderTarget2,
      bloomPass.renderTargetBright, ...bloomPass.renderTargetsHorizontal, ...bloomPass.renderTargetsVertical]);
  }

  /** The composer's size for a drawing buffer of this size. */
  private scaledSize(x: number, y: number): { width: number; height: number } {
    return {
      width: Math.max(1, Math.round(x * this.resolutionScale)),
      height: Math.max(1, Math.round(y * this.resolutionScale)),
    };
  }

  setConfig(config: BloomConfig): void {
    if (config.enabled !== undefined) this.enabled = config.enabled;
    if (config.strength !== undefined) this.bloomPass.strength = config.strength;
    if (config.radius !== undefined) this.bloomPass.radius = config.radius;
    if (config.threshold !== undefined) this.bloomPass.threshold = config.threshold;
  }

  get strength(): number { return this.bloomPass.strength; }
  get radius(): number { return this.bloomPass.radius; }
  get threshold(): number { return this.bloomPass.threshold; }

  /**
   * Render the bloom layer offscreen and additively composite it over the canvas.
   *
   * Renders the full scene into the bloom target with non-bloom meshes swapped
   * to a flat black material — they still write depth and occlude bloom-layer
   * objects, so e.g. the Sun is correctly hidden behind Earth on the dark side.
   */
  render(): void {
    if (!this.enabled) return;

    // Avoid the offscreen scene and blur pyramid when no visible object opted in.
    let hasSource = false;
    this.scene.traverseVisible(obj => {
      if ((isMesh(obj) || isLine(obj) || isPoints(obj) || isSprite(obj)) && obj.layers.test(_bloomTestLayers)) hasSource = true;
    });
    if (!hasSource || !this.allocate()) return;

    this.darkenNonBloom();

    const savedTarget = this.renderer.getRenderTarget();
    // RenderPass holds its own scene/camera refs (the live host scene + camera).
    // We rely on the camera's current layer mask, which the host renderer leaves
    // at enableAll() before this point — so all geometry contributes depth.
    this.bloomComposer.render();
    this.renderer.setRenderTarget(savedTarget);

    this.restoreMaterials();

    this.compositeMaterial.uniforms.displayExposure.value = this.renderer.toneMappingExposure;
    const savedAutoClear = this.renderer.autoClear;
    this.renderer.autoClear = false;
    this.renderer.render(this.compositeScene, this.compositeCamera);
    this.renderer.autoClear = savedAutoClear;
  }

  /**
   * For non-bloom-layer objects:
   *   - Meshes: swap to a black `MeshBasicMaterial` so they still write depth and occlude bloom-layer objects.
   *   - Lines / Points / Sprites: hide entirely, since they would otherwise contribute bright color into the
   *     bloom RT (trajectory lines, sensor frustums, star points) and bloom alongside the Sun. They aren't
   *     meaningful occluders for the Sun anyway.
   */
  private darkenNonBloom(): void {
    this.scene.traverse((obj) => {
      if (obj.layers.test(_bloomTestLayers)) return;

      if (isMesh(obj)) {
        // Transparent / non-depth-writing meshes (atmosphere shells, rings) are
        // visual overlays. Hide them in the bloom pass — using them as occluders
        // dims a planet-shell-shaped region across the screen, which is wrong for
        // the Sun behind atmosphere problem (a real fix needs path-length-aware
        // attenuation in the atmosphere shader itself).
        const mat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
        if (mat && (mat.transparent || mat.depthWrite === false)) {
          if (obj.visible) {
            obj.visible = false;
            this.hiddenNonMesh.push(obj);
          }
          return;
        }
        this.originalMaterials.set(obj.uuid, obj.material);
        obj.material = this.darkMaterial;
        // Mesh may be hidden by host LOD logic (e.g. body sphere hidden when 3D-tile
        // terrain takes over). For bloom occlusion we need it to render anyway —
        // force-visible while we have the dark material on.
        if (!obj.visible) {
          obj.visible = true;
          this.forcedVisibleMeshes.push(obj);
        }
      } else if (isLine(obj) || isPoints(obj) || isSprite(obj)) {
        if (obj.visible) {
          obj.visible = false;
          this.hiddenNonMesh.push(obj);
        }
      }
    });
  }

  private restoreMaterials(): void {
    if (this.originalMaterials.size > 0) {
      this.scene.traverse((obj) => {
        if (!isMesh(obj)) return;
        const mat = this.originalMaterials.get(obj.uuid);
        if (mat) obj.material = mat;
      });
      this.originalMaterials.clear();
    }
    if (this.forcedVisibleMeshes.length > 0) {
      for (const m of this.forcedVisibleMeshes) m.visible = false;
      this.forcedVisibleMeshes.length = 0;
    }
    if (this.hiddenNonMesh.length > 0) {
      for (const obj of this.hiddenNonMesh) obj.visible = true;
      this.hiddenNonMesh.length = 0;
    }
  }

  dispose(): void {
    this.bloomComposer.dispose();
    this.compositeMaterial.dispose();
    this.compositeQuad.geometry.dispose();
    this.darkMaterial.dispose();
  }
}

const _buffer = new THREE.Vector2();

/** Reusable Layers object that has only BLOOM_LAYER enabled — used for `mesh.layers.test()`. */
const _bloomTestLayers = /* @__PURE__ */ (() => {
  const l = new THREE.Layers();
  l.set(BLOOM_LAYER);
  return l;
})();
