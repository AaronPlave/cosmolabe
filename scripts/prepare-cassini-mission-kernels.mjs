#!/usr/bin/env node
// Cassini archive inputs and developer-cache defaults for the shared preparer.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepare } from './prepare-streamed-kernels.mjs';

export { readDaf, writeDafSubset, groupSegments, chunkName } from './prepare-streamed-kernels.mjs';

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  prepare({
    archive: { prefix: '../naif/', base: 'https://naif.jpl.nasa.gov/', cache: 'apps/viewer/.naif-cache' },
    manifest: 'apps/viewer/test-catalogs/cassini-mission.kernels.json',
    outputManifest: 'apps/viewer/test-catalogs/cassini-mission.prepared.kernels.json',
    directory: 'apps/viewer/.naif-prepared',
    urlPrefix: '../naif-prepared/',
    splitOverMb: '24',
  }).catch((err) => { console.error(err); process.exitCode = 1; });
}
