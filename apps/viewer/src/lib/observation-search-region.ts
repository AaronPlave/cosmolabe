import type { UniverseRenderer } from '@cosmolabe/three';
import type { ObservationArchiveQuery } from '../embed-api';

type Region = NonNullable<ObservationArchiveQuery['region']>;
export interface ViewPoint { x: number; y: number }

const longitude = (deg: number) => ((deg % 360) + 360) % 360;

export function surfaceSearchRegion(renderer: UniverseRenderer, target: string, corners?: readonly ViewPoint[]): Region | undefined {
  const [a, b] = corners ?? [];
  const mix = (a: number, b: number, f: number) => a + f * (b - a);
  const samples = a && !b ? [a] : [0, 0.25, 0.5, 0.75, 1].flatMap(u =>
    [0, 0.25, 0.5, 0.75, 1].map(v => ({ x: mix(a?.x ?? -0.98, b?.x ?? 0.98, u), y: mix(a?.y ?? -0.98, b?.y ?? 0.98, v) })));
  const { width, height } = renderer.renderer.domElement.getBoundingClientRect();
  const surface = samples.flatMap(({ x, y }) => {
    const hit = renderer.pickScene((x + 1) * width / 2, (1 - y) * height / 2, 'probe', { renderedOnly: true });
    if (hit?.kind !== 'surface' || hit.point.bodyName !== target) return [];
    const [xKm, yKm, zKm] = hit.point.bodyFixedPositionKm;
    return [{ lon: longitude(Math.atan2(yKm, xKm) * 180 / Math.PI),
      lat: Math.atan2(zKm, Math.hypot(xKm, yKm)) * 180 / Math.PI }];
  });
  if (!surface.length) return;
  const sorted = surface.map(p => p.lon).sort((a, b) => a - b);
  const span = sorted.reduce((largest, value, i) => {
    const next = sorted[i + 1] ?? sorted[0]! + 360;
    return next - value > largest.gap ? { gap: next - value, west: next, east: value } : largest;
  }, { gap: 0, west: 0, east: 360 });
  const pad = a && !b ? 0.4 : surface.length <= 2 ? 1 : 0.2;
  let south = Math.max(-90, Math.min(...surface.map(p => p.lat)) - pad);
  let north = Math.min(90, Math.max(...surface.map(p => p.lat)) + pad);
  if (south === -90 || north === 90 || span.gap < 180) {
    if (span.gap < 180) {
      if (south < -60) south = -90;
      if (north > 60) north = 90;
    }
    return { west: 0, east: 360, south, north };
  }
  return { west: longitude(span.west - pad), east: longitude(span.east + pad), south, north };
}
