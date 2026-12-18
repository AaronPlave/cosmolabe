// Bundles the embeddable workspace's public declarations, one file per
// package entry: hosts install only this package, so types from the workspace
// packages are inlined, not imported. The entries are built together so the
// declarations they share (`HostData` with its private brand, say) live in
// one chunk and mean the same type whichever entry a host imports them from.
import { dts } from 'rollup-plugin-dts';

export default {
  input: {
    cosmolabe: 'src/embed-types.ts',
    'imagery-providers': 'src/imagery-providers/public-types.ts',
    'renderer-plugins': 'src/renderer-plugins/public-types.ts',
  },
  output: { dir: 'dist-embed', format: 'es', entryFileNames: '[name].d.ts', chunkFileNames: 'types/[name]-[hash].d.ts' },
  plugins: [dts({ includeExternal: ['@cosmolabe/core', '@cosmolabe/control', '@cosmolabe/interop'], tsconfig: 'tsconfig.json' })],
};
