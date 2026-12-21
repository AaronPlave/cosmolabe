import { afterEach, describe, expect, it, vi } from 'vitest';

// Issue #88: an opt-in breadcrumb that survives the reload iOS Safari does
// when it kills the page for memory.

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
    first.beginStartupRecord('OSIRIS-REx at Bennu', device);
    first.noteRenderPixelRatio(2);
    first.markStartupStage('kernel furnish');
    first.markStartupStage('renderer initialization');
    // The browser kills the page here and reloads it without the query.

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const second = await page('', store);
    second.reportPreviousStartup();
    const previous = second.previousStartupRecord()!;
    expect(previous.settled).toBe(false);
    expect(previous.device.renderPixelRatio).toBe(2);
    expect(previous.stages.map(s => s.stage)).toEqual(['load started', 'kernel furnish', 'renderer initialization']);
    expect(warn.mock.calls[0][0]).toContain('ended after "renderer initialization" without settling');
    expect((globalThis.window as { __cosmolabeStartupDiagnostics?: unknown }).__cosmolabeStartupDiagnostics).toEqual(previous);
  });

  it('stays bounded and keeps the first stage', async () => {
    const store = new MemoryStorage();
    const diagnostics = await page('?diagnostics=startup', store);
    diagnostics.beginStartupRecord('Solar System', device);
    for (let i = 0; i < 100; i++) diagnostics.markStartupStage(`stage ${i}`);
    diagnostics.markStartupSettled();
    const record = diagnostics.previousStartupRecord()!;
    expect(record.stages).toHaveLength(40);
    expect(record.stages[0].stage).toBe('load started');
    expect(record.stages.at(-1)!.stage).toBe('settled');
    expect(record.settled).toBe(true);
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
