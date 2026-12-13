/** Types for the parts of prepare-cassini-mission-kernels.mjs the dev server reuses. */
export interface DafSegment { readonly ic: readonly number[]; readonly dc: readonly number[] }
export interface Daf { readonly segments: readonly DafSegment[]; readonly ni: number }
export function readDaf(bytes: Uint8Array): Daf;
export function groupSegments(daf: Daf, maxBytes: number): DafSegment[][];
export function writeDafSubset(daf: Daf, segments: readonly DafSegment[], internalName: string): Buffer;
export function chunkName(name: string, i: number): string;
