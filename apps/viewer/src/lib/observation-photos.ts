import type { ObservationArchiveProvider } from '../embed-api';

type ArchivePhoto = NonNullable<ObservationArchiveProvider['photo']>;
type PhotoSize = Parameters<ArchivePhoto['resolve']>[1];

const cache = new WeakMap<ArchivePhoto, Map<string, string | undefined>>();
const queue: (() => Promise<void>)[] = [];
const concurrentRequests = 4;
let running = 0;

function drain(): void {
  while (running < concurrentRequests && queue.length) {
    running++;
    void queue.shift()!().finally(() => {
      running--;
      drain();
    });
  }
}

/** What an earlier request found, without another: `undefined` when none has, `url` empty when there is no photo. */
export function resolvedObservationPhoto(photo: ArchivePhoto, productId: string, size: PhotoSize): { url: string | undefined } | undefined {
  const entries = cache.get(photo);
  const key = `${size}:${productId}`;
  return entries?.has(key) ? { url: entries.get(key) } : undefined;
}

export function resolveObservationPhoto(photo: ArchivePhoto, productId: string, size: PhotoSize, signal: AbortSignal) {
  let entries = cache.get(photo);
  if (!entries) cache.set(photo, entries = new Map());
  const key = `${size}:${productId}`;
  return new Promise<string | undefined>((resolve, reject) => {
    const abort = () => {
      const index = queue.indexOf(load);
      if (index >= 0) queue.splice(index, 1);
      reject(signal.reason);
    };
    const load = async () => {
      try {
        signal.throwIfAborted();
        if (!entries.has(key)) {
          const url = await photo.resolve(productId, size, signal);
          signal.throwIfAborted();
          if (entries.size >= 512) entries.delete(entries.keys().next().value!);
          entries.set(key, url);
        }
        resolve(entries.get(key));
      } catch (error) {
        reject(error);
      } finally {
        signal.removeEventListener('abort', abort);
      }
    };
    if (signal.aborted) { reject(signal.reason); return; }
    signal.addEventListener('abort', abort, { once: true });
    queue.push(load);
    drain();
  });
}

export interface ObservationPhotoInspection {
  label?: string;
  subtitle?: string;
  productId?: string;
  sourceUrl?: string;
  url?: string;
  photo?: ArchivePhoto;
}
