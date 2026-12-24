import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHeritageSpice } from '@cosmolabe/frames';
import type { SpiceInstance } from '../spice-injection.js';
import { SpiceRotation } from '../rotations/SpiceRotation.js';
import { StateUnavailableError } from '../availability.js';
import { kernelArrayBuffer } from './_harness/kernels.js';

const FIXTURES = join(__dirname, '../../../../kernels/fixtures');

describe('SpiceRotation outside CK coverage', () => {
  let spice: SpiceInstance;

  beforeAll(async () => {
    const s = await createHeritageSpice();
    spice = s;
    for (const f of ['naif0012.tls', 'cassini-demo.tsc', 'cassini-demo.tf', 'cassini-demo.bc']) {
      await s.furnish({ type: 'buffer', data: kernelArrayBuffer(readFileSync(join(FIXTURES, f))), filename: f });
    }
  });

  it('reports a CK gap as unavailable attitude, with the reason, not as a failure', () => {
    const rot = new SpiceRotation(spice, 'BESSEL_CASSINI_CK', 'J2000');
    let err: unknown;
    try {
      rot.rotationAt(0);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(StateUnavailableError);
    // frinfo names the frame's CK structure, so the epoch (J2000, before the
    // demo CK) is placed against its coverage rather than called a bare gap.
    expect((err as StateUnavailableError).availability).toMatchObject({ available: false, reason: 'before-coverage' });
    expect((err as StateUnavailableError).availability.kernels?.map(k => [k.kernel, k.relation])).toEqual([['cassini-demo.bc', 'next-after']]);
  });

  it('still throws a plain error for a frame SPICE does not know', () => {
    const rot = new SpiceRotation(spice, 'NO_SUCH_FRAME', 'J2000');
    expect(() => rot.rotationAt(0)).toThrow(/not known/);
    expect(() => rot.rotationAt(0)).not.toThrow(StateUnavailableError);
  });
});
