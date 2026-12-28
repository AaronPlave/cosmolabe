/**
 * Automatic archive discovery near the playhead (#463): which exposures to look up, inspect,
 * place in the scene and draw, within fixed budgets. No Svelte, renderer or SPICE here: the host
 * supplies those, so every rule is testable with a fake clock and a fixture provider.
 *
 * Mission time is cut into fixed buckets. The buckets around the playhead, and ahead of it in the
 * playback direction, are searched for metadata only. Of the exposures found, the nearest few that
 * playback can still reach are inspected one at a time; a smaller set of those holds pixels, and a
 * smaller one again is drawn. Everything is a function of the current clock, so a seek, a reversal
 * or a rate change needs no special case: work that is no longer wanted is aborted, and nothing
 * chases exposures that will have passed before they could be ready.
 *
 * Records it adds are transient. The host keeps them under a source of their own, apart from the
 * user's records, and a hide, removal or keep by the user always wins over this scheduler.
 */
import type { ArchiveObservation } from '@cosmolabe/interop';
import type { ObservationArchiveDetails, ObservationArchiveProvider } from '../embed-api';

export const AUTO_LIMITS = {
  /** Mission seconds per metadata search. A window with more than its pages can hold is halved, down to the minimum. */
  bucketSeconds: 1800,
  minBucketSeconds: 112.5,
  /** Searches wanted at once around the playhead, and pages read per bucket. */
  buckets: 5,
  pagesPerBucket: 4,
  cachedBuckets: 96,
  /** Fastest playback that one search per bucket can keep ahead of. */
  maxRate: 1200,
  /** Least wall time between the starts of two searches, or two inspections. One of each runs at a time. */
  searchIntervalMs: 1500,
  inspectIntervalMs: 750,
  /**
   * Records placed in the scene, and images holding pixels. How many are drawn, each with a depth
   * map, is the projection layer's to enforce every frame (`maxTransientDrawn`); this is its default.
   */
  geometry: 12,
  images: 6,
  drawn: 3,
  /** Inspection results remembered so a revisit costs no requests. */
  cachedDetails: 200,
  /** How long a provider's own availability answer is reused. */
  availabilityMs: 10_000,
  /** Playback look-ahead in wall seconds, and its bounds in mission seconds. */
  leadSeconds: 45,
  minLeadSeconds: 120,
  maxLeadSeconds: 7200,
  /** Least time an exposure stays drawn: wall seconds of playback, capped in mission seconds. A longer exposure is not extended. */
  holdSeconds: 6,
  maxHoldSeconds: 600,
  /** Failed requests wait 2 s, doubling to 60 s. A product check is tried twice. */
  backoffMs: 2000,
  maxBackoffMs: 60_000,
  attempts: 2,
  /** A search or product check that takes longer than this has failed. */
  timeoutMs: 60_000,
  /** After a clock jump, wait this long for the next one before asking the archive. */
  settleMs: 400,
} as const;

export interface AutoClock { et: number; rate: number; playing: boolean; minEt: number; maxEt: number }

/** What a placed record offers, and what the user has done to it since. */
export interface AutoPlacement { name: string; surface: 'image' | 'footprint' | 'none' }
export type AutoUserAction = 'hidden' | 'kept' | 'removed' | null;

/** `pending`: no pixels asked for. `refused`: the layer's memory is full. */
export type AutoImageState = 'pending' | 'loading' | 'resident' | 'failed' | 'refused';
/** What the renderer has and drew for a placed record, not what was asked of it. */
export interface AutoDisplay {
  image: AutoImageState; shown: boolean;
  /** Why the image is or is not on screen, in the words of the other observation lists. */
  label?: string;
  message?: string;
}

export interface AutoDiscoveryHost {
  clock(): AutoClock;
  now(): number;
  /** ET to the UTC text archive queries take. */
  utc(et: number): string;
  window(record: ArchiveObservation): { startEt: number; endEt: number };
  /** The target to search when the provider takes one at a time. */
  target(): string;
  /** Why no body the archive names for this record, as its target or in view, is in the scene; undefined when one is. */
  unplaceable(record: ArchiveObservation): string | undefined;
  /** Product IDs the scene already has from its catalog, a host or the user. */
  sceneProducts(): ReadonlySet<string>;
  /** False when the user has turned surface images off for the scene. */
  imagesAllowed(): boolean;
  /** Placed records the user is looking at now; they are not taken away. */
  inUse(name: string): boolean;
  place(record: ArchiveObservation, details: ObservationArchiveDetails, signal: AbortSignal): Promise<AutoPlacement>;
  release(record: ArchiveObservation, name: string): void;
  /** Move a placed record to the user's own. `show`: also display it across clock changes. */
  keep(record: ArchiveObservation, name: string, show: boolean): boolean;
  userAction(name: string): AutoUserAction;
  /** Show a placed record while the clock is in `window`, and hold its image's pixels, or not. The renderer enforces both. */
  present(name: string, plan: { window: AutoInterval; shutter: AutoInterval; pixels: boolean }): void;
  display(name: string): AutoDisplay;
}

export interface AutoInterval { startEt: number; endEt: number }

export type AutoPhase = 'upcoming' | 'open' | 'held' | 'past';
/**
 * What the product check found. `image` means a verified image is available, not that it is on screen:
 * see `AutoRow.shown`. `photo`: the archive has it, but nothing verified can be placed on a surface.
 */
export type AutoResult = 'image' | 'footprint' | 'photo' | 'checking' | 'pending' | 'failed';

export interface AutoRow {
  id: string;
  record: ArchiveObservation;
  /** The body its geometry was verified on, when the archive aimed it at something else (`record.target`). */
  surfaceTarget?: string;
  startEt: number;
  endEt: number;
  phase: AutoPhase;
  result: AutoResult;
  /** The renderer drew it in its last frame. */
  shown: boolean;
  /** The image's pixels, once it is placed. */
  image?: AutoImageState;
  label?: string;
  reason?: string;
  thumbnail?: string;
  /** Scene name while it is placed. */
  name?: string;
}

export type AutoStatus = 'searching' | 'checking' | 'ready' | 'too-fast' | 'backoff' | 'outside';

export interface AutoMetrics {
  searches: number; inspections: number; aborted: number; failures: number;
  /** Records in the scene, images whose pixels the renderer holds, and records it drew in its last frame. */
  placed: number; resident: number; drawn: number;
}

export interface AutoSnapshot {
  status: AutoStatus;
  message?: string;
  /** Some bucket near the playhead holds more exposures than were listed. */
  truncated: boolean;
  dismissed: number;
  rows: readonly AutoRow[];
  metrics: Readonly<AutoMetrics>;
}

interface Exposure { id: string; record: ArchiveObservation; startEt: number; endEt: number; thumbnail?: string;
  /** The provider's own answer on availability, which can cost a geometry lookup, and when it was asked. */
  known?: { at: number; reason: string | undefined } }
interface Bucket {
  exposures: Exposure[]; offset: number; pages: number; used: number;
  /** `split`: too many for its pages, so its halves are searched instead. `truncated`: too short to halve again. */
  state: 'open' | 'done' | 'split' | 'truncated';
}
interface Search { key: string; start: number; end: number; order: number }
interface Inspection { details?: ObservationArchiveDetails; surface?: 'image' | 'footprint' | 'none'; reason?: string; attempts: number }
interface Placed extends AutoPlacement { exposure: Exposure; /** Why its image could not be shown. */ failed?: string }
interface Work { controller: AbortController; key: string; since: number }

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export function supportsAutoDiscovery(provider: ObservationArchiveProvider): boolean {
  return !provider.needsRegion && (!!provider.supportsAllTargets || provider.targets.length > 0);
}

export class AutoDiscovery {
  hold = true;
  private readonly buckets = new Map<string, Bucket>();
  private readonly inspections = new Map<string, Inspection>();
  private readonly placed = new Map<string, Placed>();
  /** The user's own records seen in the scene, so that taking one out is noticed. */
  private userProducts: ReadonlySet<string> = new Set();
  private readonly metrics = { searches: 0, inspections: 0, aborted: 0, failures: 0 };
  private searching: Work | null = null;
  private inspecting: Work | null = null;
  private nextSearch = 0;
  private nextInspect = 0;
  private retryAt = 0;
  private failures = 0;
  private lastError = '';
  private settleUntil = 0;
  private inspectMs = 2500;
  private direction = 1;
  private last: { et: number; at: number } | null = null;
  private stopped = false;
  private useCount = 0;

  /** `dismissed` is the caller's, so that it outlives this scheduler for as long as the scene does. */
  constructor(readonly provider: ObservationArchiveProvider, private readonly host: AutoDiscoveryHost,
    private readonly dismissed: Set<string> = new Set()) {}

  /** Advance to the current clock: start, abort and release work as the playhead requires. */
  update(): AutoSnapshot {
    const clock = this.host.clock();
    const now = this.host.now();
    this.followClock(clock, now);
    this.followUser();

    const speed = Math.abs(clock.rate);
    const tooFast = clock.playing && speed > AUTO_LIMITS.maxRate;
    const hold = this.hold ? Math.min(AUTO_LIMITS.maxHoldSeconds, AUTO_LIMITS.holdSeconds * speed) : 0;
    const lead = clock.playing
      ? Math.min(AUTO_LIMITS.maxLeadSeconds, Math.max(AUTO_LIMITS.minLeadSeconds, AUTO_LIMITS.leadSeconds * speed))
      : AUTO_LIMITS.minLeadSeconds;
    const behind = hold + AUTO_LIMITS.minLeadSeconds;

    const target = this.provider.supportsAllTargets ? '' : this.host.target();
    const { wanted, exposures } = this.near(clock, lead, behind, target);
    const plan = this.plan(exposures, clock, { hold, lead, behind });
    const waiting = tooFast || now < this.settleUntil || now < this.retryAt;

    if (this.searching && (tooFast || !wanted.some(w => w.key === this.searching!.key))) this.abort('searching');
    if (this.inspecting && !plan.reachable.has(this.inspecting.key)) this.abort('inspecting');
    for (const kind of ['searching', 'inspecting'] as const) {
      const work = this[kind];
      if (!work || now - work.since <= AUTO_LIMITS.timeoutMs) continue;
      this.abort(kind);
      const seen = kind === 'inspecting' && this.inspections.get(work.key);
      if (seen) { seen.attempts++; seen.reason = 'The product check timed out.'; }
      this.fail(new Error('The archive did not answer in time.'));
    }
    this.applyPlan(plan.wanted, hold);
    if (!waiting && now >= this.retryAt) {
      this.search(wanted, target, now);
      this.inspect(plan.wanted, now);
    }
    this.trim();

    const pending = !!this.searching || wanted.some(w => this.open(w));
    const status: AutoStatus = tooFast ? 'too-fast' : now < this.retryAt ? 'backoff'
      : !wanted.length ? 'outside' : pending ? 'searching' : this.inspecting || plan.wanted.some(e => !this.placed.has(e.id)) ? 'checking' : 'ready';
    const displays = [...this.placed.values()].map(p => this.host.display(p.name));
    return {
      status, message: status === 'backoff' ? this.lastError : undefined,
      truncated: wanted.some(w => this.buckets.get(w.key)?.state === 'truncated'), dismissed: this.dismissed.size,
      rows: this.rows(exposures, clock, hold),
      metrics: { ...this.metrics, placed: displays.length, resident: displays.filter(d => d.image === 'resident').length, drawn: displays.filter(d => d.shown).length },
    };
  }

  /** Keep an exposure out of automatic display in this scene. */
  dismiss(id: string): void {
    this.dismissed.add(id);
    if (this.inspecting?.key === id) this.abort('inspecting');
    this.release(id);
  }

  restoreDismissed(): void { this.dismissed.clear(); }

  /** Give a placed exposure to the user: it outlives discovery. */
  keep(id: string, show = true): string | null {
    const placed = this.placed.get(id);
    if (!placed || !this.host.keep(placed.exposure.record, placed.name, show)) return null;
    this.placed.delete(id);
    return placed.name;
  }

  /** Abort requests and release everything transient. With `scene` false the scene is already gone. */
  stop(scene = true): void {
    this.stopped = true;
    this.abort('searching');
    this.abort('inspecting');
    if (scene) for (const id of [...this.placed.keys()]) this.release(id);
    this.placed.clear();
  }

  private followClock(clock: AutoClock, now: number) {
    if (clock.rate) this.direction = Math.sign(clock.rate);
    if (this.last) {
      const elapsed = (now - this.last.at) / 1000;
      const expected = this.last.et + (clock.playing ? clock.rate * elapsed : 0);
      const slack = 5 + (clock.playing ? 3 * Math.abs(clock.rate) * Math.max(elapsed, 0.25) : 0);
      if (Math.abs(clock.et - expected) > slack) this.settleUntil = now + AUTO_LIMITS.settleMs;
    }
    this.last = { et: clock.et, at: now };
  }

  /** The user's own choices come first: hidden stays hidden, kept is theirs, removed does not come back. */
  private followUser() {
    for (const [id, placed] of [...this.placed]) {
      const action = this.host.userAction(placed.name);
      if (action === 'kept') this.keep(id, false);
      else if (action === 'removed') { this.placed.delete(id); this.dismissed.add(id); }
      else if (action === 'hidden') this.dismiss(id);
    }
    const products = this.host.sceneProducts();
    for (const id of this.userProducts) if (!products.has(id)) this.dismissed.add(id);
    this.userProducts = products;
    for (const id of [...this.placed.keys()]) if (products.has(id)) this.release(id);
  }

  private readonly visited = new Set<string>();

  private open({ key }: { key: string }): boolean { return (this.buckets.get(key)?.state ?? 'open') === 'open'; }

  /** The searches wanted near the clock, nearest first, and the exposures already known there. */
  private near(clock: AutoClock, lead: number, behind: number, target: string): { wanted: Search[]; exposures: Exposure[] } {
    this.visited.clear();
    const size = AUTO_LIMITS.bucketSeconds;
    const ahead = clock.et + this.direction * lead;
    const back = clock.et - this.direction * behind;
    const from = Math.max(clock.minEt, Math.min(ahead, back));
    const to = Math.min(clock.maxEt, Math.max(ahead, back));
    if (!(from <= to) || (!target && !this.provider.supportsAllTargets)) return { wanted: [], exposures: [] };
    // The window under the playhead, then those ahead in playback order, then those behind.
    const past = AUTO_LIMITS.maxLeadSeconds + size;
    const order = (start: number, end: number) => {
      if (clock.et >= start && clock.et < end) return 0;
      const distance = this.direction * ((this.direction > 0 ? start : end) - clock.et);
      return distance >= 0 ? distance : past - distance;
    };
    const tops: number[] = [];
    for (let i = Math.floor(from / size); i <= Math.floor(to / size); i++) tops.push(i * size);
    tops.sort((a, b) => order(a, a + size) - order(b, b + size));
    // The one just left still holds what is on screen, so it keeps its place.
    const left = tops.filter(start => order(start, start + size) > past).slice(0, 1);
    const chosen = [...tops.filter(start => !left.includes(start)).slice(0, AUTO_LIMITS.buckets - left.length), ...left];

    const wanted: Search[] = [];
    const found = new Map<string, Exposure>();
    const visit = (start: number, length: number) => {
      const end = start + length;
      const key = `${target}|${start}|${length}`;
      const bucket = this.buckets.get(key);
      this.visited.add(key);
      if (bucket) {
        bucket.used = ++this.useCount;
        for (const exposure of bucket.exposures) if (!found.has(exposure.id)) found.set(exposure.id, exposure);
      }
      if (bucket?.state !== 'split') { wanted.push({ key, start, end, order: order(start, end) }); return; }
      for (const half of [start, start + length / 2]) if (half <= to && half + length / 2 >= from) visit(half, length / 2);
    };
    for (const start of chosen) visit(start, size);
    return {
      wanted: wanted.sort((a, b) => a.order - b.order),
      exposures: [...found.values()].sort((a, b) => a.startEt - b.startEt || a.id.localeCompare(b.id)),
    };
  }

  /** Mission seconds until the shutter opens in the playback direction; negative once it has closed. */
  private until(e: { startEt: number; endEt: number }, et: number): number {
    if (et >= e.startEt && et <= e.endEt) return 0;
    const next = this.direction > 0 ? e.startEt - et : et - e.endEt;
    return next > 0 ? next : this.direction > 0 ? e.endEt - et : et - e.startEt;
  }

  /** Mission seconds an exposure stays drawn beyond its shutter: what a brief one lacks of the hold. */
  private extension(e: { startEt: number; endEt: number }, hold: number): number { return Math.max(0, hold - (e.endEt - e.startEt)); }

  /**
   * The exposures to place, most needed first: those the clock is in, up to the draw limit, then the
   * next ones playback reaches, then the rest of what is on or just passed. So prefetch never takes the
   * place of an image that should still be drawn, nor do images that could not be drawn hold up prefetch.
   */
  private plan(exposures: readonly Exposure[], clock: AutoClock, { hold, lead, behind }: { hold: number; lead: number; behind: number }) {
    const speed = clock.playing ? Math.abs(clock.rate) : 0;
    const ready = this.inspectMs / 1000 * speed;
    const reachable = new Set<string>();
    const ranked: { exposure: Exposure; tier: number; rank: number }[] = [];
    for (const exposure of exposures) {
      const until = this.until(exposure, clock.et);
      const extension = this.extension(exposure, hold);
      const inside = until <= 0 && until >= -extension;
      const placed = this.placed.get(exposure.id);
      // Playing, an exposure behind the playhead keeps its place but gains none. Paused, both sides count.
      const near = inside || (clock.playing ? until > 0 && until <= lead : Math.abs(until) <= lead);
      if (!near && !(placed && until < 0 && until >= -behind)) continue;
      if (!this.eligible(exposure)) continue;
      const checking = this.inspecting?.key === exposure.id;
      if (checking && near) reachable.add(exposure.id);
      const open = until < 0 ? 0 : until > 0 ? exposure.endEt - exposure.startEt
        : this.direction > 0 ? exposure.endEt - clock.et : clock.et - exposure.startEt;
      const closes = clock.playing ? until + open + extension / 2 : Infinity;
      // Not worth starting: it will have passed before a check could finish.
      if (!placed && !this.inspections.get(exposure.id)?.details && !checking && closes < ready) continue;
      ranked.push({ exposure, tier: inside && !placed?.failed ? 0 : near && !placed?.failed ? 1 : 2, rank: Math.abs(until) });
    }
    // Equal ranks (open together): the latest to open, as the projection layer orders them.
    ranked.sort((a, b) => a.tier - b.tier || a.rank - b.rank || b.exposure.startEt - a.exposure.startEt || (a.exposure.id < b.exposure.id ? -1 : 1));
    const inside = ranked.filter(r => r.tier === 0);
    const surplus = inside.slice(AUTO_LIMITS.drawn);
    const wanted = [...inside.slice(0, AUTO_LIMITS.drawn), ...ranked.filter(r => r.tier === 1), ...surplus, ...ranked.filter(r => r.tier === 2)];
    // A record the user has selected stays placed wherever the clock goes, and takes one of the places.
    const next = wanted.slice(0, AUTO_LIMITS.geometry).map(r => r.exposure);
    const near = new Set(next.map(e => e.id));
    const retained = [...this.placed].filter(([id, { name }]) => !near.has(id) && this.host.inUse(name)).length;
    return { reachable, wanted: next.slice(0, AUTO_LIMITS.geometry - retained) };
  }

  /** False for what the user owns or refused, and what the archive or scene cannot place. */
  private eligible(e: Exposure): boolean {
    if (this.dismissed.has(e.id) || this.userProducts.has(e.id) || this.host.unplaceable(e.record) !== undefined) return false;
    const seen = this.inspections.get(e.id);
    if (seen?.surface === 'none') return false;
    if (!seen?.details && (seen?.attempts ?? 0) >= AUTO_LIMITS.attempts) return false;
    return !!seen?.details || this.unavailable(e) === undefined;
  }

  /** Why the provider already knows, without a request, that nothing can be placed. */
  private unavailable(e: Exposure): string | undefined {
    const now = this.host.now();
    if (!e.known || now - e.known.at > AUTO_LIMITS.availabilityMs) {
      const known = this.provider.availability?.(e.record);
      e.known = { at: now, reason: known?.surface === 'none'
        ? known.projectionReason ?? known.message ?? 'No surface projection is available.' : undefined };
    }
    return e.known.reason;
  }

  private applyPlan(wanted: readonly Exposure[], hold: number) {
    const ids = new Set(wanted.map(e => e.id));
    for (const [id, placed] of [...this.placed]) {
      const { image, message: why } = this.host.display(placed.name);
      if (image === 'failed') placed.failed = why ?? 'The image could not be loaded.';
      if (!ids.has(id) && !this.host.inUse(placed.name)) this.release(id);
    }
    const pixels = new Set(wanted.flatMap(e => {
      const placed = this.placed.get(e.id);
      return placed?.surface === 'image' && !placed.failed ? [placed] : [];
    }).slice(0, this.host.imagesAllowed() ? AUTO_LIMITS.images : 0));
    // Free first, so the pixel budget holds at every step.
    const order = [...this.placed.values()].sort((a, b) => Number(pixels.has(a)) - Number(pixels.has(b)));
    for (const placed of order) {
      const { startEt, endEt } = placed.exposure;
      const extension = this.extension(placed.exposure, hold);
      this.host.present(placed.name, {
        shutter: { startEt, endEt }, pixels: pixels.has(placed),
        window: this.direction > 0 ? { startEt, endEt: endEt + extension } : { startEt: startEt - extension, endEt },
      });
    }
  }

  private search(wanted: readonly Search[], target: string, now: number) {
    if (this.searching || now < this.nextSearch) return;
    const next = wanted.find(w => this.open(w));
    if (!next) return;
    const work: Work = { controller: new AbortController(), key: next.key, since: now };
    const { signal } = work.controller;
    const bucket: Bucket = this.buckets.get(next.key) ?? { exposures: [], offset: 0, pages: 0, used: ++this.useCount, state: 'open' as const };
    this.searching = work;
    this.nextSearch = now + AUTO_LIMITS.searchIntervalMs;
    this.metrics.searches++;
    void (async () => {
      const page = await this.provider.search({
        target, ...(this.provider.supportsAllTargets ? { allTargets: true } : {}),
        start: this.host.utc(next.start), end: this.host.utc(next.end), offset: bucket.offset,
      }, signal);
      if (signal.aborted) return;
      for (const record of page.records) {
        try {
          const { startEt, endEt } = this.host.window(record);
          if (bucket.exposures.some(e => e.id === record.id)) continue;
          bucket.exposures.push({ id: record.id, record, startEt, endEt, thumbnail: page.thumbnails?.get(record.id) });
        } catch { /* A record whose time the scene cannot read has no place near the playhead. */ }
      }
      const offset = page.nextOffset ?? bucket.offset + page.records.length;
      const more = page.more && offset > bucket.offset;
      bucket.offset = offset;
      bucket.pages++;
      // Halve a window its pages cannot cover, so the part nearest the clock is read first whichever
      // way playback runs and however the archive sorts. A known total settles it after one page.
      const size = page.records.length;
      const over = more && (bucket.pages >= AUTO_LIMITS.pagesPerBucket || (page.total !== null && size > 0 && page.total > AUTO_LIMITS.pagesPerBucket * size));
      const divisible = (next.end - next.start) / 2 >= AUTO_LIMITS.minBucketSeconds;
      bucket.state = !more ? 'done' : over && divisible ? 'split' : bucket.pages >= AUTO_LIMITS.pagesPerBucket ? 'truncated' : 'open';
      this.buckets.set(next.key, bucket);
      this.failures = 0;
    })().catch((error: unknown) => { if (!signal.aborted) this.fail(error); })
      .finally(() => { if (this.searching === work) this.searching = null; });
  }

  private inspect(wanted: readonly Exposure[], now: number) {
    if (this.inspecting || now < this.nextInspect) return;
    const next = wanted.find(e => !this.placed.has(e.id));
    if (!next) return;
    const work: Work = { controller: new AbortController(), key: next.id, since: now };
    const { signal } = work.controller;
    const seen = this.inspections.get(next.id) ?? { attempts: 0 };
    this.inspections.delete(next.id);
    this.inspections.set(next.id, seen); // most recently used last
    this.inspecting = work;
    this.nextInspect = now + (seen.details ? 0 : AUTO_LIMITS.inspectIntervalMs);
    void (async () => {
      if (!seen.details) {
        this.metrics.inspections++;
        const details = await this.provider.inspect(next.record, signal);
        if (signal.aborted) return;
        const took = this.host.now() - now;
        this.inspectMs = 0.6 * this.inspectMs + 0.4 * took;
        const known = details.availability;
        if (known?.retryInspection && known.surface !== 'image') throw new Error(known.projectionReason ?? known.message ?? 'The product check failed.');
        seen.details = details;
        seen.reason = known?.projectionReason ?? known?.message;
        if (known?.surface === 'none') { seen.surface = 'none'; return; }
      }
      const placement = await this.host.place(next.record, seen.details, signal);
      if (signal.aborted || this.stopped) { this.host.release(next.record, placement.name); return; }
      seen.surface = placement.surface;
      if (placement.surface === 'none') { this.host.release(next.record, placement.name); return; }
      this.placed.set(next.id, { ...placement, exposure: next });
      this.failures = 0;
    })().catch((error: unknown) => {
      if (signal.aborted) return;
      seen.attempts++;
      seen.details = undefined;
      seen.reason = message(error);
      this.fail(error);
    }).finally(() => { if (this.inspecting === work) this.inspecting = null; });
  }

  private fail(error: unknown) {
    this.metrics.failures++;
    this.lastError = message(error);
    this.retryAt = this.host.now() + Math.min(AUTO_LIMITS.maxBackoffMs, AUTO_LIMITS.backoffMs * 2 ** this.failures++);
  }

  private abort(kind: 'searching' | 'inspecting') {
    const work = this[kind];
    if (!work) return;
    this[kind] = null;
    this.metrics.aborted++;
    work.controller.abort();
  }

  private release(id: string) {
    const placed = this.placed.get(id);
    if (!placed) return;
    this.placed.delete(id);
    this.host.release(placed.exposure.record, placed.name);
  }

  private trim() {
    if (this.buckets.size > AUTO_LIMITS.cachedBuckets) {
      const old = [...this.buckets].filter(([key]) => !this.visited.has(key)).sort(([, a], [, b]) => a.used - b.used);
      for (const [key] of old.slice(0, this.buckets.size - AUTO_LIMITS.cachedBuckets)) this.buckets.delete(key);
    }
    for (const id of this.inspections.keys()) {
      if (this.inspections.size <= AUTO_LIMITS.cachedDetails) break;
      if (!this.placed.has(id) && this.inspecting?.key !== id) this.inspections.delete(id);
    }
  }

  private rows(exposures: readonly Exposure[], clock: AutoClock, hold: number): AutoRow[] {
    const near = exposures.filter(e => !this.dismissed.has(e.id) && !this.userProducts.has(e.id))
      .map(e => ({ e, until: this.until(e, clock.et) }))
      .sort((a, b) => Math.abs(a.until) - Math.abs(b.until)).slice(0, AUTO_LIMITS.geometry);
    return near.sort((a, b) => a.e.startEt - b.e.startEt || a.e.id.localeCompare(b.e.id)).map(({ e, until }) => {
      const placed = this.placed.get(e.id);
      const display = placed && this.host.display(placed.name);
      const seen = this.inspections.get(e.id);
      const on = seen?.details?.surfaceTarget;
      const refused = seen?.surface === 'none' ? seen.reason ?? 'No verified geometry for this product.'
        : this.host.unplaceable(e.record) ?? (seen?.details ? undefined : this.unavailable(e));
      const failed = !seen?.details && (seen?.attempts ?? 0) >= AUTO_LIMITS.attempts;
      return {
        id: e.id, record: e.record, startEt: e.startEt, endEt: e.endEt, thumbnail: e.thumbnail,
        phase: until === 0 ? 'open' : until > 0 ? 'upcoming' : -until <= this.extension(e, hold) ? 'held' : 'past',
        result: placed ? placed.surface as 'image' | 'footprint' : refused !== undefined ? 'photo' : failed ? 'failed'
          : this.inspecting?.key === e.id ? 'checking' : 'pending',
        shown: display?.shown ?? false, name: placed?.name,
        ...(on && on.toUpperCase() !== e.record.target?.toUpperCase() ? { surfaceTarget: on } : {}),
        ...(placed?.surface === 'image' ? { image: placed.failed ? 'failed' as const : display!.image, label: placed.failed ? 'Image failed' : display!.label } : {}),
        ...(refused !== undefined ? { reason: refused } : failed ? { reason: seen?.reason } : placed?.failed ? { reason: placed.failed } : {}),
      };
    });
  }
}
