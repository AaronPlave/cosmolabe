import { describe, expect, it, vi } from 'vitest';
import { Body, FixedPointTrajectory, Universe } from '@cosmolabe/core';
import { installMissionPlugins, type RendererPlugin } from '@cosmolabe/three';
import { hostRendererPluginRegistration } from '../mission-plugins';
import type { RendererPluginRegistration } from '../../embed-api';

const universe = new Universe();
universe.addBody(new Body({ name: 'SC', trajectory: new FixedPointTrajectory([0, 0, 0]) }));
const install = (registrations: RendererPluginRegistration[]) => {
  const used: RendererPlugin[] = [];
  const ids = installMissionPlugins({ use: (p) => { used.push(p); } }, universe, registrations.map(hostRendererPluginRegistration));
  return { ids, used };
};

describe('host renderer plugin registrations', () => {
  it('apply to every scene by default, or where the scene has the bodies they ask about', () => {
    const { ids } = install([
      { id: 'any', create: () => ({ name: 'any' }) },
      { id: 'has-sc', appliesTo: (s) => s.hasBody('SC'), create: () => ({ name: 'sc' }) },
      { id: 'has-other', appliesTo: (s) => s.hasBody('Other'), create: () => ({ name: 'other' }) },
    ]);
    expect(ids).toEqual(['any', 'has-sc']);
  });

  it('a throwing or malformed registration disables only itself', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { ids } = install([
      { id: 'boom', create: () => { throw new Error('nope'); } },
      { id: 'bad-applies', appliesTo: 'yes' as never, create: () => ({ name: 'x' }) },
      null as never,
      { id: 'ok', create: () => ({ name: 'ok' }) },
    ]);
    expect(ids).toEqual(['ok']);
    expect(warn).toHaveBeenCalledTimes(3);
    warn.mockRestore();
  });
});
