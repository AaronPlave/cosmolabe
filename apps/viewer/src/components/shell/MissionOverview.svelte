<script lang="ts" module>
  /** A hover readout for the dock to draw in the timeline's shared callout. */
  export interface OverviewTip {
    title: string;
    lines: string[];
    /** Client coordinates of the anchor: the pointer's x, just above the strip. */
    x: number;
    y: number;
  }
</script>

<script lang="ts">
  /**
   * The mission overview (#344): a stable frame of reference above the
   * detail axis. Its domain is the catalog's navigable range, which never
   * contracts as the detail window zooms or pans, so the brush is always the
   * visible window's true proportion of it.
   *
   * Bands appear only for data the scene has: phases, encounters,
   * activity/event starts, loaded observations, and what window-limited
   * providers have not queried. The record extent (activities, else loaded
   * observations and events) is marked for what it is, never as the
   * mission's lifetime.
   *
   * Gestures, each with its own target: drag the brush to pan, its handles to
   * resize, click elsewhere to centre the window there (twice on a phase to
   * fit it), wheel or pinch to zoom the same window the ruler zooms, and drag
   * the playhead's grip (the cap above the strip) to seek. Only the grip
   * moves the clock. A cancelled gesture puts back what it changed.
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
    /** Zoom the window by `factor` about `anchorEt`: the ruler's own zoom. */
    onZoom: (factor: number, anchorEt: number) => void;
    /** Slide the window by `seconds`: the ruler's own pan. */
    onPan: (seconds: number) => void;
    /** Seek (the grip only), through the shared scrub path. */
    onSeek?: (et: number) => void;
    /** A seek drag was cancelled. */
    onSeekCancel?: () => void;
    /** The hover readout, drawn by the dock in the shared callout. */
    onTip?: (tip: OverviewTip | null) => void;
  }

  let { input, windowStart, windowEnd, et, minSpan, onWindow, onZoom, onPan, onSeek, onSeekCancel, onTip }: Props = $props();

  let width = $state(0);
  let plot = $state<HTMLDivElement>();
  const model = $derived(missionOverviewModel(input, width || 600));
  const span = $derived(input.end - input.start);
  const frac = (t: number) => (span > 0 ? (t - input.start) / span : 0);
  const clamp01 = (f: number) => Math.max(0, Math.min(1, f));
  const base = $derived({ start: input.start, end: input.end });

  // ── Layout: only the bands there is data for ──
  const hasPhases = $derived(model.phases.length > 0);
  const hasActivity = $derived(model.activityCounts.some(c => c > 0));
  const hasObs = $derived(model.observationCounts.some(c => c > 0) || model.notQueried.length > 0);
  const labelled = $derived(model.encounters.filter(t => t.labelled));
  const PHASE_H = 12, LABEL_H = 11, AXIS_H = 12, GAP = 2;
  const densityH = $derived(hasActivity && hasObs ? 10 : hasActivity || hasObs ? 18 : model.encounters.length ? 8 : 0);
  const layout = $derived.by(() => {
    let y = 0;
    const phase = hasPhases ? { top: y, h: PHASE_H } : null;
    if (phase) y += PHASE_H + GAP;
    const marksTop = y;
    const act = hasActivity ? { top: y, h: densityH } : null;
    if (act) y += densityH;
    const obs = hasObs ? { top: y, h: densityH } : null;
    if (obs) y += densityH;
    if (!act && !obs && densityH) y += densityH;
    const marks = { top: marksTop, h: Math.max(6, y - marksTop) };
    const labels = labelled.length ? { top: y + 1, h: LABEL_H } : null;
    if (labels) y += LABEL_H + 1;
    const axis = { top: y + 1, h: AXIS_H };
    y += AXIS_H + 1;
    return { phase, act, obs, marks, labels, axis, height: y };
  });

  // ── The brush: its true proportion, with a target at least 16 px wide ──
  const brushL = $derived(clamp01(frac(windowStart)));
  const brushR = $derived(clamp01(frac(windowEnd)));
  const whole = $derived(brushL <= 0.0005 && brushR >= 0.9995);
  const HIT_MIN = 16;
  const hit = $derived.by(() => {
    const w = width || 1, l = brushL * w, bw = Math.max(0, (brushR - brushL) * w);
    const hw = Math.min(w, Math.max(HIT_MIN, bw));
    const hl = Math.max(0, Math.min(w - hw, l + bw / 2 - hw / 2));
    return { left: hl, width: hw };
  });
  const playhead = $derived(frac(et));

  // ── Gestures ──
  const SLOP = 3;
  type Mode = 'pan' | 'start' | 'end' | 'pending' | 'range' | 'seek';
  let drag = $state<{ id: number; mode: Mode; x: number; fromEt: number; window: { start: number; end: number }; moved: boolean } | null>(null);
  const etAt = (clientX: number) => {
    const r = plot!.getBoundingClientRect();
    return input.start + clamp01((clientX - r.left) / Math.max(1, r.width)) * span;
  };
  function down(e: PointerEvent) {
    if (e.button !== 0 || !plot || !(span > 0)) return;
    const target = e.target as Element;
    const mode: Mode = target.closest('.mo-grip') && onSeek ? 'seek'
      : target.closest('[data-edge="start"]') ? 'start' : target.closest('[data-edge="end"]') ? 'end'
      : target.closest('.mo-brush-hit') ? 'pan' : 'pending';
    drag = { id: e.pointerId, mode, x: e.clientX, fromEt: etAt(e.clientX), window: { start: windowStart, end: windowEnd }, moved: false };
    tip(null);
    plot.setPointerCapture(e.pointerId);
    e.preventDefault();
  }
  function move(e: PointerEvent) {
    if (!drag || drag.id !== e.pointerId) { hover(e); return; }
    const at = etAt(e.clientX);
    if (Math.abs(e.clientX - drag.x) >= SLOP) drag.moved = true;
    if (drag.mode === 'seek') { if (drag.moved) onSeek?.(at); return; }
    if (drag.mode === 'pending') {
      if (!drag.moved) return;
      drag.mode = 'range';
    }
    const next = drag.mode === 'pan' ? overviewWindow(base, drag.window, { kind: 'pan', delta: at - drag.fromEt }, minSpan)
      : drag.mode === 'range' ? overviewWindow(base, drag.window, { kind: 'range', from: drag.fromEt, to: at }, minSpan)
      : overviewWindow(base, drag.window, { kind: 'edge', edge: drag.mode, to: at }, minSpan);
    onWindow(next.start, next.end);
  }
  let lastClick: { t: number; phase: string } | null = null;
  function up(e: PointerEvent) {
    if (!drag || drag.id !== e.pointerId) return;
    const d = drag;
    finish(e);
    if (d.mode === 'seek' && !d.moved) onSeek?.(etAt(e.clientX));
    const click = d.mode === 'pending' || (d.mode === 'pan' && !d.moved);
    if (!click) return;
    // A click: centre the window there (outside it); a second click on the
    // same phase fits the phase.
    const ph = phaseAt(e);
    if (ph && lastClick && lastClick.phase === ph.id && e.timeStamp - lastClick.t < 400) {
      lastClick = null;
      fitPhase(ph);
      return;
    }
    lastClick = ph ? { t: e.timeStamp, phase: ph.id } : null;
    if (d.mode === 'pan') return;
    const next = overviewWindow(base, d.window, { kind: 'center', at: d.fromEt }, minSpan);
    onWindow(next.start, next.end);
  }
  /** A cancelled gesture changes nothing: the window goes back, a seek is withdrawn. */
  function cancel(e: PointerEvent) {
    if (!drag || drag.id !== e.pointerId) return;
    const d = drag;
    finish(e);
    if (d.mode === 'seek') { if (d.moved) onSeekCancel?.(); return; }
    if (d.mode !== 'pending' && d.moved) onWindow(d.window.start, d.window.end);
  }
  function finish(e: PointerEvent) {
    drag = null;
    if (plot?.hasPointerCapture(e.pointerId)) plot.releasePointerCapture(e.pointerId);
  }
  function fitPhase(p: { left: number; right: number }) {
    const s = input.start + p.left * span, end = input.start + p.right * span;
    const pad = (end - s) * 0.04;
    const next = overviewWindow(base, { start: s - pad, end: end + pad }, { kind: 'pan', delta: 0 }, minSpan);
    onWindow(next.start, next.end);
  }
  function onKey(e: KeyboardEvent) {
    const w = { start: windowStart, end: windowEnd }, s = windowEnd - windowStart;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      const next = overviewWindow(base, w, { kind: 'pan', delta: (e.key === 'ArrowLeft' ? -0.1 : 0.1) * s }, minSpan);
      onWindow(next.start, next.end);
    } else if (e.key === '+' || e.key === '=' || e.key === '-') {
      e.preventDefault();
      onZoom(e.key === '-' ? 1.25 : 0.8, (windowStart + windowEnd) / 2);
    }
  }

  // Wheel or pinch zooms the same window as the ruler, by the same rule:
  // about the pointer, clamped to the window (so outside it, about its
  // nearer edge). A sideways swipe pans. Neither seeks.
  const readWheel = wheelGesture();
  function wheel(e: WheelEvent) {
    if (!plot || !(span > 0)) return;
    const action = readWheel(e, { now: e.timeStamp, overRuler: true, pagePx: plot.clientWidth });
    if (!action || action.kind === 'scroll') return;
    e.preventDefault();
    tip(null);
    if (action.kind === 'pan') onPan((action.px / Math.max(1, plot.clientWidth)) * span);
    else onZoom(action.factor, etAt(e.clientX));
  }

  // ── Hover: band-aware, in the timeline's shared callout ──
  function tip(t: OverviewTip | null) { onTip?.(t); }
  const fullDay = (t: number) => etToUtcString(t).slice(0, 10);
  const minute = (t: number) => etToUtcString(t).slice(0, 16);
  /** Dates at the granularity a span needs: a day, else to the minute. */
  const stamp = (t: number, scale: number) => (scale >= 2 * 86400 ? fullDay(t) : minute(t));
  const range = (a: number, b: number, scale: number) => {
    const x = stamp(a, scale), y = stamp(b, scale);
    return x === y ? x : `${x} – ${y}`;
  };
  const counted = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  function phaseAt(e: PointerEvent) {
    if (!plot || !layout.phase) return null;
    const r = plot.getBoundingClientRect();
    const y = e.clientY - r.top, f = (e.clientX - r.left) / Math.max(1, r.width);
    if (y < layout.phase.top || y > layout.phase.top + layout.phase.h) return null;
    return model.phases.find(p => f >= p.left && f <= p.right) ?? null;
  }
  function hover(e: PointerEvent) {
    // The overview has its own readout: no detail ghost or second tip.
    setTimelineHover(null);
    if (!plot || !(span > 0)) return;
    const r = plot.getBoundingClientRect();
    const f = (e.clientX - r.left) / Math.max(1, r.width), y = e.clientY - r.top;
    if (f < 0 || f > 1) { tip(null); return; }
    const anchor = { x: e.clientX, y: r.top - 14 };
    const L = layout;
    // Phase band: the phase and its exact interval.
    if (L.phase && y >= L.phase.top && y <= L.phase.top + L.phase.h) {
      const p = model.phases.find(q => f >= q.left && f <= q.right);
      if (p) {
        const a = input.start + p.left * span, b = input.start + p.right * span;
        tip({ title: p.label, lines: [`Phase · ${range(a, b, b - a)}`, 'Click twice to fit'], ...anchor });
        return;
      }
    }
    // Axis row: the time at the pointer.
    if (y >= L.axis.top) { tip({ title: etToUtcString(input.start + f * span), lines: [], ...anchor }); return; }
    // Marks and labels: the nearest encounter within reach.
    const reach = 5 / Math.max(1, r.width);
    let near: (typeof model.encounters)[number] | null = null;
    for (const t of model.encounters) if (Math.abs(t.x - f) <= reach && (!near || Math.abs(t.x - f) < Math.abs(near.x - f))) near = t;
    if (near) { tip({ title: near.label, lines: [etToUtcString(input.start + near.x * span)], ...anchor }); return; }
    // Density: the bin's interval and what it counts.
    const bin = Math.min(model.binCount - 1, Math.max(0, Math.floor(f * model.binCount)));
    const from = input.start + (bin / model.binCount) * span, to = input.start + ((bin + 1) / model.binCount) * span;
    const lines: string[] = [];
    const a = model.activityCounts[bin] ?? 0, o = model.observationCounts[bin] ?? 0;
    if (hasActivity) lines.push(a ? counted(a, 'activity or event start', 'activity and event starts') : 'No activity or event starts');
    const unqueried = model.notQueried.find(q => f >= q.left && f <= q.right);
    if (unqueried) lines.push(unqueried.all ? 'Observations not queried here: unknown' : `Not queried by ${unqueried.missing.join(', ')}`);
    else if (hasObs) lines.push(o ? counted(o, 'observation loaded', 'observations loaded') : 'No observations loaded here');
    const ext = input.recordExtent;
    if (ext && (from > ext.end || to < ext.start)) lines.push(`Outside the ${ext.kind} on record`);
    tip({ title: range(from, to, (to - from) * 2), lines, ...anchor });
  }

  const extL = $derived(input.recordExtent ? clamp01(frac(input.recordExtent.start)) : 0);
  const extR = $derived(input.recordExtent ? clamp01(frac(input.recordExtent.end)) : 1);
</script>

<div class="mission-overview" data-tl-no-axis role="group" aria-label="Mission overview">
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div bind:this={plot} class="mo-plot" bind:clientWidth={width} style="height: {layout.height}px"
    class:dragging={drag != null} class:seeking={drag?.mode === 'seek'}
    onpointerdown={down} onpointermove={e => { e.stopPropagation(); move(e); }} onpointerup={up}
    onpointercancel={cancel} onlostpointercapture={cancel}
    onwheel={wheel}
    onpointerleave={() => { if (!drag) tip(null); }}>
    {#if layout.phase}
      <div class="mo-phases" style="top:{layout.phase.top}px; height:{layout.phase.h}px">
        {#each model.phases as p, i (p.id)}
          <div class="mo-phase" class:first={i === 0} style="left:{p.left * 100}%; width:{(p.right - p.left) * 100}%;{p.color ? ` --phase:${p.color}` : ''}">{#if p.labelled}<span>{p.label}</span>{/if}</div>
        {/each}
      </div>
    {/if}
    <!-- Outside the records on file: a fine texture, explained on hover. -->
    {#if input.recordExtent}
      {#if extL > 0}<div class="mo-outside" style="left:0; width:{extL * 100}%; top:{layout.marks.top}px; height:{layout.marks.h}px"></div>{/if}
      {#if extR < 1}<div class="mo-outside" style="left:{extR * 100}%; right:0; top:{layout.marks.top}px; height:{layout.marks.h}px"></div>{/if}
    {/if}
    {#if layout.act}
      <div class="mo-density" style="top:{layout.act.top}px; height:{layout.act.h}px" aria-hidden="true">
        {#each model.activityDensity as d, i}
          {#if d > 0}<div class="mo-bar act" style="left:{(i / model.binCount) * 100}%; width:{100 / model.binCount}%; height:{Math.max(12, d * 100)}%"></div>{/if}
        {/each}
      </div>
    {/if}
    {#if layout.obs}
      <div class="mo-density" style="top:{layout.obs.top}px; height:{layout.obs.h}px" aria-hidden="true">
        {#each model.notQueried as q}
          <div class="mo-unqueried" class:partly={!q.all} style="left:{q.left * 100}%; width:{(q.right - q.left) * 100}%"></div>
        {/each}
        {#each model.observationDensity as d, i}
          {#if d > 0}<div class="mo-bar obs" style="left:{(i / model.binCount) * 100}%; width:{100 / model.binCount}%; height:{Math.max(12, d * 100)}%"></div>{/if}
        {/each}
      </div>
    {/if}
    {#if model.encounters.length}
      <div class="mo-ticks" style="top:{layout.marks.top}px; height:{layout.marks.h}px" aria-hidden="true">
        {#each model.encounters as t (t.id)}<div class="mo-tick" class:labelled={t.labelled} style="left:{t.x * 100}%"></div>{/each}
      </div>
    {/if}
    {#if layout.labels}
      <div class="mo-labels" style="top:{layout.labels.top}px; height:{layout.labels.h}px" aria-hidden="true">
        {#each labelled as t (t.id)}<span class="mo-label" style="left:{t.x * 100}%; max-width:{t.labelWidth}px">{t.label}</span>{/each}
      </div>
    {/if}
    <!-- Outside the window the plot dims; text stays readable above it. -->
    {#if !whole}
      <div class="mo-shade" style="left:0; width:{brushL * 100}%; height:{layout.axis.top}px"></div>
      <div class="mo-shade" style="left:{brushR * 100}%; right:0; height:{layout.axis.top}px"></div>
    {/if}
    <div class="mo-axis" style="top:{layout.axis.top}px; height:{layout.axis.h}px" aria-hidden="true">
      <span>{stamp(input.start, span)}</span><span>{stamp(input.end, span)}</span>
    </div>
    {#if playhead >= 0 && playhead <= 1}
      <div class="mo-playhead" style="left:{playhead * 100}%; height:{layout.axis.top}px"></div>
      {#if onSeek}<div class="mo-grip" style="left:{playhead * 100}%" title="Drag to move the time"><span class="mo-knob"></span></div>{/if}
    {/if}
    <!-- The visible window, at its true width; the target and handles are
         separate and never narrower than a finger. -->
    <div class="mo-brush" class:whole class:active={drag != null && drag.mode !== 'seek' && drag.mode !== 'pending'}
      style="left:{brushL * 100}%; width:{(brushR - brushL) * 100}%; height:{layout.axis.top}px"></div>
    <div class="mo-brush-hit" role="slider" tabindex="0" aria-label="Visible window: drag to pan, arrows pan, plus and minus zoom"
      aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(brushL * 100)}
      aria-valuetext={`${etToUtcString(windowStart)} to ${etToUtcString(windowEnd)}`}
      style="left:{hit.left}px; width:{hit.width}px; height:{layout.axis.top}px" onkeydown={onKey}>
      <span class="mo-edge" data-edge="start" aria-hidden="true"></span>
      <span class="mo-edge" data-edge="end" aria-hidden="true"></span>
    </div>
  </div>
</div>

<style>
  .mission-overview { padding: 12px 0 2px; border-bottom: 1px solid var(--color-chrome-border); }
  .mo-plot { position: relative; margin-left: var(--tl-gutter, 0px); width: var(--tl-axis, 100%); cursor: crosshair; touch-action: none; user-select: none; }
  .mo-plot.seeking, .mo-plot.seeking * { cursor: ew-resize; }
  .mo-plot.dragging:not(.seeking), .mo-plot.dragging:not(.seeking) * { cursor: grabbing; }
  /* Phases: contiguous tonal bands, one separator between neighbours. */
  .mo-phases { position: absolute; left: 0; right: 0; }
  .mo-phase { position: absolute; top: 0; bottom: 0; overflow: hidden; background: color-mix(in srgb, var(--phase, #8a96a8) 24%, transparent); border-left: 1px solid rgb(0 0 0 / 55%); color: var(--color-text-secondary); font-size: var(--text-section); line-height: 12px; white-space: nowrap; }
  .mo-phase.first { border-left: none; }
  .mo-phase span { position: relative; z-index: 2; padding: 0 4px; }
  .mo-density { position: absolute; left: 0; right: 0; }
  /* Density is a histogram rising from its row's floor, never a duration bar. */
  .mo-bar { position: absolute; bottom: 0; opacity: 0.85; }
  .mo-bar.act { background: color-mix(in srgb, var(--color-event-accent, #c9a2ff) 55%, transparent); }
  .mo-bar.obs { background: color-mix(in srgb, #6cadd4 60%, transparent); }
  /* Not queried is unknown, not zero: hatched, never blank. */
  .mo-unqueried { position: absolute; top: 0; bottom: 0; background: repeating-linear-gradient(135deg, rgb(255 255 255 / 9%) 0 2px, transparent 2px 5px); }
  .mo-unqueried.partly { background: repeating-linear-gradient(135deg, rgb(255 255 255 / 5%) 0 1px, transparent 1px 6px); }
  /* Encounters: thin full-height pins, brighter where labelled. */
  .mo-ticks { position: absolute; left: 0; right: 0; pointer-events: none; }
  .mo-tick { position: absolute; top: 0; bottom: 0; width: 1px; background: rgb(255 255 255 / 30%); }
  .mo-tick.labelled { background: rgb(255 255 255 / 65%); }
  .mo-labels { position: absolute; left: 0; right: 0; z-index: 2; pointer-events: none; }
  .mo-label { position: absolute; transform: translateX(-50%); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-text-secondary); font-size: var(--text-section); line-height: 11px; }
  .mo-outside { position: absolute; background: repeating-linear-gradient(90deg, rgb(255 255 255 / 4%) 0 1px, transparent 1px 4px); pointer-events: none; }
  .mo-shade { position: absolute; top: 0; background: rgb(8 10 14 / 38%); pointer-events: none; z-index: 1; }
  /* The reference range's ends, inset, in the timeline's date type. */
  .mo-axis { position: absolute; left: 0; right: 0; display: flex; justify-content: space-between; padding: 0 2px; color: var(--color-text-muted); font-family: var(--font-mono); font-size: var(--text-metadata); font-variant-numeric: tabular-nums; line-height: 12px; pointer-events: none; z-index: 2; }
  .mo-playhead { position: absolute; top: 0; width: 2px; margin-left: -1px; background: var(--color-playhead, #ffffff); pointer-events: none; z-index: 4; }
  /* The grip is a cap above the strip: it never covers the brush. */
  .mo-grip { position: absolute; top: -12px; height: 10px; width: 13px; margin-left: -6.5px; cursor: ew-resize; z-index: 5; }
  .mo-knob { position: absolute; left: 3px; top: 2px; width: 0; height: 0; border-left: 3.5px solid transparent; border-right: 3.5px solid transparent; border-top: 6px solid var(--color-playhead, #ffffff); }
  /* The brush: a thin neutral outline at its true width; brighter on hover,
     focus and drag; quiet when it holds the whole range. */
  .mo-brush { position: absolute; top: 0; border: 1px solid rgb(255 255 255 / 42%); border-radius: 1px; pointer-events: none; z-index: 3; box-sizing: border-box; min-width: 1px; }
  .mo-brush.whole { border-color: transparent; }
  .mo-brush-hit { position: absolute; top: 0; z-index: 3; cursor: grab; outline: none; }
  .mo-plot:hover .mo-brush:not(.whole), .mo-brush.active { border-color: rgb(255 255 255 / 70%); }
  .mo-brush-hit:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 1px; }
  .mo-edge { position: absolute; top: 0; bottom: 0; width: 8px; cursor: ew-resize; }
  .mo-edge[data-edge="start"] { left: -8px; }
  .mo-edge[data-edge="end"] { right: -8px; }
  /* Handles show where the edges can be taken. */
  .mo-edge::after { content: ''; position: absolute; top: 30%; bottom: 30%; width: 2px; border-radius: 1px; background: rgb(255 255 255 / 0%); transition: background var(--duration-chrome) var(--ease-chrome); }
  .mo-edge[data-edge="start"]::after { right: 1px; }
  .mo-edge[data-edge="end"]::after { left: 1px; }
  .mo-plot:hover .mo-edge::after, .mo-brush-hit:focus-visible .mo-edge::after { background: rgb(255 255 255 / 55%); }
</style>
