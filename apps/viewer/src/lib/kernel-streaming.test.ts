import { describe, expect, it } from 'vitest';
import { parseDuration, readStreamingConfig } from './kernel-streaming';

describe('kernelStreaming catalog block', () => {
  it('reads durations', () => {
    expect(parseDuration('10d')).toBe(864_000);
    expect(parseDuration('1y')).toBe(365.25 * 86_400);
    expect(parseDuration(42)).toBe(42);
    expect(() => parseDuration('soon')).toThrow(/duration/);
  });

  it('resolves the manifest against the catalog and reads trajectory windows', () => {
    const cfg = readStreamingConfig(
      { kernelStreaming: { manifest: 'm.kernels.json', trajectoryWindows: [{ until: 'T', before: '1y', after: '1d' }, { before: '10d' }] } },
      'http://x/test-catalogs/c.json',
      () => 100,
    )!;
    expect(cfg.manifestUrl).toBe('http://x/test-catalogs/m.kernels.json');
    expect(cfg.trajectoryWindows).toEqual([
      { from: undefined, until: 100, before: 365.25 * 86_400, after: 86_400 },
      { from: undefined, until: undefined, before: 864_000, after: 0 },
    ]);
  });

  it('leaves catalogs without the block eager', () => {
    expect(readStreamingConfig({ name: 'x' }, 'http://x/c.json', () => 0)).toBeNull();
  });
});
