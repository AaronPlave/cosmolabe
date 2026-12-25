#!/usr/bin/env node
/**
 * Does a kernel manifest carry the facts a search's frame closure needs (#361)?
 *
 *   node scripts/check-kernel-manifest-facts.mjs <coverage.json path or https URL>
 *
 * Every SPK entry needs its `spk` chains, each with center, frame and
 * windows, and every CK entry its `ck` structures with `refs` (`references`
 * in this branch's first builds). An entry without them, or of a kind the viewer
 * does not know, makes the closure select every attitude kernel that can reach
 * a search's window: still correct, but a far larger working set, which the
 * analysis memory limit can then refuse. Prints a summary and every entry that
 * falls short; exits 1 if any does. Use it on a rebuilt manifest before
 * publishing, and on the published `coverage.json` before pinning it.
 */
import { readFileSync } from 'node:fs';

const KNOWN = new Set(['SPK', 'CK', 'BPCK', 'LSK', 'FK', 'SCLK', 'IK', 'PCK', 'MK', 'DSK', 'EK']);

/** The entries of `manifest` that lack closure facts, with why. */
export function missingFacts(manifest) {
  const missing = [];
  for (const k of manifest.kernels ?? []) {
    if (!KNOWN.has(k.kind)) missing.push({ name: k.name, why: `unknown kind ${JSON.stringify(k.kind)}` });
    else if (k.kind === 'SPK' && !Array.isArray(k.spk)) missing.push({ name: k.name, why: 'SPK without spk chains' });
    else if (k.kind === 'SPK' && k.spk.some((c) => !Number.isInteger(c.center) || !Number.isInteger(c.frame) || !Array.isArray(c.windows))) {
      missing.push({ name: k.name, why: 'SPK chains without center, frame or windows' });
    }
    else if (k.kind === 'CK' && !Array.isArray(k.ck)) missing.push({ name: k.name, why: 'CK without ck structures' });
    else if (k.kind === 'CK' && k.ck.some((c) => !Array.isArray(c.refs ?? c.references))) {
      missing.push({ name: k.name, why: 'CK structures without refs' });
    }
  }
  return missing;
}

async function read(source) {
  if (/^https:\/\//.test(source)) {
    const res = await fetch(source);
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${source}`);
    return res.json();
  }
  return JSON.parse(readFileSync(source, 'utf8'));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const source = process.argv[2];
  if (!source) {
    console.error('usage: node scripts/check-kernel-manifest-facts.mjs <coverage.json path or https URL>');
    process.exit(2);
  }
  const manifest = await read(source);
  const count = (kind) => manifest.kernels.filter((k) => k.kind === kind).length;
  const missing = missingFacts(manifest);
  console.log(`${manifest.kernels.length} entries: ${count('SPK')} SPK, ${count('CK')} CK; ${missing.length} without closure facts`);
  for (const m of missing.slice(0, 50)) console.log(`  ${m.name}: ${m.why}`);
  if (missing.length > 50) console.log(`  ... and ${missing.length - 50} more`);
  process.exit(missing.length ? 1 : 0);
}
