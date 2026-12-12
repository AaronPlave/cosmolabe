import { expect, it, vi } from 'vitest';
import type { HeritageSpice } from '@cosmolabe/frames';
import { readStreamingConfig } from './kernel-streaming';
import { guardStreamedAttitude, viewpointNeedsAttitude } from './streamed-attitude';

it('gates configured frame consumers while a higher-priority kernel is pending', () => {
  const config = readStreamingConfig({ kernelStreaming: { manifest: 'coverage.json',
    attitude: { frames: ['camera_tracker'], framePrefixes: ['Lro_'], bodies: ['LRO'] } } },
  'https://example.test/scenes/lro.json', () => 0)!;
  const query = vi.fn(() => 'native result');
  const spice = Object.fromEntries(
    ['pxform', 'sxform', 'spkpos', 'spkezr', 'sincpt', 'ilumin', 'subpnt', 'subslr'].map((key) => [key, query]),
  ) as unknown as HeritageSpice;
  let ready = false;
  guardStreamedAttitude(spice, config.attitude, () => ready ? 'ready' : 'pending');
  expect(spice.spkezr('-85', 0, 'J2000', 'NONE', '301')).toBe('native result');
  expect(() => spice.pxform('LRO_SC_BUS', 'J2000', 0)).toThrow(/loading/);
  expect(() => spice.sxform('J2000', 'camera_tracker', 0)).toThrow(/loading/);
  expect(() => spice.sincpt('ELLIPSOID', '301', 0, 'IAU_MOON', 'NONE', '-85', 'LRO_CAMERA', [0, 0, 1])).toThrow(/loading/);
  expect(query).toHaveBeenCalledOnce();
  ready = true;
  expect(spice.pxform('LRO_SC_BUS', 'J2000', 0)).toBe('native result');

  expect(viewpointNeedsAttitude(config.attitude, { name: 'Orbit', center: 'LRO', frame: 'J2000', longitude: 0 })).toBe(false);
  expect(viewpointNeedsAttitude(config.attitude, { name: 'Body-fixed', center: 'LRO', longitude: 0 })).toBe(true);
  expect(viewpointNeedsAttitude(config.attitude, { name: 'Boresight', center: 'LRO',
    from: { kind: 'axis', axis: '+Z', frame: 'camera_tracker' } })).toBe(true);
});
