import * as THREE from 'three';
import type { BodyMesh } from './BodyMesh.js';
import { SOLAR_OPTICAL_FOOTPRINT, type SunVisual } from './SunVisual.js';
import { DISPLAY_RESPONSE_GLSL, SOLAR_DISK_RESPONSE_GLSL } from './DisplayResponse.js';
import { solarRadianceToScene } from './SolarRadiometry.js';
import { allocateTargets } from './SceneBuffer.js';
import { isMesh } from './internal/three-typeguards.js';

// Leave one clear texel on each side of the projected 8 px photosphere.
const CORE_TARGET_SIZE = SOLAR_OPTICAL_FOOTPRINT + 2;

/** Solar-only HDR/depth sampling, a normalized optical core and an optional halo.
 * Source sampling happens after opaque occlusion and atmospheric transmission.
 * No scene overlay, star point, or generic emissive object can enter this pass.
 */
export class SunGlareEffect {
  private readonly target: THREE.WebGLRenderTarget;
  private readonly coreTarget = new THREE.WebGLRenderTarget(CORE_TARGET_SIZE, CORE_TARGET_SIZE, { type: THREE.HalfFloatType });
  // One texel stores total light and the other stores its center in pixel offsets.
  private readonly signalTarget = new THREE.WebGLRenderTarget(2, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  private readonly blurTargets = Array.from({ length: 3 }, () =>
    new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false }));
  private readonly blurScene = new THREE.Scene();
  private readonly blurQuad: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  private readonly sourceScene = new THREE.Scene();
  private readonly proxies = new Map<THREE.Mesh, THREE.Mesh>();
  private readonly frameOccluders = new Map<THREE.Mesh, THREE.Matrix4>();
  private readonly edgeSources: Array<[THREE.Mesh, SunVisual]> = [];
  private capturedFrame = false;
  private readonly sourceProjection = { value: new THREE.Matrix3() };
  private readonly maskMaterials = new Map<THREE.Material, { version: number; material: THREE.Material }>();
  private readonly previousBounds = new Map<THREE.WebGLRenderTarget, THREE.Vector4>();
  private readonly dark = new THREE.MeshBasicMaterial({ color: 0 });
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly quad: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  private readonly size = new THREE.Vector2();
  private readonly projected = new THREE.Vector3();

  /** Whether the small targets of the unresolved core fit. Without them the caller must draw the disk itself. */
  readonly usable: boolean;
  /** Whether the halo's targets, as large as the canvas, fit at this size; null before anything needed them. */
  private haloFits: boolean | null = null;
  /** True when the halo did not fit in memory: it is not drawn until the next size or `releaseHaloTargets`. */
  get haloOutOfMemory(): boolean { return this.haloFits === false; }

  constructor(private readonly renderer: THREE.WebGLRenderer) {
    this.usable = allocateTargets(renderer, [this.coreTarget, this.signalTarget]);
    this.target = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType });
    this.blurQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
      uniforms: { source: { value: this.target.texture }, stepUV: { value: new THREE.Vector2() } },
      vertexShader: `varying vec2 uvScreen;
        void main() { uvScreen = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
      fragmentShader: `uniform sampler2D source; uniform vec2 stepUV; varying vec2 uvScreen;
        void main() {
          vec3 signal = vec3(0.0); float total = 0.0;
          for (int i = -4; i <= 4; i++) {
            float offset = float(i) * 0.5;
            float weight = exp(-0.5 * offset * offset);
            vec2 sampleUV = uvScreen + stepUV * offset;
            if (all(greaterThanEqual(sampleUV, vec2(0.0))) && all(lessThanEqual(sampleUV, vec2(1.0))))
              signal += texture2D(source, sampleUV).rgb * weight;
            total += weight;
          }
          gl_FragColor = vec4(signal / total, 1.0);
        }`,
      depthTest: false, depthWrite: false, toneMapped: false,
    }));
    this.blurQuad.frustumCulled = false;
    this.blurScene.add(this.blurQuad);
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
      uniforms: {
        uSolarExposure: { value: new THREE.Vector3(...solarRadianceToScene()) },
        displayExposure: { value: 1 },
        source: { value: this.target.texture },
        coreSource: { value: this.coreTarget.texture },
        resolveSignal: { value: false },
        pointSignal: { value: this.signalTarget.texture },
        compactTex: { value: this.blurTargets[1].texture },
        tailTex: { value: this.blurTargets[2].texture },
        sourceCenter: { value: new THREE.Vector2() },
        sourceRadii: { value: new THREE.Vector2() },
        radialDirection: { value: new THREE.Vector2() },
        haloRadius: { value: 1 },
        unresolved: { value: 0 },
        strength: { value: 1 },
        quadCenter: { value: new THREE.Vector2() },
        quadSize: { value: new THREE.Vector2() },
      },
      vertexShader: /* glsl */ `
        uniform vec2 quadCenter, quadSize;
        uniform bool resolveSignal;
        varying vec2 p;
        void main() {
          p = position.xy;
          gl_Position = resolveSignal ? vec4(position.xy, 0.0, 1.0) :
            vec4(quadCenter + position.xy * quadSize, 0.0, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D source, coreSource, pointSignal, compactTex, tailTex;
        uniform bool resolveSignal;
        uniform vec2 quadSize;
        uniform vec2 sourceCenter, sourceRadii, radialDirection;
        uniform float haloRadius, unresolved, strength, displayExposure;
        uniform vec3 uSolarExposure;
        varying vec2 p;
        ${DISPLAY_RESPONSE_GLSL}
        ${SOLAR_DISK_RESPONSE_GLSL}
        void main() {
          if (resolveSignal) {
            // Integrate the whole photosphere in principal-axis coordinates.
            // The small source target is independent of the display viewport.
            vec3 signal = vec3(0.0);
            vec2 moment = vec2(0.0);
            const int size = ${CORE_TARGET_SIZE};
            const float diameter = ${SOLAR_OPTICAL_FOOTPRINT.toFixed(1)};
            for (int y = 0; y < size; ++y) {
              for (int x = 0; x < size; ++x) {
                vec4 sampleValue = texelFetch(coreSource, ivec2(x, y), 0);
                if (sampleValue.a <= 0.0) continue;
                vec3 display = cosmolabeSolarDiskResponse(sampleValue.rgb / sampleValue.a * uSolarExposure) * sampleValue.a;
                signal += display;
                vec2 offset = vec2(x, y) + 0.5 - float(size) * 0.5;
                moment += offset * dot(display, vec3(0.2126, 0.7152, 0.0722));
              }
            }
            // A partial eclipse or extinction gradient shifts the center of
            // light toward the visible limb. Return to the true pixel scale.
            float luminance = dot(signal, vec3(0.2126, 0.7152, 0.0722));
            vec2 pixelScale = 2.0 * sourceRadii / diameter;
            vec2 offset = moment * pixelScale / max(luminance, 1e-8);
            float areaScale = pixelScale.x * pixelScale.y;
            gl_FragColor = gl_FragCoord.x < 1.0 ? vec4(signal * areaScale, 1.0) : vec4(offset, 0.0, 1.0);
            return;
          }
          // Preserve the spatial occultation/transmission mask in both scales.
          // Averaging a half-visible disk into one scalar creates a false full ring.
          vec3 glare = vec3(0.0);
          if (strength > 0.0) {
            vec2 screenUV = sourceCenter + p * quadSize * 0.5;
            vec3 raw = texture2D(source, screenUV).rgb;
            float outsideSource = 1.0 - smoothstep(0.001, 0.1, max(raw.r, max(raw.g, raw.b)));
            glare = (0.07 * texture2D(compactTex, screenUV).rgb +
              0.007 * texture2D(tailTex, screenUV).rgb) * outsideSource * strength;
            // An optical effect with its own calibration, added in display space. It follows
            // the scene's exposure and shoulder, but is not solar radiance in scene units.
            glare = cosmolabeDisplayResponse(glare * displayExposure);
          }
          gl_FragColor = vec4(glare, 1.0);
          #include <colorspace_fragment>
          // The disk uses alpha coverage in the output framebuffer. Apply
          // the complementary core weight in that same color space.
          if (unresolved > 0.0) {
            vec2 offset = texelFetch(pointSignal, ivec2(1, 0), 0).xy;
            vec2 pixel = p * haloRadius;
            vec2 tangent = vec2(-radialDirection.y, radialDirection.x);
            vec2 delta = vec2(dot(pixel, radialDirection), dot(pixel, tangent)) - offset;
            // Add the limb-darkened ellipse's variance in each principal axis
            // to a small optical blur. Normalize the two-dimensional kernel.
            vec2 variance = vec2(0.81) + 0.225 * sourceRadii * sourceRadii;
            float point = exp(-0.5 * dot(delta, delta / variance)) /
              (6.2831853 * sqrt(variance.x * variance.y));
            vec3 core = texelFetch(pointSignal, ivec2(0, 0), 0).rgb * point;
            gl_FragColor.rgb += linearToOutputTexel(vec4(core, 1.0)).rgb * unresolved;
          }
        }
      `,
      transparent: true, blending: THREE.AdditiveBlending,
      depthTest: false, depthWrite: false, toneMapped: false,
    }));
    this.quad.frustumCulled = false;
    this.scene.add(this.quad);
  }

  beginFrame(camera: THREE.PerspectiveCamera, sources: ReadonlyMap<THREE.Mesh, SunVisual>, strength: number): boolean {
    this.capturedFrame = true;
    this.frameOccluders.clear();
    this.edgeSources.length = 0;
    this.renderer.getDrawingBufferSize(this.size);
    let active = false;
    for (const [mesh, visual] of sources) {
      if (!this.isVisible(mesh, visual, camera, strength)) continue;
      active = true;
      if (visual.uniforms.resolvedWeight.value < 1 &&
          (Math.abs(this.projected.x) + visual.diameterPixels / this.size.x >= 1 ||
           Math.abs(this.projected.y) + visual.diameterPixels / this.size.y >= 1)) {
        this.edgeSources.push([mesh, visual]);
      }
    }
    return active;
  }

  /** Snapshot selected depth writers before later passes replace the display list.
   * Camera-relative matrices are translated back in float64 for the solar pass.
   */
  captureOccluders(scene: THREE.Scene, camera: THREE.PerspectiveCamera, cameraOffset?: THREE.Vector3): void {
    const list = this.renderer.renderLists.get(scene, 0);
    const position = new THREE.Vector3();
    const restoreOrigin = (matrix: THREE.Matrix4) => {
      if (cameraOffset) matrix.setPosition(position.setFromMatrixPosition(matrix).add(cameraOffset));
    };
    for (const item of [...list.opaque, ...list.transparent]) {
      if (!isMesh(item.object) || !item.material.depthWrite || !item.material.depthTest) continue;
      const matrix = item.object.matrixWorld.clone();
      restoreOrigin(matrix);
      this.frameOccluders.set(item.object, matrix);
    }
    if (this.edgeSources.length === 0) return;

    // At a display edge the core samples rays beyond the display frustum.
    // Check bounds of selected meshes there too, preserving layers and visibility
    // so hidden fallback globes and unselected tile LODs stay out of the mask.
    const matrix = new THREE.Matrix4();
    scene.traverseVisible(object => {
      if (!isMesh(object) || !object.layers.test(camera.layers) || this.frameOccluders.has(object)) return;
      const materials = Array.isArray(object.material) ? object.material : [object.material];
      if (!materials.some(material => material.visible && material.depthWrite && material.depthTest)) return;
      matrix.copy(object.matrixWorld);
      restoreOrigin(matrix);
      if (this.overlapsSource(object, this.edgeSources, camera, matrix, cameraOffset ?? camera.position)) {
        this.frameOccluders.set(object, matrix.clone());
      }
    });
  }

  /** Keep alpha tests, clipping, sides, displacement and tile fade/discard hooks.
   * Output only black/depth; the original material is never mutated.
   */
  private maskMaterial(original: THREE.Material): THREE.Material {
    const cached = this.maskMaterials.get(original);
    if (cached?.version === original.version) {
      cached.material.opacity = original.opacity;
      cached.material.visible = original.visible && original.depthWrite && original.depthTest;
      // These are live uniforms, so changing relief does not bump version.
      if ('displacementMap' in original) {
        const source = original as THREE.MeshStandardMaterial;
        const mask = cached.material as THREE.MeshStandardMaterial;
        mask.displacementScale = source.displacementScale;
        mask.displacementBias = source.displacementBias;
      }
      return cached.material;
    }
    cached?.material.dispose();
    const material = original.clone();
    // Built-in material copy() omits plugin-defined preprocessor flags.
    if ('defines' in original) Object.assign(material, { defines: { ...(original.defines as Record<string, unknown>) } });
    material.visible = original.visible && original.depthWrite && original.depthTest;
    material.transparent = false;
    material.blending = THREE.NoBlending;
    material.onBeforeCompile = (shader, renderer) => {
      original.onBeforeCompile(shader, renderer);
      shader.uniforms.solarSourceProjection = this.sourceProjection;
      shader.vertexShader = 'uniform mat3 solarSourceProjection;\n' + shader.vertexShader;
      // Use the same projection for the photosphere and its depth mask so
      // every core texel tests the original photosphere ray.
      shader.vertexShader = shader.vertexShader.replace(/}\s*$/, `
        gl_Position.xy = (solarSourceProjection * gl_Position.xyw).xy;
      }`);
      shader.fragmentShader = shader.fragmentShader.replace(/}\s*$/, 'gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0); }');
    };
    material.customProgramCacheKey = () => original.customProgramCacheKey() + ':solar-mask';
    this.maskMaterials.set(original, { version: original.version, material });
    return material;
  }

  render(scene: THREE.Scene, camera: THREE.PerspectiveCamera,
    sources: ReadonlyMap<THREE.Mesh, SunVisual>, strength = 1, bodies?: Iterable<BodyMesh>): void {
    this.renderer.getDrawingBufferSize(this.size);
    const visible = [...sources].filter(([mesh, visual]) => this.isVisible(mesh, visual, camera, strength));
    if (visible.length === 0) return;
    let drawHalo = strength > 0 && visible.some(([, visual]) => visual.uniforms.resolvedWeight.value > 0);
    if (drawHalo) {
      if (this.target.width !== this.size.x || this.target.height !== this.size.y) {
        this.target.setSize(this.size.x, this.size.y);
        this.haloFits = null;
        this.previousBounds.delete(this.target);
      }
      const width = Math.ceil(this.size.x / 2), height = Math.ceil(this.size.y / 2);
      for (const target of this.blurTargets) {
        if (target.width !== width || target.height !== height) {
          target.setSize(width, height);
          this.previousBounds.delete(target);
        }
      }
      this.haloFits ??= allocateTargets(this.renderer, [this.target, ...this.blurTargets]);
      if (!this.haloFits) { drawHalo = false; strength = 0; }
    }
    const savedTarget = this.renderer.getRenderTarget();
    const savedClear = this.renderer.getClearColor(new THREE.Color());
    const savedAlpha = this.renderer.getClearAlpha();
    const savedAutoClear = this.renderer.autoClear;
    const savedMask = camera.layers.mask;
    this.sourceScene.clear();
    const spheres: THREE.Mesh<THREE.SphereGeometry>[] = [];
    const opaque: THREE.Mesh[] = [];
    const modelOccluders = new Set<THREE.Mesh>();
    const addOpaque = (mesh: THREE.Mesh) => {
      const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      if (materials.some(mat => mat.depthWrite && (this.capturedFrame || !mat.transparent))) opaque.push(mesh);
    };
    // Production reuses the selected display draw lists; only source-intersecting
    // bounds become optical draws. Standalone callers retain the body proxy path.
    if (this.capturedFrame) {
      for (const mesh of this.frameOccluders.keys()) if (!sources.has(mesh)) addOpaque(mesh);
      // Models use a tight, non-log depth pass. Keep their bounded geometric
      // proxy path, rendered with the source camera's log-depth material.
      if (bodies) for (const body of bodies) {
        if (!body.visible || !body.isModelVisible || !this.overlapsSource(body.mesh, visible, camera)) continue;
        body.modelContainer?.traverseVisible(obj => {
          if (isMesh(obj)) { obj.updateWorldMatrix(true, false); modelOccluders.add(obj); addOpaque(obj); }
        });
      }
    } else if (bodies) {
      for (const body of bodies) {
        if (!body.visible || sources.has(body.mesh)) continue;
        body.mesh.updateWorldMatrix(true, false);
        if (!this.overlapsSource(body.mesh, visible, camera)) continue;
        if (body.hasTerrain || body.hasSurfaceTiles || body.mesh.visible) addOpaque(body.mesh);
        if (body.isModelVisible) body.modelContainer?.traverseVisible(obj => { if (isMesh(obj)) addOpaque(obj); });
      }
    } else {
      scene.traverseVisible(obj => { if (isMesh(obj) && !sources.has(obj)) addOpaque(obj); });
    }
    if (this.capturedFrame) {
      for (const mesh of this.proxies.keys()) {
        if (!this.frameOccluders.has(mesh) && !modelOccluders.has(mesh) && !sources.has(mesh)) this.proxies.delete(mesh);
      }
      const materials = new Set([this.dark, ...opaque.flatMap(mesh => Array.isArray(mesh.material) ? mesh.material : [mesh.material])]);
      for (const [original, cached] of this.maskMaterials) {
        if (!materials.has(original)) { cached.material.dispose(); this.maskMaterials.delete(original); }
      }
    }
    for (const mesh of opaque) {
      if (!this.capturedFrame) mesh.updateWorldMatrix(true, false);
      const matrix = this.frameOccluders.get(mesh) ?? mesh.matrixWorld;
      if (!this.overlapsSource(mesh, visible, camera, matrix)) continue;
      const material = modelOccluders.has(mesh) ? this.maskMaterial(this.dark) : (this.capturedFrame || this.hasDisplacement(mesh))
        ? (Array.isArray(mesh.material) ? mesh.material.map(m => this.maskMaterial(m)) : this.maskMaterial(mesh.material))
        : this.maskMaterial(this.dark);
      const proxy = this.proxyFor(mesh, material);
      proxy.matrix.copy(matrix);
      proxy.matrixWorld.copy(matrix);
      this.sourceScene.add(proxy);
      // A nominal sphere is not a valid analytical horizon for displaced
      // globes: negative relief would falsely block valleys. Their expanded
      // rasterized material mask already tests the actual photosphere rays.
      if (mesh.geometry instanceof THREE.SphereGeometry && !this.hasDisplacement(mesh)) {
        spheres.push(mesh as THREE.Mesh<THREE.SphereGeometry>);
      }
    }
    for (const [mesh] of visible) this.sourceScene.add(this.proxyFor(mesh, mesh.material));
    const savedBlending = visible.map(([, visual]) => visual.material.blending);
    try {
      for (const [source, visual] of visible) {
        visual.uniforms.sourcePass.value = true;
        visual.material.blending = THREE.NoBlending;
        visual.uniforms.occluderCount.value = 0;
        if (visual.uniforms.resolvedWeight.value === 1) continue;
        const sourceCenter = source.getWorldPosition(new THREE.Vector3());
        const toSource = sourceCenter.clone().sub(camera.position);
        const distance = toSource.length();
        const direction = toSource.divideScalar(distance);
        const solarRadius = source.geometry.boundingSphere?.radius ??
          (source.geometry instanceof THREE.SphereGeometry ? source.geometry.parameters.radius : 0);
        const worldSolarRadius = solarRadius * source.matrixWorld.getMaxScaleOnAxis();
        const candidates = spheres.map(mesh => {
          const offset = mesh.getWorldPosition(new THREE.Vector3()).sub(camera.position);
          const along = offset.dot(direction);
          const radius = mesh.geometry.parameters.radius * mesh.matrixWorld.getMaxScaleOnAxis();
          const margin = radius + worldSolarRadius * Math.max(0, along) / distance;
          return { mesh, along, overlaps: along > 0 && along < distance &&
            offset.lengthSq() - along * along < margin * margin };
        }).filter(c => c.overlaps).sort((a, b) => a.along - b.along).slice(0, 8);
        visual.uniforms.occluderCount.value = candidates.length;
        candidates.forEach(({ mesh }, i) => {
          visual.uniforms.worldToOccluder.value[i].copy(mesh.matrixWorld).invert();
          visual.uniforms.occluderRadius.value[i] = mesh.geometry.parameters.radius;
        });
      }
      // Production creates SunVisual only for the canonical body named Sun.
      // Other catalog stars use generic emissive/bloom materials. Generalizing
      // this pass to multiple SunVisuals requires per-source mask transforms.
      camera.layers.enableAll();
      this.renderer.autoClear = false;
      this.renderer.setClearColor(0, 0);
      if (drawHalo) {
        const bounds = new THREE.Vector4(Infinity, Infinity, -Infinity, -Infinity);
        this.sourceProjection.value.identity();
        for (const [mesh, visual] of visible) {
          visual.uniforms.sourceProjection.value.identity();
          this.projectCenter(mesh, visual, camera);
          const x = (this.projected.x + 1) * this.size.x / 2;
          const y = (this.projected.y + 1) * this.size.y / 2;
          const halo = visual.diameterPixels / 2 + 60;
          bounds.x = Math.min(bounds.x, Math.max(0, Math.floor(x - halo)));
          bounds.y = Math.min(bounds.y, Math.max(0, Math.floor(y - halo)));
          bounds.z = Math.max(bounds.z, Math.min(this.size.x, Math.ceil(x + halo)));
          bounds.w = Math.max(bounds.w, Math.min(this.size.y, Math.ceil(y + halo)));
        }
        this.prepareRegion(this.target, bounds);
        this.renderer.render(this.sourceScene, camera);
      }
      const [source, visual] = visible[0];
      if (visual.uniforms.resolvedWeight.value < 1) {
        this.projectCenter(source, visual, camera);
        const { x, y } = visual.radialDirection;
        // Map the projected ellipse to a centered 8 px disk in the 10 px target.
        // Keep clip Z and W, so the original depth ordering and interpolation
        // also apply to displaced terrain and atmospheric transmission.
        const scale = SOLAR_OPTICAL_FOOTPRINT / CORE_TARGET_SIZE;
        const a = x * this.size.x * scale / visual.diameterPixels;
        const b = y * this.size.y * scale / visual.diameterPixels;
        const c = -y * this.size.x * scale / visual.minorDiameterPixels;
        const d = x * this.size.y * scale / visual.minorDiameterPixels;
        const center = this.projected;
        this.sourceProjection.value.set(a, b, -a * center.x - b * center.y,
          c, d, -c * center.x - d * center.y, 0, 0, 1);
        visual.uniforms.sourceProjection.value.copy(this.sourceProjection.value);
        this.renderer.setRenderTarget(this.coreTarget);
        this.renderer.clear();
        this.renderer.render(this.sourceScene, camera);
      }
    } finally {
      for (const [index, [, visual]] of visible.entries()) {
        visual.uniforms.sourcePass.value = false;
        visual.material.blending = savedBlending[index];
      }
      camera.layers.mask = savedMask;
      this.renderer.setRenderTarget(savedTarget);
      this.renderer.setClearColor(savedClear, savedAlpha);
      this.renderer.autoClear = savedAutoClear;
    }
    try {
      this.renderer.autoClear = false;
      const u = this.quad.material.uniforms;
      for (const [mesh, visual] of visible) {
        this.projectCenter(mesh, visual, camera);
        const disk = visual.diameterPixels / 2;
        const sigma = THREE.MathUtils.clamp(disk * 0.12, 1.5, 6);
        const halo = disk + sigma * 10;
        u.sourceCenter.value.set((this.projected.x + 1) / 2, (this.projected.y + 1) / 2);
        u.sourceRadii.value.set(disk, visual.minorDiameterPixels / 2);
        u.radialDirection.value.copy(visual.radialDirection);
        u.uSolarExposure.value.copy(visual.uniforms.uSolarExposure.value);
        u.displayExposure.value = this.renderer.toneMappingExposure;
        u.quadCenter.value.set(this.projected.x, this.projected.y);
        u.quadSize.value.set(halo * 2 / this.size.x, halo * 2 / this.size.y);
        u.haloRadius.value = halo;
        u.unresolved.value = 1 - visual.uniforms.resolvedWeight.value;
        u.strength.value = strength * visual.uniforms.resolvedWeight.value;
        this.renderer.setClearColor(0, 0);
        const blur = this.blurQuad.material.uniforms;
        const drawBlur = (target: THREE.WebGLRenderTarget) => {
          const x = u.sourceCenter.value.x * target.width;
          const y = u.sourceCenter.value.y * target.height;
          const padX = halo * target.width / this.size.x;
          const padY = halo * target.height / this.size.y;
          const left = THREE.MathUtils.clamp(Math.floor(x - padX), 0, target.width);
          const bottom = THREE.MathUtils.clamp(Math.floor(y - padY), 0, target.height);
          const right = THREE.MathUtils.clamp(Math.ceil(x + padX), 0, target.width);
          const top = THREE.MathUtils.clamp(Math.ceil(y + padY), 0, target.height);
          this.prepareRegion(target, new THREE.Vector4(left, bottom, right, top));
          this.renderer.render(this.blurScene, this.camera);
        };
        if (u.strength.value > 0) {
          for (const [width, target] of [[sigma, this.blurTargets[1]], [sigma * 3, this.blurTargets[2]]] as const) {
            blur.source.value = this.target.texture;
            blur.stepUV.value.set(width / this.size.x, 0);
            drawBlur(this.blurTargets[0]);
            blur.source.value = this.blurTargets[0].texture;
            blur.stepUV.value.set(0, width / this.size.y);
            drawBlur(target);
          }
        }
        if (u.unresolved.value > 0) {
          u.resolveSignal.value = true;
          u.source.value = this.target.texture;
          u.pointSignal.value = this.target.texture;
          this.renderer.setRenderTarget(this.signalTarget);
          this.renderer.clear();
          this.renderer.render(this.scene, this.camera);
          u.resolveSignal.value = false;
          u.pointSignal.value = this.signalTarget.texture;
        }
        u.source.value = this.target.texture;
        this.renderer.setRenderTarget(savedTarget);
        this.renderer.setClearColor(savedClear, savedAlpha);
        this.renderer.render(this.scene, this.camera);
      }
    } finally {
      this.renderer.setRenderTarget(savedTarget);
      this.renderer.setClearColor(savedClear, savedAlpha);
      this.quad.material.uniforms.resolveSignal.value = false;
      this.renderer.autoClear = savedAutoClear;
    }
  }

  private projectCenter(mesh: THREE.Mesh, visual: SunVisual, camera: THREE.PerspectiveCamera): void {
    mesh.getWorldPosition(this.projected).project(camera);
    this.projected.x += 2 * visual.silhouetteOffsetPixels.x / this.size.x;
    this.projected.y += 2 * visual.silhouetteOffsetPixels.y / this.size.y;
  }

  private isVisible(mesh: THREE.Mesh, visual: SunVisual, camera: THREE.PerspectiveCamera, strength: number): boolean {
    if (!mesh.visible || !mesh.parent?.visible || visual.diameterPixels <= 0 ||
        (strength === 0 && visual.uniforms.resolvedWeight.value === 1)) return false;
    mesh.getWorldPosition(this.projected).applyMatrix4(camera.matrixWorldInverse);
    if (this.projected.z >= 0) return false;
    this.projectCenter(mesh, visual, camera);
    const disk = visual.diameterPixels / 2;
    const halo = disk + (strength > 0 && visual.uniforms.resolvedWeight.value > 0
      ? THREE.MathUtils.clamp(disk * 0.12, 1.5, 6) * 10 : 8);
    return Math.abs(this.projected.x) < 1 + 2 * halo / this.size.x &&
      Math.abs(this.projected.y) < 1 + 2 * halo / this.size.y;
  }

  private proxyFor(mesh: THREE.Mesh, material: THREE.Material | THREE.Material[]): THREE.Mesh {
    let proxy = this.proxies.get(mesh);
    if (!proxy) {
      proxy = new THREE.Mesh(mesh.geometry, material);
      proxy.matrixAutoUpdate = false;
      proxy.matrixWorldAutoUpdate = false;
      proxy.frustumCulled = false;
      this.proxies.set(mesh, proxy);
    }
    proxy.geometry = mesh.geometry;
    proxy.material = material;
    proxy.matrix.copy(mesh.matrixWorld);
    proxy.matrixWorld.copy(mesh.matrixWorld);
    return proxy;
  }

  private overlapsSource(mesh: THREE.Mesh, sources: Array<[THREE.Mesh, SunVisual]>, camera: THREE.PerspectiveCamera,
    matrix = mesh.matrixWorld, cameraPosition = camera.position): boolean {
    if (!mesh.geometry.boundingSphere) mesh.geometry.computeBoundingSphere();
    const sphere = mesh.geometry.boundingSphere;
    if (!sphere) return false;
    const offset = sphere.center.clone().applyMatrix4(matrix).sub(cameraPosition);
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    let displacement = 0;
    for (const material of materials) {
      if (!('displacementMap' in material) || !material.displacementMap) continue;
      const { displacementScale, displacementBias } = material as THREE.MeshStandardMaterial;
      // Texture channels lie in [0,1]; either scale sign and a negative bias
      // must be conservative. Do not mutate the shared undisplaced geometry.
      displacement = Math.max(displacement, Math.abs(displacementBias), Math.abs(displacementBias + displacementScale));
    }
    const radius = (sphere.radius + displacement) * matrix.getMaxScaleOnAxis();
    return sources.some(([source, visual]) => {
      const direction = source.getWorldPosition(new THREE.Vector3()).sub(cameraPosition);
      const distance = direction.length();
      if (distance === 0) return false;
      direction.divideScalar(distance);
      const along = offset.dot(direction);
      const cone = Math.max(SOLAR_OPTICAL_FOOTPRINT, visual.diameterPixels) /
        (camera.projectionMatrix.elements[5] * this.size.y);
      const margin = radius + Math.max(0, along) * cone;
      return along + radius > 0 && along - radius < distance &&
        offset.lengthSq() - along * along < margin * margin;
    });
  }

  private hasDisplacement(mesh: THREE.Mesh): boolean {
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    return materials.some(material => 'displacementMap' in material && !!material.displacementMap);
  }

  private prepareRegion(target: THREE.WebGLRenderTarget, bounds: THREE.Vector4): void {
    // Scissor both clearing and drawing. Clearing the previous footprint too
    // prevents camera motion leaving stale source/blur texels behind.
    const previous = this.previousBounds.get(target);
    const left = Math.min(bounds.x, previous?.x ?? bounds.x);
    const bottom = Math.min(bounds.y, previous?.y ?? bounds.y);
    const right = Math.max(bounds.z, previous?.z ?? bounds.z);
    const top = Math.max(bounds.w, previous?.w ?? bounds.w);
    target.scissorTest = true;
    target.scissor.set(left, bottom, right - left, top - bottom);
    this.renderer.setRenderTarget(target);
    this.renderer.clear();
    target.scissor.set(bounds.x, bounds.y, bounds.z - bounds.x, bounds.w - bounds.y);
    this.renderer.setRenderTarget(target);
    this.previousBounds.set(target, bounds.clone());
  }

  releaseHaloTargets(): void {
    this.haloFits = null;
    for (const target of [this.target, ...this.blurTargets]) {
      target.dispose();
      this.previousBounds.delete(target);
    }
  }

  dispose(): void {
    this.proxies.clear();
    this.frameOccluders.clear();
    for (const { material } of this.maskMaterials.values()) material.dispose();
    this.maskMaterials.clear();
    this.sourceScene.clear();
    this.previousBounds.clear();
    this.target.dispose();
    this.coreTarget.dispose();
    this.signalTarget.dispose();
    for (const target of this.blurTargets) target.dispose();
    this.blurQuad.geometry.dispose();
    this.blurQuad.material.dispose();
    this.dark.dispose();
    this.quad.geometry.dispose();
    this.quad.material.dispose();
  }
}
