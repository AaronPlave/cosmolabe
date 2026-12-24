/**
 * Resuming and publishing an archive build only reuse ledger records that
 * still describe the inventory (#486 review): scripts/archive_ledger.py when
 * building, scripts/lib/archive-ledger.mjs when publishing.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

describe('archive build reprocessing', () => {
  // Same size (the inventory's 50 bytes), different content.
  const sourceBytes = Buffer.alloc(50, 'fresh');
  const oldBytes = Buffer.alloc(50, 'older');

  /** Runs build-archive-kernels.py's main() over one native SPK, with SpiceyPy stubbed (native files never reach it). */
  function build({ ledger = [], existing, source = sourceBytes, inventorySha } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'archive-build-'));
    dirs.push(dir);
    const out = join(dir, 'out');
    mkdirSync(join(out, 'native'), { recursive: true });
    mkdirSync(join(dir, 'src'), { recursive: true });
    if (source) writeFileSync(join(dir, 'src', 'lrorg.bsp'), source);
    if (existing) writeFileSync(join(out, 'native', 'lrorg.bsp'), existing);
    const entry = { name: 'lrorg.bsp', url: `file://${join(dir, 'src', 'lrorg.bsp')}`, bytes: 50, kind: 'SPK', family: 'eph', ...(inventorySha ? { sha256: inventorySha } : {}) };
    writeFileSync(join(dir, 'inventory.json'), JSON.stringify({ families: [{ id: 'eph', publish: 'native' }], files: [entry] }));
    if (ledger.length) writeFileSync(join(out, 'ledger.jsonl'), ledger.map((r) => JSON.stringify(typeof r === 'function' ? r(entry) : r)).join('\n') + '\n');
    const program = `import importlib.util, sys, types
sys.path.insert(0, ${JSON.stringify(scripts)})
sys.modules["spiceypy"] = types.ModuleType("spiceypy")
sys.modules["spiceypy"].furnsh = lambda path: None
thin = types.ModuleType("ck_thinning")
thin.reduce_ck = thin.validate = None
sys.modules["ck_thinning"] = thin
spec = importlib.util.spec_from_file_location("build_archive_kernels", ${JSON.stringify(join(scripts, 'build-archive-kernels.py'))})
module = importlib.util.module_from_spec(spec)
sys.modules["build_archive_kernels"] = module
spec.loader.exec_module(module)
sys.argv = ["build", "--inventory", ${JSON.stringify(join(dir, 'inventory.json'))}, "--out-dir", ${JSON.stringify(out)}, "--workers", "1"]
module.main()`;
    const run = spawnSync('python3', ['-I', '-c', program], { encoding: 'utf8' });
    const lines = existsSync(join(out, 'ledger.jsonl')) ? readFileSync(join(out, 'ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
    const output = existsSync(join(out, 'native', 'lrorg.bsp')) ? readFileSync(join(out, 'native', 'lrorg.bsp')) : undefined;
    return { status: run.status, log: run.stdout + run.stderr, ledger: lines, output, entry };
  }
  const record = (url, bytes) => ({ name: 'lrorg.bsp', url, bytes: 50, sha256: sha(bytes), family: 'eph', publish: 'native',
    output: { name: 'lrorg.bsp', bytes: 50, sha256: sha(bytes) } });

  it('resumes an unchanged native file without downloading it again', () => {
    const run = build({ ledger: [(e) => record(e.url, sourceBytes)], existing: sourceBytes, source: null });
    expect(run.status, run.log).toBe(0);
    expect(run.log).toContain('1 done, 0 to process');
    expect(run.ledger).toHaveLength(1);
  });

  it('downloads afresh when the source URL changed, rather than certifying the old same-size bytes', () => {
    const run = build({ ledger: [record('file:///old/lrorg.bsp', oldBytes)], existing: oldBytes });
    expect(run.status, run.log).toBe(0);
    expect(run.log).toContain('reprocessing lrorg.bsp: the source URL changed');
    expect(run.output).toEqual(sourceBytes);
    expect(run.ledger.at(-1)).toMatchObject({ url: run.entry.url, sha256: sha(sourceBytes), output: { sha256: sha(sourceBytes) } });
  });

  it('downloads afresh over a corrupted same-size output', () => {
    const corrupted = Buffer.from(sourceBytes);
    corrupted[3] ^= 1;
    const run = build({ ledger: [(e) => record(e.url, sourceBytes)], existing: corrupted });
    expect(run.status, run.log).toBe(0);
    expect(run.log).toContain('the output file hash differs from the record');
    expect(run.output).toEqual(sourceBytes);
    expect(run.ledger.at(-1).sha256).toBe(sha(sourceBytes));
  });

  it('refuses downloaded bytes that differ from the inventory hash, and keeps none of them', () => {
    const run = build({ inventorySha: sha(oldBytes) });
    expect(run.status).toBe(1);
    expect(run.log).toMatch(/differs from the inventory/);
    expect(run.output).toBeUndefined();
    expect(run.ledger).toEqual([]);
  });

  it('reuses a same-size file already on disk only when the inventory hash proves it', () => {
    const run = build({ existing: sourceBytes, source: null, inventorySha: sha(sourceBytes) });
    expect(run.status, run.log).toBe(0);
    expect(run.ledger.at(-1).sha256).toBe(sha(sourceBytes));
  });
});
