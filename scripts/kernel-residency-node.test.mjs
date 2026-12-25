/**
 * scripts/measure-kernel-residency.mjs and kernel-residency-cassini.test.mjs
 * import the viewer's kernel-residency.ts with Node's own type stripping, which
 * resolves no extensionless relative imports. Keep that module importable
 * there: a value import such as `from './frame-dependencies'` fails with
 * ERR_MODULE_NOT_FOUND (#486 review).
 */
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const residency = fileURLToPath(new URL('../apps/viewer/src/lib/kernel-residency.ts', import.meta.url));

describe('kernel-residency.ts under native Node type stripping', () => {
  it('imports and plans without the viewer bundler', () => {
    const program = `
      const { planResidency, ckKernelWanted, DEFAULT_RESIDENCY_POLICY } = await import(${JSON.stringify(residency)});
      const manifest = { kernels: [
        { order: 0, name: 'a.bc', url: 'a.bc', kind: 'CK', residency: 'temporal', coverage: [[0, 10]], ck: [{ id: -85000 }] },
        { order: 1, name: 'b.bc', url: 'b.bc', kind: 'CK', residency: 'temporal', coverage: [[0, 10]], ck: [{ id: -85020 }] },
      ] };
      const plan = planResidency(manifest, 5, 0, new Set(), { ...DEFAULT_RESIDENCY_POLICY, ckStructures: () => new Set([-85000]) });
      console.log(JSON.stringify({ required: plan.required, wanted: ckKernelWanted(manifest.kernels[1], new Set([-85000])) }));
    `;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', program], { encoding: 'utf8' });
    expect(JSON.parse(out)).toEqual({ required: ['a.bc'], wanted: false });
  });
});
