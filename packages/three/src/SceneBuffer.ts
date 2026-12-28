import * as THREE from 'three';
import { DISPLAY_FINAL_GLSL, STORE_DISPLAY_DEFINE, type DisplayStorage } from './DisplayResponse.js';

export type SceneBufferLimit = 'samples' | 'resolution' | 'format' | 'effects';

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
   */
  readonly limited: readonly SceneBufferLimit[];
  /** Colour and depth storage in bytes, with every copy made so far. The canvas is not counted. */
  readonly bytes: number;
  /** The most `bytes` can become at this size, when a scene needs every copy. */
  readonly peakBytes: number;
}

export interface SceneBufferOptions {
  /** Most samples per pixel wanted. The device and `maxBytes` may allow fewer. */
  readonly samples: number;
  /** Ceiling on `peakBytes`. */
  readonly maxBytes?: number;
}

/** Bytes per pixel at `samples`; without multisampling with the copies a scene may need. */
export function sceneBufferPixelBytes(samples: number, half = true, copies = true): number {
  const color = half ? 8 : 4, depth = 4;
  return (color + depth) * (1 + samples) + (copies && samples === 0 ? 1 + depth + color : 0);
}

type Marked = THREE.WebGLRenderTarget & { isCosmolabeSceneBuffer?: true; owner?: SceneBuffer };

/** True while drawing a view at the canvas's own size and viewport: to the canvas, or to its scene buffer. */
export function drawsView(renderer: THREE.WebGLRenderer): boolean {
  const target = renderer.getRenderTarget() as Marked | null;
  return target === null || target.isCosmolabeSceneBuffer === true;
}

/** Uniforms of `DISPLAY_BACKDROP_GLSL`. */
export const backdropUniforms = () => ({ sceneBackdrop: { value: null as THREE.Texture | null }, sceneBackdropRead: { value: 0 } });

/**
 * Let a drape read the light drawn so far. Call it before each of its passes and
 * before setting that pass's scissor, which this resets; `rect` (as given to
 * `setScissor`) bounds what is copied.
 */
export function readBackdrop(renderer: THREE.WebGLRenderer, uniforms: Record<string, THREE.IUniform>, rect: THREE.Vector4 | null = null): void {
  const target = renderer.getRenderTarget() as Marked | null;
  const texture = target?.owner?.backdrop(rect) ?? null;
  uniforms.sceneBackdrop.value = texture;
  uniforms.sceneBackdropRead.value = texture ? 1 : 0;
}

/**
 * The one scene-linear buffer every lit pass draws into, and the one step that
 * shows it (#212). Its values are light × exposure. `present` applies the shared
 * response, the sRGB encoding and the static dither, once per pixel, and leaves
 * the canvas bound with the depth annotations need.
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
  private readonly cover: THREE.ShaderMaterial;
  private readonly mask: THREE.ShaderMaterial;
  private undefineStorage: (() => void) | null = null;
  private readonly onRestored = () => { this.forget(); this.stored = null; };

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
          gl_FragColor = vec4(cosmolabeDisplay(texelFetch(sceneLight, pixel, 0).rgb), 1.0);
          gl_FragDepth = texelFetch(sceneDepth, pixel, 0).r;
        }
      `,
      toneMapped: false, depthTest: true, depthFunc: THREE.AlwaysDepth, depthWrite: true, blending: THREE.NoBlending,
    });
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
    renderer.domElement.addEventListener?.('webglcontextrestored', this.onRestored);
  }

  get info(): SceneBufferInfo | null {
    if (!this.resolved) return null;
    const { width, height } = this.resolved;
    const pixels = width * height;
    const perPixel = sceneBufferPixelBytes(this.samples, this.half, false) + (this.depthCopy ? 5 : 0) + (this.lightCopy ? (this.half ? 8 : 4) : 0);
    const limited: SceneBufferLimit[] = [];
    if (this.samples < this.options.samples) limited.push('samples');
    if (!this.half) limited.push('format');
    if (!this.canDrawHalfFloat) limited.push('effects');
    return { width, height, samples: this.samples, format: this.half ? 'rgba16f' : 'srgb8', storage: this.half ? 'light' : 'display',
      limited, bytes: pixels * perPixel, peakBytes: pixels * sceneBufferPixelBytes(this.samples, this.half) };
  }

  /**
   * Draw the following passes into the buffer, with the renderer's current
   * viewport and scissor. The buffer has the canvas's size, so every pixel keeps
   * its coordinates. Contents are kept; the caller clears.
   */
  bind(): void {
    const canvas = this.renderer.domElement;
    if (!this.fit(canvas.width, canvas.height)) this.fit(canvas.width, canvas.height, true);
    const target = this.drawing;
    if (!target) return; // The context is lost; nothing draws until it is restored.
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

  /** The light drawn so far, one sample per pixel, for a drape's shader. */
  backdrop(rect: THREE.Vector4 | null = null): THREE.Texture | null {
    if (!this.drawing) return null;
    if (!this.multisampled) this.lightCopy ??= this.copy(new THREE.WebGLRenderTarget(this.resolved!.width, this.resolved!.height, {
      type: this.half ? THREE.HalfFloatType : THREE.UnsignedByteType,
      colorSpace: this.half ? THREE.LinearSRGBColorSpace : THREE.SRGBColorSpace,
      minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false, depthBuffer: false,
    }));
    const to = this.multisampled ? this.resolved! : this.lightCopy;
    if (!to) return null;
    this.blit(to, 'color', true, rect);
    return to.texture;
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
    const { renderer, final, cover, mask, quad } = this;
    if (!this.drawing) return;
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
      if (this.multisampled) this.blit(this.resolved!, depth && !this.depthKept ? 'both' : 'color');
      final.uniforms.sceneLight.value = this.resolved!.texture;
      final.uniforms.sceneDepth.value = this.depthKept && !this.multisampled ? this.depthCopy!.depthTexture : this.resolved!.depthTexture;
      final.depthWrite = depth;
      quad.material = final;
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
    } finally {
      if (renderer.getRenderTarget()) this.bindCanvas();
      renderer.autoClear = autoClear;
    }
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

  dispose(): void {
    this.renderer.domElement.removeEventListener?.('webglcontextrestored', this.onRestored);
    this.release();
    this.undefineStorage?.();
    this.quad.geometry.dispose();
    this.final.dispose();
    this.cover.dispose();
    this.mask.dispose();
  }

  private blit(to: THREE.WebGLRenderTarget, what: 'color' | 'depth' | 'both', keep = false, rect: THREE.Vector4 | null = null): void {
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    const { state } = this.renderer;
    const { width, height } = this.resolved!;
    this.renderer.initRenderTarget(to);
    // blitFramebuffer obeys the scissor.
    state.setScissorTest(false);
    state.bindFramebuffer(gl.READ_FRAMEBUFFER, this.framebuffer(this.drawing!));
    state.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.framebuffer(to));
    const mask = (what === 'depth' ? 0 : gl.COLOR_BUFFER_BIT) | (what === 'color' ? 0 : gl.DEPTH_BUFFER_BIT);
    const ratio = this.renderer.getPixelRatio();
    const x0 = rect ? Math.max(0, Math.floor(rect.x * ratio) - 1) : 0, x1 = rect ? Math.min(width, Math.ceil((rect.x + rect.z) * ratio) + 1) : width;
    const y0 = rect ? Math.max(0, Math.floor(rect.y * ratio) - 1) : 0, y1 = rect ? Math.min(height, Math.ceil((rect.y + rect.w) * ratio) + 1) : height;
    if (x1 > x0 && y1 > y0) gl.blitFramebuffer(x0, y0, x1, y1, x0, y0, x1, y1, mask, gl.NEAREST);
    if (what !== 'depth' && !keep && this.multisampled) {
      gl.invalidateFramebuffer(gl.READ_FRAMEBUFFER, [gl.COLOR_ATTACHMENT0, gl.DEPTH_STENCIL_ATTACHMENT]);
    }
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
   * up: the ceiling no longer applies, and eight bits are tried at the end.
   */
  fit(width: number, height: number, last = false): boolean {
    if (width < 1 || height < 1 || (this.resolved?.width === width && this.resolved.height === height)) return true;
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    if (gl.isContextLost()) return true;
    this.release();
    this.half = this.stored ? this.stored === 'light' : this.canDrawHalfFloat;
    if (this.tryFormat(width, height, last)) return true;
    if (last && this.half && !this.stored) {
      this.half = false;
      if (this.tryFormat(width, height, true)) return true;
    }
    if (last && !gl.isContextLost()) throw new Error('Scene buffer: this device cannot draw to an offscreen target.');
    return false;
  }

  private tryFormat(width: number, height: number, last: boolean): boolean {
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    const supported = (format: number) => new Set(gl.getInternalformatParameter(gl.RENDERBUFFER, format, gl.SAMPLES) as Int32Array | null ?? []);
    // A framebuffer needs one count that both of its attachments support.
    const depth = supported(gl.DEPTH24_STENCIL8);
    const counts = [...supported(this.half ? gl.RGBA16F : gl.SRGB8_ALPHA8)].filter(n => n > 0 && n <= this.options.samples && depth.has(n)).sort((a, b) => b - a);
    for (const samples of [...counts, 0]) {
      if (!last && width * height * sceneBufferPixelBytes(samples, this.half) > (this.options.maxBytes ?? Infinity)) continue;
      while (gl.getError() !== gl.NO_ERROR && !gl.isContextLost()); // Only this attempt's errors count.
      if (this.create(width, height, samples) && gl.getError() === gl.NO_ERROR) {
        this.stored ??= this.half ? 'light' : 'display';
        if (this.stored === 'display') this.defineStorage();
        return true;
      }
      this.release();
      if (gl.isContextLost()) return false;
    }
    return false;
  }

  /** Whether this device can draw to a half-float target at all, of any size. */
  get canDrawHalfFloat(): boolean {
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    return !!(gl.getExtension('EXT_color_buffer_float') ?? gl.getExtension('EXT_color_buffer_half_float'));
  }

  /**
   * Compile this context's shaders for `display` storage from now on. Done at the
   * context because materials come from many places, plugins included, and a
   * page may hold other renderers, or another copy of Three.js, that store light.
   */
  private defineStorage(): void {
    if (this.undefineStorage) return;
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    const original = gl.shaderSource;
    gl.shaderSource = (shader, source) => original.call(gl, shader, this.stored === 'display'
      && gl.getShaderParameter(shader, gl.SHADER_TYPE) === gl.FRAGMENT_SHADER
      ? source.replace(/^(#version[^\n]*\n)?/, `$1${STORE_DISPLAY_DEFINE}\n`) : source);
    this.undefineStorage = () => { gl.shaderSource = original; this.undefineStorage = null; };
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
    this.copyFailed = false;
  }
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
