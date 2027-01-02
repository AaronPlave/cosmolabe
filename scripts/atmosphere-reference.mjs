#!/usr/bin/env node
/**
 * Earth's sky by an independent calculation, against the renderer's equations.
 *
 *   npm run build && node scripts/atmosphere-reference.mjs [--aod 0,0.03,0.05,0.064,0.1] [--paths 20000] [--json FILE]
 *
 * The reference follows light paths backwards from the eye through the same air
 * (Monte Carlo, all orders of scattering, exact Henyey-Greenstein haze, a round
 * Earth with a gray ground). It shares only the air's numbers with the renderer. The renderer's
 * side is `SkyMeter`, which evaluates the sky shaders' equations on the CPU:
 * light scattered once, plus one isotropic table for all further scattering.
 *
 * Values are linear light times pi, for a Sun of irradiance 1 above the air, so
 * a white level surface under the unshaded zenith Sun is 1. No exposure, no sRGB.
 * Luminance in kcd/m2 assumes 133.1 klx above the air (IES solar illuminance constant, 127.5 to 133.8 in use).
 */
import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

const RAD = Math.PI / 180;

/** One colour. `views`: [altitude km, Sun elevation, view elevation or 'ground', azimuth from the Sun], degrees. Returns [light, its standard error]. */
function trace({ model, radius, channel: i, views, paths }) {
  const { rayleigh, mie, absorption, groundAlbedo, heightKm } = model, top = radius + heightKm, { peakKm, halfWidthKm } = absorption.profile, g = Math.abs(mie.g);
  const ray = h => rayleigh.scattering[i] * Math.exp(-h / rayleigh.scaleHeightKm), hazeAt = h => Math.exp(-h / mie.scaleHeightKm);
  const gas = h => absorption.extinction[i] * Math.max(0, 1 - Math.abs(h - peakKm) / halfWidthKm);
  const extinction = h => ray(h) + mie.extinction[i] * hazeAt(h) + gas(h);
  // Sunlight that reaches a height, from a fine table; rows crowd to the ground, columns to the horizon.
  const N = 512, M = 128, table = new Float64Array(N * M), horizon = r => -Math.sqrt(Math.max(0, 1 - (radius / r) ** 2));
  for (let m = 0; m < M; m++) for (let n = 0; n < N; n++) {
    const r = radius + heightKm * (m / (M - 1)) ** 2, low = horizon(r), mu = low + (1 - low) * (n / (N - 1)) ** 2, b = r * mu, reach = -b + Math.sqrt(b * b - r * r + top * top);
    let depth = 0;
    for (let j = 0; j < 300; j++) { const u = (j + 0.5) / 300, even = mu < 0, x = reach * (even ? u : u * u); depth += reach / 300 * (even ? 1 : 2 * u) * extinction(Math.max(0, Math.sqrt(r * r + x * x + 2 * x * b) - radius)); }
    table[m * N + n] = depth;
  }
  const sunlight = (r, mu) => {
    r = Math.max(r, radius); const low = horizon(r); if (mu < low) return 0;
    const u = Math.min(N - 1.001, Math.sqrt((mu - low) / (1 - low)) * (N - 1)), v = Math.min(M - 1.001, Math.sqrt((r - radius) / heightKm) * (M - 1)), n = u | 0, m = v | 0, a = m * N + n;
    return Math.exp(-((table[a] * (1 - u + n) + table[a + 1] * (u - n)) * (1 - v + m) + (table[a + N] * (1 - u + n) + table[a + N + 1] * (u - n)) * (v - m)));
  };
  let seed = 0x9e3779b9 ^ (i + 1) * 7919;
  const random = () => { seed = seed + 0x6d2b79f5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  const turn = (d, cos) => {
    const s = Math.sqrt(Math.max(0, 1 - cos * cos)), phi = 2 * Math.PI * random(), p = Math.cos(phi) * s, q = Math.sin(phi) * s, [x, y, z] = d;
    const l = Math.abs(y) < 0.9 ? Math.hypot(x, z) : Math.hypot(y, z), u = Math.abs(y) < 0.9 ? [-z / l, 0, x / l] : [0, z / l, -y / l];
    const v = [y * u[2] - z * u[1], z * u[0] - x * u[2], x * u[1] - y * u[0]];
    for (let k = 0; k < 3; k++) d[k] = d[k] * cos + u[k] * p + v[k] * q;
    const n = Math.hypot(...d); for (let k = 0; k < 3; k++) d[k] /= n;
  };
  return views.map(([h, sun, elevation, azimuth]) => {
    const S = [Math.cos(sun * RAD), Math.sin(sun * RAD)], ce = Math.cos(elevation * RAD);
    let sum = 0, squares = 0;
    for (let path = 0; path < paths; path++) {
      const x = [0, radius + h, 0], d = elevation === 'ground' ? [0, 1, 0] : [ce * Math.cos(azimuth * RAD), Math.sin(elevation * RAD), ce * Math.sin(azimuth * RAD)];
      if (elevation === 'ground') turn(d, Math.sqrt(random())); // Cosine-weighted: the mean is the skylight on level ground.
      let weight = 1, light = 0;
      for (let order = 1; order < 60; order++) {
        let hit = '';
        while (!hit) { // Delta tracking in short stretches, each with its own bound on the extinction.
          const b = x[0] * d[0] + x[1] * d[1] + x[2] * d[2], r2 = x[0] ** 2 + x[1] ** 2 + x[2] ** 2, r = Math.sqrt(r2), q = b * b - r2 + radius * radius, down = b < 0 && q > 0;
          const end = down ? -b - Math.sqrt(q) : -b + Math.sqrt(Math.max(0, b * b - r2 + top * top)), L = Math.min(end, Math.max(2, 0.25 * (r - radius)));
          if (end < 1e-9) { hit = down ? 'ground' : 'space'; break; }
          const low = Math.max(0, (b < 0 ? -b < L ? Math.sqrt(r2 - b * b) : Math.sqrt(r2 + L * L + 2 * L * b) : r) - radius), bound = extinction(low) - gas(low) + absorption.extinction[i], t = -Math.log(1 - random()) / bound;
          for (let k = 0; k < 3; k++) x[k] += d[k] * Math.min(t, L);
          if (t >= L) { if (L === end) hit = down ? 'ground' : 'space'; } else if (random() * bound < extinction(Math.max(0, Math.hypot(...x) - radius))) hit = 'air';
        }
        if (hit === 'space') break;
        const r = Math.hypot(...x), up = x.map(v => v / r), mu = up[0] * S[0] + up[1] * S[1];
        if (hit === 'ground') {
          if (order === 1) break; // The sky only.
          if (mu > 0) light += weight * groundAlbedo[i] * mu / Math.PI * sunlight(radius, mu);
          weight *= groundAlbedo[i];
          for (let k = 0; k < 3; k++) { d[k] = up[k]; x[k] = up[k] * (radius + 1e-6); }
          turn(d, Math.sqrt(random())); continue;
        }
        const height = Math.max(0, r - radius), sr = ray(height), sm = mie.scattering[i] * hazeAt(height), all = extinction(height), cos = d[0] * S[0] + d[1] * S[1];
        light += weight * sunlight(r, mu) / (4 * Math.PI) * (sr * 0.75 * (1 + cos * cos) + sm * (1 - g * g) / (1 + g * g - 2 * g * cos) ** 1.5) / all;
        weight *= (sr + sm) / all;
        if (weight < 0.05) { if (random() < 0.5) break; weight *= 2; }
        let c; if (random() * (sr + sm) < sr) do c = 2 * random() - 1; while (random() * 2 > 1 + c * c); else c = (1 + g * g - ((1 - g * g) / (1 - g + 2 * g * random())) ** 2) / (2 * g);
        turn(d, c);
      }
      sum += light; squares += light * light;
    }
    return [Math.PI * sum / paths, Math.PI * Math.sqrt(Math.max(0, squares / paths - (sum / paths) ** 2) / paths)];
  });
}

if (!isMainThread) parentPort.postMessage(trace(workerData));
else {
  const { values } = parseArgs({ options: { aod: { type: 'string', default: '0,0.03,0.05,0.064,0.1' }, paths: { type: 'string', default: '20000' }, json: { type: 'string' } } });
  const { SkyMeter } = await import('../packages/three/dist/ExposureMeter.js'), { normalizeAtmosphere } = await import('../packages/three/dist/AtmosphereModel.js'), { getAtmospherePreset } = await import('../packages/three/dist/AtmosphereMesh.js');
  const radius = 6371, eye = 0.002, preset = getAtmospherePreset('Earth'), albedo = 0.972;
  const looks = [[90, 0], [10, 0], [3, 0], [1, 0], [10, 90], [10, 180], [1, 180], ['ground', 0]], suns = [60, 30, 14, 3, 0, -3], views = suns.flatMap(sun => looks.map(([e, a]) => [eye, sun, e, a]));
  const Y = c => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2], two = x => x.toPrecision(2), rows = [];
  await Promise.all(values.aod.split(',').map(Number).map(async aod => {
    const extinction = Math.max(1e-9, aod) / preset.mieScaleHeight, model = normalizeAtmosphere({ ...preset, mieExtinctionCoeff: [extinction, extinction, extinction], mieCoeff: extinction * albedo }), sky = new SkyMeter(model, radius);
    const colours = await Promise.all([0, 1, 2].map(channel => new Promise((resolve, reject) => { new Worker(new URL(import.meta.url), { workerData: { model, radius, channel, views, paths: +values.paths } }).once('message', resolve).once('error', reject); })));
    views.forEach(([h, sun, elevation, azimuth], k) => {
      const mu = Math.sin(sun * RAD), out = new Float64Array(3), reference = colours.map(c => c[k][0]);
      if (elevation === 'ground') { sky.skylight(h, mu); out.set(sky.result); } else sky.integrateSky([[Math.cos(elevation * RAD) * Math.cos(azimuth * RAD), Math.sin(elevation * RAD), Math.cos(elevation * RAD) * Math.sin(azimuth * RAD)]], radius + h, mu, null, out, 16, false);
      rows.push({ aod, sun, view: elevation === 'ground' ? 'skylight' : `${elevation}°/${azimuth}°`, reference, error: colours.map(c => c[k][1]), renderer: [...out], direct: Math.max(0, mu) * sky.sunlightAt(h, mu) });
    });
  }));
  rows.sort((a, b) => a.aod - b.aod);
  const ground = r => rows.find(q => q.aod === r.aod && q.sun === r.sun && q.view === 'skylight');
  console.table(rows.map(r => { const q = ground(r), card = 0.18 * (q.direct + Y(q.reference)); return { haze: r.aod, sun: r.sun, view: r.view, reference: r.reference.map(two).join(' '), 'R/G': two(r.reference[0] / r.reference[1]), 'B/G': two(r.reference[2] / r.reference[1]),
    'renderer / reference': r.renderer.map((c, i) => (c / r.reference[i]).toFixed(2)).join(' '), noise: `${Math.round(100 * Math.max(...r.error.map((e, i) => e / r.reference[i])))}%`,
    ...(r.view === 'skylight' ? { 'share of ground light': two(Y(r.reference) / (r.direct + Y(r.reference))) } : { 'x gray card': two(Y(r.reference) / card), 'kcd/m2': two(Y(r.reference) * 133.1 / Math.PI) }) }; }));
  if (values.json) await writeFile(values.json, JSON.stringify(rows, null, 1));
}
