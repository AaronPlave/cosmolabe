<script lang="ts">
  /**
   * The mission overview (#344 owner review): the whole mission at a glance
   * above the detail axis — phase bands, meaningful encounters, activity,
   * event and observation density, what window-limited tracks have not yet
   * queried, the visible window as a brush, and the playhead.
   *
   * The brush navigates the *viewport*, never the clock: drag the brush to
   * pan, its edges to zoom, drag across empty overview to frame that span,
   * click to centre the window there, double-click a phase to fit it, and
   * wheel or pinch to zoom the window about the pointer. Only the playhead
   * seeks: drag it. The mapping is frozen for the length of any gesture, so
   * the content never slides under the pointer. Hover reads the model in
   * memory (no seeks, no geometry, no downloads).
   */
  import { missionOverviewModel, overviewWindow, type OverviewInput } from '../../lib/mission-overview';
  import { etToUtcString } from '../../lib/viewer-state.svelte';
  import { setTimelineHover, wheelGesture } from '../../lib/timeline.svelte';

  interface Props {
    input: OverviewInput;
    /** The visible window, ET. */
    windowStart: number;
    windowEnd: number;
    /** The clock, ET. */
    et: number;
    /** The narrowest window, seconds. */
    minSpan: number;
    /** Show a new window (viewport navigation only). */
    onWindow: (start: number, end: number) => void;
    /** Move the clock (the playhead drag only). */
    onSeek?: (et: number) => void;
  }

  let { input: liveInput, windowStart, windowEnd, et, minSpan, onWindow, onSeek }: Props = $props();

  // A gesture holds the mapping it started with: the live input widens to
  // the window, and a moving scale under a dragging pointer is unusable.
  let frozen = $state<OverviewInput | null>(null);
  let thaw: ReturnType<typeof setTimeout> | undefined;
  const input = $derived(frozen ?? liveInput);
  function freeze() { clearTimeout(thaw); if (!frozen) frozen = liveInput; }
  function release(afterMs = 0) {
    clearTimeout(thaw);
    if (afterMs > 0) thaw = setTimeout(() => { frozen = null; }, afterMs);
    else frozen = null;
  }
  $effect(() => () => clearTimeout(thaw));

  let width = $state(0);
  let plot = $state<HTMLDivElement>();
  const model = $derived(missionOverviewModel(input, width || 600));
  const span = $derived(input.end - input.start);
  const frac = (t: number) => (span > 0 ? (t - input.start) / span : 0);
  const brushLeft = $derived(Math.max(0, Math.min(1, frac(windowStart))));
  const brushRight = $derived(Math.max(0, Math.min(1, frac(windowEnd))));
  const playhead = $derived(frac(et));
  const base = $derived({ start: input.start, end: input.end });

  const SLOP = 3;
  let drag: { id: number; mode: 'pan' | 'start' | 'end' | 'pending' | 'range' | 'seek'; x: number; fromEt: number; window: { start: number; end: number } } | null = null;
  let seeking = $state(false);
  const etAt = (clientX: number) => {
    const r = plot!.getBoundingClientRect();
    return input.start + Math.max(0, Math.min(1, (clientX - r.left) / Math.max(1, r.width))) * span;
  };
  function down(e: PointerEvent) {
    if (e.button !== 0 || !plot || !(span > 0)) return;
    const target = e.target as Element;
    const mode = target.closest('.mo-playhead-hit') && onSeek ? 'seek'
      : target.closest('[data-edge="start"]') ? 'start' : target.closest('[data-edge="end"]') ? 'end'
      : target.closest('.mo-brush') ? 'pan' : 'pending';
    freeze();
    drag = { id: e.pointerId, mode, x: e.clientX, fromEt: etAt(e.clientX), window: { start: windowStart, end: windowEnd } };
    seeking = mode === 'seek';
    if (seeking) tip = null;
    plot.setPointerCapture(e.pointerId);
    e.preventDefault();
  }
  function move(e: PointerEvent) {
    if (!drag || drag.id !== e.pointerId) { hover(e); return; }
    const at = etAt(e.clientX);
    if (drag.mode === 'seek') { onSeek?.(at); return; }
    if (drag.mode === 'pending') {
      if (Math.abs(e.clientX - drag.x) < SLOP) return;
      drag.mode = 'range';
    }
    const next = drag.mode === 'pan' ? overviewWindow(base, drag.window, { kind: 'pan', delta: at - drag.fromEt }, minSpan)
      : drag.mode === 'range' ? overviewWindow(base, drag.window, { kind: 'range', from: drag.fromEt, to: at }, minSpan)
      : overviewWindow(base, drag.window, { kind: 'edge', edge: drag.mode, to: at }, minSpan);
    onWindow(next.start, next.end);
  }
  function up(e: PointerEvent) {
    if (!drag || drag.id !== e.pointerId) return;
    if (drag.mode === 'pending') {
      const next = overviewWindow(base, drag.window, { kind: 'center', at: drag.fromEt }, minSpan);
      onWindow(next.start, next.end);
    }
    drag = null;
    seeking = false;
    release();
    if (plot?.hasPointerCapture(e.pointerId)) plot.releasePointerCapture(e.pointerId);
  }

  // Wheel or pinch over the overview zooms the visible window about the
  // pointer; a sideways swipe pans it. It never seeks.
  const readWheel = wheelGesture();
  function wheel(e: WheelEvent) {
    if (!plot || !(span > 0)) return;
    const action = readWheel(e, { now: e.timeStamp, overRuler: true, pagePx: plot.clientWidth });
    if (!action || action.kind === 'scroll') return;
    e.preventDefault();
    freeze();
    release(250);
    const w = { start: windowStart, end: windowEnd }, s = windowEnd - windowStart;
    let next: { start: number; end: number };
    if (action.kind === 'pan') {
      next = overviewWindow(base, w, { kind: 'pan', delta: (action.px / Math.max(1, plot.clientWidth)) * span }, minSpan);
    } else {
      // About the pointer inside the window; outside it, about the nearer
      // edge, so the window grows or shrinks in place and never jumps.
      const at = Math.max(windowStart, Math.min(windowEnd, etAt(e.clientX)));
      const f = s > 0 ? (at - windowStart) / s : 0.5;
      const ns = s * action.factor, from = at - f * ns;
      next = overviewWindow(base, w, { kind: 'range', from, to: from + ns }, minSpan);
    }
    tip = null;
    onWindow(next.start, next.end);
  }
  function fitPhase(p: { left: number; right: number }) {
    const s = input.start + p.left * span, end = input.start + p.right * span;
    const pad = (end - s) * 0.04;
    const next = overviewWindow(base, { start: s - pad, end: end + pad }, { kind: 'pan', delta: 0 }, minSpan);
    onWindow(next.start, next.end);
  }
  function onKey(e: KeyboardEvent) {
    const w = { start: windowStart, end: windowEnd }, s = windowEnd - windowStart;
    let next: { start: number; end: number } | null = null;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') next = overviewWindow(base, w, { kind: 'pan', delta: (e.key === 'ArrowLeft' ? -0.1 : 0.1) * s }, minSpan);
    else if (e.key === '+' || e.key === '=' || e.key === '-') {
      const k = e.key === '-' ? 1.25 : 0.8, mid = (windowStart + windowEnd) / 2;
      next = overviewWindow(base, w, { kind: 'range', from: mid - (s * k) / 2, to: mid + (s * k) / 2 }, minSpan);
    }
    if (!next) return;
    e.preventDefault();
    onWindow(next.start, next.end);
  }

  // Hover: what is at the pointer, from the model alone, in one grammar.
  // An exact encounter gives its name and exact time; anywhere else, the
  // bin under the pointer gives its interval and what it counts. A bin is
  // never presented as one event or one epoch.
  let tip = $state<{ x: number; lines: string[] } | null>(null);
  const day = (t: number) => etToUtcString(t).slice(0, 10);
  const counted = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  function hover(e: PointerEvent) {
    // The overview has its own readout: no detail ghost or second tip.
    setTimelineHover(null);
    if (!plot || !(span > 0)) return;
    const r = plot.getBoundingClientRect();
    const f = (e.clientX - r.left) / Math.max(1, r.width);
    if (f < 0 || f > 1) { tip = null; return; }
    const near = model.encounters.find(t => Math.abs(t.x - f) * r.width <= 4);
    if (near) {
      tip = { x: near.x, lines: [near.label, etToUtcString(input.start + near.x * span)] };
      return;
    }
    const bin = Math.min(model.binCount - 1, Math.floor(f * model.binCount));
    const from = input.start + (bin / model.binCount) * span, to = input.start + ((bin + 1) / model.binCount) * span;
    const lines = [day(from) === day(to) ? day(from) : `${day(from)} – ${day(to)}`];
    const phase = model.phases.find(p => f >= p.left && f <= p.right);
    if (phase) lines.push(phase.label);
    const a = model.activityCounts[bin] ?? 0, o = model.observationCounts[bin] ?? 0;
    if (a) lines.push(counted(a, 'activity or event', 'activities and events'));
    if (o) lines.push(`${counted(o, 'observation', 'observations')} loaded`);
    const unqueried = model.notQueried.find(q => f >= q.left && f <= q.right);
    if (unqueried) lines.push(unqueried.all ? 'Not queried yet: records here are unknown' : `Not queried yet by ${unqueried.missing.join(', ')}`);
    else if (!a && !o) lines.push('No records');
    if (outsideMission(f)) lines.push('Outside the mission');
    tip = { x: f, lines };
  }
  const missionLeft = $derived(input.missionStart != null ? Math.max(0, frac(input.missionStart)) : 0);
  const missionRight = $derived(input.missionEnd != null ? Math.min(1, frac(input.missionEnd)) : 1);
  const outsideMission = (f: number) => f < missionLeft || f > missionRight;
</script>

<div class="mission-overview" data-tl-no-axis role="group" aria-label="Mission overview">
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div bind:this={plot} class="mo-plot" bind:clientWidth={width}
    class:seeking
    onpointerdown={down} onpointermove={e => { e.stopPropagation(); move(e); }} onpointerup={up} onpointercancel={up}
    onwheel={wheel}
    onpointerleave={() => { tip = null; }}>
    <div class="mo-phases">
      {#each model.phases as p (p.id)}
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div class="mo-phase" style="left:{p.left * 100}%; width:{(p.right - p.left) * 100}%;{p.color ? ` --phase:${p.color}` : ''}"
          ondblclick={() => fitPhase(p)} title={`${p.label} · double-click to fit`}>{#if p.labelled}<span>{p.label}</span>{/if}</div>
      {/each}
    </div>
    <div class="mo-density" aria-hidden="true">
      {#each model.notQueried as q}
        <div class="mo-unqueried" class:partly={!q.all} style="left:{q.left * 100}%; width:{(q.right - q.left) * 100}%"></div>
      {/each}
      {#each model.activityDensity as d, i}
        {#if d > 0}<div class="mo-bar act" style="left:{(i / model.binCount) * 100}%; width:{100 / model.binCount}%; height:{d * 50}%"></div>{/if}
      {/each}
      {#each model.observationDensity as d, i}
        {#if d > 0}<div class="mo-bar obs" style="left:{(i / model.binCount) * 100}%; width:{100 / model.binCount}%; height:{d * 50}%"></div>{/if}
      {/each}
      {#each model.encounters as t (t.id)}
        <div class="mo-tick" class:labelled={t.labelled} style="left:{t.x * 100}%"></div>
      {/each}
    </div>
    <div class="mo-labels" aria-hidden="true">
      {#each model.encounters.filter(t => t.labelled) as t (t.id)}
        <span class="mo-label" style="left:{t.x * 100}%; max-width:{t.labelWidth}px">{t.label}</span>
      {/each}
    </div>
    <!-- Outside the mission (the window can go there), and outside the
         visible window: subdued, so the brush reads at a glance. -->
    {#if missionLeft > 0}<div class="mo-outside" style="left:0; width:{missionLeft * 100}%"></div>{/if}
    {#if missionRight < 1}<div class="mo-outside" style="left:{missionRight * 100}%; right:0"></div>{/if}
    <div class="mo-shade" style="left:0; width:{brushLeft * 100}%"></div>
    <div class="mo-shade" style="left:{brushRight * 100}%; right:0"></div>
    <div class="mo-extent" aria-hidden="true"><span>{day(input.start)}</span><span>{day(input.end)}</span></div>
    {#if playhead >= 0 && playhead <= 1}
      <div class="mo-playhead" style="left:{playhead * 100}%"></div>
      {#if onSeek}<div class="mo-playhead-hit" style="left:{playhead * 100}%" title="Drag to move the time"><span class="mo-knob"></span></div>{/if}
    {/if}
    <!-- The visible window: drag to pan, edges to zoom. -->
    <div class="mo-brush" role="slider" tabindex="0" aria-label="Visible window: arrows pan, plus and minus zoom"
      aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(brushLeft * 100)}
      aria-valuetext={`${etToUtcString(windowStart)} to ${etToUtcString(windowEnd)}`}
      style="left:{brushLeft * 100}%; width:max(10px, {(brushRight - brushLeft) * 100}%)" onkeydown={onKey}>
      <span class="mo-edge" data-edge="start"></span>
      <span class="mo-edge" data-edge="end"></span>
    </div>
    {#if tip}
      <div class="mo-tip" style="left:{tip.x * 100}%" role="status">
        {#each tip.lines as line}<div>{line}</div>{/each}
      </div>
    {/if}
  </div>
</div>

<style>
  .mission-overview { padding: 12px 0 2px; border-bottom: 1px solid var(--color-chrome-border); }
  .mo-plot { position: relative; height: 38px; margin-left: var(--tl-gutter, 0px); width: var(--tl-axis, 100%); cursor: crosshair; touch-action: none; user-select: none; }
  .mo-phases { position: absolute; left: 0; right: 0; top: 0; height: 13px; }
  .mo-phase { position: absolute; top: 0; bottom: 0; overflow: hidden; border-radius: 2px; background: color-mix(in srgb, var(--phase, #8a96a8) 30%, transparent); border-inline: 1px solid color-mix(in srgb, var(--phase, #8a96a8) 60%, transparent); color: var(--color-text-secondary); font-size: var(--text-section); line-height: 13px; white-space: nowrap; }
  .mo-phase span { position: relative; z-index: 2; padding: 0 4px; }
  .mo-density { position: absolute; left: 0; right: 0; top: 15px; height: 12px; }
  .mo-bar { position: absolute; }
  .mo-bar.act { bottom: 50%; background: color-mix(in srgb, var(--color-event-accent, #c9a2ff) 70%, transparent); }
  .mo-bar.obs { top: 50%; background: color-mix(in srgb, #6cadd4 75%, transparent); }
  /* Not queried is unknown, not zero: hatched, never blank. */
  .mo-unqueried { position: absolute; top: 50%; bottom: 0; background: repeating-linear-gradient(135deg, rgb(255 255 255 / 9%) 0 2px, transparent 2px 5px); }
  .mo-unqueried.partly { background: repeating-linear-gradient(135deg, rgb(255 255 255 / 5%) 0 1px, transparent 1px 6px); }
  .mo-tick { position: absolute; top: -2px; bottom: -2px; width: 1px; background: rgb(255 255 255 / 35%); }
  .mo-tick.labelled { background: rgb(255 255 255 / 70%); }
  .mo-labels { position: absolute; left: 0; right: 0; top: 28px; height: 10px; z-index: 2; pointer-events: none; }
  .mo-label { position: absolute; transform: translateX(-50%); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-text-secondary); font-size: var(--text-section); line-height: 10px; }
  .mo-playhead { position: absolute; top: -2px; bottom: -2px; width: 2px; margin-left: -1px; background: var(--color-playhead, #ffffff); pointer-events: none; z-index: 4; }
  /* The playhead's grip is a cap above the strip, 13px wide: it never covers
     the brush, so the brush always pans and its edges always resize. */
  .mo-playhead-hit { position: absolute; top: -12px; height: 10px; width: 13px; margin-left: -6.5px; cursor: ew-resize; z-index: 5; }
  .mo-knob { position: absolute; left: 3px; top: 2px; width: 0; height: 0; border-left: 3.5px solid transparent; border-right: 3.5px solid transparent; border-top: 6px solid var(--color-playhead, #ffffff); }
  .mo-plot.seeking { cursor: ew-resize; }
  .mo-brush { z-index: 3; position: absolute; top: -2px; bottom: -2px; border: 1px solid var(--color-accent); border-radius: 2px; background: transparent; box-shadow: 0 0 0 1px rgb(0 0 0 / 40%); cursor: grab; }
  /* Outside the brush the plot dims; its text stays readable above it. */
  .mo-shade { position: absolute; top: -2px; bottom: -2px; background: rgb(8 10 14 / 50%); pointer-events: none; z-index: 1; }
  .mo-outside { position: absolute; top: 0; bottom: 0; background: repeating-linear-gradient(90deg, rgb(255 255 255 / 4%) 0 1px, transparent 1px 4px); pointer-events: none; }
  .mo-extent { position: absolute; z-index: 2; left: 0; right: 0; top: 28px; display: flex; justify-content: space-between; color: var(--color-text-muted); font-size: var(--text-section); line-height: 10px; pointer-events: none; }
  .mo-brush:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 1px; }
  /* Edges sit just outside the brush: however narrow it is, its body pans. */
  .mo-edge { position: absolute; top: 0; bottom: 0; width: 7px; cursor: ew-resize; }
  .mo-edge[data-edge="start"] { left: -8px; }
  .mo-edge[data-edge="end"] { right: -8px; }
  .mo-tip { z-index: 6; position: absolute; bottom: calc(100% + 4px); transform: translateX(-50%); padding: 3px 6px; border: 1px solid var(--color-chrome-border); border-radius: 4px; background: var(--color-surface-1); color: var(--color-text-primary); font-size: var(--text-label); white-space: nowrap; pointer-events: none; }
</style>
