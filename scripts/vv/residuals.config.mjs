// Runs chosen vitest files and prints the worst measured value beside every
// numeric bound, so docs/verification-and-validation.md can quote residuals
// instead of tolerances:
//
//   npx vitest run --config scripts/vv/residuals.config.mjs pds-geometry-oracle spice-oracle
import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  test: {
    root: fileURLToPath(new URL('../../', import.meta.url)),
    include: ['packages/*/src/**/*.test.ts'],
    // The default reporter, because the quieter ones drop a passing test's output.
    reporters: ['default'],
    setupFiles: [fileURLToPath(new URL('./residuals.setup.mjs', import.meta.url))],
  },
});
