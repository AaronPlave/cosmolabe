import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  DISPLAY_DITHER_LEVELS, DISPLAY_KNEE, DISPLAY_RESPONSE_GLSL, displayDitherPattern, displayInverse, displayResponse, installSceneExposure, solarDiskResponse,
} from '../DisplayResponse.js';

const grey = (p: number) => displayResponse([p, p, p])[0];

describe('shared display response', () => {
  it('is the identity up to the knee, for every channel ratio', () => {
    for (const rgb of [[0, 0, 0], [0.8, 0.1, 0], [2 / Math.PI, 2 / Math.PI, 2 / Math.PI], [1e-5, 2e-5, 3e-5]]) {
      expect(displayResponse(rgb)).toEqual(rgb);
    }
    expect(displayResponse([-1, 0.2, -0.1])).toEqual([0, 0.2, 0]);
  });

  it('follows p\' = 1 - (1-k)^2 / (p + 1 - 2k) above it, with matching value and slope at the knee', () => {
    for (const p of [0.9, 1, 2, 10]) expect(grey(p)).toBeCloseTo(1 - 0.04 / (p - 0.6), 12);
    expect(grey(DISPLAY_KNEE + 1e-9)).toBeCloseTo(DISPLAY_KNEE, 8);
    expect((grey(DISPLAY_KNEE + 1e-5) - DISPLAY_KNEE) / 1e-5).toBeCloseTo(1, 3);
  });

  it('is monotonic and never reaches past white', () => {
    let last = -1;
    for (let p = 0; p < 1e5; p = p * 1.1 + 0.001) {
      const [r, g, b] = displayResponse([p, p * 0.5, p * 0.1]);
      expect(r).toBeGreaterThan(last);
      expect(r).toBeLessThan(1);
      expect(r).toBeGreaterThanOrEqual(g);
      expect(g).toBeGreaterThanOrEqual(b);
      last = r;
    }
  });

  it('scales RGB together just above the knee and eases very bright light toward white', () => {
    const [r, g] = displayResponse([0.9, 0.45, 0]);
    expect(g / r).toBeCloseTo(0.5, 2);
    expect(displayResponse([1000, 100, 10])[2]).toBeGreaterThan(0.95);
  });

  it('has an inverse that shows any photograph colour within half an sRGB level, white included', () => {
    const level = (v: number) => 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
    const linear = (b: number) => b / 255 <= 0.04045 ? b / 255 / 12.92 : ((b / 255 + 0.055) / 1.055) ** 2.4;
    const steps = [0, 1, 17, 64, 128, 200, 231, 240, 250, 254, 255];
    let worst = 0;
    for (const r of steps) for (const g of steps) for (const b of steps) {
      displayResponse(displayInverse([r, g, b].map(linear))).forEach((v, i) => { worst = Math.max(worst, Math.abs(level(v) - [r, g, b][i])); });
    }
    expect(worst).toBeLessThan(0.25);
    expect(Math.max(...displayInverse([1, 1, 1]))).toBeCloseTo(24, 6);
    expect(displayInverse([0.8, 0.3, 0])).toEqual([0.8, 0.3, 0]);
  });

  it('has a static dither pattern that stays within half a level and averages out', () => {
    let sum = 0, min = 1, max = -1;
    for (let y = 0; y < 256; y++) for (let x = 0; x < 256; x++) {
      const d = displayDitherPattern(x, y);
      sum += d; min = Math.min(min, d); max = Math.max(max, d);
    }
    expect(Math.abs(sum / 65536)).toBeLessThan(1e-3);
    expect(min).toBeGreaterThanOrEqual(-0.5);
    expect(max).toBeLessThan(0.5);
    expect(DISPLAY_DITHER_LEVELS).toBeLessThan(0.5);
  });

  it('installs once behind CustomToneMapping, leaving the other curves alone', () => {
    installSceneExposure();
    const chunk = THREE.ShaderChunk.tonemapping_pars_fragment;
    installSceneExposure();
    expect(THREE.ShaderChunk.tonemapping_pars_fragment).toBe(chunk);
    expect(chunk).toContain('return cosmolabeStoreLight( color * toneMappingExposure );');
    expect(chunk).toContain('ACESFilmicToneMapping');
    expect(chunk.split('vec3 cosmolabeDisplayResponse(')).toHaveLength(2);
    // The dither is not part of what additive passes include.
    expect(DISPLAY_RESPONSE_GLSL).not.toContain('Dither');
  });
});

describe('Sun disk response', () => {
  it('keeps a low Sun coloured where the shared response eases it to white', () => {
    const lowVenusSun = [25.4, 1.76, 0.24];
    const [r, g, b] = solarDiskResponse(lowVenusSun), shared = displayResponse(lowVenusSun);
    expect(r).toBeGreaterThan(0.85);
    expect(g / r).toBeLessThan(0.6);
    expect(b / r).toBeLessThan(0.2);
    expect(shared[2] / shared[0]).toBeGreaterThan(0.75);
  });

  it('rises with light on every channel, from black to just under white', () => {
    expect(solarDiskResponse([0, -1, 2])).toEqual([0, 0, 0.47]);
    let previous = 0;
    for (let c = 0.01; c < 1e4; c *= 1.5) {
      const [v] = solarDiskResponse([c, c, c]);
      expect(v).toBeGreaterThan(previous); expect(v).toBeLessThan(0.94); previous = v;
    }
  });
});
