/** Shared compressed bytes for visual streaming and camera-independent queries.
 * A cancelled consumer does not cancel a read another consumer is awaiting. */
export class IrregularTileAssets {
  private readonly cache = new Map<string, ArrayBuffer>();
  private readonly inFlight = new Map<string, { request: AbortController; users: number; result: Promise<ArrayBuffer> }>();
  private bytes = 0;

  constructor(private readonly byteLimit = 12 * 1024 ** 2) {}

  async read(url: string, signal: AbortSignal): Promise<ArrayBuffer> {
    signal.throwIfAborted();
    const cached = this.cache.get(url);
    if (cached) {
      this.cache.delete(url);
      this.cache.set(url, cached);
      return cached;
    }
    let entry = this.inFlight.get(url);
    if (!entry) {
      const request = new AbortController();
      const result = fetch(url, { signal: request.signal, cache: 'force-cache' }).then(async response => {
        if (!response.ok) throw new Error(`HTTP ${response.status} loading ${url}`);
        const bytes = await response.arrayBuffer();
        request.signal.throwIfAborted();
        if (bytes.byteLength <= this.byteLimit) {
          this.cache.set(url, bytes);
          this.bytes += bytes.byteLength;
          for (const [key, value] of this.cache) {
            if (this.bytes <= this.byteLimit) break;
            this.cache.delete(key);
            this.bytes -= value.byteLength;
          }
        }
        return bytes;
      }).finally(() => {
        if (this.inFlight.get(url)?.request === request) this.inFlight.delete(url);
      });
      entry = { request, users: 0, result };
      this.inFlight.set(url, entry);
    }
    const read = entry;
    read.users++;
    let cancel!: () => void;
    try {
      return await new Promise<ArrayBuffer>((resolve, reject) => {
        cancel = () => reject(signal.reason);
        signal.addEventListener('abort', cancel, { once: true });
        read.result.then(resolve, reject);
      });
    } finally {
      signal.removeEventListener('abort', cancel);
      if (--read.users === 0 && this.inFlight.get(url) === read) {
        this.inFlight.delete(url);
        read.request.abort();
      }
    }
  }

  dispose(): void {
    for (const read of this.inFlight.values()) read.request.abort();
    this.inFlight.clear();
    this.cache.clear();
    this.bytes = 0;
  }
}
