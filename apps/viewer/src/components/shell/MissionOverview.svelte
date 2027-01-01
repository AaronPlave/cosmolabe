<script lang="ts" module>
  /** A hover readout for the dock to draw in the timeline's shared callout. */
  export interface OverviewTip {
    title: string;
    /** When, in the tooltip's mono time line. */
    time?: string;
    lines: string[];
    /** A pin's other records, listed short, and how many more. */
    members?: { label: string; color?: string; kind?: string }[];
    more?: number;
    /** The record a pin stands for, so its tooltip takes the record's colour. */
    recordId?: string;
    /** A phase's colour. */
    color?: string;
    /** Client coordinates of the anchor: the pointer's x, just above the strip. */
    x: number;
    y: number;
    /** The title is a bare timestamp: shown in the timeline's one timestamp style. */
    timestamp?: boolean;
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
  import { bandPaint } from '../../lib/label-contrast';
  import { missionOverviewModel, overviewWindow, type OverviewInput } from '../../lib/mission-overview';
  import { etToUtcString } from '../../lib/viewer-state.svelte';
  import { tooltipRange } from '../../lib/timeline-tooltip';
  import { formatSeconds } from '../../lib/event-query';
  import { timelineTimestamp, pointerTimestamp } from '../../lib/timeline.svelte';
  import { setTimelineHover, wheelGesture } from '../../lib/timeline.svelte';

  interface Props {
    input: OverviewInput;
    /** The visible window, ET. */
    windowStart: number;
    windowEnd: number;
    /** The clock, ET. */
    et: number;
    /** The time the clock is holding for, while a streamed seek loads; drawn dashed at the overview's own scale. */
    requestedEt?: number | null;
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
    /** A deliberate jump to an event's exact time (click or Enter on its tick or label). */
    /** An event tick activated: its time, and its record when the tick is exactly one. */
    onJump?: (et: number, recordId: string | null) => void;
    /** A seek drag was cancelled. */
    onSeekCancel?: () => void;
    /** The hover readout, drawn by the dock in the shared callout. */
    onTip?: (tip: OverviewTip | null) => void;
  }

  let { input, windowStart, windowEnd, et, requestedEt = null, minSpan, onWindow, onZoom, onPan, onSeek, onJump, onSeekCancel, onTip }: Props = $props();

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
  const densityH = $derived(hasActivity && hasObs ? 10 : hasActivity || hasObs ? 18 : 0);
  /**
   * The marks region is never shorter than this (#344 Dec 31): a mission
   * with only encounters (Ingenuity) gets the same comfortable, readable and
   * grabbable strip as one with density bands, and no empty phase band.
   */
  const MARKS_MIN_H = 20;
  const layout = $derived.by(() => {
    let y = 0;
    const phase = hasPhases ? { top: y, h: PHASE_H } : null;
    if (phase) y += PHASE_H + GAP;
    const marksTop = y;
    const act = hasActivity ? { top: y, h: densityH } : null;
    if (act) y += densityH;
    const obs = hasObs ? { top: y, h: densityH } : null;
    if (obs) y += densityH;
    if (y - marksTop < MARKS_MIN_H) y = marksTop + MARKS_MIN_H;
    const marks = { top: marksTop, h: y - marksTop };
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
  // The resize handles sit on the true edges, reaching outward from each
  // (and clamped to the plot), so grabbing one never jumps the edge.
  const EDGE_OUT = 8, EDGE_IN = 3;
  const edges = $derived.by(() => {
    const w = width || 1, l = brushL * w, r = brushR * w;
    const sl = Math.max(0, l - EDGE_OUT), sr = Math.min(w, l + EDGE_IN);
    const el = Math.max(0, r - EDGE_IN), er = Math.min(w, r + EDGE_OUT);
    return { start: { left: sl, width: Math.max(EDGE_IN, sr - sl) }, end: { left: Math.min(el, w - EDGE_IN), width: Math.max(EDGE_IN, er - el) } };
  });
  const playhead = $derived(frac(et));
  const requested = $derived(requestedEt == null ? null : frac(requestedEt));

  // ── Gestures ──
  const SLOP = 3;
  type Mode = 'pan' | 'start' | 'end' | 'pending' | 'range' | 'seek' | 'event';
  // A gesture keeps the plot's mapping from its press: nothing that moves
  // or resizes during the drag changes what a pointer x means.
  let drag = $state<{ id: number; mode: Mode; x: number; fromEt: number; window: { start: number; end: number }; moved: boolean; offset: number; rect: { left: number; width: number }; eventEt?: number; eventId?: string | null; inBrush?: boolean } | null>(null);
  const etAt = (clientX: number, rect: { left: number; width: number } = drag?.rect ?? plot!.getBoundingClientRect()) =>
    input.start + clamp01((clientX - rect.left) / Math.max(1, rect.width)) * span;
  /**
   * What is under the pointer, from the rendered elements at that point, by
   * one priority for hover, cursor, click and drag (#344 Dec 27): the
   * playhead grip, then a window edge, then an event pin or label, then the
   * window (pan), then empty space. Stacking order no longer decides: the
   * pan target covers the window, but an event inside it is still an event.
   */
  type Pick = { kind: 'grip' } | { kind: 'edge'; edge: 'start' | 'end' } | { kind: 'event'; id: string; et: number; inBrush: boolean } | { kind: 'brush' } | { kind: 'empty' };
  function pickAt(clientX: number, clientY: number): Pick {
    if (!plot) return { kind: 'empty' };
    const els = (typeof document.elementsFromPoint === 'function' ? document.elementsFromPoint(clientX, clientY) : [])
      .filter(el => plot!.contains(el));
    const inBrush = els.some(el => el.classList.contains('mo-brush-hit'));
    if (onSeek && els.some(el => el.closest('.mo-grip'))) return { kind: 'grip' };
    const edgeEl = els.find(el => (el as HTMLElement).dataset?.edge);
    if (edgeEl) return { kind: 'edge', edge: (edgeEl as HTMLElement).dataset.edge === 'start' ? 'start' : 'end' };
    // A label wins over a pin under it: hovering a label names that label's
    // record, even where its pin is farther than another's.
    const eventEls = els.filter(el => (el as HTMLElement).dataset?.moEvent);
    const eventEl = (eventEls.find(el => el.classList.contains('mo-label')) ?? eventEls[0]) as HTMLElement | undefined;
    const rec = eventEl ? model.encounters.find(t => t.id === eventEl.dataset.moEvent) : undefined;
    if (rec) return { kind: 'event', id: rec.id, et: rec.et, inBrush };
    return inBrush ? { kind: 'brush' } : { kind: 'empty' };
  }
  let pick = $state<Pick['kind']>('empty');
  function down(e: PointerEvent) {
    if (e.button !== 0 || !plot || !(span > 0)) return;
    const at = pickAt(e.clientX, e.clientY);
    const eventEt = at.kind === 'event' ? at.et : undefined;
    const mode: Mode = at.kind === 'grip' ? 'seek'
      : at.kind === 'event' && onSeek ? 'event'
      : at.kind === 'edge' ? at.edge
      : at.kind === 'brush' || (at.kind === 'event' && at.inBrush) ? 'pan' : 'pending';
    const r = plot.getBoundingClientRect();
    const rect = { left: r.left, width: r.width };
    const fromEt = etAt(e.clientX, rect);
    // An edge keeps the pointer's offset from it: the edge moves with the
    // pointer from where it is, not to the pointer.
    const offset = mode === 'start' ? windowStart - fromEt : mode === 'end' ? windowEnd - fromEt : 0;
    drag = { id: e.pointerId, mode, x: e.clientX, fromEt, window: { start: windowStart, end: windowEnd }, moved: false, offset, rect, inBrush: at.kind === 'event' && at.inBrush, ...(eventEt != null ? { eventEt, eventId: model.encounters.find(t => t.id === (at as { id: string }).id)?.recordId ?? null } : {}) };
    tip(null);
    plot.setPointerCapture(e.pointerId);
    e.preventDefault();
  }
  function move(e: PointerEvent) {
    if (!drag || drag.id !== e.pointerId) { hover(e); return; }
    const at = etAt(e.clientX);
    if (Math.abs(e.clientX - drag.x) >= SLOP) drag.moved = true;
    if (drag.mode === 'seek') {
      if (drag.moved) {
        onSeek?.(at);
        // The requested time, while the clock may still hold for data.
        tip({ title: timelineTimestamp(at), lines: ['Requested time'], timestamp: true, x: e.clientX, y: plot!.getBoundingClientRect().top - 14 });
      }
      return;
    }
    // A press on an event that turns into a drag pans the window when the
    // event is inside it, and draws a range outside it, as on empty space.
    if (drag.mode === 'event') {
      if (!drag.moved) return;
      drag.mode = drag.inBrush ? 'pan' : 'range';
    }
    if (drag.mode === 'pending') {
      if (!drag.moved) return;
      drag.mode = 'range';
    }
    const next = drag.mode === 'pan' ? overviewWindow(base, drag.window, { kind: 'pan', delta: at - drag.fromEt }, minSpan)
      : drag.mode === 'range' ? overviewWindow(base, drag.window, { kind: 'range', from: drag.fromEt, to: at }, minSpan)
      : overviewWindow(base, drag.window, { kind: 'edge', edge: drag.mode, to: at + drag.offset }, minSpan);
    onWindow(next.start, next.end);
    // Moving or resizing the window names where it now runs (#344 Jan 1),
    // in the one timeline tooltip, above the strip.
    tip({ title: `${timelineTimestamp(next.start)} – ${timelineTimestamp(next.end)}`, lines: ['Visible window'], timestamp: true, x: e.clientX, y: plot!.getBoundingClientRect().top - 14 });
  }
  let lastClick: { t: number; phase: string } | null = null;
  function up(e: PointerEvent) {
    if (!drag || drag.id !== e.pointerId) return;
    const d = drag;
    finish(e);
    if (d.mode === 'seek' && !d.moved) onSeek?.(etAt(e.clientX, d.rect));
    if (d.mode === 'seek' || d.moved) tip(null);
    // A click on an event or its label seeks to that record's exact time.
    if (d.mode === 'event' && !d.moved && d.eventEt != null) { jump(d.eventEt, d.eventId ?? null); return; }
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
    tip(null);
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
    }
    // − and + are the timeline's own zoom keys (the dock handles them, the
    // same step and anchor everywhere).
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
  /** Activate an event tick: select its record if it is exactly one, and go to its time. */
  function jump(et: number, recordId: string | null) {
    if (onJump) onJump(et, recordId);
    else onSeek?.(et);
  }
  function tip(t: OverviewTip | null) {
    onTip?.(t);
    // A quiet hover line of the overview's own, at the time its tooltip
    // names (snapped to a milestone's exact epoch), so the detail axis
    // keeps no second ghost for it (#344 Dec 29).
    hoverLineX = t && plot ? (t.x - plot.getBoundingClientRect().left) : null;
  }
  let hoverLineX = $state<number | null>(null);
  const fullDay = (t: number) => etToUtcString(t).slice(0, 10);
  const minute = (t: number) => etToUtcString(t).slice(0, 16);
  /** Dates at the granularity a span needs: a day, else to the minute. */
  const stamp = (t: number, scale: number) => (scale >= 2 * 86400 ? fullDay(t) : minute(t));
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
    if (f < 0 || f > 1) { tip(null); pick = 'empty'; return; }
    const anchor = { x: e.clientX, y: r.top - 14 };
    const L = layout;
    const at = pickAt(e.clientX, e.clientY);
    pick = at.kind;
    // Phase band: the phase and its exact interval.
    if (L.phase && y >= L.phase.top && y <= L.phase.top + L.phase.h) {
      const p = model.phases.find(q => f >= q.left && f <= q.right);
      if (p) {
        const a = input.start + p.left * span, b = input.start + p.right * span;
        tip({ title: p.label, time: tooltipRange(a, b, etToUtcString), lines: [`Duration: ${formatSeconds(b - a)}`], color: p.color, ...anchor });
        return;
      }
    }
    // Axis row: the time at the pointer.
    const spp = span / Math.max(1, r.width);
    if (y >= L.axis.top) { tip({ title: pointerTimestamp(input.start + f * span, spp), lines: [], timestamp: true, ...anchor }); return; }
    // Marks and labels: the record whose rendered pin or label is under the
    // pointer, the same one a click would go to.
    const near = at.kind === 'event' ? model.encounters.find(t => t.id === at.id) ?? null : null;
    if (near) {
      // Every record at that pixel, not only the one that stands for it.
      // The pin stands for its first member; the others at that pixel are
      // listed short, then counted.
      const others = near.members.slice(1);
      tip({ title: near.label, time: timelineTimestamp(near.et), lines: [], recordId: near.id,
        members: others.slice(0, 3).map(label => ({ label })), more: Math.max(0, others.length - 3), x: r.left + near.x * r.width, y: anchor.y });
      return;
    }
    // Density: the bin's interval and what it counts, only where it counts
    // something. Observations the provider has not been asked about here are
    // unknown, and say so. Anywhere else, just the time at the pointer: no
    // report of nothing happening.
    const bin = Math.min(model.binCount - 1, Math.max(0, Math.floor(f * model.binCount)));
    const from = input.start + (bin / model.binCount) * span, to = input.start + ((bin + 1) / model.binCount) * span;
    const lines: string[] = [];
    const a = model.activityCounts[bin] ?? 0, o = model.observationCounts[bin] ?? 0;
    const inAct = !!L.act && y >= L.act.top && y <= L.act.top + L.act.h;
    const inObs = !!L.obs && y >= L.obs.top && y <= L.obs.top + L.obs.h;
    if (a && !inObs) lines.push(counted(a, 'other activity start', 'other activity starts'));
    const unqueried = model.notQueried.find(q => f >= q.left && f <= q.right);
    if (unqueried && !inAct) {
      if (unqueried.failed.length) lines.push(`Couldn't load ${unqueried.failed.join(', ')} here, so unknown`);
      const notAsked = unqueried.missing.filter(m => !unqueried.failed.includes(m));
      if (notAsked.length) lines.push(unqueried.all && !unqueried.failed.length ? 'Observations not queried here, so unknown' : `Not queried by ${notAsked.join(', ')}`);
    }
    else if (o && !inAct) lines.push(counted(o, 'observation loaded', 'observations loaded'));
    if (!lines.length) { tip({ title: pointerTimestamp(input.start + f * span, spp), lines: [], timestamp: true, ...anchor }); return; }
    tip({ title: lines[0]!, time: tooltipRange(from, to, t => pointerTimestamp(t, spp)), lines: lines.slice(1), ...anchor });
  }

</script>

<div class="mission-overview" data-tl-no-axis role="group" aria-label="Mission overview">
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div bind:this={plot} class="mo-plot" bind:clientWidth={width} style="height: {layout.height}px"
    class:dragging={drag != null} class:seeking={drag?.mode === 'seek'} data-pick={drag ? null : pick}
    onpointerdown={down} onpointermove={e => { e.stopPropagation(); move(e); }} onpointerup={up}
    onpointercancel={cancel} onlostpointercapture={cancel}
    onwheel={wheel}
    onpointerleave={() => { if (!drag) { tip(null); pick = 'empty'; } }}>
    {#if hoverLineX != null && !drag}<div class="mo-hover-line" style="left:{hoverLineX}px" aria-hidden="true"></div>{/if}
    {#if layout.phase}
      <div class="mo-phases" style="top:{layout.phase.top}px; height:{layout.phase.h}px">
        {#each model.phases as p, i (p.id)}
          {@const paint = bandPaint(p.color, 0.3)}
          <div class="mo-phase" class:first={i === 0} style="left:{p.left * 100}%; width:{(p.right - p.left) * 100}%; background:{paint.fill}; color:{paint.ink}">{#if p.labelled}<span>{p.label}</span>{/if}</div>
        {/each}
      </div>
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
          <div class="mo-unqueried" class:partly={!q.all} class:failed={q.failed.length > 0} style="left:{q.left * 100}%; width:{(q.right - q.left) * 100}%"></div>
        {/each}
        {#each model.observationDensity as d, i}
          {#if d > 0}<div class="mo-bar obs" style="left:{(i / model.binCount) * 100}%; width:{100 / model.binCount}%; height:{Math.max(12, d * 100)}%"></div>{/if}
        {/each}
      </div>
    {/if}
    {#if model.encounters.length}
      <div class="mo-ticks" style="top:{layout.marks.top}px; height:{layout.marks.h}px" aria-hidden="true">
        {#each model.encounters as t (t.id)}<div class="mo-tick" class:labelled={t.labelled} data-mo-event={t.id} style="left:{t.x * 100}%"></div>{/each}
      </div>
    {/if}
    {#if layout.labels}
      <!-- Each labelled event is a control: hover and focus show it, a click
           or Enter seeks to its exact time. -->
      <div class="mo-labels" style="top:{layout.labels.top}px; height:{layout.labels.h}px">
        {#each labelled as t (t.id)}<button type="button" class="mo-label" data-anchor={t.anchor} data-mo-event={t.id} data-mo-et={t.et} style="left:{t.x * 100}%; max-width:{t.labelWidth}px"
          aria-label="{t.label}, {etToUtcString(t.et)}: go to this time"
          onfocus={() => tip({ title: t.label, time: etToUtcString(t.et), lines: [], recordId: t.id, x: (plot?.getBoundingClientRect().left ?? 0) + t.x * width, y: (plot?.getBoundingClientRect().top ?? 0) - 14 })}
          onblur={() => tip(null)}
          onclick={(ev) => { if (ev.detail === 0) jump(t.et, t.recordId); }}>{t.short}</button>{/each}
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
    {#if requested != null && requested >= 0 && requested <= 1}
      <div class="mo-requested" style="left:{requested * 100}%; height:{layout.axis.top}px" aria-hidden="true"></div>
    {/if}
    {#if playhead >= 0 && playhead <= 1}
      <div class="mo-playhead" style="left:{playhead * 100}%; height:{layout.axis.top}px"></div>
      {#if onSeek}<div class="mo-grip" style="left:{playhead * 100}%" aria-hidden="true"><span class="mo-knob"></span></div>{/if}
    {/if}
    <!-- The visible window, at its true width; the target and handles are
         separate and never narrower than a finger. -->
    <div class="mo-brush" class:whole class:active={drag != null && drag.mode !== 'seek' && drag.mode !== 'pending'}
      style="left:{brushL * 100}%; width:{(brushR - brushL) * 100}%; height:{layout.axis.top}px"></div>
    <div class="mo-brush-hit" role="slider" tabindex="0" aria-label="Visible window: drag to pan, arrows pan, plus and minus zoom"
      aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(brushL * 100)}
      aria-valuetext={`${etToUtcString(windowStart)} to ${etToUtcString(windowEnd)}`}
      style="left:{hit.left}px; width:{hit.width}px; height:{layout.axis.top}px" onkeydown={onKey}></div>
    <!-- Resize handles on the true edges, after the pan target so they win
         where they overlap it. Their grips show on hover or focus of the
         window itself, not anywhere over the overview. -->
    <span class="mo-edge" class:whole data-edge="start" aria-hidden="true" style="left:{edges.start.left}px; width:{edges.start.width}px; height:{layout.axis.top}px"></span>
    <span class="mo-edge" class:whole data-edge="end" aria-hidden="true" style="left:{edges.end.left}px; width:{edges.end.width}px; height:{layout.axis.top}px"></span>
  </div>
</div>

<style>
  .mission-overview { padding: 12px 0 2px; border-bottom: 1px solid var(--color-chrome-border); }
  .mo-plot { position: relative; margin-left: var(--tl-gutter, 0px); width: var(--tl-axis, 100%); cursor: crosshair; touch-action: none; user-select: none; }
  .mo-plot.seeking, .mo-plot.seeking * { cursor: ew-resize; }
  /* The cursor follows the same pick as the click: an event inside the
     window is a pointer, not the window's grab. */
  .mo-plot[data-pick='event'], .mo-plot[data-pick='event'] * { cursor: pointer; }
  .mo-plot.dragging:not(.seeking), .mo-plot.dragging:not(.seeking) * { cursor: grabbing; }
  /* Phases: contiguous tonal bands, one separator between neighbours. */
  .mo-phases { position: absolute; left: 0; right: 0; }
  .mo-phase { position: absolute; top: 0; bottom: 0; overflow: hidden; border-left: 1px solid rgb(0 0 0 / 55%); font-size: var(--text-section); line-height: 12px; white-space: nowrap; }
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
  .mo-unqueried.failed { background: repeating-linear-gradient(135deg, color-mix(in srgb, var(--color-error) 30%, transparent) 0 2px, transparent 2px 5px); }
  /* Encounters: thin full-height pins, brighter where labelled. */
  .mo-ticks { position: absolute; left: 0; right: 0; pointer-events: none; }
  /* An event's tick is a target: a few px either side, hover and focus. */
  .mo-tick { pointer-events: auto; cursor: pointer; }
  .mo-tick::after { content: ''; position: absolute; top: -2px; bottom: -2px; left: -4px; right: -4px; }
  .mo-tick:hover { background: var(--color-text-primary); }
  .mo-tick { position: absolute; top: 0; bottom: 0; width: 1px; background: rgb(255 255 255 / 30%); }
  .mo-tick.labelled { background: rgb(255 255 255 / 65%); }
  /* Names read above the window's outline and edges, so a brush border
     never crosses one; which target a press goes to is decided by the one
     pick (pickAt), not by stacking. */
  .mo-labels { position: absolute; left: 0; right: 0; z-index: 4; pointer-events: none; }
  .mo-labels .mo-label { pointer-events: auto; cursor: pointer; padding: 0; border: 0; background: none; border-radius: 2px; }
  .mo-labels .mo-label:hover, .mo-labels .mo-label:focus-visible { color: var(--color-text-primary); background: rgb(255 255 255 / 8%); outline: none; }
  .mo-labels .mo-label:focus-visible { box-shadow: 0 0 0 1px var(--color-accent); }
  .mo-label[data-anchor="start"] { transform: translateX(-2px); }
  .mo-label[data-anchor="end"] { transform: translateX(calc(-100% + 2px)); }
  .mo-label { position: absolute; transform: translateX(-50%); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-text-secondary); font-size: var(--text-section); line-height: 11px; text-shadow: 0 0 2px var(--color-panel), 0 0 3px var(--color-panel); }
  .mo-shade { position: absolute; top: 0; background: rgb(8 10 14 / 38%); pointer-events: none; z-index: 1; }
  /* The reference range's ends, inset, in the timeline's date type. */
  .mo-axis { position: absolute; left: 0; right: 0; display: flex; justify-content: space-between; padding: 0 2px; color: var(--color-text-muted); font-family: var(--font-mono); font-size: var(--text-metadata); font-variant-numeric: tabular-nums; line-height: 12px; pointer-events: none; z-index: 2; }
  .mo-playhead { position: absolute; top: 0; width: 2px; margin-left: -1px; background: var(--color-playhead, #ffffff); pointer-events: none; z-index: 5; }
  /* The grip is a cap above the strip: it never covers the brush. */
  .mo-grip { position: absolute; top: -12px; height: 10px; width: 13px; margin-left: -6.5px; cursor: ew-resize; z-index: 6; }
  .mo-knob { position: absolute; left: 3px; top: 2px; width: 0; height: 0; border-left: 3.5px solid transparent; border-right: 3.5px solid transparent; border-top: 6px solid var(--color-playhead, #ffffff); }
  /* The brush: a thin neutral outline at its true width; brighter on hover,
     focus and drag; quiet when it holds the whole range. */
  /* The visible window: a restrained neutral outline with the standard small
     radius, hidden while the whole reference range is visible. */
  .mo-brush { position: absolute; top: 0; border: 1px solid rgb(255 255 255 / 38%); border-radius: var(--radius-sm, 3px); pointer-events: none; z-index: 3; box-sizing: border-box; min-width: 1px; transition: border-color var(--duration-chrome) var(--ease-chrome); }
  .mo-brush.whole { border-color: transparent; }
  .mo-brush-hit { position: absolute; top: 0; z-index: 3; cursor: grab; outline: none; }
  .mo-plot:has(.mo-brush-hit:hover, .mo-edge:hover) .mo-brush:not(.whole), .mo-brush.active { border-color: rgb(255 255 255 / 62%); }
  .mo-brush-hit:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 1px; }
  .mo-edge { position: absolute; top: 0; z-index: 4; cursor: ew-resize; }
  /* A grip block straddling the border at mid-height: part of the outline,
     unlike an event pin. */
  .mo-edge::after { content: ''; position: absolute; top: 50%; width: 5px; height: 12px; margin-top: -6px; border-radius: 2px; background: var(--color-panel); border: 1px solid rgb(255 255 255 / 62%); box-sizing: border-box; opacity: 0; transition: opacity var(--duration-chrome) var(--ease-chrome); }
  .mo-edge[data-edge="start"]::after { right: 0; transform: translateX(calc(-3px + 50%)); }
  .mo-edge[data-edge="end"]::after { left: 0; transform: translateX(calc(3px - 50%)); }
  .mo-plot:has(.mo-brush-hit:hover, .mo-brush-hit:focus-visible, .mo-edge:hover) .mo-edge::after, .mo-plot.dragging:not(.seeking) .mo-edge::after { opacity: 1; }
  .mo-edge.whole::after { opacity: 0 !important; }
  .mo-requested { position: absolute; top: 0; width: 0; border-left: 2px dashed rgba(170, 190, 255, 0.9); transform: translateX(-1px); pointer-events: none; z-index: 4; }
  .mo-hover-line {
    position: absolute; top: 0; bottom: 0; width: 1px; margin-left: -0.5px;
    background: rgb(255 255 255 / 28%); pointer-events: none; z-index: 3;
  }
</style>
