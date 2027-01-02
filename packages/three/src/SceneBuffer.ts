import * as THREE from 'three';
import { DISPLAY_FINAL_GLSL, STORE_DISPLAY_DEFINE, toGlslEs300, withAuthoredOutput, type DisplayStorage } from './DisplayResponse.js';

export type SceneBufferLimit = 'samples' | 'resolution' | 'format' | 'effects' | 'memory';

export interface SceneBufferInfo {
  /** Drawing-buffer pixels. */
  readonly width: number;
  readonly height: number;
  /** Samples per pixel; 0 without multisampling. */
  readonly samples: number;
  /** `srgb8` only where the device cannot draw to a half-float target. */
  readonly format: 'rgba16f' | 'srgb8';
  /**
   * What a pixel holds. `light`: light × exposure, summed before the response.
   * `display` (with `srgb8`): each pass applies the response itself, so colours
   * stay exact but overlapping lights add up after the response, not before.
   */
  readonly storage: DisplayStorage;
  /**
   * What the device or its budget took away: antialiasing samples, pixels, the
   * half-float format, or `effects`: atmospheres, glare and bloom, whose own
   * tables and targets need half floats too and are not drawn without them.
   * `memory`: not even the smallest buffer fits now. Nothing is drawn, and the
   * size is 0, until one does; the renderer keeps trying.
   */
  readonly limited: readonly SceneBufferLimit[];
  /**
   * Whether the second target exists, for colours shown whatever the exposure:
   * photographs, drapes and rings. Made when the first one is drawn and freed
   * some frames after the last. Never with `display` storage, which needs none.
   */
  readonly authored: boolean;
  /** Colour and depth storage in bytes, with every copy made so far. The canvas is not counted. */
  readonly bytes: number;
  /** The most `bytes` can become at this size, when a scene needs every copy. */
  readonly peakBytes: number;
}

export interface SceneBufferOptions {
  /** Most samples per pixel wanted. The device and `maxBytes` may allow fewer. */
  readonly samples: number;
  /** Ceiling on `peakBytes` without the authored target. */
  readonly maxBytes?: number;
  /** What the authored target may add to that ceiling while it exists. */
  readonly authoredBytes?: number;
}

/** Bytes per pixel at `samples`; without multisampling with the copies a scene may need. */
export function sceneBufferPixelBytes(samples: number, half = true, copies = true, authored = false): number {
  const color = (half ? 8 : 4) + (authored ? 4 : 0), depth = 4;
  return (color + depth) * (1 + samples) + (copies && samples === 0 ? 1 + depth + color : 0);
}

/** Frames without a photograph, drape or ring after which the authored target is freed. */
const AUTHORED_IDLE_FRAMES = 120;

type Marked = THREE.WebGLRenderTarget & { isCosmolabeSceneBuffer?: true; owner?: SceneBuffer };

/** True while drawing a view at the canvas's own size and viewport: to the canvas, or to its scene buffer. */
export function drawsView(renderer: THREE.WebGLRenderer): boolean {
  const target = renderer.getRenderTarget() as Marked | null;
  return target === null || target.isCosmolabeSceneBuffer === true;
}

/** Whether this device can draw to a half-float target at all, of any size. */
export function canDrawHalfFloat(renderer: THREE.WebGLRenderer): boolean {
  const gl = renderer.getContext() as WebGL2RenderingContext;
  return !!(gl.getExtension('EXT_color_buffer_float') ?? gl.getExtension('EXT_color_buffer_half_float'));
}

/** Allocate targets now instead of at their first draw. False, with none of them kept, when one does not fit. */
export function allocateTargets(renderer: THREE.WebGLRenderer, targets: readonly THREE.WebGLRenderTarget[]): boolean {
  const gl = renderer.getContext() as WebGL2RenderingContext;
  if (gl.isContextLost()) return true; // Nothing can be told now; a restored context allocates again.
  while (gl.getError() !== gl.NO_ERROR && !gl.isContextLost()); // Only these errors count.
  const bound = renderer.getRenderTarget();
  for (const target of targets) renderer.initRenderTarget(target);
  const fits = gl.getError() === gl.NO_ERROR || gl.isContextLost();
  if (!fits) for (const target of targets) target.dispose();
  renderer.setRenderTarget(bound);
  return fits;
}

/** Uniforms of `DISPLAY_BACKDROP_GLSL`. */
export const backdropUniforms = () => ({ sceneBackdrop: { value: null as THREE.Texture | null }, sceneBackdropAuthored: { value: null as THREE.Texture | null }, sceneBackdropRead: { value: 0 } });

/**
 * Let a drape read the light and authored colour drawn so far. Call it before each of its passes and
 * before setting that pass's scissor, which this resets; `rect` (as given to
 * `setScissor`) bounds what is copied.
 * With `finishes`, the caller calls `doneWithBackdrop` right after the draw, which allows a cheaper one.
 */
export function readBackdrop(renderer: THREE.WebGLRenderer, uniforms: Record<string, THREE.IUniform>, rect: THREE.Vector4 | null = null, finishes = false): void {
  const target = renderer.getRenderTarget() as Marked | null;
  const behind = target?.owner?.backdrop(rect) ?? null;
  uniforms.sceneBackdrop.value = behind?.light ?? null;
  uniforms.sceneBackdropAuthored.value = behind?.authored ?? null;
  uniforms.sceneBackdropRead.value = behind ? 1 : target?.owner ? 0.5 : 0;
  if (finishes && behind?.empty) target!.owner!.blendAuthored(false);
}

/** Call after the draw that `readBackdrop` prepared with `finishes`. */
export function doneWithBackdrop(renderer: THREE.WebGLRenderer): void {
  (renderer.getRenderTarget() as Marked | null)?.owner?.blendAuthored(true);
}

/**
 * The one scene-linear buffer every lit pass draws into, and the one step that
 * shows it (#212). Its values are light × exposure. `present` applies the shared
 * response, the sRGB encoding and the static dither, once per pixel, and leaves
 * the canvas bound with the depth annotations need.
 *
 * Colours that must not depend on the exposure go to a second, eight-bit target
 * on the same framebuffer. `author` attaches it in the middle of a pass, at the
 * first draw that needs it: every shader writes 0 there by default (see
 * `withAuthoredOutput`), so starting it at 0 late gives the same result.
 *
 * The multisampled storage is owned here rather than by Three: Three resolves a
 * multisampled target after every `render()` call, and a frame has a dozen.
 */
export class SceneBuffer {
  /** What passes draw to. Its framebuffer is the multisampled one, or `resolved`'s own. */
  private drawing: Marked | null = null;
  /** One sample per pixel, with the depth the overlays test against. */
  private resolved: THREE.WebGLRenderTarget | null = null;
  /** Without multisampling the first pass's depth is overwritten in place, so it is copied here. */
  private depthCopy: THREE.WebGLRenderTarget | null = null;
  /** Without multisampling a drape cannot read the texture it draws into, so the light under it is copied here. */
  private lightCopy: THREE.WebGLRenderTarget | null = null;
  private multisampled: { framebuffer: WebGLFramebuffer; color: WebGLRenderbuffer; depth: WebGLRenderbuffer } | null = null;
  /** Authored colour, one sample per pixel; what the passes draw to without multisampling. */
  private authored: THREE.WebGLRenderTarget | null = null;
  private authoredSamples: WebGLRenderbuffer | null = null;
  private authoredCopy: THREE.WebGLRenderTarget | null = null;
  /** Passes draw to it now. */
  private authoring = false;
  /** Where authored colour may be in this frame, as given to `setScissor`; null anywhere. The rest is 0. */
  private authoredIn: THREE.Vector4 | null = null;
  /** The next allocation must have room for it. */
  private wantAuthored = false;
  private authoredIdle = 0;
  /** The storage no longer suits what is drawn; allocate again at the same size. */
  private refit = false;
  private exhausted = false;
  private samples = 0;
  private half = true;
  /** Fixed by the first buffer made: programs are compiled for one kind of storage and cannot change to the other. */
  private stored: DisplayStorage | null = null;
  /** A copy could not be made at this size; do without. */
  private copyFailed = false;
  private depthKept = false;
  private foreground = false;

  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly quad: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  private readonly final: THREE.ShaderMaterial;
  private readonly finalAuthored: THREE.ShaderMaterial;
  private readonly cover: THREE.ShaderMaterial;
  private readonly mask: THREE.ShaderMaterial;
  /** Never drawn: it tells Three.js that blending is on. */
  private readonly blended = new THREE.MeshBasicMaterial({ transparent: true, premultipliedAlpha: true });
  /** Undoes `attach`; null while disposed. */
  private detach: (() => void) | null = null;
  private authoredBlends = true;
  private readonly onRestored = () => { this.authoredBlends = true; this.forget(); this.stored = null; };

  constructor(private readonly renderer: THREE.WebGLRenderer, private readonly options: SceneBufferOptions) {
    const vertexShader = 'void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }';
    this.final = new THREE.ShaderMaterial({
      uniforms: { sceneLight: { value: null }, sceneDepth: { value: null } },
      vertexShader,
      fragmentShader: /* glsl */ `
        uniform highp sampler2D sceneLight;
        uniform highp sampler2D sceneDepth;
        ${DISPLAY_FINAL_GLSL}
        void main() {
          ivec2 pixel = ivec2(gl_FragCoord.xy);
          // Light past the largest half float may be stored as infinite, which the response would turn into black.
          vec3 light = min(texelFetch(sceneLight, pixel, 0).rgb, vec3(65504.0));
          // Empty space comes out as exactly 0; in software that is over half of this pass.
          if (max(light.r, max(light.g, light.b)) <= 0.0) gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
          else gl_FragColor = vec4(cosmolabeDisplay(light), 1.0);
          gl_FragDepth = texelFetch(sceneDepth, pixel, 0).r;
        }
      `,
      toneMapped: false, depthTest: true, depthFunc: THREE.AlwaysDepth, depthWrite: true, blending: THREE.NoBlending,
    });
    this.finalAuthored = this.final.clone();
    this.finalAuthored.uniforms = { ...this.final.uniforms, sceneAuthored: { value: null } };
    this.finalAuthored.fragmentShader = this.final.fragmentShader
      .replace('void main() {', 'uniform highp sampler2D sceneAuthored;\nvoid main() {')
      .replace(/if \(max\(light\.r.*;\s*else gl_FragColor = .*;/, 'gl_FragColor = vec4(cosmolabeDisplay(texelFetch(sceneAuthored, pixel, 0).rgb, light), 1.0);');
    // Writes alpha only. No pass reads the buffer's alpha, so it carries the foreground mask to `present`.
    this.cover = new THREE.ShaderMaterial({
      uniforms: { covered: { value: 0 } },
      vertexShader,
      fragmentShader: 'uniform float covered; void main() { gl_FragColor = vec4(0.0, 0.0, 0.0, covered); }',
      toneMapped: false, depthTest: false, depthWrite: false, transparent: true,
      blending: THREE.CustomBlending, blendSrc: THREE.ZeroFactor, blendDst: THREE.OneFactor,
      blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.ZeroFactor,
      stencilRef: 1, stencilFunc: THREE.EqualStencilFunc,
    });
    // Takes the mask to the canvas's stencil, where `drawBehindForeground` tests it.
    this.mask = new THREE.ShaderMaterial({
      uniforms: { sceneLight: { value: null } },
      vertexShader,
      fragmentShader: `uniform highp sampler2D sceneLight;
        void main() { if (texelFetch(sceneLight, ivec2(gl_FragCoord.xy), 0).a < 0.5) discard; gl_FragColor = vec4(0.0); }`,
      toneMapped: false, depthTest: false, depthWrite: false, colorWrite: false,
      stencilWrite: true, stencilRef: 1, stencilFunc: THREE.AlwaysStencilFunc, stencilZPass: THREE.ReplaceStencilOp,
    });
    const triangle = new THREE.BufferGeometry();
    triangle.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    this.quad = new THREE.Mesh(triangle, this.final);
    this.quad.frustumCulled = false;
    this.scene.add(this.quad);
    this.attach();
  }

  private attach(): void {
    const canvas = this.renderer.domElement, unhook = this.hookShaders();
    canvas.addEventListener?.('webglcontextrestored', this.onRestored);
    this.detach = () => { unhook(); canvas.removeEventListener?.('webglcontextrestored', this.onRestored); };
  }

  /** False while no buffer of any size fits: there is nothing to draw into, and passes must not run. */
  get ready(): boolean { return !this.exhausted; }

  get info(): SceneBufferInfo | null {
    if (this.exhausted) return { width: 0, height: 0, samples: 0, format: this.half ? 'rgba16f' : 'srgb8', storage: this.stored ?? 'light', limited: ['memory'], authored: false, bytes: 0, peakBytes: 0 };
    if (!this.resolved) return null;
    const { width, height } = this.resolved;
    const pixels = width * height;
    const perPixel = sceneBufferPixelBytes(this.samples, this.half, false) + (this.depthCopy ? 5 : 0) + (this.lightCopy ? (this.half ? 8 : 4) : 0)
      + (this.authored ? 4 * (1 + this.samples) : 0) + (this.authoredCopy ? 4 : 0);
    const limited: SceneBufferLimit[] = [];
    if (this.samples < this.options.samples) limited.push('samples');
    if (!this.half) limited.push('format');
    if (!this.canDrawHalfFloat) limited.push('effects');
    return { width, height, samples: this.samples, format: this.half ? 'rgba16f' : 'srgb8', storage: this.half ? 'light' : 'display',
      limited, authored: this.authored !== null, bytes: pixels * perPixel, peakBytes: pixels * sceneBufferPixelBytes(this.samples, this.half, true, this.half) };
  }

  /**
   * Draw the following passes into the buffer, with the renderer's current
   * viewport and scissor. The buffer has the canvas's size, so every pixel keeps
   * its coordinates. Contents are kept; the caller clears.
   */
  bind(): void {
    const canvas = this.renderer.domElement;
    if (!this.detach) this.attach(); // Used again after `dispose`.
    if (!this.fit(canvas.width, canvas.height)) this.fit(canvas.width, canvas.height, true);
    const target = this.drawing;
    if (!target) return; // The context is lost, or nothing fits: nothing draws until that changes.
    this.stopAuthoring();
    const ratio = this.renderer.getPixelRatio();
    // Nested passes restore this target, and with it these. Rounded as `setViewport` does for the canvas.
    this.renderer.getViewport(target.viewport).multiplyScalar(ratio).round();
    this.renderer.getScissor(target.scissor).multiplyScalar(ratio).round();
    target.scissorTest = this.renderer.getScissorTest();
    this.renderer.setRenderTarget(target);
    this.encodeClearColor();
    this.depthKept = false;
    this.foreground = false;
  }

  /** Keep the depth drawn so far for the annotations. Later passes may clear it and use their own range. */
  keepDepth(): void {
    if (this.depthKept || !this.drawing) return;
    if (!this.multisampled) this.depthCopy ??= this.copy(depthTarget(this.resolved!.width, this.resolved!.height));
    if (!this.multisampled && !this.depthCopy) return;
    this.depthKept = true;
    this.blit(this.multisampled ? this.resolved! : this.depthCopy!, 'depth');
  }

  /**
   * Give the passes from here on an authored target, also in the middle of one.
   * False when there is none: with `display` storage, which needs none, outside
   * the buffer's own passes, or when it does not fit. In that last case what this
   * frame authors is lost, `outgrown` says so, and the next `fit` makes room.
   */
  author(): boolean {
    this.authoredIn = null;
    if (this.authoring) return true;
    if (!this.half || !this.drawing || this.renderer.getRenderTarget() !== this.drawing) return false;
    this.wantAuthored = true;
    this.authoredIdle = 0;
    if (this.refit) return false;
    if (!this.authored && !this.attachAuthored()) { this.refit = true; this.renderer.setRenderTarget(this.drawing); return false; }
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    const { state } = this.renderer;
    state.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer(this.drawing));
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    state.setScissorTest(false);
    state.buffers.color.setMask(true);
    gl.clearBufferfv(gl.COLOR, 1, [0, 0, 0, 0]);
    this.renderer.setRenderTarget(this.drawing); // Puts back the scissor of the pass in progress.
    return this.authoring = true;
  }

  /** The frame just drawn needed more storage than there was: `fit`, then draw it again. */
  get outgrown(): boolean { return this.refit && this.wantAuthored; }

  /**
   * Call once a frame. Frees the authored target some frames after its last use;
   * true when it just did, so that pixels it had cost can be given back too.
   */
  endFrame(): boolean {
    if (!this.wantAuthored || this.refit || ++this.authoredIdle <= AUTHORED_IDLE_FRAMES) return false;
    this.wantAuthored = false;
    this.freeAuthored();
    this.refit = this.samples < this.options.samples;
    return true;
  }

  private stopAuthoring(): void {
    if (!this.authoring || !this.drawing) return;
    this.blendAuthored(true);
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    this.renderer.state.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer(this.drawing));
    gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
    this.authoring = false;
  }

  /** The light and authored colour drawn so far, one sample per pixel, for a drape's shader. */
  backdrop(rect: THREE.Vector4 | null = null): { light: THREE.Texture; authored: THREE.Texture | null; empty: boolean } | null {
    if (!this.drawing) return null;
    const empty = !this.authoring, before = this.authoredIn; // Empty: nothing authored is in this frame yet.
    this.author();
    // Only within `rect` can this pass add any. Outside it the copy, cleared below, already is what a resolve would give.
    if (rect && empty) this.authoredIn = rect.clone();
    else if (rect && before) {
      const x = Math.min(rect.x, before.x), y = Math.min(rect.y, before.y);
      this.authoredIn = new THREE.Vector4(x, y, Math.max(rect.x + rect.z, before.x + before.z) - x, Math.max(rect.y + rect.w, before.y + before.w) - y);
    }
    if (!this.multisampled) this.lightCopy ??= this.copy(new THREE.WebGLRenderTarget(this.resolved!.width, this.resolved!.height, {
      type: this.half ? THREE.HalfFloatType : THREE.UnsignedByteType,
      colorSpace: this.half ? THREE.LinearSRGBColorSpace : THREE.SRGBColorSpace,
      minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false, depthBuffer: false,
    }));
    if (this.authoring && !this.multisampled) this.authoredCopy ??= this.copy(authoredTarget(this.resolved!.width, this.resolved!.height));
    const to = this.multisampled ? this.resolved! : this.lightCopy, authored = this.multisampled ? this.authored : this.authoredCopy;
    if (!to || (this.authoring && !authored)) return null;
    this.blit(to, 'color', true, rect);
    if (this.authoring) {
      if (empty) this.clearCopy(authored!);
      else this.blit(authored!, 'authored', true, rect);
    }
    return { light: to.texture, authored: this.authoring ? authored!.texture : null, empty: empty && this.authoring };
  }

  /** Draw something that covers annotations wherever it is visible: it has its own depth range. */
  drawForeground(draw: () => void): void {
    this.keepDepth();
    this.foreground = true;
    this.withStencil('mark', draw);
  }

  /** After `present`: draw annotations everywhere the foreground does not cover them. */
  drawBehindForeground(draw: () => void): void {
    if (this.foreground) this.withStencil('avoid', draw);
    else draw();
  }

  private withStencil(use: 'mark' | 'avoid', draw: () => void): void {
    const gl = this.renderer.getContext();
    const stencil = this.renderer.state.buffers.stencil;
    stencil.setTest(true);
    stencil.setMask(0xff);
    stencil.setFunc((use === 'mark' ? gl.ALWAYS : gl.NOTEQUAL) as THREE.StencilFunc, 1, 0xff);
    stencil.setOp(gl.KEEP as THREE.StencilOp, gl.KEEP as THREE.StencilOp, (use === 'mark' ? gl.REPLACE : gl.KEEP) as THREE.StencilOp);
    stencil.setLocked(true);
    try {
      draw();
    } finally {
      stencil.setLocked(false);
      stencil.setTest(false);
    }
  }

  /**
   * Show the buffer inside the current viewport and scissor of the canvas, and
   * leave the canvas bound. `depth` also gives the canvas the scene's depth.
   */
  present(depth = true): void {
    const { renderer, cover, mask, quad } = this;
    if (!this.drawing) return;
    const final = this.authoring ? this.finalAuthored : this.final;
    const autoClear = renderer.autoClear;
    renderer.autoClear = false;
    try {
      if (this.foreground && depth) {
        quad.material = cover;
        for (const covered of [0, 1]) {
          cover.uniforms.covered.value = covered;
          cover.stencilWrite = covered === 1;
          renderer.render(this.scene, this.camera);
        }
      }
      if (this.authoring && this.multisampled) this.blit(this.authored!, 'authored', true, this.authoredIn);
      if (this.multisampled) this.blit(this.resolved!, depth && !this.depthKept ? 'both' : 'color', false, this.shownPart());
      if (this.authoring) final.uniforms.sceneAuthored.value = this.authored!.texture;
      final.uniforms.sceneLight.value = this.resolved!.texture;
      final.uniforms.sceneDepth.value = this.depthKept && !this.multisampled ? this.depthCopy!.depthTexture : this.resolved!.depthTexture;
      final.depthWrite = depth;
      quad.material = final;
      this.stopAuthoring();
      this.bindCanvas();
      renderer.render(this.scene, this.camera);
      if (this.foreground && depth) {
        renderer.clearStencil();
        mask.uniforms.sceneLight.value = this.resolved!.texture;
        quad.material = mask;
        renderer.render(this.scene, this.camera);
      }
      // The next frame must not sample the texture it draws into.
      mask.uniforms.sceneLight.value = final.uniforms.sceneLight.value = final.uniforms.sceneDepth.value = null;
      this.finalAuthored.uniforms.sceneAuthored.value = null;
    } finally {
      if (this.authoring) { this.stopAuthoring(); this.bindCanvas(); }
      else if (renderer.getRenderTarget()) this.bindCanvas();
      renderer.autoClear = autoClear;
    }
  }

  /** The part of the picture this view draws, as given to `setScissor`; null for all of it. */
  private shownPart(): THREE.Vector4 | null {
    return this.renderer.getScissorTest() ? this.renderer.getScissor(new THREE.Vector4()) : null;
  }

  /** Three rounds a viewport it is given but floors it on a change of target: a view with a fractional edge would shift by a pixel. */
  private bindCanvas(): void {
    const { renderer } = this;
    renderer.setRenderTarget(null);
    this.encodeClearColor();
    renderer.setViewport(renderer.getViewport(new THREE.Vector4()));
    renderer.setScissor(renderer.getScissor(new THREE.Vector4()));
  }

  /** Three encodes the clear colour for the target bound when it was set. */
  private encodeClearColor(): void {
    this.renderer.setClearColor(this.renderer.getClearColor(new THREE.Color()), this.renderer.getClearAlpha());
  }

  /** Frees everything. A later `bind` makes it again. */
  dispose(): void {
    this.release();
    this.detach?.();
    this.detach = null;
    this.quad.geometry.dispose();
    this.final.dispose();
    this.finalAuthored.dispose();
    this.cover.dispose();
    this.mask.dispose();
    this.blended.dispose();
  }

  /**
   * Blending into the authored target, which a layer over nothing authored does not need: over 0,
   * `cosmolabeBlendOverScene` returns the whole result. Software renderers convert sRGB for every
   * sample they blend, which costs more than the layer's own shading.
   */
  blendAuthored(on: boolean): void {
    if (on === this.authoredBlends) return;
    const gl = this.renderer.getContext(), separate = gl.getExtension('OES_draw_buffers_indexed');
    if (!separate) return;
    // Every layer that reads the backdrop blends like this. Three.js turns blending on for all targets at once, but only when it was off.
    this.renderer.state.setMaterial(this.blended, false, 0);
    if (on) separate.enableiOES(gl.BLEND, 1); else separate.disableiOES(gl.BLEND, 1);
    this.authoredBlends = on;
  }

  /** What copying an empty authored target gives, without reading its samples. */
  private clearCopy(to: THREE.WebGLRenderTarget): void {
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    this.renderer.initRenderTarget(to);
    this.renderer.setRenderTarget(to);
    this.renderer.state.setScissorTest(false);
    this.renderer.state.buffers.color.setMask(true);
    gl.clearBufferfv(gl.COLOR, 0, [0, 0, 0, 0]);
    this.renderer.setRenderTarget(this.drawing);
  }

  private blit(to: THREE.WebGLRenderTarget, what: 'color' | 'depth' | 'both' | 'authored', keep = false, rect: THREE.Vector4 | null = null): void {
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    const { state } = this.renderer;
    const { width, height } = this.resolved!;
    this.renderer.initRenderTarget(to);
    // blitFramebuffer obeys the scissor.
    state.setScissorTest(false);
    state.bindFramebuffer(gl.READ_FRAMEBUFFER, this.framebuffer(this.drawing!));
    state.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.framebuffer(to));
    const mask = (what === 'depth' ? 0 : gl.COLOR_BUFFER_BIT) | (what === 'depth' || what === 'both' ? gl.DEPTH_BUFFER_BIT : 0);
    if (what === 'authored') gl.readBuffer(gl.COLOR_ATTACHMENT1);
    const ratio = this.renderer.getPixelRatio();
    const x0 = rect ? Math.max(0, Math.floor(rect.x * ratio) - 1) : 0, x1 = rect ? Math.min(width, Math.ceil((rect.x + rect.z) * ratio) + 1) : width;
    const y0 = rect ? Math.max(0, Math.floor(rect.y * ratio) - 1) : 0, y1 = rect ? Math.min(height, Math.ceil((rect.y + rect.w) * ratio) + 1) : height;
    if (x1 > x0 && y1 > y0) gl.blitFramebuffer(x0, y0, x1, y1, x0, y0, x1, y1, mask, gl.NEAREST);
    if (what !== 'depth' && !keep && this.multisampled) {
      gl.invalidateFramebuffer(gl.READ_FRAMEBUFFER, [gl.COLOR_ATTACHMENT0, gl.DEPTH_STENCIL_ATTACHMENT, ...(this.authoring ? [gl.COLOR_ATTACHMENT1] : [])]);
    }
    if (what === 'authored') gl.readBuffer(gl.COLOR_ATTACHMENT0);
    state.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    state.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    // Puts back the framebuffer, viewport and scissor of the pass in progress.
    this.renderer.setRenderTarget(this.drawing);
  }

  private framebuffer(target: THREE.WebGLRenderTarget): WebGLFramebuffer {
    return (this.renderer.properties.get(target) as { __webglFramebuffer: WebGLFramebuffer }).__webglFramebuffer;
  }

  /**
   * Allocate for a drawing buffer of this size. Tries the wanted samples, then
   * fewer, then none. False when none of them fits this device or `maxBytes`:
   * the caller should offer fewer pixels. With `last`, there are none to give
   * up: the ceiling no longer applies, and eight bits are tried at the end, but
   * only by the first buffer. Programs are compiled for the storage it chose, so
   * a later one that does not fit leaves the buffer not `ready` instead, and the
   * next call tries again.
   */
  fit(width: number, height: number, last = false): boolean {
    if (width < 1 || height < 1 || (!this.refit && this.resolved?.width === width && this.resolved.height === height)) return true;
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    if (gl.isContextLost()) return true;
    this.release();
    this.half = this.stored ? this.stored === 'light' : this.canDrawHalfFloat;
    if (this.tryFormat(width, height, last)) return true;
    if (last && this.half && !this.stored) {
      this.half = false;
      if (this.tryFormat(width, height, true)) return true;
    }
    if (last && !gl.isContextLost()) this.exhausted = true;
    return false;
  }

  /** Whether fewer pixels are worth offering for longer: eight bits are no way out any more. */
  get keepsLight(): boolean { return this.stored === 'light'; }

  private tryFormat(width: number, height: number, last: boolean): boolean {
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    const supported = (format: number) => new Set(gl.getInternalformatParameter(gl.RENDERBUFFER, format, gl.SAMPLES) as Int32Array | null ?? []);
    const authored = this.half && this.wantAuthored;
    // A framebuffer needs one count that all of its attachments support.
    const others = [supported(gl.DEPTH24_STENCIL8), ...(authored ? [supported(gl.SRGB8_ALPHA8)] : [])];
    const counts = [...supported(this.half ? gl.RGBA16F : gl.SRGB8_ALPHA8)].filter(n => n > 0 && n <= this.options.samples && others.every(o => o.has(n))).sort((a, b) => b - a);
    for (const samples of [...counts, 0]) {
      if (!last && !this.affords(width, height, samples, authored)) continue;
      while (gl.getError() !== gl.NO_ERROR && !gl.isContextLost()); // Only this attempt's errors count.
      if (this.create(width, height, samples) && gl.getError() === gl.NO_ERROR && (!authored || this.attachAuthored(last))) {
        this.stored ??= this.half ? 'light' : 'display';
        return true;
      }
      this.release();
      if (gl.isContextLost()) return false;
    }
    return false;
  }

  private affords(width: number, height: number, samples: number, authored: boolean): boolean {
    const { maxBytes = Infinity, authoredBytes = Infinity } = this.options, pixels = width * height;
    return pixels * sceneBufferPixelBytes(samples, this.half) <= maxBytes
      && (!authored || pixels * sceneBufferPixelBytes(samples, this.half, true, true) <= maxBytes + authoredBytes);
  }

  /** Add the authored target to the framebuffer passes draw to. False, with nothing left behind, when it does not fit. */
  private attachAuthored(last = false): boolean {
    const { renderer, samples } = this;
    const { width, height } = this.resolved!;
    if (!last && !this.affords(width, height, samples, true)) return false;
    const gl = renderer.getContext() as WebGL2RenderingContext;
    while (gl.getError() !== gl.NO_ERROR && !gl.isContextLost());
    if (samples > 0 && !([...(gl.getInternalformatParameter(gl.RENDERBUFFER, gl.SRGB8_ALPHA8, gl.SAMPLES) as Int32Array | null ?? [])].includes(samples))) return false;
    const target = this.authored = authoredTarget(width, height);
    renderer.initRenderTarget(target);
    renderer.state.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer(this.drawing!));
    if (samples > 0) {
      const color = this.authoredSamples = gl.createRenderbuffer()!;
      gl.bindRenderbuffer(gl.RENDERBUFFER, color);
      gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.SRGB8_ALPHA8, width, height);
      gl.bindRenderbuffer(gl.RENDERBUFFER, null);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.RENDERBUFFER, color);
    } else {
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, (renderer.properties.get(target.texture) as { __webglTexture: WebGLTexture }).__webglTexture, 0);
    }
    const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    renderer.state.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (complete && gl.getError() === gl.NO_ERROR) return true;
    this.freeAuthored();
    return false;
  }

  private freeAuthored(): void {
    this.stopAuthoring();
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    if (this.authored && this.drawing) {
      this.renderer.state.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer(this.drawing));
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.RENDERBUFFER, null);
      this.renderer.state.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
    gl.deleteRenderbuffer(this.authoredSamples);
    this.authored?.dispose();
    this.authoredCopy?.dispose();
    this.authored = this.authoredSamples = this.authoredCopy = null;
  }

  /** Whether this device can draw to a half-float target at all, of any size. */
  get canDrawHalfFloat(): boolean { return canDrawHalfFloat(this.renderer); }

  /**
   * Compile this context's fragment shaders for what the buffer stores: with a
   * second output, or, with `display` storage, to write shown colour. Done at the
   * context because materials come from many places, plugins included, and a
   * page may hold other renderers, or another copy of Three.js, that need neither.
   */
  private hookShaders(): () => void {
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    const original = gl.shaderSource, link = gl.linkProgram;
    if (!original) return () => {}; // A test's stand-in.
    let warned = false;
    const isFragment = (shader: WebGLShader) => gl.getShaderParameter(shader, gl.SHADER_TYPE) === gl.FRAGMENT_SHADER;
    gl.shaderSource = (shader, source) => original.call(gl, shader, !isFragment(shader) ? source
      : this.stored === 'display' ? source.replace(/^(#version[^\n]*\n)?/, `$1${STORE_DISPLAY_DEFINE}\n`)
      : withAuthoredOutput(source) ?? source);
    // A GLSL ES 1.00 shader cannot have a second output, and its partner has to be of the same version.
    // Only at the link are both known. Three.js itself compiles 3.00, so this is for raw materials.
    if (link) gl.linkProgram = program => {
      const shaders = this.stored === 'display' ? [] : gl.getAttachedShaders(program) ?? [];
      const sources = shaders.map(shader => gl.getShaderSource(shader) ?? '');
      if (shaders.length === 2 && sources.every(source => source && !/^\s*#version 300 es/.test(source)) && shaders.every(shader => gl.getShaderParameter(shader, gl.COMPILE_STATUS))) {
        const compile = (all: string[]) => { shaders.forEach((shader, i) => { original.call(gl, shader, all[i]); gl.compileShader(shader); }); return shaders.every(shader => gl.getShaderParameter(shader, gl.COMPILE_STATUS)); };
        const translated = shaders.map((shader, i) => { const code = toGlslEs300(sources[i], isFragment(shader)); return isFragment(shader) ? withAuthoredOutput(code) : code; });
        if (!translated.every(code => code !== null) || !compile(translated as string[])) {
          compile(sources);
          if (!warned) console.warn('[Cosmolabe] A GLSL ES 1.00 shader could not be translated: what it draws is missing while a photograph, drape or ring is in view. Use GLSL ES 3.00.');
          warned = true;
        }
      }
      link.call(gl, program);
    };
    return () => { gl.shaderSource = original; if (link) gl.linkProgram = link; };
  }

  /** Allocate an optional copy now, so that running out of memory is noticed; null then, until the next size. */
  private copy(target: THREE.WebGLRenderTarget): THREE.WebGLRenderTarget | null {
    if (this.copyFailed) return null;
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    while (gl.getError() !== gl.NO_ERROR && !gl.isContextLost());
    this.renderer.initRenderTarget(target);
    if (gl.getError() === gl.NO_ERROR) return target;
    this.copyFailed = true;
    target.depthTexture?.dispose();
    target.dispose();
    this.renderer.setRenderTarget(this.drawing);
    return null;
  }

  private create(width: number, height: number, samples: number): boolean {
    const { renderer } = this;
    const gl = renderer.getContext() as WebGL2RenderingContext;
    const resolved = this.resolved = new THREE.WebGLRenderTarget(width, height, {
      type: this.half ? THREE.HalfFloatType : THREE.UnsignedByteType, format: THREE.RGBAFormat,
      // Eight bits hold linear light only through the sRGB transfer, which the GPU then applies on every write and read.
      colorSpace: this.half ? THREE.LinearSRGBColorSpace : THREE.SRGBColorSpace,
      minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false,
      depthTexture: depthTexture(width, height), stencilBuffer: true,
    });
    renderer.initRenderTarget(resolved);
    let framebuffer = this.framebuffer(resolved);
    const format = this.half ? gl.RGBA16F : gl.SRGB8_ALPHA8;
    this.samples = samples;
    if (this.samples > 0) {
      const color = gl.createRenderbuffer()!, depth = gl.createRenderbuffer()!;
      framebuffer = gl.createFramebuffer()!;
      this.multisampled = { framebuffer, color, depth };
      gl.bindRenderbuffer(gl.RENDERBUFFER, color);
      gl.renderbufferStorageMultisample(gl.RENDERBUFFER, this.samples, format, width, height);
      gl.bindRenderbuffer(gl.RENDERBUFFER, depth);
      gl.renderbufferStorageMultisample(gl.RENDERBUFFER, this.samples, gl.DEPTH24_STENCIL8, width, height);
      gl.bindRenderbuffer(gl.RENDERBUFFER, null);
      renderer.state.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, color);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.RENDERBUFFER, depth);
    } else {
      renderer.state.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    }
    const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    renderer.state.bindFramebuffer(gl.FRAMEBUFFER, null);
    const drawing: Marked = this.drawing = new THREE.WebGLRenderTarget(width, height, { depthBuffer: true, stencilBuffer: true, generateMipmaps: false });
    // Three applies `toneMapping` (here: the exposure) to the canvas and to targets marked like
    // this one, which it also lets the owner give a framebuffer. Nothing else follows from the mark.
    (drawing as THREE.WebGLRenderTarget & { isXRRenderTarget: boolean }).isXRRenderTarget = true;
    drawing.isCosmolabeSceneBuffer = true;
    drawing.owner = this;
    drawing.texture.colorSpace = THREE.LinearSRGBColorSpace;
    // Public in Three, missing from its type declarations.
    (renderer as THREE.WebGLRenderer & { setRenderTargetFramebuffer(target: THREE.WebGLRenderTarget, framebuffer: WebGLFramebuffer): void })
      .setRenderTargetFramebuffer(drawing, framebuffer);
    return complete;
  }

  private release(): void {
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    this.freeAuthored();
    if (this.multisampled) {
      gl.deleteFramebuffer(this.multisampled.framebuffer);
      gl.deleteRenderbuffer(this.multisampled.color);
      gl.deleteRenderbuffer(this.multisampled.depth);
    }
    for (const target of [this.resolved, this.depthCopy, this.lightCopy]) {
      target?.depthTexture?.dispose();
      target?.dispose();
    }
    this.forget();
  }

  /** Drop every handle without freeing it: the context that owned them is gone, or they are freed. */
  private forget(): void {
    this.multisampled = this.resolved = this.drawing = this.depthCopy = this.lightCopy = null;
    this.authored = this.authoredSamples = this.authoredCopy = null;
    this.authoring = this.refit = this.exhausted = false;
    this.copyFailed = false;
  }
}

/** Eight bits, stored through the sRGB transfer: an authored colour is one to begin with, and comes back as the same level. */
function authoredTarget(width: number, height: number): THREE.WebGLRenderTarget {
  return new THREE.WebGLRenderTarget(width, height, {
    type: THREE.UnsignedByteType, colorSpace: THREE.SRGBColorSpace,
    minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false, depthBuffer: false,
  });
}

function depthTexture(width: number, height: number): THREE.DepthTexture {
  return new THREE.DepthTexture(width, height, THREE.UnsignedInt248Type, undefined, undefined, undefined,
    THREE.NearestFilter, THREE.NearestFilter, undefined, THREE.DepthStencilFormat);
}

function depthTarget(width: number, height: number): THREE.WebGLRenderTarget {
  return new THREE.WebGLRenderTarget(width, height, {
    format: THREE.RedFormat, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false,
    depthTexture: depthTexture(width, height), stencilBuffer: true,
  });
}
