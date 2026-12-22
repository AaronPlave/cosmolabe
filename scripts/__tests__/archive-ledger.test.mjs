/**
 * Resuming and publishing an archive build only reuse ledger records that
 * still describe the inventory (#486 review): scripts/archive_ledger.py when
 * building, scripts/lib/archive-ledger.mjs when publishing.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ledgerMismatch, REDUCER_VERSION } from '../lib/archive-ledger.mjs';

const scripts = fileURLToPath(new URL('../', import.meta.url));
const dirs = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

const families = [{ id: 'bus', publish: 'thinned', thinArcsec: 10 }, { id: 'eph', publish: 'native' }];
const bus = { name: 'lrosc_2009.bc', url: 'https://naif.example/ck/lrosc_2009.bc', bytes: 1000, kind: 'CK', family: 'bus' };
const eph = { name: 'lrorg_2009.bsp', url: 'https://naif.example/spk/lrorg_2009.bsp', bytes: 50, kind: 'SPK', family: 'eph' };
const derived = Buffer.from('derived bytes');
const native = Buffer.from('n'.repeat(50));
const busRecord = { name: bus.name, url: bus.url, bytes: 1000, sha256: 'a'.repeat(64), family: 'bus', publish: 'thinned', toleranceArcsec: 10,
  reducer: REDUCER_VERSION, valid: true, output: { name: 'lrosc_2009.thin10as.bc', bytes: derived.length, sha256: sha(derived) } };
const ephRecord = { name: eph.name, url: eph.url, bytes: 50, sha256: sha(native), family: 'eph', publish: 'native',
  output: { name: eph.name, bytes: 50, sha256: sha(native) } };

/** Python's verdict: { done: [names], stale: { name: reason } } for a ledger over an output directory. */
function pythonReuse(inventory, records, files = { 'derived/lrosc_2009.thin10as.bc': derived, [`native/${eph.name}`]: native }) {
  const dir = mkdtempSync(join(tmpdir(), 'archive-ledger-'));
  dirs.push(dir);
  for (const [path, bytes] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), bytes);
  }
  const program = `import json, sys
sys.path.insert(0, ${JSON.stringify(scripts)})
from archive_ledger import reusable
args = json.load(sys.stdin)
done, stale = reusable([json.dumps(r) for r in args["records"]], args["inventory"], args["dir"])
print(json.dumps({"done": sorted(done), "stale": stale}))`;
  return JSON.parse(execFileSync('python3', ['-I', '-c', program], { input: JSON.stringify({ inventory, records, dir }), encoding: 'utf8' }));
}

const inventory = (patch = {}) => ({ families: patch.families ?? families, files: [{ ...bus, ...patch.bus }, eph] });

describe('archive ledger reuse', () => {
  it('reuses unchanged records on resume, including records from before the reducer version', () => {
    expect(pythonReuse(inventory(), [busRecord, ephRecord])).toEqual({ done: [eph.name, bus.name].sort(), stale: {} });
    const { reducer: _, ...legacy } = busRecord;
    expect(pythonReuse(inventory(), [legacy, ephRecord]).done).toContain(bus.name);
    expect(ledgerMismatch(legacy, bus, families[0])).toBeNull();
    expect(ledgerMismatch(ephRecord, eph, families[1])).toBeNull();
  });

  it('reprocesses a derivative whose tolerance policy changed', () => {
    const changed = [{ id: 'bus', publish: 'thinned', thinArcsec: 5 }, families[1]];
    const verdict = pythonReuse(inventory({ families: changed }), [busRecord, ephRecord]);
    expect(verdict.done).toEqual([eph.name]);
    expect(verdict.stale[bus.name]).toMatch(/tolerance changed \(10 to 5 arcsec\)/);
    expect(ledgerMismatch(busRecord, bus, changed[0])).toMatch(/tolerance changed/);
  });

  it('reprocesses a file whose source changed upstream', () => {
    const moved = { url: 'https://naif.example/ck/lrosc_2009_v2.bc' };
    expect(pythonReuse(inventory({ bus: moved }), [busRecord, ephRecord]).stale[bus.name]).toBe('the source URL changed');
    expect(pythonReuse(inventory({ bus: { bytes: 1001 } }), [busRecord, ephRecord]).stale[bus.name]).toBe('the source size changed');
    expect(pythonReuse(inventory({ bus: { sha256: 'b'.repeat(64) } }), [busRecord, ephRecord]).stale[bus.name]).toBe('the source hash changed');
    expect(ledgerMismatch(busRecord, { ...bus, ...moved }, families[0])).toBe('the source URL changed');
  });

  it('reprocesses a file whose output on disk is not the recorded one, and lets the newest line win', () => {
    const altered = pythonReuse(inventory(), [busRecord, ephRecord],
      { 'derived/lrosc_2009.thin10as.bc': Buffer.from('other bytes!!'), [`native/${eph.name}`]: native });
    expect(altered.stale[bus.name]).toBe('the output file hash differs from the record');
    const missing = pythonReuse(inventory(), [busRecord, ephRecord], { [`native/${eph.name}`]: native });
    expect(missing.stale[bus.name]).toBe('the output file is missing');
    const newer = { ...busRecord, valid: false };
    expect(pythonReuse(inventory(), [busRecord, newer, ephRecord]).stale[bus.name]).toBe('the recorded output failed validation');
  });

  it('agrees with the publication check on a newer reducer', () => {
    const future = { ...busRecord, reducer: REDUCER_VERSION + 1 };
    expect(ledgerMismatch(future, bus, families[0])).toMatch(/reducer changed/);
    expect(pythonReuse(inventory(), [future, ephRecord]).stale[bus.name]).toMatch(/reducer changed/);
  });
});
