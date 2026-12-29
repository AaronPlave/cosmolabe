import { expect, it, vi } from 'vitest';
import { resolveObservationPhoto, resolvedObservationPhoto } from '../observation-photos';

it('says what an earlier request found, no photo included, and nothing before one has', async () => {
  const photo = { matches: () => true, resolve: vi.fn(async (id: string) => id === 'none' ? undefined : `https://example.com/${id}.jpg`) };
  const signal = new AbortController().signal;
  expect(resolvedObservationPhoto(photo, 'a', 'thumbnail')).toBeUndefined();
  await resolveObservationPhoto(photo, 'a', 'thumbnail', signal);
  await resolveObservationPhoto(photo, 'none', 'thumbnail', signal);
  expect(resolvedObservationPhoto(photo, 'a', 'thumbnail')).toEqual({ url: 'https://example.com/a.jpg' });
  expect(resolvedObservationPhoto(photo, 'none', 'thumbnail')).toEqual({ url: undefined });
  expect(resolvedObservationPhoto(photo, 'a', 'browse')).toBeUndefined();
  expect(photo.resolve).toHaveBeenCalledTimes(2);
});
