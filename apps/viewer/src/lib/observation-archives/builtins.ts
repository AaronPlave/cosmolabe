import type { UniverseRenderer } from '@cosmolabe/three';
import type { ObservationArchiveProvider } from '../../embed-api';
import { cassiniIssProvider } from './cassini-iss';
import { lrocProvider } from './lroc';

const providers = new Map([
  ['opus:cassini-iss', cassiniIssProvider],
  ['ode:lro-lroc-nac', lrocProvider],
]);
const registered = new WeakMap<UniverseRenderer, readonly ObservationArchiveProvider[]>();

export function configureObservationProviders(renderer: UniverseRenderer, keys: unknown): void {
  if (!Array.isArray(keys)) return;
  registered.set(renderer, [...new Set(keys)].flatMap(key => providers.get(key)?.(renderer) ?? []));
}

export function defaultObservationProviders(renderer: UniverseRenderer | null): readonly ObservationArchiveProvider[] {
  return renderer ? registered.get(renderer) ?? [] : [];
}
