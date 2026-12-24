/**
 * Whether a build-archive-kernels ledger record still describes the current
 * inventory entry (#486 review). The same rules as scripts/archive_ledger.py,
 * which decides reuse when building: same source (URL, size and, where the
 * inventory records one, hash), publication mode, tolerance, output name and
 * reducer version. Records without a reducer version predate it and are
 * accepted when everything else matches.
 */
export const REDUCER_VERSION = 1;

export function derivedName(name, family) {
  const dot = name.lastIndexOf('.');
  const tag = !family.thinArcsec ? 'merged' : `thin${family.thinArcsec}as`;
  return `${name.slice(0, dot)}.${tag}.${name.slice(dot + 1)}`;
}

/** Publication mode, tolerance and output name the current policy gives `entry`. */
export function expectedRecord(entry, family) {
  if (!family || family.publish === 'native') return { publish: 'native', toleranceArcsec: 0, output: entry.name };
  const tolerance = family.thinArcsec || 0;
  return { publish: tolerance ? 'thinned' : 'merged', toleranceArcsec: tolerance, output: derivedName(entry.name, family) };
}

/** Why `rec` no longer describes `entry` under the current policy; null when it does. */
export function ledgerMismatch(rec, entry, family) {
  if (rec.valid === false) return 'the recorded output failed validation';
  if (rec.url !== entry.url) return 'the source URL changed';
  if (rec.bytes !== entry.bytes) return 'the source size changed';
  if (entry.sha256 && rec.sha256 !== entry.sha256) return 'the source hash changed';
  const want = expectedRecord(entry, family);
  if (rec.publish !== want.publish) return `the publication mode changed (${rec.publish} to ${want.publish})`;
  if (want.publish !== 'native') {
    if ((rec.toleranceArcsec || 0) !== want.toleranceArcsec) {
      return `the reduction tolerance changed (${rec.toleranceArcsec || 0} to ${want.toleranceArcsec} arcsec)`;
    }
    if (rec.reducer !== undefined && rec.reducer !== null && rec.reducer !== REDUCER_VERSION) {
      return `the reducer changed (version ${rec.reducer} to ${REDUCER_VERSION})`;
    }
  }
  if (rec.output?.name !== want.output) return 'the output name changed';
  return null;
}
