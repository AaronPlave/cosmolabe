#!/usr/bin/env node
/**
 * One geometry for ground, models, rings, limb and sky (#210, #211), on real pixels:
 *   1. The drawn edge of a globe against its exact ellipsoid, from 2 m to 1 AU, equator to pole.
 *   2. The same air at the same distance: globe, terrain, model, ring and sky against each other
 *      and against an independent double-precision integral, inside and outside the shell.
 *   3. Limb and disc across the tangent, and across the shell boundary, against the same integral.
 *   4. The limb through a longer and longer telephoto lens.
 *   5. The horizon from the ground: no band darker than both the ground and the sky beside it.
 *      Steady there, too, when the camera turns by a hair.
 *   6. The pole, the map's seam, and the edge between two terrain tiles.
 *   8. Between the globe's triangles and its horizon: what a click finds is the ellipsoid's near side, and the
 *      drawn depth is there too, so a thing in front of the ground shows and one behind it does not.
 *   7. Ring and eclipse shadows on the air of the limb and in front of the disc; models in shadow.
 *
 *   node scripts/test-atmosphere-geometry-webgl.mjs [--root TREE]
 *
 * --root runs the same checks on another checkout, to see them fail there. CL_REPORT=1 prints every
 * number instead of stopping at the first failure. Software WebGL is enough: nothing here is a timing.
 */
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const at = process.argv.indexOf('--root');
const root = resolve(at > 0 ? process.argv[at + 1] : new URL('..', import.meta.url).pathname);
const server = await createServer({ configFile: false, root, logLevel: 'warn', cacheDir: `${root}/node_modules/.vite-geometry`,
  optimizeDeps: { noDiscovery: true, include: ['three'] }, server: { host: '127.0.0.1', port: 0, hmr: false, watch: null }, appType: 'custom' });
server.middlewares.use(async (req, res, next) => {
  if (req.url !== '/') return next();
  res.setHeader('Content-Type', 'text/html');
  res.end(await server.transformIndexHtml('/', `<link rel="icon" href="data:,"><canvas></canvas><script type="module">
    import * as THREE from 'three';
    import { Body, FixedPointTrajectory } from '/packages/core/src/index.ts';
    import { BodyMesh } from '/packages/three/src/BodyMesh.ts';
    import * as Query from '/packages/three/src/RenderedSurfaceQuery.ts';
    import { RingMesh } from '/packages/three/src/RingMesh.ts';
    import { extinctionAt } from '/packages/three/src/AtmosphereModel.ts';
    import { AtmosphereMesh, getAtmospherePreset } from '/packages/three/src/AtmosphereMesh.ts';
    import * as AP from '/packages/three/src/AerialPerspective.ts';
    import { injectShadowIntoShader, makeShadowUniforms } from '/packages/three/src/EclipseShadow.ts';
    window.T = { Query, THREE, Body, FixedPointTrajectory, BodyMesh, RingMesh, extinctionAt, AtmosphereMesh, getAtmospherePreset, AP, injectShadowIntoShader, makeShadowUniforms };
  </script>`));
});

let browser;
try {
  await server.listen();
  browser = await chromium.launch({ executablePath: process.env.CL_CHROMIUM, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(server.resolvedUrls.local[0]);
  await page.waitForFunction(() => window.T, null, { timeout: 60000 });
  await page.evaluate(() => {
    const { THREE, AP } = window.T;
    const renderer = new THREE.WebGLRenderer({ canvas: document.querySelector('canvas'), logarithmicDepthBuffer: true });
    renderer.outputColorSpace = THREE.LinearSRGBColorSpace; renderer.toneMapping = THREE.NoToneMapping;
    const AU = 149597870.7, V = THREE.Vector3, rad = Math.PI / 180;
    const RADII = { Earth: [6378.137, 6378.137, 6356.7523], Mars: [3396.19, 3396.19, 3376.2], Titan: [2575, 2575, 2575], Saturn: [60268, 60268, 54364] };
    const black = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1); black.needsUpdate = true;
    const target = new THREE.WebGLRenderTarget(1, 1, { type: THREE.FloatType });
    // Displayed levels at the exposure daylight gets, so that "one level" is the one on screen.
    const levels = rgb => { const p = Math.max(...rgb) * 2, q = p > .8 ? 1 - .04 / (p - .6) : p, s = p > 0 ? 2 * q / p : 0;
      return rgb.map(v => { const x = Math.min(1, v * s); return 255 * (x <= .0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - .055); }); };
    const gap = (a, b) => { const x = levels(a), y = levels(b); return Math.max(...x.map((v, i) => Math.abs(v - y[i]))); };

    /** The world as UniverseRenderer keeps it: real BodyMesh, shell and shared uniforms; scene unit 1000 km. */
    class World {
      constructor(name, { air = true, color = 0, sphere = false, ring = null, scatterOnce = true } = {}) {
        const { BodyMesh, Body, FixedPointTrajectory, AtmosphereMesh, getAtmospherePreset } = window.T;
        this.sf = 1e-3; this.name = name;
        this.radii = sphere ? [RADII[name][0], RADII[name][0], RADII[name][0]] : RADII[name];
        this.body = new BodyMesh(new Body({ name, geometryType: 'Globe', radii: this.radii, trajectory: new FixedPointTrajectory([0, 0, 0]) }));
        this.body.applyMeshScale(this.sf); this.body.mesh.quaternion.setFromAxisAngle(new V(1, 0, 0), Math.PI / 2);
        this.body.mesh.material.color.set(color); this.body.mesh.material.roughness = 1;
        this.body.enableShadowReceiving();
        this.scene = new THREE.Scene(); this.scene.add(this.body);
        this.sunDir = new V(0, 0, 1);
        this.light = new THREE.DirectionalLight(0xffffff, 2); this.scene.add(this.light, this.light.target);
        if (air) {
          this.atm = new AtmosphereMesh(this.radii[0], getAtmospherePreset(name), renderer);
          this.scene.add(this.atm);
          this.apu = AP.makeAerialPerspectiveUniforms(this.atm.model, this.radii[0], this.sf, this.atm.transmittanceLUT);
          // Single scattering alone has an independent closed integral to compare with.
          this.apu.uAPMultiScatterLUT.value = scatterOnce ? black : this.atm.multiScatterLUT;
          if (scatterOnce) { this.atm.material.uniforms.uMultiScatterLUT.value = black; this.light.visible = false; } // the air alone, on black ground
          this.body.enableAerialPerspective(this.apu);
        }
        if (ring) {
          this.ring = new window.T.RingMesh(...ring.radii);
          this.ring.scale.setScalar(this.sf); this.ring.quaternion.copy(this.body.mesh.quaternion);
          this.scene.add(this.ring);
          this.body.enableRingShadowReceiving(ring.texture, ring.radii[0] * this.sf, ring.radii[1] * this.sf);
          this.body.setRingShadowFrame(new V(), new V(0, 0, 1));
          if (this.atm?.receiveRingShadow) { const u = this.apu, { uRingMap, uRingCenterWorld, uRingNormalWorld, uRingInnerRadius, uRingOuterRadius } = u;
            this.atm.receiveRingShadow({ uRingMap, uRingCenterWorld, uRingNormalWorld, uRingInnerRadius, uRingOuterRadius }); }
          this.ring.enableAerialPerspective?.(this.apu);
        }
        this.occluders = [];
      }
      /** Camera position in km, body-fixed. */
      aim(eye, towards, up, fov, w, h) {
        this.camera = new THREE.PerspectiveCamera(fov, w / h, 1e-6, 1e9);
        this.camera.position.copy(eye).multiplyScalar(this.sf); this.camera.up.copy(up);
        this.camera.lookAt(towards.clone().multiplyScalar(this.sf)); this.camera.updateMatrixWorld(true); this.size = [w, h];
      }
      draw() {
        const { camera, sf, body, atm, apu } = this, [w, h] = this.size, sun = this.sunDir.clone().multiplyScalar(AU * sf);
        target.setSize(w, h); this.light.position.copy(this.sunDir).multiplyScalar(1e4);
        this.scene.updateMatrixWorld(true);
        body.setShadowOccluders(this.occluders, sun, 695700 * sf);
        this.ring?.setShadowOccluders([{ pos: new V(), radius: this.radii[0] * sf }], sun, 695700 * sf);
        const pixel = 2 * Math.tan(camera.fov * rad / 2) / h;
        body.updateLimb?.(camera, pixel, Math.atan(Math.tan(camera.fov * rad / 2) * Math.hypot(1, camera.aspect)));
        if (atm) {
          const r = atm.shellRadius * sf, e = body.ellipsoidRatios;
          atm.quaternion.copy(body.mesh.quaternion); atm.scale.set(r * e[0], r * e[1], r * e[2]); atm.updateMatrixWorld(true);
          atm.setSurfaceDepth?.(body.surfaceDepthKm);
          atm.update(camera.position, sun, this.occluders, new V(), 695700 * sf, r);
          apu.uAPLightColor.value.copy(atm.material.uniforms.lightColor.value); apu.uAPSunWorldPos.value.copy(sun);
          apu.uAPWorldToPlanet.value.copy(body.mesh.matrixWorld).invert(); apu.uAPPlanetToWorld.value.copy(body.mesh.matrixWorld);
          apu.uAPPlanetRadius.value = atm.planetRadius * sf; apu.uAPShellRadius.value = r;
          const g = atm.model.mie.g; apu.uAPMieK.value = 1.55 * g - .55 * g ** 3; apu.uAPStrength.value = 1;
          if (apu.uAPEye) AP.viewAtmosphereFrom(apu, camera.position); else apu.uAPCameraWorldPos.value.copy(camera.position);
        }
        renderer.setRenderTarget(target); renderer.setClearColor(0, 0); renderer.clear(); renderer.render(this.scene, camera);
        const data = new Float32Array(w * h * 4); renderer.readRenderTargetPixels(target, 0, 0, w, h, data); renderer.setRenderTarget(null);
        return (x, y) => Array.from(data.subarray(4 * (y * w + x), 4 * (y * w + x) + 3));
      }
      ray(x, y) {
        const [w, h] = this.size, p = new V((x + .5) / w * 2 - 1, (y + .5) / h * 2 - 1, .5).applyMatrix4(this.camera.projectionMatrixInverse).normalize().applyQuaternion(this.camera.quaternion);
        return p;
      }
      /** Double-precision single scattering along a pixel's ray, in the ellipsoid's own space, as the renderer defines it. */
      integral(dirWorld, { end = Infinity, solid = true, steps = 600, visibility = null } = {}) {
        const R = this.radii[0], model = this.atm.model, top = R + model.heightKm, flat = this.radii[2] / R;
        const local = v => [v.x, v.y, v.z / flat], dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
        const eyeKm = this.camera.position.clone().divideScalar(this.sf), e = local(eyeKm);
        let d = local(dirWorld); const stretch = Math.sqrt(dot(d, d)); d = d.map(v => v / stretch);
        let s = local(this.sunDir); const sl = Math.sqrt(dot(s, s)); s = s.map(v => v / sl);
        const m = dot(e, d), q = e.map((v, i) => v - m * d[i]), q2 = dot(q, q);
        if (q2 >= top * top) return { light: [0, 0, 0], through: [1, 1, 1] };
        const half = Math.sqrt(top * top - q2), from = Math.max(m, -half);
        let to = Math.min(half, m + end * stretch), ground = q2 < R * R && m < -Math.sqrt(R * R - q2);
        if (solid && ground) to = Math.min(to, -Math.sqrt(R * R - q2));
        const low = Math.min(to, Math.max(from, 0)), a = -Math.sqrt(low - from), b = Math.sqrt(to - low), depth = [0, 0, 0], light = [0, 0, 0];
        const edge = i => { const x = a + (b - a) * i / steps; return low + x * Math.abs(x); };
        const g = model.mie.g, k = 1.55 * g - .55 * g ** 3, c = -dot(d, s), pr = .75 * (1 + c * c), pm = (1 - k * k) / (1 - k * c) ** 2;
        for (let i = 0; i < steps; i++) {
          const l = edge(i + 1) - edge(i), t = (edge(i) + edge(i + 1)) / 2, p = q.map((v, j) => v + t * d[j]), r = Math.sqrt(dot(p, p)), alt = Math.max(0, r - R);
          const x = window.T.extinctionAt(model, alt), dr = Math.exp(-alt / model.rayleigh.scaleHeightKm), dm = Math.exp(-alt / model.mie.scaleHeightKm);
          const mu = dot(p, s); let sun = [0, 0, 0];
          if (!(mu < 0 && r * r - mu * mu < R * R)) {
            const out = -mu + Math.sqrt(Math.max(0, mu * mu - r * r + top * top)), n = 48, tau = [0, 0, 0];
            // Denser towards the start, or towards the lowest point of a path that first descends.
            const lowS = Math.max(0, -mu), aa = -Math.sqrt(lowS), bb = Math.sqrt(out - lowS), ed = j => { const y = aa + (bb - aa) * j / n; return lowS + y * Math.abs(y); };
            for (let j = 0; j < n; j++) { const w = ed(j + 1) - ed(j), u = (ed(j) + ed(j + 1)) / 2, y = window.T.extinctionAt(model, Math.max(0, Math.sqrt(r * r + 2 * mu * u + u * u) - R)); for (let ch = 0; ch < 3; ch++) tau[ch] += y[ch] * w; }
            sun = tau.map(v => Math.exp(-v));
          }
          const seen = visibility ? visibility(new V(p[0], p[1], p[2] * flat)) : 1;
          for (let ch = 0; ch < 3; ch++) {
            const w = x[ch] * l > 1e-9 ? (1 - Math.exp(-x[ch] * l)) / x[ch] : l;
            light[ch] += 2 * seen * Math.exp(-depth[ch]) * sun[ch] * w * (pr * model.rayleigh.scattering[ch] * dr + pm * model.mie.scattering[ch] * dm) / (4 * Math.PI);
            depth[ch] += x[ch] * l;
          }
        }
        return { light, through: depth.map(v => Math.exp(-v)) };
      }
      dispose() { this.scene.remove(this.body); this.body.dispose(); this.atm?.dispose(); }
    }
    /** Point on the ellipsoid, its geodetic normal, and north. */
    const place = (radii, lat, lon = 20) => { const n = new V(Math.cos(lat * rad) * Math.cos(lon * rad), Math.cos(lat * rad) * Math.sin(lon * rad), Math.sin(lat * rad));
      const l = Math.hypot(radii[0] * n.x, radii[1] * n.y, radii[2] * n.z); const north = new V(0, 0, 1).addScaledVector(n, -n.z);
      if (north.lengthSq() < 1e-6) north.set(1, 0, 0).addScaledVector(n, -n.x);
      return { p: new V(radii[0] ** 2 * n.x / l, radii[1] ** 2 * n.y / l, radii[2] ** 2 * n.z / l), n, north: north.normalize() }; };
    /** Signed closeness of a ray to the ellipsoid: positive when it hits. */
    const hits = (world, eye, d) => { const [a, b, c] = world.radii, e = [eye.x / a, eye.y / b, eye.z / c], f = [d.x / a, d.y / b, d.z / c];
      const A = f[0] ** 2 + f[1] ** 2 + f[2] ** 2, B = e[0] * f[0] + e[1] * f[1] + e[2] * f[2], x = [0, 1, 2].map(i => e[i] - B / A * f[i]);
      return B < 0 ? 1 - Math.hypot(...x) : -1; };
    /** Direction from an eye towards the ellipsoid's edge, on the side of \`side\`. */
    const edge = (world, eye, side) => { const down = eye.clone().negate().normalize(), s = side.clone().addScaledVector(down, -side.dot(down)).normalize(); let lo = 0, hi = Math.PI * .75;
      for (let i = 0; i < 80; i++) { const m = (lo + hi) / 2; if (hits(world, eye, down.clone().multiplyScalar(Math.cos(m)).addScaledVector(s, Math.sin(m))) > 0) lo = m; else hi = m; }
      return { angle: lo, dir: down.clone().multiplyScalar(Math.cos(lo)).addScaledVector(s, Math.sin(lo)), down, side: s }; };
    window.G = { THREE, V, AP, World, renderer, RADII, AU, rad, place, edge, hits, gap, levels, black };
  });

  const out = {};
  // 1. The drawn edge.
  out.edge = await page.evaluate(() => {
    const { World, V, place, edge, hits, AU } = window.G, rows = [];
    for (const [name, sphere] of [['Earth', false], ['Earth', true], ['Saturn', false]]) {
      const world = new World(name, { air: false, sphere }); world.body.mesh.material.emissive.set(0xffffff);
      for (const lat of [0, 45, 89]) for (const alt of [.002, .1, 10, 50, 99, 101, 400, 36000, .02 * AU, AU]) for (const zoom of alt > 1e6 ? ['disc', 'edge'] : ['edge']) {
        const { p, n, north } = place(world.radii, lat), eye = p.clone().addScaledVector(n, alt), limb = edge(world, eye, north);
        // Where the edge crosses a 1080 px picture: 60 degrees wide near the planet, and a lens that makes the radius 5000 px far away.
        const far = world.radii[0] / eye.length(), fov = alt < 1e5 ? 60 * 181 / 1080 : zoom === 'disc' ? 2.3 * far / Math.PI * 180 : far * 181 / 5000 * 180 / Math.PI;
        const h = zoom === 'disc' ? 961 : 181;
        world.aim(eye, zoom === 'disc' ? new V() : eye.clone().addScaledVector(limb.dir, 1000), limb.dir.dot(n) < -.999 ? north : n, fov, 121, h);
        const read = world.draw(); let worst = 0;
        for (let x = 0; x < 121; x += 10) {
          // Count covered pixels on the column, and the exact ones. Each edge crossed may round by half a pixel.
          let drawn = 0, exact = 0, edges = 0, last = null;
          for (let y = 0; y < h; y++) { const hit = hits(world, eye, world.ray(x, y)) > 0; if (read(x, y)[1] > 0) drawn++; if (hit) exact++; if (last !== null && last !== hit) edges++; last = hit; }
          if (edges) worst = Math.max(worst, Math.abs(drawn - exact) / edges);
        }
        rows.push({ name: name + (sphere ? ' sphere' : ''), lat, alt, zoom, worst });
      }
      world.dispose();
    }
    return rows;
  });

  // 2. The same air at the same distance.
  out.same = await page.evaluate(() => {
    const { THREE, World, V, AP, place, gap, black } = window.G, { injectShadowIntoShader, makeShadowUniforms, RingMesh } = window.T, rows = [];
    for (const name of ['Earth', 'Mars', 'Titan']) for (const alt of [.02, 5, 60, 400, 20000]) for (const sunEl of [50, 5]) {
      const world = new World(name), { p, n, north } = place(world.radii, 30), eye = p.clone().addScaledVector(n, alt), east = new V().crossVectors(north, n);
      world.sunDir.copy(n).multiplyScalar(Math.sin(sunEl * Math.PI / 180)).addScaledVector(east, Math.cos(sunEl * Math.PI / 180));
      for (const dip of alt > 1000 ? [80, 72] : alt > 100 ? [70, 25] : [60, 8, 2]) {
        const dir = north.clone().multiplyScalar(Math.cos(dip * Math.PI / 180)).addScaledVector(n, -Math.sin(dip * Math.PI / 180));
        world.aim(eye, eye.clone().addScaledVector(dir, 100), n, 1, 9, 9);
        const ray = world.ray(4, 4), R = world.radii[0], flat = world.radii[2] / R, l = v => new V(v.x, v.y, v.z / flat), e = l(eye), d = l(ray), dd = d.lengthSq();
        const b = e.dot(d) / dd, disc = b * b - (e.lengthSq() - R * R) / dd; if (disc <= 0) continue;
        const reach = -b - Math.sqrt(disc), hit = eye.clone().addScaledVector(ray, reach), shot = {}, only = object => { world.body.visible = object === 'globe'; world.atm.visible = object === 'sky'; };
        if (window.DBG) window.DBG(world, name, alt, dip, sunEl);
        only('globe'); shot.globe = world.draw()(4, 4);
        only('sky'); shot.sky = world.draw()(4, 4);
        only(null);
        const size = reach * .05 * world.sf, model = new THREE.MeshStandardMaterial({ color: 0, roughness: 1 }), tile = new THREE.MeshStandardMaterial({ color: 0, roughness: 1 }), own = makeShadowUniforms();
        model.onBeforeCompile = s => { injectShadowIntoShader(s, own); AP.injectAtmosphericLightingIntoShader(s, world.apu, true); };
        tile.onBeforeCompile = s => { injectShadowIntoShader(s, world.apu); AP.injectAerialPerspectiveIntoShader(s, world.apu); };
        for (const [kind, material] of [['terrain', tile], ['model', model]]) {
          material.customProgramCacheKey = () => 'geometry_' + kind + name;
          const mesh = new THREE.Mesh(new THREE.PlaneGeometry(size, size), material); mesh.position.copy(hit).multiplyScalar(world.sf); mesh.quaternion.copy(world.camera.quaternion);
          world.scene.add(mesh); shot[kind] = world.draw()(4, 4); world.scene.remove(mesh); material.dispose();
        }
        rows.push({ name, alt, sunEl, dip, truth: gap(shot.globe, world.integral(ray).light), sky: gap(shot.sky, shot.globe), terrain: gap(shot.terrain, shot.globe), model: gap(shot.model, shot.globe), level: Math.max(...window.G.levels(shot.globe)) });
      }
      world.dispose();
    }
    return rows;
  });

  // 3 and 4. Across the tangent and the shell, and through longer lenses.
  out.limb = await page.evaluate(() => {
    const { World, V, place, edge, gap, levels, AU } = window.G, rows = [];
    for (const [name, sunEl] of [['Earth', 40], ['Earth', 2], ['Mars', 30], ['Titan', 30], ['Saturn', 30]]) {
      const world = new World(name), top = world.atm.model.heightKm, profiles = {};
      for (const [label, alt] of [['ground', .1], ['half', top / 2], ['inside', top - .01], ['outside', top + .01], ['orbit', 1000], ['0.005', .005 * AU], ['0.02', .02 * AU], ['0.2', .2 * AU], ['1', AU], ['9.5', 9.5 * AU]]) {
        const { p, n, north } = place(world.radii, 0), eye = p.clone().addScaledVector(n, alt), limb = edge(world, eye, north), east = new V().crossVectors(north, n);
        const tangent = Math.sqrt(Math.max(0, eye.lengthSq() - world.radii[0] ** 2)), H = Math.max(world.atm.model.mie.scaleHeightKm, 5);
        // Sun height at the limb, not at the eye, so that the lenses compare.
        const up = limb.side.clone().multiplyScalar(Math.cos(limb.angle)).addScaledVector(limb.down, -Math.sin(limb.angle)).normalize();
        world.sunDir.copy(up).multiplyScalar(Math.sin(sunEl * Math.PI / 180)).addScaledVector(limb.dir, -Math.cos(sunEl * Math.PI / 180) * .6).addScaledVector(east, Math.cos(sunEl * Math.PI / 180) * .8).normalize();
        const fov = Math.min(12, 8 * H / Math.max(50, tangent) * 180 / Math.PI);
        world.aim(eye, eye.clone().addScaledVector(limb.dir, Math.max(100, tangent)), n, fov, 3, 121);
        if (Math.abs(limb.dir.dot(n)) > .999) world.aim(eye, eye.clone().addScaledVector(limb.dir, tangent), north, fov, 3, 121);
        const read = world.draw(); let worst = 0, where = 0; const profile = [];
        for (let y = 0; y < 121; y += 2) { const light = read(1, y);
          // The pixel the edge itself crosses is half ground, half sky.
          if (Math.abs(y - 60) <= 1) continue;
          const e = gap(light, world.integral(world.ray(1, y)).light); profile.push([y, levels(light)[1]]); if (e > worst) { worst = e; where = y; } }
        profiles[label] = profile; rows.push({ name, sunEl, label, worst, where, brightest: Math.max(...profile.map(v => v[1])) });
      }
      const far = profiles['0.005'];
      for (const label of ['0.02', '0.2', '1', '9.5']) rows.push({ name, sunEl, label: `${label} against 0.005`, worst: Math.max(...far.map(([y, v]) => { const o = profiles[label].find(q => q[0] === y); return o ? Math.abs(o[1] - v) : 0; })) });
      world.dispose();
    }
    return rows;
  });

  // 5. The horizon from the ground, a grey globe under its own full sky.
  out.horizon = await page.evaluate(() => {
    const { World, V, place, edge, levels } = window.G, rows = [];
    for (const name of ['Earth', 'Mars', 'Titan']) for (const alt of [.002, 1]) for (const sunEl of [50, 10, 1]) for (const [look, side] of [['sunward', 1], ['away', -1]]) {
      const world = new World(name, { color: 0x808080, scatterOnce: false }), { p, n, north } = place(world.radii, 10), eye = p.clone().addScaledVector(n, alt);
      const limb = edge(world, eye, north.clone().multiplyScalar(side));
      world.sunDir.copy(n).multiplyScalar(Math.sin(sunEl * Math.PI / 180)).addScaledVector(north, Math.cos(sunEl * Math.PI / 180));
      world.aim(eye, eye.clone().addScaledVector(limb.dir, 100), n, 12, 3, 217); // 60 degrees in 1080
      const read = world.draw(), picture = Array.from({ length: 217 }, (_, y) => levels(read(1, y)));
      // A band is darker than something on each side of it. Judged on the strongest colour: haze that turns red
      // ground blue lowers red smoothly over the whole picture, which is not a band.
      const column = picture.map(v => Math.max(...v)); let band = 0;
      for (let y = 40; y < 177; y++) band = Math.max(band, Math.min(Math.max(...column.slice(y - 40, y)), Math.max(...column.slice(y + 1, y + 41))) - column[y]);
      rows.push({ name, alt, sunEl, look, band, ground: Math.max(...picture[60]), sky: Math.max(...picture[157]) }); world.dispose();
    }
    return rows;
  });

  // A standing eye and a Sun on the horizon: turning by a ten-millionth of a radian must not stir the picture.
  out.steady = await page.evaluate(() => {
    const { World, V, place, levels } = window.G, rows = [];
    for (const name of ['Earth', 'Mars', 'Titan']) for (const sunEl of [0, 1]) {
      const world = new World(name, { scatterOnce: false }), { p, n, north } = place(world.radii, 40), eye = p.clone().addScaledVector(n, .002), up = new V().copy(n);
      const el = sunEl * Math.PI / 180; world.sunDir.copy(north).multiplyScalar(Math.cos(el)).addScaledVector(n, Math.sin(el));
      const shoot = turn => { world.aim(eye, eye.clone().addScaledVector(north, 100).addScaledVector(n, 100 * turn - 1), up, 8, 97, 97); const read = world.draw(), all = []; for (let y = 0; y < 97; y++) for (let x = 0; x < 97; x++) all.push(Math.max(...levels(read(x, y)))); return all; };
      const a = shoot(0), b = shoot(1e-7); let worst = 0, lit = 0; a.forEach((v, i) => { worst = Math.max(worst, Math.abs(v - b[i])); if (v > 1) lit++; });
      rows.push({ name, sunEl, worst, lit }); world.dispose();
    }
    return rows;
  });

  // 8. Depth and picking where the triangles end and the ellipsoid does not.
  out.depth = await page.evaluate(() => {
    const { THREE, World, V, place, edge } = window.G, { castRenderedSurfaces } = window.T.Query, rows = [];
    for (const name of ['Earth', 'Mars', 'Saturn']) for (const alt of [.002, 10, 400, 10000]) for (const lat of [0, 45]) {
      const world = new World(name, { air: false, color: 0x404040 }), { p, n, north } = place(world.radii, lat), eye = p.clone().addScaledVector(n, alt), limb = edge(world, eye, north);
      world.light.intensity = 0; world.scene.updateMatrixWorld(true);
      // Sight lines between the horizon and the first triangle under it, solved here on their own.
      const axis = new V().crossVectors(limb.dir, limb.down).normalize(), scale = new V(...world.radii), caster = new THREE.Raycaster();
      const meets = dir => { const o = eye.clone().divide(scale), q = dir.clone().divide(scale), a = q.dot(q), b = o.dot(q), c = o.dot(o) - 1, s = b * b - a * c; return s < 0 ? null : (-b - Math.sqrt(s)) / a; };
      const turned = angle => limb.dir.clone().applyAxisAngle(axis, angle);
      const onTriangle = angle => { caster.set(eye.clone().multiplyScalar(world.sf), turned(angle)); const hits = []; THREE.Mesh.prototype.raycast.call(world.body.mesh, caster, hits); return hits.length > 0; };
      let low = 0, high = 1e-6; while (!onTriangle(high)) { low = high; high *= 1.5; } for (let k = 0; k < 30; k++) { const mid = (low + high) / 2; if (onTriangle(mid)) high = mid; else low = mid; }
      for (const at of [.1, .5, .9]) {
        const dir = turned(low * at), f = { dir, t: meets(dir) };
        const point = eye.clone().addScaledVector(f.dir, f.t), want = point.clone().divide(scale).divide(scale).normalize();
        caster.set(eye.clone().multiplyScalar(world.sf), f.dir); const hit = castRenderedSurfaces(caster, [world.body], world.sf);
        const off = hit ? hit.worldPoint.clone().divideScalar(world.sf).distanceTo(point) / f.t : null, tilt = hit?.normal ? hit.normal.angleTo(want) : null;
        // A plate facing the eye, a hundredth of the way in front of the ground and behind it.
        const fov = low / 20 * 180 / Math.PI; world.aim(eye, eye.clone().addScaledVector(f.dir, 1000), n, fov, 9, 9);
        const seen = factor => { const plate = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ color: 0xffffff }));
          plate.position.copy(eye).addScaledVector(f.dir, f.t * factor).multiplyScalar(world.sf); plate.quaternion.copy(world.camera.quaternion);
          plate.scale.setScalar(2 * f.t * factor * Math.tan(fov * Math.PI / 360) * world.sf / 3); world.scene.add(plate); const v = world.draw()(4, 4)[0]; world.scene.remove(plate); plate.geometry.dispose(); plate.material.dispose(); return v; };
        rows.push({ world: name, alt, lat, at, distance: f.t, off, tilt, front: seen(.99), behind: seen(1.01) });
      }
      world.dispose();
    }
    return rows;
  });
  // 6. The pole and the seam of an evenly coloured globe, and at the limb.
  out.seams = await page.evaluate(() => {
    const { THREE, World, V, place, edge, levels } = window.G, rows = [];
    // A map whose value runs smoothly round the globe: a slipped coordinate shows as a jump.
    const w = 512, px = new Uint8Array(w * 4 * 256); for (let y = 0; y < 256; y++) for (let x = 0; x < w; x++) { const v = 150 + 60 * Math.cos(2 * Math.PI * (x + .5) / w) * Math.sin(Math.PI * (y + .5) / 256); px.set([v, v, v, 255], 4 * (y * w + x)); }
    const map = new THREE.DataTexture(px, w, 256); map.minFilter = map.magFilter = THREE.LinearFilter; map.needsUpdate = true;
    for (const name of ['Earth', 'Mars']) for (const [label, lat, lon, look] of [['pole down', 89.9, 0, 'down'], ['pole limb', 80, 0, 'limb'], ['seam down', 5, 180, 'down'], ['seam limb', -20, 180, 'limb']]) {
      const world = new World(name, { color: 0xffffff, scatterOnce: false }); world.body.mesh.material.map = map; world.body.mesh.material.needsUpdate = true;
      const { p, n, north } = place(world.radii, lat, lon), eye = p.clone().addScaledVector(n, 1500), limb = edge(world, eye, north);
      world.sunDir.copy(n).addScaledVector(north, .3).normalize();
      world.aim(eye, look === 'down' ? new V() : eye.clone().addScaledVector(limb.dir, 100), look === 'down' ? north : n, look === 'down' ? 40 : 8, 161, 161);
      const read = world.draw(); let jump = 0;
      // Second differences across columns: shading is smooth, a seam is not. Only where neighbours are all ground.
      const ground = (x, y) => window.G.hits(world, eye, world.ray(x, y)) * world.radii[0] > 3;
      for (let y = 4; y < 157; y += 4) for (let x = 4; x < 157; x++) if (ground(x - 2, y) && ground(x + 2, y)) { const v = i => levels(read(x + i, y))[1]; jump = Math.max(jump, Math.abs(v(-1) - 2 * v(0) + v(1))); }
      rows.push({ name, label, jump }); world.dispose();
    }
    // Two terrain tiles that share an edge, each with its own origin, as streamed ones have: the air must not show it.
    for (const name of ['Earth', 'Mars', 'Titan']) for (const alt of [.05, 5, 60]) {
      const world = new World(name, { scatterOnce: false }), { p, n, north } = place(world.radii, 40), eye = p.clone().addScaledVector(n, alt), east = new V().crossVectors(north, n);
      world.sunDir.copy(n).multiplyScalar(.5).addScaledVector(east, .87).normalize(); world.body.visible = world.atm.visible = false; world.light.visible = false;
      const material = new THREE.MeshStandardMaterial({ color: 0, roughness: 1 }), own = window.T.makeShadowUniforms(); material.customProgramCacheKey = () => 'seam_' + name;
      material.onBeforeCompile = s => { window.T.injectShadowIntoShader(s, own); window.G.AP.injectAerialPerspectiveIntoShader(s, world.apu); };
      const reach = alt * 1.5, at = p.clone().addScaledVector(north, reach), size = alt * 2; // Tiles west and east of the line of sight.
      for (const side of [-1, 1]) { const g = new THREE.PlaneGeometry(size, size, 1, 1); g.translate(-side * size * 2.5, 0, 0);
        const m = new THREE.Mesh(g, material); m.matrixAutoUpdate = false; m.matrix.makeBasis(east.clone().multiplyScalar(world.sf), north.clone().multiplyScalar(world.sf), n.clone().multiplyScalar(world.sf)).setPosition(at.clone().addScaledVector(east, side * size * 3).multiplyScalar(world.sf)); material.side = THREE.DoubleSide; world.scene.add(m); }
      world.aim(eye, at, n, 20, 121, 121); const read = world.draw(); let jump = 0, least = 1e9;
      for (let y = 10; y < 111; y += 5) for (let x = 50; x < 71; x++) { const v = i => Math.max(...levels(read(x + i, y))); least = Math.min(least, v(0)); jump = Math.max(jump, Math.abs(v(-1) - 2 * v(0) + v(1))); }
      rows.push({ name, label: `tiles from ${alt} km`, jump, least }); world.dispose();
    }
    return rows;
  });

  // 7. Shadows on the air, and rings and models behind it.
  out.shadows = await page.evaluate(() => {
    const { THREE, World, V, AP, place, edge, gap, levels, AU } = window.G, rows = [];
    const solid = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1); solid.needsUpdate = true;
    // Eclipse: a moon's shadow falls on half the limb and disc.
    for (const alt of [400, 20000]) {
      const world = new World('Earth'), { p, n, north } = place(world.radii, 0), eye = p.clone().addScaledVector(n, alt), limb = edge(world, eye, north), east = new V().crossVectors(north, n);
      world.sunDir.copy(n).multiplyScalar(.5).addScaledVector(north, .8).normalize();
      const tangent = eye.clone().addScaledVector(limb.dir, Math.sqrt(eye.lengthSq() - world.radii[0] ** 2));
      world.occluders = [{ pos: tangent.clone().addScaledVector(world.sunDir, 4e5).addScaledVector(east, 900).multiplyScalar(world.sf), radius: 1737 * world.sf }];
      const sunPos = world.sunDir.clone().multiplyScalar(AU), moon = world.occluders[0].pos.clone().divideScalar(world.sf);
      const visibility = q => { const s = sunPos.clone().sub(q), L = s.length(); s.divideScalar(L); const o = moon.clone().sub(q), t = o.dot(s), c = o.addScaledVector(s, -t).length(), pen = 695700 * t / L; return THREE.MathUtils.smoothstep(c, 1737 - pen, 1737 + pen); };
      world.aim(eye, tangent, n, alt === 400 ? 60 : 12, 81, 61);
      const read = world.draw(); let worst = 0, dark = 1e9, lit = 0;
      for (let y = 3; y < 61; y += 6) for (let x = 0; x < 81; x += 8) { const ray = world.ray(x, y), miss = window.G.hits(world, eye, ray) * world.radii[0]; if (Math.abs(miss) < 12) continue;
        const v = read(x, y), l = levels(v)[2]; worst = Math.max(worst, gap(v, world.integral(ray, { visibility }).light)); if (miss > -20) { dark = Math.min(dark, l); lit = Math.max(lit, l); } }
      rows.push({ what: 'eclipse', alt, worst, dark, lit }); world.dispose();
    }
    // Rings: their shadow on the air, over the disc and beyond the limb; and the ring itself through the limb.
    { const world = new World('Saturn', { ring: { radii: [74500, 140000], texture: solid } }), R = world.radii[0];
      const ringShade = q => { const s = world.sunDir, t = -q.z / s.z; if (t <= 0) return 1; const r = Math.hypot(q.x + s.x * t, q.y + s.y * t), soft = 695700 * t / AU / Math.abs(s.z), step = THREE.MathUtils.smoothstep; return 1 - step(r, 74500 - soft, 74500 + soft) * (1 - step(r, 140000 - soft, 140000 + soft)); };
      world.sunDir.set(.35, .85, .4).normalize(); world.ring.visible = false;
      const eye = new V(3e5, 0, -1e5), limb = edge(world, eye, new V(0, 1, -.2)); world.aim(eye, eye.clone().addScaledVector(limb.dir, 3e5), new V(0, 0, 1), 10, 61, 61);
      const read = world.draw(); let worst = 0, lit = 0, dark = 0;
      for (let y = 0; y < 61; y += 3) for (let x = 0; x < 61; x += 3) { const ray = world.ray(x, y), miss = window.G.hits(world, eye, ray) * R; if (Math.abs(miss) < 150) continue;
        // Away from the shadow's own edge, which sixteen steps along the path cannot place.
        const clear = world.integral(ray, { visibility: ringShade }).light, all = world.integral(ray).light, off = gap(clear, all); if (off > .3 && off < .9 * Math.max(...levels(all))) continue; if (Math.max(...levels(all)) > 5) off > .3 ? dark++ : lit++; worst = Math.max(worst, gap(read(x, y), clear)); }
      rows.push({ what: 'ring shadow on air', worst, lit, dark });
      world.dispose(); }
    // The ring itself beyond the limb: its own light through the air, with the air's light added once.
    { const world = new World('Saturn', { ring: { radii: [74500, 140000], texture: solid } }), q = new V(-1e5, 0, 0);
      for (const above of [20, 60]) {
        const limb = edge(world, q, new V(0, 0, -1)), tangent = Math.sqrt(q.lengthSq() - world.radii[0] ** 2);
        const out = limb.side.clone().multiplyScalar(Math.cos(limb.angle)).addScaledVector(limb.down, -Math.sin(limb.angle)), towards = limb.dir.clone().addScaledVector(out, above / tangent).normalize();
        const eye = q.clone().addScaledVector(towards, 4e5); world.sunDir.set(-.7, .3, -.6).normalize(); world.aim(eye, q, new V(0, 0, 1), .01, 9, 9);
        world.ring.ringMesh.material.opacity = 1; world.body.visible = world.atm.visible = false;
        const plain = (() => { const { uAPStrength: u } = world.apu, kept = u.value; const draw = world.draw.bind(world); let shown; Object.defineProperty(u, 'value', { get: () => 0, set: () => {}, configurable: true }); shown = draw()(4, 4); delete u.value; u.value = kept || 1; return shown; })();
        const seen = world.draw()(4, 4), want = world.integral(world.ray(4, 4), { visibility: p => { const s = world.sunDir, t = -p.z / s.z; if (t <= 0) return 1; const r = Math.hypot(p.x + s.x * t, p.y + s.y * t); return r > 74500 && r < 140000 ? 0 : 1; } });
        rows.push({ what: 'ring behind the limb', above, ring: Math.max(...plain), left: Math.min(...want.through), worst: gap(seen, want.light.map((v, i) => v + want.through[i] * plain[i])) });
      }
      world.dispose(); }
    // A model far behind the limb is seen through both sides of the air, like a star.
    { const world = new World('Earth'), { p, n, north } = place(world.radii, 0), eye = p.clone().addScaledVector(n, 2000), limb = edge(world, eye, north);
      world.sunDir.copy(n).addScaledVector(north, .5).normalize();
      const out = limb.side.clone().multiplyScalar(Math.cos(limb.angle)).addScaledVector(limb.down, -Math.sin(limb.angle)); // away from the ground at the limb
      const aim = limb.dir.clone().addScaledVector(out, 12 / Math.sqrt(eye.lengthSq() - world.radii[0] ** 2)).normalize();
      world.aim(eye, eye.clone().addScaledVector(aim, 1e4), n, .2, 9, 9);
      const ray = world.ray(4, 4), sky = world.draw()(4, 4), want = world.integral(ray);
      const m = new THREE.MeshBasicMaterial({ color: 0xffffff }); m.onBeforeCompile = s => AP.injectAtmosphericLightingIntoShader(s, world.apu, false);
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), m); mesh.position.copy(eye).addScaledVector(ray, 30000).multiplyScalar(world.sf); mesh.quaternion.copy(world.camera.quaternion); mesh.renderOrder = 5;
      m.transparent = true; world.scene.add(mesh); const seen = world.draw()(4, 4);
      rows.push({ what: 'model behind the limb', sky: gap(sky, want.light), worst: gap(seen, want.light.map((v, i) => v + want.through[i])) }); world.scene.remove(mesh); world.dispose(); }
    return rows;
  });

  const table = (title, rows) => { console.log(`\n${title}`); for (const r of rows) console.log('  ' + Object.entries(r).map(([k, v]) => `${k} ${typeof v === 'number' ? +v.toPrecision(3) : v}`).join('  ')); };
  const failures = [], check = (title, rows, ok) => { const bad = rows.filter(r => !ok(r)); if (process.env.CL_REPORT) table(title, rows); else if (bad.length) table(title + ': failing', bad);
    console.log(`${bad.length ? 'FAIL' : 'pass'} ${title} (${rows.length - bad.length}/${rows.length})`); if (bad.length) failures.push(title); };
  check('Drawn edge within one pixel of the ellipsoid', out.edge, r => r.worst <= 1);
  check('Globe, terrain, model and sky agree within one level at one distance', out.same, r => Math.max(r.sky, r.terrain, r.model) <= 1);
  check('That air is the integral, within two levels', out.same, r => r.truth <= 2);
  // Sixteen steps round the sharp edges of the ozone layer by up to three levels, smoothly.
  check('Beyond the triangles a click finds the near side of the ellipsoid, and depth is there', out.depth, r => r.off !== null && r.off < 1e-5 && r.tilt < 1e-5 && r.front > .5 && r.behind < .1);
  check('Limb and disc follow the integral within 3.5 levels, in, out and far', out.limb.filter(r => !r.label.includes('against')), r => r.worst <= 3.5);
  check('The limb keeps its shape in longer lenses, within one level', out.limb.filter(r => r.label.includes('against')), r => r.worst <= 1);
  check('No band at the horizon darker than its surroundings by three levels', out.horizon, r => r.band <= 3);
  check('A hair of a turn at the horizon stirs nothing', out.steady, r => r.worst <= 1 && r.lit > 20);
  check('No jump at the poles, the map seam and between tiles', out.seams, r => r.jump <= 2 && (r.least ?? 1) > 0);
  // The same steps round the edge of a moon's shadow.
  check('Shadows on the air, and a model behind it, within 7 levels', out.shadows, r => r.worst <= 7 && (r.sky ?? 0) <= 2 && (r.dark ?? 99) > 20 && (r.lit ?? 99) > 20);
  assert.deepEqual(errors, []);
  assert.deepEqual(failures, []);
} finally { await browser?.close(); await server.close(); }
