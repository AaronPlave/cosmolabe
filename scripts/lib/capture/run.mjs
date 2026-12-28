/** One capture in a browser of its own, from a checked request to a picture and its JSON (docs/capture.md). */
import { CaptureSession } from './session.mjs';

export { stripAddresses } from './addresses.mjs';

/** @param {object} request a validated request @param {Parameters<CaptureSession['take']>[1]} options */
export async function capture(request, options) {
  const session = new CaptureSession();
  try {
    return await session.take(request, options);
  } finally {
    await session.close();
  }
}
