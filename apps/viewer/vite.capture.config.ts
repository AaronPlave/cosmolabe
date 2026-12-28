/**
 * The page `scripts/capture.mjs` drives (docs/capture.md): `capture.html` over
 * the embeddable workspace, in its own directory so that neither the site nor
 * the published package carries it.
 */
import { defineConfig, mergeConfig } from 'vite';
import { execFileSync } from 'node:child_process';
import path from 'path';
import embed from './vite.embed.config';

/** Which commit the page was built from, for the JSON beside each picture. */
function buildRecord() {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: __dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  let commit: string | null = null, modified: boolean | null = null;
  try {
    commit = git('rev-parse', 'HEAD');
    modified = git('status', '--porcelain', '--untracked-files=no') !== '';
  } catch { /* not a git checkout */ }
  return JSON.stringify({ commit, modified });
}

const { rollupOptions: _entries, ...build } = embed.build!;

export default mergeConfig({ ...embed, build }, defineConfig({
  plugins: [{
    name: 'capture-build-record',
    generateBundle() { this.emitFile({ type: 'asset', fileName: 'build.json', source: buildRecord() }); },
  }],
  build: {
    outDir: 'dist-capture',
    rollupOptions: { input: path.resolve(__dirname, 'capture.html') },
  },
}));
