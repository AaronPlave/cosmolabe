// Third-party metadata is small, credential-free data. Bound decoded bytes
// even if the server omits Content-Length or sends a compressed response.
export async function publicJson(url: URL, signal: AbortSignal, maxBytes = 2 * 1024 * 1024): Promise<unknown> {
  const timeout = AbortSignal.timeout(15_000);
  let response: Response;
  try {
    response = await fetch(url, { signal: AbortSignal.any([signal, timeout]), credentials: 'omit', mode: 'cors', redirect: 'error' });
  } catch {
    signal.throwIfAborted();
    throw new Error(timeout.aborted ? 'The imagery metadata request timed out' : 'The metadata service is unreachable or does not allow browser CORS');
  }
  const reader = response.body?.getReader();
  try {
    if (!response.ok) throw new Error(`Metadata service returned HTTP ${response.status}`);
    if (!reader || Number(response.headers.get('content-length')) > maxBytes) throw new Error('Missing or oversized imagery metadata');
    const decoder = new TextDecoder();
    let bytes = 0;
    let json = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new Error('Oversized imagery metadata');
      json += decoder.decode(value, { stream: true });
    }
    try {
      return JSON.parse(json + decoder.decode());
    } catch {
      throw new Error('The imagery service did not return JSON metadata');
    }
  } finally {
    void reader?.cancel().catch(() => {});
  }
}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Unexpected imagery metadata schema');
  return value as Record<string, unknown>;
}
