export type TimeListener = (et: number) => void;
/**
 * Why the clock was asked to move: a deliberate `seek` (setTime, step), a
 * `playback` tick (or playback retrying a held epoch), or a `retry` of a held
 * request once the gate may have opened.
 */
export type TimeRequestSource = 'seek' | 'playback' | 'retry';
export type TimeRequestListener = (et: number, source: TimeRequestSource) => void;

/** Preset rate tiers for cycling through with faster()/slower() */
const RATE_TIERS = [
  -31556952,  // -1 yr/s
  -2592000,   // -1 mo/s
  -604800,    // -1 wk/s
  -86400,     // -1 day/s
  -3600,      // -1 hr/s
  -60,        // -1 min/s
  -30,        // -0.5 min/s
  -2,         // -2x
  -1,         // -1x (real-time reverse)
  0,          // paused (special: not selectable via faster/slower, only via pause)
  1,          // 1x (real-time)
  2,          // 2x (real-time)
  30,         // 0.5 min/s
  60,         // 1 min/s
  3600,       // 1 hr/s
  86400,      // 1 day/s
  604800,     // 1 wk/s
  2592000,    // 1 mo/s
  31556952,   // 1 yr/s
];

/** Human-readable label for a rate value */
export function rateLabel(rate: number): string {
  const abs = Math.abs(rate);
  const sign = rate < 0 ? '-' : '';
  if (abs === 0) return 'Paused';
  if (abs === 1) return `${sign}1x`;
  if (abs === 60) return `${sign}1 min/s`;
  if (abs === 3600) return `${sign}1 hr/s`;
  if (abs === 86400) return `${sign}1 day/s`;
  if (abs === 604800) return `${sign}1 wk/s`;
  if (abs === 2592000) return `${sign}1 mo/s`;
  if (abs === 31556952) return `${sign}1 yr/s`;
  if (abs >= 86400) return `${sign}${(abs / 86400).toFixed(0)} day/s`;
  if (abs >= 3600) return `${sign}${(abs / 3600).toFixed(0)} hr/s`;
  if (abs >= 60) return `${sign}${(abs / 60).toFixed(0)} min/s`;
  return `${sign}${abs}x`;
}

export class TimeController {
  private _et: number;
  private _rate = 1;
  private _playing = false;
  private _listeners = new Set<TimeListener>();
  private _requestListeners = new Set<TimeRequestListener>();
  /** Where navigation or playback asked the clock to be; differs from et only while a gate holds it. */
  private _requestedEt: number;
  private _gate: ((et: number) => boolean) | null = null;
  private _lastWallMs = 0;
  private _animFrameId = 0;

  /** Optional time bounds — if set, ET is clamped to [minEt, maxEt] */
  private _minEt = -Infinity;
  private _maxEt = Infinity;

  constructor(initialEt = 0) {
    this._et = initialEt;
    this._requestedEt = initialEt;
  }

  get et(): number { return this._et; }
  get rate(): number { return this._rate; }
  get playing(): boolean { return this._playing; }
  get minEt(): number { return this._minEt; }
  get maxEt(): number { return this._maxEt; }
  /** The epoch last asked for. Equal to {@link et} unless a gate is holding the displayed epoch back. */
  get requestedEt(): number { return this._requestedEt; }
  /** True while the displayed epoch is held short of the requested one. */
  get holding(): boolean { return this._requestedEt !== this._et; }

  /**
   * Refuse epochs the scene cannot show yet (a streamed kernel pool still
   * loading them, #440). A refused epoch is remembered as requested and told to
   * onRequest listeners, but et does not move and onTimeChange does not fire,
   * so nothing is drawn from an incomplete pool. Playback stalls in place and
   * moves on by itself once the gate opens; call {@link releaseHold} to retry a
   * held seek. Each new request replaces the previous one: the latest wins.
   */
  setGate(gate: ((et: number) => boolean) | null): void {
    this._gate = gate;
    if (!gate) this.releaseHold();
  }

  /** Move to the held requested epoch if the gate now lets it through. */
  releaseHold(): boolean {
    if (!this.holding) return false;
    return this.move(this._requestedEt, 'retry');
  }

  /** Every request, held or not (e.g. to start loading what it needs), with why it was made. */
  onRequest(listener: TimeRequestListener): () => void {
    this._requestListeners.add(listener);
    return () => this._requestListeners.delete(listener);
  }

  private move(et: number, source: TimeRequestSource = 'seek'): boolean {
    this._requestedEt = et;
    for (const fn of this._requestListeners) fn(et, source);
    if (this._gate && et !== this._et && !this._gate(et)) return false;
    this._et = et;
    this._requestedEt = et;
    this.notify();
    return true;
  }

  /** Set time bounds. Pass -Infinity/Infinity to remove a bound. */
  setBounds(minEt: number, maxEt: number): void {
    this._minEt = minEt;
    this._maxEt = maxEt;
    // Clamp current time if outside new bounds
    this._et = Math.max(minEt, Math.min(maxEt, this._et));
    this._requestedEt = Math.max(minEt, Math.min(maxEt, this._requestedEt));
  }

  setTime(et: number): void {
    this.move(this.clamp(et));
  }

  setRate(rate: number): void {
    this._rate = rate;
  }

  play(): void {
    if (this._playing) return;
    this._playing = true;
    this._lastWallMs = performance.now();
    this.tick();
  }

  pause(): void {
    this._playing = false;
    if (this._animFrameId) {
      cancelAnimationFrame(this._animFrameId);
      this._animFrameId = 0;
    }
  }

  toggle(): void {
    if (this._playing) this.pause();
    else this.play();
  }

  /** Reverse the current playback direction (negate rate) */
  reverse(): void {
    this._rate = -this._rate;
  }

  /** Step forward by dt seconds (useful for frame-by-frame) */
  step(dt: number): void {
    // From the requested epoch, so repeated steps while held accumulate.
    this.move(this.clamp(this._requestedEt + dt));
  }

  /** Step forward by one interval (default: 60s, scales with |rate|) */
  stepForward(seconds?: number): void {
    this.step(seconds ?? this.defaultStepSize());
  }

  /** Step backward by one interval (default: 60s, scales with |rate|) */
  stepBackward(seconds?: number): void {
    this.step(-(seconds ?? this.defaultStepSize()));
  }

  /** Increase playback speed to the next tier. If paused, starts at 1x forward. */
  faster(): void {
    const idx = this.closestTierIndex(this._rate);
    // Skip the 0 (paused) tier
    let next = Math.min(idx + 1, RATE_TIERS.length - 1);
    if (RATE_TIERS[next] === 0) next = Math.min(next + 1, RATE_TIERS.length - 1);
    this._rate = RATE_TIERS[next];
  }

  /** Decrease playback speed to the previous tier. If paused, starts at -1x reverse. */
  slower(): void {
    const idx = this.closestTierIndex(this._rate);
    let prev = Math.max(idx - 1, 0);
    if (RATE_TIERS[prev] === 0) prev = Math.max(prev - 1, 0);
    this._rate = RATE_TIERS[prev];
  }

  /** Get the available rate tiers (for building UI controls) */
  static get rateTiers(): readonly number[] {
    return RATE_TIERS;
  }

  onTimeChange(listener: TimeListener): () => void {
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  dispose(): void {
    this.pause();
    this._listeners.clear();
    this._requestListeners.clear();
    this._gate = null;
  }

  private tick = (): void => {
    if (!this._playing) return;
    const now = performance.now();
    const wallDt = (now - this._lastWallMs) / 1000;
    this._lastWallMs = now;
    // Held by the gate (a seek, or playback that reached unready time): retry
    // the held request rather than replace it, and resume playing from there
    // once it lands. Wall time spent waiting is not owed to the clock.
    if (this.holding) {
      this.move(this._requestedEt, 'playback');
      this._animFrameId = requestAnimationFrame(this.tick);
      return;
    }
    const unclamped = this._et + wallDt * this._rate;
    const newEt = this.clamp(unclamped);
    if (!this.move(newEt, 'playback')) {
      this._animFrameId = requestAnimationFrame(this.tick);
      return;
    }
    // If clamping actually constrained the value, we've hit a bound — pause
    if (unclamped !== newEt) {
      this.pause();
      return;
    }
    this._animFrameId = requestAnimationFrame(this.tick);
  };

  private notify(): void {
    for (const fn of this._listeners) fn(this._et);
  }

  private clamp(et: number): number {
    return Math.max(this._minEt, Math.min(this._maxEt, et));
  }

  /** Default step size: one "screen second" worth of ET, minimum 1s */
  private defaultStepSize(): number {
    return Math.max(1, Math.abs(this._rate));
  }

  private closestTierIndex(rate: number): number {
    let best = 0;
    let bestDist = Math.abs(rate - RATE_TIERS[0]);
    for (let i = 1; i < RATE_TIERS.length; i++) {
      const dist = Math.abs(rate - RATE_TIERS[i]);
      if (dist < bestDist) {
        bestDist = dist;
        best = i;
      }
    }
    return best;
  }
}
