/**
 * Catalog participants to SPICE names, for event searches.
 *
 * A search names bodies twice: in the calls its provider makes, and in the
 * dependencies its kernel plan is decided from (#361). Both go through
 * {@link searchSpiceName}, so they can never mean different objects.
 */
import { SpiceTrajectory, type AngleMeasurement, type Body, type EtInterval, type GeometryFinderProvider } from '@cosmolabe/core';
import { streamedSpiceName } from './streamed-names';

/**
 * The name SPICE should be given for a catalog body.
 *
 * The finder's form, its results and the 3D highlight all speak catalog display
 * names, but a display name is not a SPICE name: the Psyche frames kernel maps
 * `PSYCHE` to the asteroid (2000016) while the catalog's "Psyche" is the
 * spacecraft (-255), so passing the name through silently measured the wrong
 * object. The catalog already says which SPICE object a body is — its `naifId`,
 * or the target of its SPICE trajectory — and only a body that says neither
 * falls back to its name.
 */
export function spiceNameForBody(
  body: { naifId?: number; trajectory?: unknown } | undefined,
  name: string,
): string {
  if (body?.naifId != null) return String(body.naifId);
  if (body?.trajectory instanceof SpiceTrajectory) return body.trajectory.spiceTarget;
  return name;
}

/** A streamed worker can only recover a catalog participant from its actual SPICE source. */
export { streamedSpiceName };

/**
 * A provider that takes catalog display names and hands SPICE the bodies they
 * mean. Only body arguments are translated; frames and shapes pass untouched.
 */
export function withSpiceNames(
  provider: GeometryFinderProvider,
  toSpice: (name: string) => string,
): GeometryFinderProvider {
  const range = provider.range;
  const altitude = provider.altitude;
  const angle = provider.angle;
  return {
    gfdist: (target, abcorr, observer, ...rest) =>
      provider.gfdist(toSpice(target), abcorr, toSpice(observer), ...rest),
    gfsep: (t1, s1, f1, t2, s2, f2, abcorr, observer, ...rest) =>
      provider.gfsep(toSpice(t1), s1, f1, toSpice(t2), s2, f2, abcorr, toSpice(observer), ...rest),
    ...(provider.gfpa
      ? { gfpa: (target: string, illuminator: string, abcorr: string, observer: string, relate: string, refval: number,
          adjust: number, step: number, cnfine: EtInterval[], onProgress?: (fraction: number) => void) =>
          provider.gfpa!(toSpice(target), toSpice(illuminator), abcorr, toSpice(observer), relate, refval, adjust, step, cnfine, onProgress) }
      : {}),
    gfoclt: (occtyp, front, fshape, fframe, back, bshape, bframe, abcorr, observer, ...rest) =>
      provider.gfoclt(occtyp, toSpice(front), fshape, fframe, toSpice(back), bshape, bframe, abcorr, toSpice(observer), ...rest),
    gfposc: (target, frame, abcorr, observer, ...rest) =>
      provider.gfposc(toSpice(target), frame, abcorr, toSpice(observer), ...rest),
    ...(range
      ? { range: (target: string, abcorr: string, observer: string, et: number) =>
          range(toSpice(target), abcorr, toSpice(observer), et) }
      : {}),
    ...(altitude
      ? { altitude: (target: string, abcorr: string, observer: string, et: number) =>
          altitude(toSpice(target), abcorr, toSpice(observer), et) }
      : {}),
    ...(angle
      ? { angle: (m: AngleMeasurement, et: number) => angle(
          m.quantity === 'phase'
            ? { ...m, target: toSpice(m.target), illuminator: toSpice(m.illuminator), observer: toSpice(m.observer) }
            : { ...m, target: toSpice(m.target), secondary: toSpice(m.secondary), observer: toSpice(m.observer) },
          et) }
      : {}),
  };
}

/**
 * The SPICE name a search uses for a catalog body, in the provider's calls and
 * in its kernel plan alike. A streamed scene can only search a body whose
 * trajectory names one SPICE source ({@link streamedSpiceName}); anything else
 * is passed as named, and SPICE answers for it.
 */
export function searchSpiceName(body: Body | undefined, name: string, streamed: boolean): string {
  return streamed ? streamedSpiceName(body) ?? name : spiceNameForBody(body, name);
}
