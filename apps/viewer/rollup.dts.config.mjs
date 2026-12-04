// Bundles the embeddable workspace's public declarations into one
// self-contained `dist-embed/cosmolabe.d.ts`: hosts install only this
// package, so types from the workspace packages are inlined, not imported.
import { dts } from 'rollup-plugin-dts';

export default [
  ['src/embed-types.ts', 'cosmolabe'],
  ['src/imagery-providers/public-types.ts', 'imagery-providers'],
].map(([input, name]) => ({
  input,
  output: { file: `dist-embed/${name}.d.ts`, format: 'es' },
  plugins: [dts({ includeExternal: ['@cosmolabe/core', '@cosmolabe/control', '@cosmolabe/interop'], tsconfig: 'tsconfig.json' })],
}));
