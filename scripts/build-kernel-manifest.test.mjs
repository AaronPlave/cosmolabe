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
import { execFileSync } from 'node:child_process';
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
    // A legacy DAF: the same SPK with the id word older toolkits wrote, under
    // a name whose extension says nothing.
    const legacy = Buffer.from(w.readKernelBytes('struct.bsp'));
    legacy.write('NAIF/DAF', 0, 'latin1');
    writeFileSync(join(dir, 'legacy.dat'), legacy);
    writeFileSync(join(dir, 'catalog.json'), JSON.stringify({
      name: 'manifest test', version: '1.0',
      spiceKernels: ['naif0012.tls', 'cassini-demo.tf', 'cassini-demo.tsc', 'cassini-soi.bsp', 'struct.bsp', 'bus.bc', 'arm.bc', 'legacy.dat'],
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

  it("identifies a legacy NAIF/DAF kernel by CSPICE's reading, and records its chains", () => {
    const legacy = manifest.kernels.find((k) => k.name === 'legacy.dat');
    expect(legacy.kind).toBe('SPK');
    expect(legacy.spk).toEqual([expect.objectContaining({ body: -82999, center: -82, frame: -82000 })]);
  });

  it('passes the viewer\'s manifest validation', async () => {
    const { parseKernelManifest } = await import('../apps/viewer/src/lib/kernel-residency.ts');
    expect(() => parseKernelManifest(JSON.parse(JSON.stringify(manifest)))).not.toThrow();
  });
});

describe.skipIf(!built)('prepare-streamed-kernels: frame-closure facts survive preparation', () => {
  let dir;
  let out;
  const script = fileURLToPath(new URL('./prepare-streamed-kernels.mjs', import.meta.url));
  const prepare = () => execFileSync(process.execPath, [script, '--manifest', join(dir, 'indexed.json'),
    '--publication-dir', out, '--split-over-mb', '0.000001', '--chunk-mb', '0.000001'], { stdio: 'pipe' });
  const prepared = () => JSON.parse(readFileSync(join(out, 'coverage.json'), 'utf8'));

  beforeAll(async () => {
    const { createSpiceBindings } = await import('cspice-wasm');
    const { buildManifest } = await import('./build-kernel-manifest.mjs');
    dir = mkdtempSync(join(tmpdir(), 'prepare-'));
    out = join(dir, 'out');
    const w = await createSpiceBindings();
    for (const name of ['naif0012.tls', 'cassini-demo.tf', 'cassini-demo.tsc']) w.furnsh(name, new Uint8Array(fixture(name)));
    const t0 = w.str2et('2004-06-29T00:00:00');
    const epochs = new Float64Array([t0, t0 + 3600, t0 + 7200, t0 + 10800]);
    const states = new Float64Array(24);
    for (let i = 0; i < 4; i++) states.set([1, 0, 0, 0, 0, 0], i * 6);
    w.writeSpkType13('struct.bsp', -82999, -82, 'BESSEL_CASSINI_CK', 'STRUCT', 3, epochs, states);
    // Split into a chunk of its own even though it is small: the threshold is set below it.
    const ticks = new Float64Array([t0, t0 + 3600, t0 + 7200, t0 + 10800].map((t) => w.sce2c(-82, t)));
    w.writeCk03('bus.bc', -82000, 'J2000', 'BUS', ticks, new Float64Array(16).map((_, i) => (i % 4 === 0 ? 1 : 0)), null, new Float64Array([ticks[0]]));
    for (const name of ['naif0012.tls', 'cassini-demo.tf', 'cassini-demo.tsc', 'cassini-soi.bsp']) writeFileSync(join(dir, name), fixture(name));
    for (const name of ['struct.bsp', 'bus.bc']) writeFileSync(join(dir, name), w.readKernelBytes(name));
    writeFileSync(join(dir, 'catalog.json'), JSON.stringify({
      name: 'prepare test', version: '1.0',
      spiceKernels: ['naif0012.tls', 'cassini-demo.tf', 'cassini-demo.tsc', 'cassini-soi.bsp', 'struct.bsp', 'bus.bc'],
      items: [],
    }));
    const manifest = await buildManifest(join(dir, 'catalog.json'), { baseline: [] });
    // Everything temporal that can be, so the CK is a candidate for splitting.
    writeFileSync(join(dir, 'indexed.json'), JSON.stringify({
      ...manifest,
      kernels: manifest.kernels.map((k) => (k.kind === 'CK' ? { ...k, residency: 'temporal' } : k)),
    }));
    prepare();
  }, 120_000);

  afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it("keeps each whole file's SPK chains and gives each CK chunk its own structures and base frames", () => {
    const kernels = prepared().kernels;
    expect(kernels.find((k) => k.name === 'struct.bsp').spk).toEqual([expect.objectContaining({ body: -82999, frame: -82000 })]);
    const chunks = kernels.filter((k) => k.preparedFrom === 'bus.bc');
    expect(chunks.map((c) => c.name)).toEqual(['bus.p01.bc']);
    for (const c of chunks) {
      expect(c.ck).toEqual([expect.objectContaining({ id: -82000, references: [1] })]);
      expect(c.structures).toEqual([-82000]);
      expect(c.coverage).toEqual(c.ck[0].windows);
    }
  });

  it('prepares again, rather than reuse, a cache entry written before its facts were recorded', () => {
    // A cache from before #361: chunk facts without base frames, no facts version.
    const indexFile = join(out, '.index.json');
    const index = JSON.parse(readFileSync(indexFile, 'utf8'));
    const entry = index.files['bus.bc'];
    delete entry.factsVersion;
    for (const p of entry.pieces) p.ck = p.ck.map(({ references: _r, ...c }) => c);
    writeFileSync(indexFile, JSON.stringify(index));
    prepare();
    for (const c of prepared().kernels.filter((k) => k.preparedFrom === 'bus.bc')) {
      expect(c.ck).toEqual([expect.objectContaining({ references: [1] })]);
    }
    expect(JSON.parse(readFileSync(indexFile, 'utf8')).files['bus.bc'].factsVersion).toBeGreaterThan(0);
  });

  it('passes the viewer\'s manifest validation', async () => {
    const { parseKernelManifest } = await import('../apps/viewer/src/lib/kernel-residency.ts');
    expect(() => parseKernelManifest(prepared())).not.toThrow();
  });

  it('has every closure fact the facts check asks for, which a manifest from before #361 does not', async () => {
    const { missingFacts } = await import('./check-kernel-manifest-facts.mjs');
    expect(missingFacts(prepared())).toEqual([]);
    const old = { kernels: prepared().kernels.map(({ spk: _s, ck: _c, ...k }) => k) };
    expect(missingFacts(old).map((m) => m.why)).toEqual(expect.arrayContaining(['SPK without spk chains', 'CK without ck structures']));
  });
});
