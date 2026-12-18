import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { Body, FixedPointTrajectory, HostDataAdapter, Universe, type ContactWindow } from '@cosmolabe/core';
import type { CommLinkPlugin, RendererContext } from '@cosmolabe/three';
import { createCommLinkRegistration } from './comm-links';

const adapter = new HostDataAdapter('host');
const supply = (windows: readonly ContactWindow[], validity?: { startEt: number; endEt: number }) =>
  adapter.supply(windows, { id: 'contacts', kind: 'analysis', classification: 'authoritative', validity });
const contact = { spacecraft: 'SC', station: 'DSS-14', startEt: 10, endEt: 20 };

/** A scene with both endpoints, and the context members CommLinkPlugin uses. */
function scene(bodies = ['SC', 'DSS-14']) {
  const universe = new Universe();
  bodies.forEach((name, i) => universe.addBody(new Body({ name, trajectory: new FixedPointTrajectory([i * 4 - 2, 0, 0]) })));
  const meshes = new Map(bodies.map(name => {
    const mesh = new THREE.Object3D();
    mesh.position.fromArray(universe.absolutePositionOf(name, 0));
    return [name, mesh];
  }));
  const three = new THREE.Scene();
  const ctx = { scene: three, universe, getBodyMesh: (name: string) => meshes.get(name) } as unknown as RendererContext;
  const lines = () => three.children.filter((c): c is THREE.Line => c instanceof THREE.Line);
  return { ctx, lines };
}
const install = (registration: ReturnType<typeof createCommLinkRegistration>, ctx: RendererContext) => {
  const plugin = registration.create() as CommLinkPlugin;
  plugin.onSceneSetup(ctx);
  return plugin;
};

describe('createCommLinkRegistration', () => {
  it('draws the latest supply in each fresh scene, and the current scene follows updates', () => {
    const registration = createCommLinkRegistration();
    registration.setContactWindows(supply([contact]));
    const first = scene();
    const a = install(registration, first.ctx);
    a.onBeforeRender(15, first.ctx);
    expect(first.lines().map(l => l.visible)).toEqual([true]);

    // The scene is replaced: the old plugin goes, a new one gets the same state.
    a.dispose();
    const second = scene();
    const b = install(registration, second.ctx);
    expect(b).not.toBe(a);
    b.onBeforeRender(15, second.ctx);
    expect(second.lines().map(l => l.visible)).toEqual([true]);

    registration.setContactWindows(undefined);
    expect(second.lines()).toEqual([]);
  });

  it('never falls back to line of sight: an empty supply draws nothing', () => {
    const registration = createCommLinkRegistration();
    registration.setContactWindows(supply([]));
    const { ctx, lines } = scene();
    install(registration, ctx).onBeforeRender(15, ctx);
    expect(lines()).toEqual([]);
  });

  it('hides a link outside its window or the supply\'s validity, or with an endpoint missing', () => {
    const registration = createCommLinkRegistration();
    registration.setContactWindows(supply([contact], { startEt: 0, endEt: 12 }));
    const { ctx, lines } = scene();
    const plugin = install(registration, ctx);
    const visibleAt = (et: number) => { plugin.onBeforeRender(et, ctx); return lines()[0].visible; };
    expect([visibleAt(5), visibleAt(11), visibleAt(15), visibleAt(25)]).toEqual([false, true, false, false]);

    const partial = scene(['SC']);
    install(registration, partial.ctx).onBeforeRender(11, partial.ctx);
    expect(partial.lines()[0].visible).toBe(false);
  });

  it('refuses an invalid window and keeps what it had', () => {
    const registration = createCommLinkRegistration();
    registration.setContactWindows(supply([contact]));
    expect(() => registration.setContactWindows(supply([{ ...contact, endEt: 5 }]))).toThrow('Invalid contact window');
    const { ctx, lines } = scene();
    install(registration, ctx).onBeforeRender(15, ctx);
    expect(lines().map(l => l.visible)).toEqual([true]);
  });

  it('keeps its own copy: later changes to the host\'s objects reach neither this scene nor the next', () => {
    const registration = createCommLinkRegistration();
    const windows = [{ ...contact }];
    const validity = { startEt: 0, endEt: 30 };
    registration.setContactWindows(supply(windows, validity));
    const first = scene();
    const a = install(registration, first.ctx);
    windows[0].endEt = 12;
    windows.push({ ...contact, startEt: 0, endEt: 1e9 });
    validity.endEt = 12;
    a.onBeforeRender(15, first.ctx);
    expect(first.lines().map(l => l.visible)).toEqual([true]);
    a.dispose();
    const second = scene();
    install(registration, second.ctx).onBeforeRender(15, second.ctx);
    expect(second.lines().map(l => l.visible)).toEqual([true]);
  });

  it('refuses invalid validity bounds and keeps what it had', () => {
    const registration = createCommLinkRegistration();
    registration.setContactWindows(supply([contact]));
    const { ctx, lines } = scene();
    const plugin = install(registration, ctx);
    expect(() => registration.setContactWindows(supply([contact], { startEt: 20, endEt: 10 }))).toThrow('Invalid contact validity');
    plugin.onBeforeRender(15, ctx);
    expect(lines().map(l => l.visible)).toEqual([true]);
  });
});
