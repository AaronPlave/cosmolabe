import type { UniverseRenderer } from '@cosmolabe/three';
import type { ObservationArchiveProvider } from '../../embed-api';
import { cassiniIssProvider } from './cassini-iss';
import { lrocProvider } from './lroc';

export interface ObservationProviderOptions {
  /** Refined-pointing source manifests (absolute URLs) by target body. */
  readonly refinedPointing?: readonly { readonly target: string; readonly manifest: string }[];
}

const providers = new Map<string, (renderer: UniverseRenderer, options: ObservationProviderOptions) => ObservationArchiveProvider | undefined>([
  ['opus:cassini-iss', cassiniIssProvider],
  ['ode:lro-lroc-nac', lrocProvider],
]);
const registered = new WeakMap<UniverseRenderer, readonly ObservationArchiveProvider[]>();

export function configureObservationProviders(renderer: UniverseRenderer, keys: unknown): void {
  if (!Array.isArray(keys)) return;
  const entries = new Map<string, ObservationProviderOptions>();
  for (const key of keys) {
    const id = typeof key === 'string' ? key : typeof key?.id === 'string' ? key.id : undefined;
    if (!id || entries.has(id)) continue;
    const refined = typeof key === 'object' && Array.isArray(key.refinedPointing)
      ? key.refinedPointing.filter((source: unknown): source is { target: string; manifest: string } =>
        typeof (source as { target?: unknown })?.target === 'string' && typeof (source as { manifest?: unknown }).manifest === 'string')
      : undefined;
    entries.set(id, refined?.length ? { refinedPointing: refined } : {});
  }
  registered.set(renderer, [...entries].flatMap(([id, options]) => providers.get(id)?.(renderer, options) ?? []));
}

export function defaultObservationProviders(renderer: UniverseRenderer | null): readonly ObservationArchiveProvider[] {
  return renderer ? registered.get(renderer) ?? [] : [];
}
