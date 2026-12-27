import { unionCoverage, type ArchiveIndex, type ArchiveReadiness, type CoverageInterval, type KernelArchiveProvider, type KernelCandidate, type KernelResidencyState } from '@cosmolabe/core';
import type { KernelManifest, KernelState } from './kernel-residency';

type Entry = { readonly name: string; readonly coverage: readonly CoverageInterval[] };

/**
 * The full source behind a streamed pool, as core's `KernelArchiveProvider`
 * (#43): each kernel's coverage from the offline manifest, by the CK
 * structures and SPK bodies the manifest records for it, with where the
 * residency controller has it now. Nothing here fetches.
 *
 * Generic over any `kernelStreaming` catalog. Baseline and unindexed kernels
 * are included where the manifest records the object and its coverage. An
 * object's index is *complete* only when no kernel of its kind lacks object
 * metadata (a planetary SPK without `bodies`, as `de440s.bsp` is in the
 * Cassini manifest, may hold any body) and every kernel carrying it has known
 * coverage; only then can core call an uncovered epoch a source gap.
 *
 * A manifest that lists only which objects a file has gives them all the file's
 * merged coverage, which can only over-state one object's windows: an epoch a
 * file covers but has not loaded is reported pending until it is, and then SPICE
 * decides. One with windows per object (`ck`, `spk`) is exact for each: a gap in
 * one solar array's pointing is not hidden by the other's.
 *
 * Indexes are built once per object; a query on the rendering path looks at
 * the few windows around the epoch and allocates nothing.
 */
export function residencyArchive(
  manifest: KernelManifest,
  state: (name: string) => KernelState,
  /** Called when a display evaluation needs a CK structure that is not resident. */
  requestStructure?: (id: number) => void,
): KernelArchiveProvider {
  const residency = (name: string): KernelResidencyState => {
    const s = state(name);
    return s === 'staged' ? 'pending' : s;
  };
  type Windows = readonly (readonly [number, number])[];
  const build = (kind: 'CK' | 'SPK', request: ((id: number) => void) | undefined, objectsOf: (k: KernelManifest['kernels'][number]) => ReadonlyMap<number, Windows | undefined> | undefined) => {
    const ofKind = manifest.kernels.filter((k) => k.kind === kind);
    const metadataComplete = ofKind.every((k) => objectsOf(k) !== undefined);
    const byId = new Map<number, { entries: Entry[]; coverageKnown: boolean }>();
    for (const k of ofKind) {
      for (const [id, windows] of objectsOf(k) ?? []) {
        const slot = byId.get(id) ?? { entries: [], coverageKnown: true };
        if (!windows) slot.coverageKnown = false;
        else if (windows.length) slot.entries.push({ name: k.name, coverage: windows.map(([start, end]) => ({ start, end })) });
        byId.set(id, slot);
      }
    }
    const built = new Map<number, ArchiveIndex | undefined>();
    return (id: number): ArchiveIndex | undefined => {
      if (built.has(id)) return built.get(id);
      const slot = byId.get(id);
      const complete = metadataComplete && !!slot?.coverageKnown;
      // Listed, with exact windows, and none of them: known to have no data.
      const index = slot && (slot.entries.length || complete) ? makeIndex(slot.entries, complete, residency, request && (() => request(id))) : undefined;
      built.set(id, index);
      return index;
    };
  };
  // Older manifests list a file's objects and one coverage for all of them.
  const merged = (ids: readonly number[] | undefined, coverage: Windows | undefined) =>
    ids && new Map(ids.map((id) => [id, coverage?.length ? coverage : undefined]));
  const exact = (objects: readonly (readonly [number, Windows | undefined])[]) => {
    const byObject = new Map<number, Windows | undefined>();
    // One body can have several centers or frames in a file. An entry without
    // windows leaves that object's coverage in this file unknown.
    for (const [id, windows] of objects) {
      const known = byObject.has(id) ? byObject.get(id) : [];
      byObject.set(id, known && windows ? [...known, ...windows].sort((a, b) => a[0] - b[0]) : undefined);
    }
    return byObject;
  };
  // Exact windows for each object win over the merged ones wherever a kernel has both.
  const ck = build('CK', requestStructure, (k) => (k.ck && exact(k.ck.map((c) => [c.id, c.windows]))) ?? merged(k.structures, k.coverage));
  const spk = build('SPK', undefined, (k) => (k.spk && exact(k.spk.map((c) => [c.body, c.windows]))) ?? merged(k.bodies, k.coverage));
  return { ckIndex: ck, spkIndex: spk };
}

function makeIndex(entries: readonly Entry[], complete: boolean, residency: (name: string) => KernelResidencyState, request?: () => void): ArchiveIndex {
  // Every window, by start, with the running maximum end: a stabbing query
  // walks back from the last window that starts by `et` only while some
  // earlier window can still reach it. Faults (which the renderer also asks
  // for every frame while data loads) use the same index, never a full scan.
  const windows = entries
    .flatMap((e) => e.coverage.map((c) => ({ start: c.start, end: c.end, name: e.name })))
    .sort((a, b) => a.start - b.start);
  const maxEnd: number[] = [];
  let reach = -Infinity;
  for (const w of windows) maxEnd.push(reach = Math.max(reach, w.end));
  const coverage = unionCoverage(windows);
  const edges = [...new Set(windows.flatMap((w) => [w.start, w.end]))].sort((a, b) => a - b);
  const coverageOf = new Map(entries.map((e) => [e.name, e.coverage]));
  const byEnd = new Map<number, string[]>();
  for (const w of windows) byEnd.set(w.end, [...(byEnd.get(w.end) ?? []), w.name]);

  /** Index of the last window starting at or before `et` (-1 if none). */
  const lastStartingBy = (et: number): number => {
    let lo = 0;
    let hi = windows.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (windows[mid]!.start <= et) lo = mid + 1;
      else hi = mid - 1;
    }
    return hi;
  };
  const candidate = (name: string, relation: KernelCandidate['relation']): KernelCandidate =>
    ({ kernel: name, coverage: coverageOf.get(name) ?? [], relation, residency: residency(name) });

  return {
    coverage,
    complete,
    readinessAt(et: number): ArchiveReadiness {
      let covered = false;
      let pending = false;
      let absent = false;
      let failed = false;
      for (let j = lastStartingBy(et); j >= 0 && maxEnd[j]! >= et; j--) {
        const w = windows[j]!;
        if (w.end < et) continue;
        covered = true;
        const r = residency(w.name);
        if (r === 'pending') pending = true;
        else if (r === 'absent') absent = true;
        else if (r === 'failed') failed = true;
      }
      // Loading only for an actual request; a kernel nobody asked for is not loaded.
      return !covered ? 'uncovered' : pending ? 'pending' : absent ? 'absent' : failed ? 'failed' : 'resident';
    },
    boundaries(): readonly number[] {
      return edges;
    },
    ...(request ? { request: () => request() } : {}),
    requestedCoverage(): readonly CoverageInterval[] {
      // Only kernels actually asked for and on their way: never one nobody requested.
      return unionCoverage(windows.filter((w) => residency(w.name) === 'pending').map((w) => ({ start: w.start, end: w.end })));
    },
    candidatesAt(et: number): readonly KernelCandidate[] {
      const hi = lastStartingBy(et);
      const covering = new Set<string>();
      for (let j = hi; j >= 0 && maxEnd[j]! >= et; j--) if (windows[j]!.end >= et) covering.add(windows[j]!.name);
      if (covering.size) return [...covering].reverse().map((name) => candidate(name, 'covers-epoch'));
      // Uncovered: every window starting by `et` ends before it, so the last end is the running maximum.
      const out: KernelCandidate[] = [];
      if (hi >= 0) for (const name of new Set(byEnd.get(maxEnd[hi]!) ?? [])) out.push(candidate(name, 'last-before'));
      const next = windows[hi + 1];
      if (next) {
        const names = new Set<string>();
        for (let j = hi + 1; j < windows.length && windows[j]!.start === next.start; j++) names.add(windows[j]!.name);
        for (const name of names) out.push(candidate(name, 'next-after'));
      }
      return out;
    },
  };
}
