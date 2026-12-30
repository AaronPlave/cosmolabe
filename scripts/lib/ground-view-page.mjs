/** Installed in the page once the renderer exists. */
export function installHelpers() {
  const r = window.renderer, V = (a) => r.camera.position.clone().fromArray(a);
  const frame = (name) => {
    const b = r.getBodyMesh(name);
    const q = b.bodyToWorldQuaternion(b.quaternion.clone()), qi = q.clone().invert();
    const center = b.getWorldPosition(r.camera.position.clone());
    return {
      toFixed: p => p.clone().sub(center).divideScalar(r.scaleFactor).applyQuaternion(qi),
      dirToFixed: v => v.clone().applyQuaternion(qi),
      toWorld: p => p.clone().applyQuaternion(q).multiplyScalar(r.scaleFactor).add(center),
      dirToWorld: v => v.clone().applyQuaternion(q),
      center,
    };
  };
  const ctl = () => r.cameraController.controls;
  const helpers = {
    freeze() {
      window.cosmo.setPlaying(false);
      r.timeController.pause();
      window.cosmo.untrack();
      r.cameraController.cancelAnimation(); // e.g. the catalog's default-viewpoint flight
      ctl().enableDamping = false;
      r.setLabelsVisible(false);
      r.setTrajectoriesVisible(false);
      r.renderFrame();
    },
    saveCamera(name) {
      const f = frame(name);
      return { eye: f.toFixed(r.camera.position).toArray(), target: f.toFixed(ctl().target).toArray(), up: f.dirToFixed(r.camera.up).toArray() };
    },
    applyCamera(name, pose) {
      const f = frame(name);
      r.camera.position.copy(f.toWorld(V(pose.eye)));
      ctl().target.copy(f.toWorld(V(pose.target)));
      r.camera.up.copy(f.dirToWorld(V(pose.up)).normalize());
      r.camera.lookAt(ctl().target);
      r.renderFrame();
    },
    sunElevation(name) {
      const f = frame(name), eye = r.camera.position;
      const up = eye.clone().sub(f.center).normalize();
      const sun = r.getBodyMesh('Sun').getWorldPosition(eye.clone()).sub(eye).normalize();
      return Math.asin(up.dot(sun)) * 180 / Math.PI;
    },
    setEt(name, pose, et) {
      r.timeController.setTime(et);
      r.renderFrame();
      helpers.applyCamera(name, pose);
      return { et: r.timeController.et, sun: helpers.sunElevation(name) };
    },
    /** Eye-level pose at Sun elevation `el`, looking at the zenith or along a horizon azimuth. */
    eyeLevel(name, el, look, altitudeKm = 0.002, pitchDeg = -5) {
      const f = frame(name), b = r.getBodyMesh(name), R = b.body.radii?.[0] ?? b.displayRadius;
      const s = f.dirToFixed(r.getBodyMesh('Sun').getWorldPosition(V([0, 0, 0])).sub(f.center)).normalize();
      const p = s.clone().cross(Math.abs(s.z) < 0.9 ? V([0, 0, 1]) : V([0, 1, 0])).normalize();
      const e = el * Math.PI / 180;
      const up = s.clone().multiplyScalar(Math.sin(e)).addScaledVector(p, Math.cos(e)).normalize();
      const sunward = s.clone().addScaledVector(up, -Math.sin(e)).normalize();
      const across = up.clone().cross(sunward).normalize();
      const eye = up.clone().multiplyScalar(R + altitudeKm);
      if (look === 'zenith') return { eye: eye.toArray(), target: eye.clone().add(up).toArray(), up: sunward.toArray() };
      const h = { sunward, across, 'anti-sun': sunward.clone().negate() }[look];
      // Look below the local horizontal by the horizon dip plus `pitchDeg`, so ground fills the lower frame.
      const pitch = pitchDeg * Math.PI / 180 - Math.acos(R / (R + altitudeKm));
      const dir = h.clone().multiplyScalar(Math.cos(pitch)).addScaledVector(up, Math.sin(pitch));
      return { eye: eye.toArray(), target: eye.clone().add(dir).toArray(), up: up.toArray() };
    },
    /** Camera `rangeKm` from a model on the surface, 1.5 m up, looking across the Sun's azimuth at it. */
    roverPose(name, model, rangeKm = 0.007) {
      const f = frame(name), rover = f.toFixed(r.getBodyMesh(model).getWorldPosition(V([0, 0, 0])));
      const up = rover.clone().normalize();
      const sun = f.dirToFixed(r.getBodyMesh('Sun').getWorldPosition(V([0, 0, 0])).sub(f.center)).normalize();
      const sunward = sun.clone().addScaledVector(up, -sun.dot(up)).normalize();
      const across = up.clone().cross(sunward).normalize();
      const target = rover.clone().addScaledVector(up, 0.001);
      const eye = rover.clone().addScaledVector(across, rangeKm).addScaledVector(sunward, -0.3 * rangeKm).addScaledVector(up, 0.0015);
      return { eye: eye.toArray(), target: target.toArray(), up: up.toArray() };
    },
    /**
     * Recompile every drawn material for a lighting variant. Returns how many
     * drawn programs carry the sky line and the isotropic define, read back
     * from the linked shaders (programs are cached across rows).
     */
    setVariant(variant) {
      const webgl = r.getContext().webglRenderer, render = webgl.renderBufferDirect, mats = new Set();
      const drawn = () => {
        mats.clear();
        webgl.renderBufferDirect = function (cam, scene, geometry, material) { mats.add(material); return render.apply(this, arguments); };
        try { r.renderFrame(); } finally { webgl.renderBufferDirect = render; }
      };
      drawn();
      window.skyCapPatched ??= new Map();
      for (const m of mats) {
        if (!window.skyCapPatched.has(m)) window.skyCapPatched.set(m, { compile: m.onBeforeCompile, key: m.customProgramCacheKey });
        const { compile, key } = window.skyCapPatched.get(m);
        m.customProgramCacheKey = function () { return key.call(this) + '_skycap_' + variant; };
        m.onBeforeCompile = function (shader, renderer) {
          compile.call(this, shader, renderer);
          if (!shader.fragmentShader.includes('computeSkyIrradiance(vAPWorldPos')) return;
          if (variant === 'main') shader.fragmentShader = shader.fragmentShader.replace(/irradiance \+= computeSkyIrradiance\([^;]*;/, ';');
          if (variant === 'isotropic') shader.fragmentShader = '#define COSMOLABE_SKY_ISOTROPIC\n' + shader.fragmentShader;
          // Profiling only: the sky term evaluated four times (distinct inputs, so not merged), or without its LUT fetches.
          if (variant === 'x4') shader.fragmentShader = shader.fragmentShader.replace(/irradiance \+= (computeSkyIrradiance\(vAPWorldPos)([^;]*);/,
            (_, call, rest) => `irradiance += 0.25 * (${[0, 1, 2, 3].map(k => `${call} + vec3(${k}e-9)${rest}`).join(' + ')});`);
          if (variant === 'nofetch') shader.fragmentShader = 'vec4 skyNoFetch(sampler2D s, vec2 p) { return vec4(p * 1e-3, 1e-3, 1.0); }\n'
            + shader.fragmentShader.replace(/texture2D\(lut, /g, 'skyNoFetch(lut, ');
          // The frame-constant Sun and camera transformed on the CPU. Exact only while the
          // frame is frozen (values taken at compile time), which is all profiling needs.
          if (variant === 'pretransformed') {
            const u = shader.uniforms, toPlanet = u.uAPWorldToPlanet.value;
            u.uAPSunPlanetPos = { value: u.uAPSunWorldPos.value.clone().applyMatrix4(toPlanet) };
            u.uAPCameraPlanetPos = { value: u.uAPCameraWorldPos.value.clone().applyMatrix4(toPlanet) };
            shader.fragmentShader = 'uniform vec3 uAPSunPlanetPos;\nuniform vec3 uAPCameraPlanetPos;\n' + shader.fragmentShader
              .replace(/\(uAPWorldToPlanet \* vec4\(uAPSunWorldPos, 1\.0\)\)\.xyz/g, 'uAPSunPlanetPos')
              .replace(/\(uAPWorldToPlanet \* vec4\(uAPCameraWorldPos, 1\.0\)\)\.xyz/g, 'uAPCameraPlanetPos');
          }
        };
        m.needsUpdate = true;
      }
      r.renderFrame();
      drawn();
      const gl = webgl.getContext(), programs = new Set();
      for (const m of mats) { const p = webgl.properties.get(m).currentProgram; if (p) programs.add(p.program); }
      let sky = 0, isotropic = 0;
      for (const program of programs) {
        const fragment = gl.getAttachedShaders(program).map(sh => gl.getShaderSource(sh)).join('\n');
        if (/irradiance \+= computeSkyIrradiance\(/.test(fragment)) sky++;
        if (fragment.includes('#define COSMOLABE_SKY_ISOTROPIC')) isotropic++;
      }
      return { programs: programs.size, sky, isotropic };
    },
    /**
     * Synchronized wall time per whole frame over 30 back-to-back
     * frames. Timer queries on this Metal/ANGLE stack swing by 3-10x between
     * identical batches, so throughput is the steadier measure here; the CPU
     * share is identical across shader variants.
     */
    frameMs() {
      const gl = r.getContext().webglRenderer.getContext(), px = new Uint8Array(4);
      const sync = () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      for (let i = 0; i < 10; i++) r.renderFrame();
      sync();
      const t0 = performance.now();
      for (let i = 0; i < 30; i++) r.renderFrame();
      sync();
      return (performance.now() - t0) / 30;
    },
    state(name) {
      const gl = r.getContext().webglRenderer.getContext(), debug = gl.getExtension('WEBGL_debug_renderer_info');
      const b = r.getBodyMesh(name), m = b.terrainManager;
      return {
        et: r.timeController.et, sunElevationDeg: helpers.sunElevation(name), camera: helpers.saveCamera(name),
        exposure: window.__cosmolabe.getExposureMetadata(), canvas: [gl.drawingBufferWidth, gl.drawingBufferHeight],
        gpu: gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER),
        terrain: m ? { visible: m.group.visible, transition: b.surfaceTransitionState, baseUncoveredBlocks: m.cubeImageryStats?.baseUncoveredBlocks } : null,
        draws: { calls: r.getContext().webglRenderer.info.render.calls, triangles: r.getContext().webglRenderer.info.render.triangles },
      };
    },
  };
  window.skyCap = helpers;
}
