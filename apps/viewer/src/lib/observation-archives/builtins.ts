import type { UniverseRenderer } from '@cosmolabe/three';
import type { ObservationArchiveProvider } from '../../embed-api';
import { cassiniIssProvider } from './cassini-iss';
import { lrocProvider } from './lroc';

const providers = [cassiniIssProvider, lrocProvider];

export function defaultObservationProviders(renderer: UniverseRenderer | null): readonly ObservationArchiveProvider[] {
  return renderer ? providers.flatMap(register => register(renderer) ?? []) : [];
}
