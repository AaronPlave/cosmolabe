/** The picture and the JSON beside it: written so that the JSON's presence means the picture is complete. */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { link, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { invalid } from './failure.mjs';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function outputPaths(out) {
  const image = resolve(out);
  return { image, sidecar: image.replace(/\.png$/i, '.json') };
}

/** Refuse before any work when the result could not be written. */
export function checkOutput(paths, overwrite) {
  for (const path of Object.values(paths)) {
    if (!overwrite && existsSync(path)) throw invalid(`${path} already exists. Use --overwrite to replace it.`);
  }
}

/** Width and height in a PNG's header. */
export function pngSize(png) {
  if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  return { widthPx: png.readUInt32BE(16), heightPx: png.readUInt32BE(20) };
}

/** Move a finished temporary file into place, without replacing one that appeared meanwhile unless told to. */
async function place(temporary, path, overwrite) {
  if (overwrite) return rename(temporary, path);
  try {
    await link(temporary, path);
  } catch (err) {
    if (err.code === 'EEXIST') throw invalid(`${path} already exists. Use --overwrite to replace it.`);
    // A file system without hard links.
    if (existsSync(path)) throw invalid(`${path} already exists. Use --overwrite to replace it.`);
    return rename(temporary, path);
  }
  return rm(temporary);
}

/** @param {AbortSignal} signal checked before each step that leaves a file behind */
export async function writeOutput(paths, png, sidecar, { overwrite, signal }) {
  await mkdir(dirname(paths.image), { recursive: true });
  const suffix = `.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
  const temporary = Object.values(paths).map(p => p + suffix);
  let placed = false;
  try {
    await writeFile(temporary[0], png);
    await writeFile(temporary[1], `${JSON.stringify(sidecar, null, 2)}\n`);
    signal.throwIfAborted();
    // An old JSON must not vouch for a new picture.
    if (overwrite) await rm(paths.sidecar, { force: true });
    await place(temporary[0], paths.image, overwrite);
    placed = true;
    await place(temporary[1], paths.sidecar, overwrite);
  } catch (err) {
    if (placed) await rm(paths.image, { force: true });
    throw err;
  } finally {
    await Promise.all(temporary.map(p => rm(p, { force: true })));
  }
}
