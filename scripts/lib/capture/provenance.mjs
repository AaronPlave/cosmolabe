/**
 * Which of the files a loaded scene has read a picture was made from
 * (docs/capture.md, `data`). A reused scene draws from what earlier pictures
 * left in its caches, and asks for nothing then, so the network alone does not
 * tell. What loading read belongs to every picture. What came later belongs to
 * the picture that asked for it, and to later ones only where the page says
 * what it drew: where it cannot, the scene must be loaded again.
 */
const keyOf = ({ dataset, source, revision }) => JSON.stringify([dataset === null ? 1 : 0, dataset, source, revision]);
/** Each source once, in a fixed order. */
export const listOf = sources => [...new Map(sources.map(s => [keyOf(s), s])).entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, s]) => s);

/** @typedef {{ address: string, below?: boolean, used: boolean }} Told a file, or with `below` all that start so, and whether the last picture was made from it */
const covers = ({ address, below }, url) => (below ? url.startsWith(address) : url === address);

export class Provenance {
  /** The picture each address was first seen in; 0 for the loading. */
  #seen = new Map();
  #picture = 0;
  #sources;
  #isCatalog;

  /**
   * @param {() => Map<string, object | null>} sources what was asked for so far, by address; null while it is still to come
   * @param {(url: string) => boolean} isCatalog catalogs are recorded apart
   */
  constructor(sources, isCatalog) {
    this.#sources = sources;
    this.#isCatalog = isCatalog;
    this.#mark();
  }

  #mark() {
    const all = new Map([...this.#sources()].filter(([url]) => !this.#isCatalog(url)));
    // Given up before it was read: whoever asks next is the first.
    for (const url of this.#seen.keys()) if (!all.has(url)) this.#seen.delete(url);
    for (const url of all.keys()) if (!this.#seen.has(url)) this.#seen.set(url, this.#picture);
    return all;
  }

  /**
   * A picture begins. Returns whether it can be told which of what is here it will use.
   * @param {Told[]} told what the page can say that about
   */
  begin(told) {
    const all = this.#mark();
    this.#picture++;
    const untold = [...all].filter(([url]) => !told.some(t => covers(t, url)));
    const always = new Set(untold.flatMap(([url, source]) => (source && this.#seen.get(url) === 0 ? [keyOf(source)] : [])));
    return untold.every(([url, source]) => this.#seen.get(url) === 0 || source && always.has(keyOf(source)));
  }

  /**
   * What the picture that has just been drawn was made from, and what else the scene has read.
   * @param {Told[]} told
   */
  end(told) {
    const used = [], others = [];
    for (const [url, source] of this.#mark()) {
      if (!source) continue;
      const about = told.filter(t => covers(t, url));
      const since = this.#seen.get(url);
      const mine = about.length ? about.some(t => t.used) : since === 0 || since === this.#picture;
      (mine ? used : others).push(source);
    }
    const data = listOf(used), known = new Set(data.map(keyOf));
    return { data, earlierData: listOf(others).filter(s => !known.has(keyOf(s))) };
  }
}
