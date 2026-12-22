import { afterEach, describe, expect, it, vi } from 'vitest';

// Issue #88: an opt-in breadcrumb that survives the reload iOS Safari does
// when it kills the page for memory, reported from the phone itself.

class MemoryStorage {
  private items = new Map<string, string>();
  getItem(key: string): string | null { return this.items.get(key) ?? null; }
  setItem(key: string, value: string): void { this.items.set(key, value); }
  removeItem(key: string): void { this.items.delete(key); }
}

async function page(search: string, store: MemoryStorage) {
  vi.resetModules();
  vi.stubGlobal('location', { search });
  vi.stubGlobal('localStorage', store);
  vi.stubGlobal('window', {});
  return import('./startup-diagnostics');
}

const device = { tier: 'constrained', devicePixelRatio: 3, userAgent: 'iPhone' };

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('startup diagnostics', () => {
  it('records nothing unless asked', async () => {
    const store = new MemoryStorage();
    const diagnostics = await page('?catalog=bennu', store);
    diagnostics.beginStartupRecord('OSIRIS-REx at Bennu', device);
    diagnostics.markStartupStage('kernel furnish');
    expect(diagnostics.startupDiagnosticsEnabled()).toBe(false);
    expect(store.getItem('cosmolabe:startup-diagnostics')).toBeNull();
  });

  it('tells the reloaded page, which may have lost the query, where the killed load stopped', async () => {
    const store = new MemoryStorage();
    const first = await page('?catalog=bennu&diagnostics=startup', store);
    const id = first.beginStartupRecord('OSIRIS-REx at Bennu', device);
    first.noteRenderContext({ renderPixelRatio: 2, drawingBuffer: [750, 1624], context: { antialias: false } }, id);
    first.markStartupStage('kernel furnish', {}, id);
    first.noteGlobeMap({ body: 'Moon', role: 'normalMap', phase: 'uploaded', width: 4096, height: 2048, bytes: 44_739_243 }, id);
    // The browser kills the page here and reloads it without the query.

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const second = await page('', store);
    second.reportPreviousStartup();
    const previous = second.previousStartupRecord()!;
    expect(previous.settled).toBe(false);
    expect(previous.device).toMatchObject({ renderPixelRatio: 2, drawingBuffer: [750, 1624], context: { antialias: false } });
    expect(previous.stages.map(s => s.stage)).toEqual(['load started', 'kernel furnish', 'Moon normalMap 4096×2048 uploaded']);
    expect(previous.residentMapBytes).toBe(44_739_243);
    expect(warn.mock.calls[0][0]).toContain('ended after "Moon normalMap 4096×2048 uploaded" without settling');
    expect((globalThis.window as { __cosmolabeStartupDiagnostics?: unknown }).__cosmolabeStartupDiagnostics).toEqual(previous);

    const report = second.startupReportText(previous);
    expect(report).toContain('rendered at 2, buffer 750×1624');
    expect(report).toContain('"antialias":false');
    expect(report).toContain('Moon normalMap 4096×2048 uploaded (42.7 MiB)');
    // A new load on the reloaded page does not erase what the report shows.
    second.beginStartupRecord('Solar System', device);
    expect(second.previousStartupRecord()!.catalog).toBe('OSIRIS-REx at Bennu');
  });

  it('keeps what happens after settling apart from startup', async () => {
    const store = new MemoryStorage();
    const diagnostics = await page('?diagnostics=startup', store);
    const id = diagnostics.beginStartupRecord('Solar System', device);
    diagnostics.markStartupStage('assets ready', {}, id);
    diagnostics.markStartupSettled(id);
    diagnostics.noteGlobeMap({ body: 'Moon', role: 'baseMap', phase: 'uploaded', bytes: 100 }, id);
    diagnostics.noteGlobeMap({ body: 'Moon', role: 'baseMap', phase: 'released', bytes: 100 }, id);
    const record = diagnostics.currentStartupRecord()!;
    expect(record.stages.map(s => s.stage)).toEqual(['load started', 'assets ready', 'settled']);
    expect(record.later.map(s => s.stage)).toEqual(['Moon baseMap uploaded', 'Moon baseMap released']);
    expect(record.residentMapBytes).toBe(0);
    expect(diagnostics.summarizeStartup(record)).toContain('settled; the last thing it did afterwards was "Moon baseMap released"');
  });

  it('ignores a stale scene that completes after the next load began', async () => {
    const store = new MemoryStorage();
    const diagnostics = await page('?diagnostics=startup', store);
    const stale = diagnostics.beginStartupRecord('Bennu', device);
    diagnostics.beginStartupRecord('Ingenuity', device);
    diagnostics.markStartupStage('assets ready', {}, stale);
    diagnostics.markStartupSettled(stale);
    const record = diagnostics.currentStartupRecord()!;
    expect(record.catalog).toBe('Ingenuity');
    expect(record.settled).toBe(false);
    expect(record.stages.map(s => s.stage)).toEqual(['load started']);
  });

  it('ignores late worker activity from a scene that was replaced', async () => {
    const store = new MemoryStorage();
    const diagnostics = await page('?diagnostics=startup', store);
    const bennu = diagnostics.beginStartupRecord('Bennu', device);
    diagnostics.markStartupStage('trajectory worker started', {}, bennu);
    const cassini = diagnostics.beginStartupRecord('Cassini at Saturn', device);
    // The Bennu worker's idle release fires after the Cassini load began.
    diagnostics.markStartupStage('trajectory worker released', {}, bennu);
    diagnostics.markStartupStage('trajectory worker started', {}, cassini);
    expect(diagnostics.currentStartupRecord()!.stages.map(s => s.stage))
      .toEqual(['load started', 'trajectory worker started']);
  });

  it('reads a record left by an older version without breaking the report', async () => {
    const store = new MemoryStorage();
    // Written before records had an id, a later list, a resident tally or context details.
    store.setItem('cosmolabe:startup-diagnostics', JSON.stringify({
      catalog: 'OSIRIS-REx at Bennu',
      startedAt: '2026-12-01T10:00:00.000Z',
      device: { tier: 'constrained', devicePixelRatio: 3, userAgent: 'iPhone' },
      stages: [{ stage: 'load started', at: 10 }, { stage: 'kernel furnish', at: 900 }, { nonsense: true }],
      settled: false,
    }));
    store.setItem('cosmolabe:startup-diagnostics:on', '1');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const diagnostics = await page('', store);
    diagnostics.reportPreviousStartup();
    const previous = diagnostics.previousStartupRecord()!;
    expect(previous).toMatchObject({ later: [], residentMapBytes: 0, contextLost: false });
    expect(previous.stages.map(s => s.stage)).toEqual(['load started', 'kernel furnish']);
    expect(diagnostics.summarizeStartup(previous)).toContain('kernel furnish');
    expect(diagnostics.startupReportText(previous)).toContain('Catalog: OSIRIS-REx at Bennu');
  });

  it('drops a stored value that is not a record at all', async () => {
    expect((await page('', new MemoryStorage())).normalizeStartupRecord('garbage')).toBeNull();
    const store = new MemoryStorage();
    store.setItem('cosmolabe:startup-diagnostics', '[1,2,3');
    store.setItem('cosmolabe:startup-diagnostics:on', '1');
    const diagnostics = await page('', store);
    expect(diagnostics.previousStartupRecord()).toBeNull();
    const fixed = diagnostics.normalizeStartupRecord({ device: null, stages: 'no' })!;
    expect(diagnostics.startupReportText(fixed)).toContain('an unknown catalog');
  });

  it('stays bounded and keeps the first stage', async () => {
    const store = new MemoryStorage();
    const diagnostics = await page('?diagnostics=startup', store);
    diagnostics.beginStartupRecord('Solar System', device);
    for (let i = 0; i < 100; i++) diagnostics.markStartupStage(`stage ${i}`);
    const record = diagnostics.currentStartupRecord()!;
    expect(record.stages).toHaveLength(40);
    expect(record.stages[0].stage).toBe('load started');
  });

  it('is switched off, and its record cleared, by ?diagnostics=off', async () => {
    const store = new MemoryStorage();
    const on = await page('?diagnostics=startup', store);
    on.beginStartupRecord('Solar System', device);
    const off = await page('?diagnostics=off', store);
    expect(off.startupDiagnosticsEnabled()).toBe(false);
    expect(store.getItem('cosmolabe:startup-diagnostics')).toBeNull();
  });
});
