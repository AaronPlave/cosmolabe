/**
 * The offline kernel indexer records what a search's frame closure needs
 * (#361): each SPK chain's center and frame, and each CK structure's base
 * frames, so a streamed scene can pick a search's attitude kernels from the
 * manifest without fetching them.
 *
 * Builds a manifest for a small catalog in a temporary directory: the committed
 * Cassini frame/clock fixtures plus a structure-point SPK in the CK frame and a
 * CK, both written here by CSPICE.
 */
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';

const built = existsSync(fileURLToPath(new URL('../packages/cspice-wasm/dist/index.js', import.meta.url)));
const fixture = (name) => readFileSync(fileURLToPath(new URL(`../kernels/fixtures/${name}`, import.meta.url)));

describe.skipIf(!built)('build-kernel-manifest: frame-closure facts', () => {
  let dir;
  let manifest;

  beforeAll(async () => {
    const { createSpiceBindings } = await import('cspice-wasm');
    const { buildManifest } = await import('./build-kernel-manifest.mjs');
    dir = mkdtempSync(join(tmpdir(), 'manifest-'));
    const w = await createSpiceBindings();
    for (const name of ['naif0012.tls', 'cassini-demo.tf', 'cassini-demo.tsc']) w.furnsh(name, new Uint8Array(fixture(name)));
    const t0 = w.str2et('2004-06-29T00:00:00');
    const epochs = new Float64Array([t0, t0 + 3600, t0 + 7200, t0 + 10800]);
    const states = new Float64Array(24);
    for (let i = 0; i < 4; i++) states.set([1, 0, 0, 0, 0, 0], i * 6);
    w.writeSpkType13('struct.bsp', -82999, -82, 'BESSEL_CASSINI_CK', 'STRUCT', 3, epochs, states);
    const ticks = new Float64Array([w.sce2c(-82, t0), w.sce2c(-82, t0 + 10800)]);
    w.writeCk03('bus.bc', -82000, 'J2000', 'BUS', ticks, new Float64Array([1, 0, 0, 0, 1, 0, 0, 0]), null, new Float64Array([ticks[0]]));
    w.writeCk03('arm.bc', -82100, 'BESSEL_CASSINI_CK', 'ARM', ticks, new Float64Array([1, 0, 0, 0, 1, 0, 0, 0]), null, new Float64Array([ticks[0]]));
    for (const name of ['naif0012.tls', 'cassini-demo.tf', 'cassini-demo.tsc', 'cassini-soi.bsp']) writeFileSync(join(dir, name), fixture(name));
    for (const name of ['struct.bsp', 'bus.bc', 'arm.bc']) writeFileSync(join(dir, name), w.readKernelBytes(name));
    writeFileSync(join(dir, 'catalog.json'), JSON.stringify({
      name: 'manifest test', version: '1.0',
      spiceKernels: ['naif0012.tls', 'cassini-demo.tf', 'cassini-demo.tsc', 'cassini-soi.bsp', 'struct.bsp', 'bus.bc', 'arm.bc'],
      items: [],
    }));
    manifest = await buildManifest(join(dir, 'catalog.json'));
  }, 120_000);

  afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it('records each SPK chain with its center and frame', () => {
    const struct = manifest.kernels.find((k) => k.name === 'struct.bsp');
    expect(struct.spk).toEqual([expect.objectContaining({ body: -82999, center: -82, frame: -82000 })]);
    const soi = manifest.kernels.find((k) => k.name === 'cassini-soi.bsp');
    expect(soi.spk.map((c) => [c.body, c.center, c.frame])).toEqual([[-82, 6, 1], [699, 6, 1]]);
  });

  it('records each CK structure with its base frames and TDB coverage', () => {
    const bus = manifest.kernels.find((k) => k.name === 'bus.bc');
    expect(bus.ck).toEqual([expect.objectContaining({ id: -82000, clock: -82, references: [1] })]);
    expect(bus.ck[0].windows).toHaveLength(1);
    const arm = manifest.kernels.find((k) => k.name === 'arm.bc');
    expect(arm.ck).toEqual([expect.objectContaining({ id: -82100, references: [-82000] })]);
  });

  it('passes the viewer\'s manifest validation', async () => {
    const { parseKernelManifest } = await import('../apps/viewer/src/lib/kernel-residency.ts');
    expect(() => parseKernelManifest(JSON.parse(JSON.stringify(manifest)))).not.toThrow();
  });
});
