<script lang="ts">
  /**
   * One continuous profile on the timeline.
   *
   * A row of the dock's grid: its label in the gutter, its trace in the axis
   * column — which is the transport track's exact extent, window
   * (`vs.scrubMin`/`scrubMax`) and playhead — and its value in the readout
   * rail. It owns no time state and no gestures: hover, seek, pan, playhead
   * scrub and zoom belong to the dock's one interaction surface, and the
   * ghost and playhead lines are drawn once, through every row, by the dock.
   *
   * Normal rows are a signal: the trace and the value. Expanded rows get
   * three faint gridlines with values, so they can be read quantitatively
   * without turning into a dashboard. On a phone the row stacks its label,
   * value and controls in a header line over a full-width plot.
   */
  import { buttonVariants } from '$lib/components/ui/button';
  import { cn } from '$lib/utils.js';
  import { siteAnalysisUnsupported } from '../../lib/site-analysis-support';
  import { siteFrameIsBodyFrame, streamedSiteElevation, streamedSiteFrameProblem } from '../../lib/streamed-site-analysis';
  import { SiteFrameGate, SITE_FRAME_VALID, identityOf } from '../../lib/site-frame-gate';
  import { observeProfileRow, profileSignature, profileControl } from '../../lib/profile-control';
  import { siteFrameProblem, type ConfiguredContinuousProfile, type ContinuousProfileConfiguration } from '@cosmolabe/core';
  import { vs, getRenderer } from '../../lib/viewer-state.svelte';
  import { resolveProfile } from '../../lib/analysis.svelte';
  import {
    timeline, timelineFraction, toggleRowExpanded, ghostEt, TL_HEAD_PX,
    type ProfileEventTick,
  } from '../../lib/timeline.svelte';
  import {
    profileQuantity, sampleProfile, sampleCountFor, profilePath, pendingRuns, quantityAt, valueY, gridValues,
    seriesValueAt, profileAnnotations, profileTickMarks,
    type PositionOf, type ProfileBodies,
  } from '../../lib/profile-sampling';
  import { inWindow } from '../../lib/scrubber-math';
  import { onDestroy } from 'svelte';
  import { getStreamedAnalysis, getStreamedProfileSampler } from '../../lib/loader';
  import { streamedSpiceName } from '../../lib/event-finder.svelte';
  import type { StreamedSeries } from '../../lib/streamed-profiles';
  import { ChevronsUpDown, ChevronsDownUp } from 'lucide-svelte';
  import TrackMenu from './TrackMenu.svelte';
  import type { TrackDescriptor } from '../../lib/timeline-tracks';
  import PlotCursor from './PlotCursor.svelte';
  import * as Popover from '$lib/components/ui/popover';
  import ProfileConfig from './ProfileConfig.svelte';
  import SegmentedControl from '$lib/components/ui/segmented-control.svelte';
  import { trackLayout, setTimelineProfileAnnotation } from '../../lib/timeline-layout.svelte';

  interface Props {
    item: ConfiguredContinuousProfile;
    /** The axis column's width, px — how densely to sample. */
    axisWidth: number;
    /** Desktop: a label gutter and a readout rail around the axis. */
    wide: boolean;
    /** Row height, px: the row's mode (normal or expanded), set by the stack. */
    height: number;
    ticks: readonly ProfileEventTick[];
    /** The first profile after the event lanes: a slightly firmer rule. */
    boundary?: boolean;
    /** The track, for its actions menu. */
    track?: TrackDescriptor;
  }

  let { item, axisWidth, wide, height, ticks, boundary = false, track }: Props = $props();
  let menu = $state<ReturnType<typeof TrackMenu>>();

  const W = 1000; // viewBox width; fractions map onto it directly
  const rowId = $derived(`profile:${item.id}`);
  const expanded = $derived(!!timeline.expandedRows[item.id]);
  const H = $derived(height);
  // The plot's own height, measured: the row owns its allocation, and the
  // plot is whatever the grid leaves it (less a stacked row's header). The
  // estimate only covers the first frame.
  let measuredH = $state(0);
  const PH = $derived(measuredH > 0 ? measuredH : Math.max(1, H - 1 - (wide ? 0 : TL_HEAD_PX)));
  // Expanded is the one mode with a labelled scale; nothing else implies it.
  const tall = $derived(expanded);
  const inspectedRow = $derived(timeline.hoverRow === rowId);

  const shown = $derived(item.enabled && item.visible);

  const spec = $derived(profileQuantity(item.profile.quantity));

  const bodies = $derived.by((): ProfileBodies | null => {
    const resolved = resolveProfile(item).bodies;
    // With no observer anywhere, follow the tracked body — the ruler's
    // default, and still the most useful one for a fresh scene.
    const observer = resolved.observer ?? vs.trackedBodyName ?? '';
    const target = resolved.target ?? '';
    if (!observer || !target || observer === target) return null;
    return { observer, target, illuminator: resolved.illuminator };
  });

  function positionOf(): PositionOf | null {
    const r = getRenderer();
    if (!r) return null;
    const universe = r.getContext().universe;
    return (body, et) => universe.absolutePositionOf(body, et);
  }

  /**
   * A streamed catalog (#440) samples in the analysis worker from the full
   * manifest, not from the playback pool, when every body is a SPICE body;
   * the SPICE names it asks for. Null for an ordinary scene.
   */
  const streamedBodies = $derived.by((): ProfileBodies | null => {
    void vs.sceneLoaded;
    void vs.kernelBuffer;
    if (!bodies || !getStreamedProfileSampler()) return null;
    const universe = getRenderer()?.getContext().universe;
    const toSpice = (name: string) => streamedSpiceName(universe?.getBody(name));
    const observer = toSpice(bodies.observer);
    const target = toSpice(bodies.target);
    const illuminator = bodies.illuminator ? toSpice(bodies.illuminator) : 'SUN';
    return observer && target && illuminator ? { observer, target, illuminator } : null;
  });

  // A site elevation profile in a streamed catalog (#471): composed from the
  // target's state and the site frame's orientation, both sampled in the
  // analysis worker from the mission manifest, never the playback slice.
  const siteStreamed = $derived.by(() => {
    void vs.sceneLoaded;
    if (!spec?.site || !vs.kernelBuffer) return null;
    const why = siteAnalysisUnsupported([item.profile.site?.point.bodyName, bodies?.target]);
    if (why) return { unavailable: why };
    const universe = getRenderer()?.getContext().universe;
    if (!universe || !item.profile.site || !bodies) return null;
    return streamedSiteElevation(universe, item.profile.site, bodies.target, getStreamedAnalysis()?.plan);
  });
  const streamedSeries = $derived.by((): StreamedSeries | null => {
    void vs.streamedProfileRevision;
    const sampler = getStreamedProfileSampler();
    if (!sampler || !streamedBodies || !shown || !spec || !(axisWidth > 0)) return null;
    // Nothing plots, cached samples included, until the site's frame has passed its check for this view.
    if (spec.site && (!siteStreamed || 'unavailable' in siteStreamed || siteFrameStatus.state !== 'valid')) return null;
    const limit = item.profile.window;
    const start = Math.max(vs.scrubMin, limit?.start ?? -Infinity);
    const end = Math.min(vs.scrubMax, limit?.end ?? Infinity);
    if (!(end > start)) return null;
    return sampler.series(item.id, spec.id, streamedBodies, { start, end }, axisWidth, spec.site && siteStreamed && !('unavailable' in siteStreamed) ? siteStreamed : undefined);
  });
  onDestroy(() => getStreamedProfileSampler()?.release(item.id));

  // A site-relative quantity (#217) is measured from the profile's surface
  // site: on the scene itself, or in a streamed catalog through the worker.
  // A site whose frame does not turn with its body is refused, not plotted (#471 review).
  const siteFrameLocal = $derived.by(() => {
    void vs.sceneLoaded;
    const universe = getRenderer()?.getContext().universe;
    if (!spec?.site || !item.profile.site || !universe || vs.kernelBuffer) return undefined;
    return siteFrameProblem(universe, item.profile.site, { start: vs.scrubMin, end: vs.scrubMax });
  });
  // A streamed site's frame check, keyed to the scene, the site and the view's
  // window. Pending means not yet checked, never valid (#471 review).
  let siteFrameRevision = $state(0);
  const siteFrameGate = new SiteFrameGate(() => siteFrameRevision++);
  onDestroy(() => siteFrameGate.dispose());
  const siteFrameKey = $derived.by(() => {
    if (!(spec?.site && item.profile.site && vs.kernelBuffer && siteStreamed && !('unavailable' in siteStreamed))) return null;
    const streamed = getStreamedAnalysis();
    return JSON.stringify([identityOf(vs.kernelBuffer), identityOf(streamed?.plan), vs.sceneLoaded, item.profile.site, Math.round(vs.scrubMin), Math.round(vs.scrubMax)]);
  });
  $effect(() => {
    const key = siteFrameKey;
    const streamed = getStreamedAnalysis();
    const universe = getRenderer()?.getContext().universe;
    const site = item.profile.site;
    if (!key || !streamed || !universe || !site) { siteFrameGate.request(null, null); return; }
    const window = { start: vs.scrubMin, end: vs.scrubMax };
    siteFrameGate.request(key, (signal) => streamedSiteFrameProblem(universe, site, streamed.plan, (scope) => streamed.profiles.search({ scope }),
      window, (name) => streamedSpiceName(universe.getBody(name)), undefined, signal),
      siteFrameIsBodyFrame(universe, site) ? SITE_FRAME_VALID : undefined);
  });
  const siteFrameStatus = $derived.by(() => { void siteFrameRevision; return siteFrameGate.statusFor(siteFrameKey); });
  const siteFrameStreamed = $derived(siteFrameStatus.state === 'unavailable' ? siteFrameStatus.reason : undefined);
  const siteFrameChecking = $derived(!!siteFrameKey && siteFrameStatus.state === 'pending');
  const siteContext = $derived.by(() => {
    void vs.sceneLoaded;
    const universe = getRenderer()?.getContext().universe;
    return spec?.site && item.profile.site && universe && !vs.kernelBuffer && !siteFrameLocal ? { universe, site: item.profile.site } : undefined;
  });
  const siteUnavailable = $derived(siteFrameLocal ?? siteFrameStreamed ?? (siteStreamed && 'unavailable' in siteStreamed ? siteStreamed.unavailable : null));

  const series = $derived.by(() => {
    if (vs.kernelBuffer) return streamedSeries;
    // `getRenderer()` is not reactive; the scene flag is what changes with it.
    void vs.sceneLoaded;
    void vs.kernelRevision;
    void vs.missionStateProfileRevision;
    const pos = positionOf();
    if (!shown || !spec || !bodies || !pos || !(axisWidth > 0)) return null;
    return sampleProfile(
      spec, bodies, { start: vs.scrubMin, end: vs.scrubMax },
      sampleCountFor(axisWidth), pos, item.profile.window, siteContext,
    );
  });

  // The trace is inset from the row's edges, so the scale labels of
  // neighbouring rows do not meet at the rule between them.
  const PAD = $derived(tall ? 8 : 3);
  const IH = $derived(Math.max(1, PH - 2 * PAD));
  const yOf = (value: number) => PAD + valueY(value, series!, IH);
  const path = $derived(series ? profilePath(series, W, IH, streamedSeries && series === streamedSeries ? timelineFraction : undefined) : '');
  const hasData = $derived(!!series && series.values.some((v) => v != null));
  // Samples still being computed, drawn where they are in the plot (#344
  // Dec 31): a quiet hatch over those stretches only, from each sample's
  // real readiness. Computed traces stay drawn; a settled gap stays blank.
  const pendingSpans = $derived(streamedSeries && series === streamedSeries && !streamedSeries.failed
    ? pendingRuns(streamedSeries.ets, streamedSeries.pending, timelineFraction) : []);
  const hatchId = $props.id();
  // What the control API reports of this row: still-computing samples apart
  // from settled gaps, and each gap by the drawn samples either side of it.
  const observed = $derived.by(() => {
    const inWin = (t: number) => !item.profile.window || t >= item.profile.window.start && t <= item.profile.window.end;
    const pendingOf = (i: number) => !!(streamedSeries && series === streamedSeries && streamedSeries.pending[i]);
    let missing = 0, pending = 0;
    const gaps: { start: number; end: number }[] = [];
    let before: number | null = null, inGap = false;
    series?.values.forEach((v, i) => {
      const t = series!.ets[i];
      if (!inWin(t)) return;
      if (v === null) {
        missing++;
        if (pendingOf(i)) { pending++; inGap = false; before = null; return; }
        if (before !== null) inGap = true;
        return;
      }
      if (inGap && before !== null) gaps.push({ start: before, end: t });
      inGap = false;
      before = t;
    });
    return { missing, pending, gaps };
  });
  $effect(() => observeProfileRow(item.id, {
    signature: profileSignature(item.id), samples: series?.values.length ?? 0,
    missing: observed.missing, pending: observed.pending, gaps: observed.gaps,
    traceVisible: shown && hasData && axisWidth > 0 && path.includes('L'),
  }));
  const grid = $derived(tall && series && hasData ? gridValues(series) : []);

  // Value at the ghost when previewing, otherwise at committed time —
  // computed exactly at that instant rather than read off the nearest sample.
  const ghost = $derived(ghostEt());
  /**
   * The value at the cursor, and whether it is read off sampled values rather
   * than computed at that instant.
   */
  const readoutAt = $derived.by((): { value: number | null; approx: boolean } | null => {
    const pos = positionOf();
    if (!shown || !spec || !bodies || !pos) return null;
    const at = ghost ?? vs.et;
    // A streamed scene's playback pool answers exactly only where it is
    // ready; elsewhere the readout comes from the exact samples around it.
    const buffer = vs.kernelBuffer;
    if (buffer) return streamedSeries ? { value: seriesValueAt(streamedSeries, at), approx: true } : null;
    return { value: quantityAt(spec.id, bodies, at, pos, siteContext), approx: false };
  });
  const readout = $derived(readoutAt?.value ?? null);
  const readoutApprox = $derived(readoutAt?.approx ?? false);

  // The readout is exact; the dot sits on the *drawn* trace at the cursor, so
  // at wide spans, where the display sampling smooths fast oscillation, the
  // dot never floats off the line the user can see.
  const dotFrac = $derived(timelineFraction(ghost ?? vs.et));
  const dotY = $derived.by(() => {
    if (!series || !hasData) return null;
    const drawn = seriesValueAt(series, ghost ?? vs.et);
    return drawn == null ? null : yOf(drawn);
  });

  // Events drawn behind this trace: only those between its own bodies, so a
  // profile does not become a barcode of every family, and a hovered or
  // selected phase elsewhere never floods the plot (#344 re-review). The
  // dock's hover targets for this row are exactly these marks
  // (`profileTickRelevant`), so hovering the trace reads a value, not an
  // unrelated event's card.
  // Saved with the track layout and shared views (#344 Jan 1).
  const annotationMode = $derived(trackLayout.layout.annotations[`profile:${item.id}`] ?? 'related');
  const shownTicks = $derived(profileAnnotations(ticks, bodies, annotationMode));
  // Then this row's own pixel aggregation: singles drawn as before, the rest
  // as quiet density marks at their true extent (#344 Jan 1).
  const tickMarks = $derived(profileTickMarks(shownTicks, axisWidth || W));
  const singleTicks = $derived(tickMarks.flatMap(m => (m.kind === 'one' ? [m.item] : [])));
  const clusterTicks = $derived(tickMarks.flatMap(m => (m.kind === 'cluster' ? [{ start: m.start, end: m.end, count: m.items.length }] : [])));

  let configOpen = $state(false);

  function apply(profile: ContinuousProfileConfiguration) {
    // Applying a configuration turns a disabled profile back on.
    profileControl.upsertProfile({ id: item.id, profile, label: profileQuantity(profile.quantity)?.label ?? profile.quantity, enabled: true });
    configOpen = false;
  }

  const pair = $derived(bodies ? spec?.site && item.profile.site ? `${item.profile.site.label ?? `${bodies.observer} site`} → ${bodies.target}` : `${bodies.observer} → ${bodies.target}` : 'choose bodies');
  const rangeText = $derived(series && hasData && spec ? `${spec.format(series.min)} – ${spec.format(series.max)}` : '');
  const readoutText = $derived(readout != null && spec ? `${readoutApprox ? '≈ ' : ''}${spec.format(readout)}` : '—');
  const computing = $derived(!!streamedSeries && !streamedSeries.failed && streamedSeries.progress < 1);
  const computingPercent = $derived(streamedSeries ? Math.min(99, Math.floor(streamedSeries.progress * 100)) : 0);
  const closing = $derived(spec?.id === 'range-rate' && readout != null && readout < 0);
</script>

<div
  class="tl-row"
  class:stacked={!wide}
  class:focused={!!track && timeline.focusedTrack === track.id}
  class:boundary
  class:hidden-row={!shown}
  class:inspected={inspectedRow}
  data-tl-row={rowId}
  data-tl-no-axis={!wide || undefined}
  style="height: {shown ? H : TL_HEAD_PX}px"
>
  <!-- One grammar for every row: the label opens its configuration; expand,
       the eye and the trash sit beside it. Units live with the value. -->
  <div data-tl-no-axis class="tl-label" class:top={tall && wide}>
    <Popover.Root bind:open={configOpen}>
      <Popover.Trigger class="tl-label-main" oncontextmenu={(e: MouseEvent) => menu?.contextMenu(e)} title="{spec?.label ?? item.profile.quantity} · {pair} — configure">
        <span class="tl-primary">{spec?.label ?? item.profile.quantity}</span>
        <span class="tl-secondary">{pair}</span>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content side={wide ? 'right' : 'top'} align="start" sideOffset={6} class="w-80 max-w-[calc(100cqw-16px)] p-3">
          {#if configOpen}
          <ProfileConfig
            initial={item.profile}
            submitLabel="Apply"
            onSubmit={apply}
          />
          <!-- Which timeline events this row draws behind its trace (#344
               Dec 31). Applies at once; "Related" matches event participant
               metadata against this profile's two bodies. -->
          <div class="mt-3 flex flex-col gap-1.5">
            <span class="ui-meta">Events on this profile</span>
            <SegmentedControl label="Events on this profile"
              options={[{ value: 'related', label: 'Related' }, { value: 'all', label: 'All' }, { value: 'none', label: 'None' }]}
              value={annotationMode} onValueChange={v => setTimelineProfileAnnotation(`profile:${item.id}`, v as 'related' | 'all' | 'none')} />
            {#if annotationMode === 'related'}<p class="ui-meta text-muted-foreground">Events whose listed participants include both bodies, in any role, plus any selected or previewed event. Events with incomplete participant data may be left out.</p>{/if}
          </div>
          {/if}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
    <span class="tl-label-controls">
      {#if shown}
        <button
          class={cn(buttonVariants({ variant: 'ghost', size: 'icon-row' }), 'text-muted-foreground')}
          onclick={() => toggleRowExpanded(item.id)}
          aria-pressed={expanded}
          aria-label={expanded ? 'Collapse profile row' : 'Expand profile row'}
          title={expanded ? 'Collapse row' : 'Expand row'}
        >
          {#if expanded}<ChevronsDownUp />{:else}<ChevronsUpDown />{/if}
        </button>
      {/if}
      {#if track}<TrackMenu bind:this={menu} {track} />{/if}
    </span>
  </div>

  {#if shown}
    <div
      class="tl-plot plot"
      data-tl-plot
      role="img"
      aria-label="{spec?.label ?? 'Profile'} {pair}: {readoutText}"
      bind:clientHeight={measuredH}
    >
      <svg viewBox="0 0 {W} {PH}" preserveAspectRatio="none" aria-hidden="true">
        {#each grid as value (value)}
          <line class="grid" x1="0" x2={W} y1={yOf(value)} y2={yOf(value)} />
        {/each}
        {#if spec?.symmetric && hasData && !tall}
          <line class="zero" x1="0" x2={W} y1={PH / 2} y2={PH / 2} />
        {/if}
        <!-- Events behind the trace, in the shared vocabulary but quiet, so
             the trace stays the row's content. Relationship-aware: see
             `shownTicks`. -->
        {#each clusterTicks as c, k (k)}
          {#if c.end * W - c.start * W >= 2}
            <rect class="event-density" x={c.start * W} y="0" width={(c.end - c.start) * W} height={PH} />
          {:else}
            <line class="event-density-line" x1={c.start * W} x2={c.start * W} y1="0" y2={PH} />
          {/if}
        {/each}
        {#each singleTicks as tick (tick.id)}
          {#if tick.endFraction > tick.fraction}
            <!-- An interval is its two edges, never a fill: a long phase
                 stays out of the way of the values being read. -->
            {#each [tick.fraction, tick.endFraction] as f, k (k)}
              {#if f >= 0 && f <= 1}
                <line
                  class="event-tick edge" class:emphasis={tick.selected} class:active={tick.active}
                  data-ev-kind={tick.kind} data-ev-state={tick.state}
                  x1={f * W} x2={f * W} y1="0" y2={PH}
                />
              {/if}
            {/each}
          {:else}
            <line
              class="event-tick" class:emphasis={tick.selected} class:active={tick.active}
              data-ev-kind={tick.kind} data-ev-state={tick.state}
              x1={tick.fraction * W} x2={tick.fraction * W} y1="0" y2={PH}
            />
          {/if}
        {/each}
        {#if pendingSpans.length}
          <defs>
            <pattern id="{hatchId}-pending" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <line class="pending-hatch" x1="0" y1="0" x2="0" y2="6" />
            </pattern>
          </defs>
          {#each pendingSpans as run, k (k)}
            <rect class="pending-span" x={run.from * W} y="0" width={(run.to - run.from) * W} height={PH} fill="url(#{hatchId}-pending)" />
          {/each}
        {/if}
        {#if path}
          <path class="trace" d={path} transform="translate(0 {PAD})" />
        {/if}
      </svg>
      {#each grid as value (value)}
        <span class="grid-label tl-secondary tl-num" style="top: {yOf(value)}px">{spec?.format(value)}</span>
      {/each}
      {#if dotY != null && inWindow(dotFrac)}
        <div class="value-dot" class:preview={ghost != null} style="left: {dotFrac * 100}%; top: {dotY}px"></div>
        {#if inspectedRow && ghost != null && wide}
          <!-- The inspected row's value, beside its dot. The rail keeps it too. -->
          <span
            class="dot-tip tl-num"
            class:flip={dotFrac > 0.8}
            class:below={dotY < 14}
            style="left: {dotFrac * 100}%; top: {dotY}px"
          >{readoutText}</span>
        {/if}
      {/if}
      {#if !bodies}
        <span class="plot-note tl-secondary">Choose a From and To body</span>
      {:else if siteUnavailable}
        <span class="plot-note tl-secondary" title={siteUnavailable}>Site elevation is unavailable here</span>
      {:else if siteFrameChecking}
        <span class="plot-note tl-secondary">Checking the site's frame…</span>
      {:else if streamedSeries?.unavailable}
        <span class="plot-note tl-secondary" title={streamedSeries.unavailable}>{streamedSeries.unavailableKind === 'frame' ? 'Site elevation is unavailable here' : 'Part of this view is too large to sample here'}</span>
      {:else if streamedSeries?.failed}
        <button class="plot-note tl-secondary" onclick={() => getStreamedProfileSampler()?.retry()}>SPICE sample load failed. Retry</button>
      {:else if vs.kernelBuffer && !streamedBodies}
        <span class="plot-note tl-secondary">Streamed profiles require SPICE-backed bodies</span>
      {:else if series && !hasData && !computing}
        <span class="plot-note tl-secondary">No state for this pair in view</span>
      {/if}
      {#if !wide}<PlotCursor />{/if}
    </div>

    <div data-tl-no-axis class="tl-readout" class:top={tall && wide} title={rangeText ? `In view: ${rangeText}` : undefined}>
      <span class="tl-num" class:preview={ghost != null} class:closing>{readoutText}</span>
      <!-- Exact samples still arriving: said in the rail, not over the
           trace, and never 100% until they are all in. -->
      {#if computing}<span class="tl-secondary tl-num computing" title="Computing exact SPICE samples for this window">Computing {computingPercent}%</span>{/if}
      <!-- The range in view: max over min where the row has room for two
           lines, else one line that ends in an ellipsis (#344 Dec 30). -->
      {#if wide && rangeText && !tall && PH >= 40}
        {#if PH >= 52 && series && spec}<span class="tl-secondary tl-num range" title={computing ? 'Provisional until every sample is computed' : undefined}>max {computing ? '≈ ' : ''}{spec.format(series.max)}</span><span class="tl-secondary tl-num range" title={computing ? 'Provisional until every sample is computed' : undefined}>min {computing ? '≈ ' : ''}{spec.format(series.min)}</span>
        {:else}<span class="tl-secondary tl-num range" title={computing ? 'Provisional until every sample is computed' : undefined}>{computing ? '≈ ' : ''}{rangeText}</span>{/if}
      {/if}
    </div>
  {/if}
</div>

<style>
  .plot line,
  .plot path {
    vector-effect: non-scaling-stroke;
    fill: none;
  }
  /* The trace is the row's content; it reads above everything else in it. */
  .trace {
    stroke: var(--color-text-primary);
    stroke-opacity: 0.8;
    stroke-width: 1.4;
    stroke-linejoin: round;
    transition: stroke-opacity var(--duration-chrome) var(--ease-chrome);
  }
  :global(.tl-row.inspected) .trace {
    stroke-opacity: 0.96;
  }
  .zero {
    stroke: rgba(255, 255, 255, 0.1);
    stroke-width: 1;
  }
  .grid {
    stroke: rgba(255, 255, 255, 0.1);
    stroke-width: 1;
    stroke-dasharray: 2 3;
  }
  .grid-label {
    position: absolute;
    left: 3px;
    transform: translateY(-50%);
    padding: 0 2px;
    border-radius: 2px;
    background: var(--color-panel);
    font-size: var(--text-metadata);
    pointer-events: none;
  }
  /* Events behind a profile: the vocabulary's colour, desaturated by
     opacity; an interval only as its two dashed edges. A selected relevant
     event and the active one raise it. */
  .event-tick {
    stroke: var(--ev);
    stroke-width: 1;
    opacity: 0.4;
  }
  .event-tick.edge {
    stroke-dasharray: 2 3;
    opacity: 0.3;
  }
  .event-tick.active {
    opacity: 0.6;
  }
  .event-tick.emphasis {
    stroke-width: 2;
    opacity: 0.95;
  }

  .value-dot {
    position: absolute;
    width: 5px;
    height: 5px;
    margin: -2.5px 0 0 -2.5px;
    border-radius: 50%;
    background: var(--color-text-primary);
    pointer-events: none;
  }
  .value-dot.preview {
    background: var(--color-panel);
    box-shadow: 0 0 0 1px var(--color-text-primary);
  }
  :global(.tl-row.inspected) .value-dot {
    width: 7px;
    height: 7px;
    margin: -3.5px 0 0 -3.5px;
  }
  .dot-tip {
    position: absolute;
    padding: 0 4px;
    border-radius: 2px;
    background: var(--color-panel);
    color: var(--color-text-primary);
    transform: translate(8px, -120%);
    pointer-events: none;
    white-space: nowrap;
  }
  .dot-tip.flip {
    transform: translate(calc(-100% - 8px), -120%);
  }
  .dot-tip.below {
    transform: translate(8px, 20%);
  }
  .dot-tip.flip.below {
    transform: translate(calc(-100% - 8px), 20%);
  }

  .plot-note {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    pointer-events: none;
  }

  .range {
    font-size: var(--text-metadata);
    color: var(--color-text-muted);
  }
  /* Events too close to tell apart at this width: one quiet mark. */
  .event-density { fill: var(--color-text-muted); opacity: 0.1; }
  .event-density-line { stroke: var(--color-text-muted); stroke-width: 1; opacity: 0.35; vector-effect: non-scaling-stroke; }
  /* Pending samples: a quiet hatch, never a fill that reads as data. */
  .pending-hatch { stroke: var(--color-text-muted); stroke-width: 1; opacity: 0.28; vector-effect: non-scaling-stroke; }
  .pending-span { pointer-events: none; }
  :global(.tl-readout) .computing { font-size: var(--text-metadata); white-space: nowrap; }
  .closing,
  :global(.tl-readout) .closing {
    color: var(--color-success);
  }
</style>
