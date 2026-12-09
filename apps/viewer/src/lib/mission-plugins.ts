/**
 * The host's trusted, built-in mission plugins (#296).
 *
 * Every `packages/mission-<name>/src/registration.ts` in this repository is
 * discovered here at build time and offered to each scene the viewer loads;
 * `installMissionPlugins` installs only the ones whose `appliesTo` accepts the
 * loaded scene. Nothing here names a mission, and a catalog never names or
 * loads code: it is data the plugin looks at. A host that does not include a
 * mission package still loads the same catalog as ordinary data.
 */
import type { Universe } from '@cosmolabe/core';
import { installMissionPlugins, type MissionPluginRegistration, type ImageryProvider, type RendererPlugin, type UniverseRenderer } from '@cosmolabe/three';
import type { RendererPluginRegistration } from '../embed-api';

const discovered = import.meta.glob<{ default: MissionPluginRegistration }>(
  '../../../../packages/mission-*/src/registration.ts',
  { eager: true },
);

const builtIn: readonly MissionPluginRegistration[] = Object.values(discovered).map((module) => module.default);

/**
 * Install the trusted plugins that apply to this scene on its renderer: the
 * built-in mission plugins, then the host's (imagery providers and
 * `rendererPlugins`). One pass, so ids are unique across both: a host
 * registration whose id is taken is ignored. Returns the ids installed.
 */
export function installScenePlugins(
  renderer: Pick<UniverseRenderer, 'use'>,
  universe: Universe,
  hostRegistrations: readonly MissionPluginRegistration[] = [],
  builtInRegistrations: readonly MissionPluginRegistration[] = builtIn,
): string[] {
  return installMissionPlugins(renderer, universe, [...builtInRegistrations, ...hostRegistrations]);
}

/** Offer a trusted provider through the renderer's existing scene lifecycle. */
export function imageryProviderRegistration(
  id: string,
  createProvider: () => ImageryProvider,
  appliesTo: MissionPluginRegistration['appliesTo'] = () => true,
): MissionPluginRegistration {
  return {
    id: `imagery-${id}`,
    appliesTo,
    create() {
      let unregister: (() => void) | undefined;
      return {
        name: `Imagery provider ${id}`,
        onSceneSetup(context) { unregister ??= context.registerImageryProvider(createProvider()); },
        dispose() { unregister?.(); unregister = undefined; },
      };
    },
  };
}

/**
 * A host's registration (`MountOptions.rendererPlugins`) through the same
 * scene lifecycle as the built-in ones. The registration sees only whether the
 * scene has a body, not the universe itself.
 */
export function hostRendererPluginRegistration(registration: RendererPluginRegistration): MissionPluginRegistration {
  return {
    id: registration?.id,
    appliesTo: (universe) => registration.appliesTo?.({ hasBody: (name) => !!universe.getBody(name) }) ?? true,
    // The packaged types leave the plugin's context opaque; the renderer gives it the real one.
    create: () => registration.create() as RendererPlugin,
  };
}
