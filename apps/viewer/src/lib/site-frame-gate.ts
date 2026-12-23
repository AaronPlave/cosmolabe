/**
 * Whether a streamed site profile may plot yet (#471 review).
 *
 * A site whose frame is not the body's own needs an asynchronous check before
 * any of its values can be trusted. Until that check has passed for the
 * current scene, site and window, the profile shows nothing: not cached
 * samples, and not a trace left from an earlier window. A newer request
 * cancels the older check rather than only ignoring its answer.
 */
export type SiteFrameStatus =
  | { readonly state: 'pending' }
  | { readonly state: 'valid' }
  | { readonly state: 'unavailable'; readonly reason: string };

const PENDING: SiteFrameStatus = { state: 'pending' };
const VALID: SiteFrameStatus = { state: 'valid' };

export class SiteFrameGate {
  private key: string | null = null;
  private current: SiteFrameStatus = PENDING;
  private controller: AbortController | null = null;

  /** @param changed Called when a check settles, so the view can read the new status. */
  constructor(private readonly changed: () => void = () => {}) {}

  /**
   * Ask for the frame check of `key`. A repeat of the current key changes
   * nothing. `immediate` settles it at once (the body's own frame, or one fixed
   * to it by definition); otherwise `check` runs, answering a reason to refuse
   * or `undefined` when the frame is valid. Calls `changed` whenever the
   * status of the requested key moves, including at once.
   */
  request(key: string | null, check: ((signal: AbortSignal) => Promise<string | undefined>) | null, immediate?: SiteFrameStatus): void {
    if (key === this.key) return;
    this.controller?.abort();
    this.controller = null;
    this.key = key;
    this.current = key !== null && immediate ? immediate : PENDING;
    this.changed();
    if (key === null || immediate || !check) return;
    const controller = new AbortController();
    this.controller = controller;
    const settle = (status: SiteFrameStatus) => {
      if (controller.signal.aborted || this.key !== key) return;
      this.controller = null;
      this.current = status;
      this.changed();
    };
    check(controller.signal).then(
      (reason) => settle(reason === undefined ? VALID : { state: 'unavailable', reason }),
      (e: unknown) => settle({ state: 'unavailable', reason: `The site's frame could not be checked: ${e instanceof Error ? e.message : String(e)}` }),
    );
  }

  /** The status for `key`: pending unless it is the key last requested and its check has settled. */
  statusFor(key: string | null): SiteFrameStatus {
    return key !== null && key === this.key ? this.current : PENDING;
  }

  dispose(): void {
    this.controller?.abort();
    this.controller = null;
    this.key = null;
    this.current = PENDING;
  }
}

export const SITE_FRAME_VALID = VALID;

/** A stable id for an object, for keys that must change with the scene. */
const ids = new WeakMap<object, number>();
let nextId = 1;
export function identityOf(value: object | null | undefined): number {
  if (!value) return 0;
  let id = ids.get(value);
  if (id === undefined) { id = nextId++; ids.set(value, id); }
  return id;
}
