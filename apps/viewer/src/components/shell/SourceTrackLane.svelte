<script lang="ts">
  /**
   * The source and coverage track for one entity (#344 owner review, §4;
   * re-review §6).
   *
   * Real nested rows: a combined row with its own header, and, expanded,
   * Position and Attitude rows, each a full timeline row (label, plot,
   * readout) on the shared grid, so nothing is positioned over anything
   * else and stacked (narrow) layouts work the same way as every other row.
   * A resize changes the combined row; the channel rows keep their height.
   *
   * Each row has two bands that are never merged: the tall one is
   * provenance as the product declares it, the thin one under it is the
   * entity's own readiness. Coverage comes from the models' coverage
   * windows (`resolveChannel`); spans found only by sampling are drawn as
   * approximate, and changes narrower than a pixel get a fragment mark so
   * the row never looks more continuous than it is. Nothing here fetches.
   */
  import { ChevronDown, ChevronRight, CircleHelp } from 'lucide-svelte';
  import * as Popover from '$lib/components/ui/popover';
  import { vs } from '../../lib/viewer-state.svelte';
  import { getUniverse } from '../../lib/loader';
  import { timeline, ghostEt, focusTrack, TL_HEAD_PX } from '../../lib/timeline.svelte';
  import {
    resolveChannel, combineChannels, markUnresolved, fragmentBuckets, describeSegment, FOLLOW_TRACKED,
    SOURCE_CLASS_LABELS, READINESS_LABELS, type SourceSegment, type CombinedSegment, type SourceChannel,
  } from '../../lib/source-coverage';
  import type { TrackDescriptor } from '../../lib/timeline-tracks';
  import TrackMenu from './TrackMenu.svelte';
  import PlotCursor from './PlotCursor.svelte';

  interface Props {
    /** The listed entity: a body name, or `@tracked`. */
    entity: string;
    track: TrackDescriptor;
    wide: boolean;
    /** The combined row's height, px, from the track manager or a drag. */
    height?: number | null;
    /** Name the entity in the label (false when the group header does). */
    showEntity?: boolean;
  }

  let { entity, track, wide, height = null, showEntity = true }: Props = $props();
  let menu = $state<ReturnType<typeof TrackMenu>>();
  let expanded = $state(false);

  const follows = $derived(entity === FOLLOW_TRACKED);
  const body = $derived(follows ? vs.trackedBodyName : entity);
  const focused = $derived(timeline.focusedTrack === track.id);
  const CHANNEL_H = 22;
  const H = $derived(height ?? (wide ? 26 : TL_HEAD_PX + 26));
  const channelH = $derived(wide ? CHANNEL_H : TL_HEAD_PX + CHANNEL_H);

  // Coverage windows first, a bounded sample budget for the rest; re-read
  // when host state, the kernel pool or its buffer changes.
  const channels = $derived.by(() => {
    void vs.missionStateRevision;
    void vs.kernelRevision;
    void vs.kernelBufferRevision;
    const u = getUniverse();
    const start = vs.scrubMin, end = vs.scrubMax;
    if (!u || !body || !u.getBody(body) || !(end > start)) return null;
    const read = (ch: SourceChannel) => (et: number) => {
      const a = u.stateAvailability(body, et);
      return ch === 'position' ? a.position : a.attitude;
    };
    let position = resolveChannel(read('position'), start, end);
    let attitude = u.getBody(body)?.rotation ? resolveChannel(read('attitude'), start, end) : null;
    if (!position) return null;
    // The scene buffer is scene-wide: it only turns this entity's own
    // failures where the scene hasn't loaded its data into "not resolved".
    const notLoaded = vs.kernelBuffer?.buffer(start, end).filter(r => r.state !== 'ready') ?? null;
    position = markUnresolved(position, notLoaded);
    if (attitude) attitude = markUnresolved(attitude, notLoaded);
    return { position, attitude, combined: combineChannels(position, attitude) };
  });

  const span = $derived(vs.scrubMax - vs.scrubMin);
  const left = (s: { start: number }) => ((s.start - vs.scrubMin) / span) * 100;
  const width = (s: { start: number; end: number }) => Math.max(0, (s.end - s.start) / span) * 100;
  let plotWidth = $state(0);
  const SHORT: Record<string, string> = { reconstructed: 'Recon', predicted: 'Pred', simulated: 'Sim', unknown: 'Unknown', mixed: 'Mixed' };
  const wordFits = (s: { start: number; end: number }) => (width(s) / 100) * (plotWidth || 0) >= 52;

  // The row reads cleanly grouped or not: the group header names the entity.
  const label = $derived(follows ? (showEntity && body ? `Source · tracked (${body})` : 'Source · tracked entity')
    : showEntity ? `Source · ${entity}` : 'Source and coverage');

  function at<T extends { start: number; end: number }>(list: readonly T[] | null | undefined, et: number): T | null {
    return list?.find(s => et >= s.start && et <= s.end) ?? null;
  }
  const inspected = $derived(ghostEt());
  function readoutOf(seg: SourceSegment | CombinedSegment | null): { text: string; value: boolean } {
    if (!body) return { text: 'Nothing tracked', value: false };
    if (!channels) return { text: 'No state', value: false };
    if (!seg) return { text: 'Outside window', value: false };
    const cls = seg.cls ? (seg.cls === 'mixed' ? 'Mixed' : SOURCE_CLASS_LABELS[seg.cls]) : null;
    const ready = seg.readiness !== 'resident' ? READINESS_LABELS[seg.readiness].split(':')[0] : null;
    const text = [cls, ready].filter(Boolean).join(' · ') || READINESS_LABELS[seg.readiness];
    return { text: `${seg.sampled ? '≈ ' : ''}${text}`, value: true };
  }
  const et = $derived(inspected ?? vs.et);
  const describeCombined = (c: CombinedSegment) => [
    c.position ? describeSegment(c.position, 'position') : null,
    c.attitude ? describeSegment(c.attitude, 'attitude') : null,
  ].filter(Boolean).join('; ');
  const summary = $derived(channels ? channels.combined.slice(0, 24).map(describeCombined) : []);
  const fragments = (segs: readonly { start: number; end: number }[]) => fragmentBuckets(segs, vs.scrubMin, vs.scrubMax, plotWidth || 1000);
</script>

{#snippet band(segs: readonly (SourceSegment | CombinedSegment)[])}
  <div class="src-band" aria-hidden="true">
    {#each segs as s, i (i)}
      <div class="src-seg cls-{s.cls ?? 'none'}" class:partial={'partial' in s && s.partial} class:sampled={s.sampled}
        style="left: {left(s)}%; width: {width(s)}%">
        {#if s.cls && wordFits(s)}<span class="src-word">{SHORT[s.cls]}</span>{/if}
      </div>
      <div class="src-ready r-{s.readiness}" style="left: {left(s)}%; width: {width(s)}%"></div>
    {/each}
    {#each fragments(segs) as f, i (i)}
      <div class="src-fragment" style="left: {left(f)}%; width: max(2px, {width(f)}%)"></div>
    {/each}
  </div>
{/snippet}

{#snippet readoutCell(r: { text: string; value: boolean })}
  <div data-tl-no-axis class="tl-readout">
    {#if r.value}<span class="tl-num" class:preview={inspected != null}>{r.text}</span>
    {:else}<span class="tl-secondary">{r.text}</span>{/if}
  </div>
{/snippet}

<div class="source-lane">
  <div class="tl-row" class:stacked={!wide} class:focused class:inspected={timeline.hoverRow === track.id}
    data-tl-row={track.id} data-tl-resize-base style="height: {H}px">
    <div data-tl-no-axis class="tl-label">
      <button class="tl-icon-btn src-toggle" onclick={() => { expanded = !expanded; }} aria-expanded={expanded}
        aria-label={expanded ? 'Hide position and attitude rows' : 'Show position and attitude rows'}>
        {#if expanded}<ChevronDown size={14} />{:else}<ChevronRight size={14} />{/if}
      </button>
      <button class="tl-label-main" onclick={() => focusTrack(track.id)} aria-pressed={focused}
        oncontextmenu={e => menu?.contextMenu(e)} title="{label}: where position and attitude come from, and whether they can be shown">
        <span class="tl-primary">{label}</span>
      </button>
      <span class="tl-label-controls">
        <Popover.Root>
          <Popover.Trigger class="tl-icon-btn" aria-label="What the source and coverage marks mean" title="Legend">
            <CircleHelp size={wide ? 12 : 14} />
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Content side="top" sideOffset={6} collisionPadding={8} class="src-legend w-[min(340px,calc(100vw-16px))] max-h-[60vh] overflow-y-auto p-3">
              <p class="src-legend-head">Provenance <span>(tall band, as each product declares it)</span></p>
              <ul>
                {#each ['reconstructed', 'predicted', 'simulated', 'unknown', 'mixed'] as const as c (c)}
                  <li><span class="swatch src-seg cls-{c}"></span>{SOURCE_CLASS_LABELS[c]}</li>
                {/each}
                <li><span class="swatch src-seg cls-reconstructed partial"></span>Partial: one channel can't be shown</li>
                <li><span class="swatch src-seg cls-reconstructed sampled"></span>Approximate: no coverage windows, found by sampling</li>
                <li><span class="swatch src-fragment"></span>Changes narrower than a pixel: zoom in</li>
              </ul>
              <p class="src-legend-head">Readiness <span>(thin band, this entity only)</span></p>
              <ul>
                {#each Object.entries(READINESS_LABELS) as [r, text] (r)}
                  <li><span class="swatch src-ready r-{r}"></span>{text}</li>
                {/each}
              </ul>
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>
        <TrackMenu bind:this={menu} {track} size={wide ? 11 : 13} />
      </span>
    </div>
    <div class="tl-plot src-plot" data-tl-plot bind:clientWidth={plotWidth}>
      {#if channels}
        {@render band(channels.combined)}
        <ul class="sr-only" aria-label="{label} spans">
          {#each summary as line, i (i)}<li>{line}</li>{/each}
        </ul>
      {:else}
        <div class="src-none">{body ? `No state for ${body}` : 'No tracked entity'}</div>
      {/if}
      {#if !wide}<PlotCursor />{/if}
    </div>
    {@render readoutCell(readoutOf(at(channels?.combined, et)))}
  </div>

  {#if expanded}
    {#each [['position', 'Position'], ['attitude', 'Attitude']] as const as [ch, name] (ch)}
      {@const segs = channels ? (ch === 'position' ? channels.position : channels.attitude) : null}
      <div class="tl-row src-channel" class:stacked={!wide} class:focused data-tl-row="{track.id}:{ch}" style="height: {channelH}px">
        <div data-tl-no-axis class="tl-label src-channel-label"><span class="tl-secondary">{name}</span></div>
        <div class="tl-plot src-plot" data-tl-plot>
          {#if segs}{@render band(segs)}
          {:else}<div class="src-none">{ch === 'attitude' && channels ? 'No attitude model' : ''}</div>{/if}
          {#if !wide}<PlotCursor />{/if}
        </div>
        {@render readoutCell(readoutOf(at(segs, et)))}
      </div>
    {/each}
  {/if}
</div>

<style>
  .source-lane { display: flex; flex-direction: column; }
  .src-plot { position: relative; margin-block: 3px; }
  .src-band { position: absolute; inset: 0; pointer-events: none; }
  .src-seg {
    position: absolute; top: 0; bottom: 4px;
    display: flex; align-items: center; justify-content: center; overflow: hidden;
    border-radius: 1px; --src: #8fb8d8;
  }
  .src-ready { position: absolute; bottom: 0; height: 3px; }
  .src-word { font-size: var(--text-metadata, 10px); font-weight: 600; color: var(--color-text-primary); text-shadow: 0 0 3px #000, 0 0 2px #000; }
  /* Provenance: a pattern each, so colour is never the only cue. */
  .cls-reconstructed { background: color-mix(in srgb, var(--src) 70%, transparent); }
  .cls-predicted { background: repeating-linear-gradient(135deg, var(--src) 0 3px, transparent 3px 7px); box-shadow: inset 0 0 0 1px var(--src); }
  .cls-simulated { background: radial-gradient(var(--src) 1.2px, transparent 1.6px) 0 0 / 6px 6px; box-shadow: inset 0 0 0 1px var(--src); }
  .cls-unknown { background: transparent; box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--src) 60%, transparent); }
  .cls-mixed { background: linear-gradient(var(--src) 0 50%, transparent 50%); box-shadow: inset 0 0 0 1px var(--src); }
  .cls-none { background: transparent; }
  .src-seg.partial { box-shadow: inset 2px 0 #f0b25a, inset -2px 0 #f0b25a; }
  .src-seg.sampled { opacity: 0.55; }
  .src-fragment { position: absolute; top: 0; bottom: 0; background: repeating-linear-gradient(0deg, #f0b25a 0 2px, transparent 2px 4px); }
  /* Readiness: dashes, not hues alone. */
  .r-resident { background: rgba(200, 220, 235, 0.45); }
  .r-pending { background: repeating-linear-gradient(90deg, #d8c27a 0 6px, transparent 6px 9px); }
  .r-unresolved { background: repeating-linear-gradient(90deg, rgba(200, 220, 235, 0.55) 0 2px, transparent 2px 5px); }
  .r-failed { background: repeating-linear-gradient(90deg, #e0675b 0 3px, transparent 3px 4px); }
  .r-stale { background: repeating-linear-gradient(90deg, #c69be6 0 10px, transparent 10px 12px); }
  .r-gap { background: transparent; box-shadow: inset 2px 0 rgba(200, 220, 235, 0.8), inset -2px 0 rgba(200, 220, 235, 0.8); }
  .r-unavailable { background: transparent; }
  .src-none { position: absolute; inset: 0; display: flex; align-items: center; padding-left: 4px; font-size: var(--text-label); color: var(--color-text-muted); }
  .src-toggle { flex: none; }
  .src-channel-label { padding-left: calc(var(--tl-label-inset) + 18px); }
  :global(.src-legend) { font-size: var(--text-label); }
  :global(.src-legend) ul { list-style: none; margin: 4px 0 10px; padding: 0; display: grid; gap: 4px; }
  :global(.src-legend) li { display: flex; align-items: center; gap: 8px; color: var(--color-text-secondary); }
  :global(.src-legend) .src-legend-head { margin: 0; font-weight: 600; color: var(--color-text-primary); }
  :global(.src-legend) .src-legend-head span { font-weight: 400; color: var(--color-text-muted); }
  .swatch { position: relative; inset: auto; display: inline-block; width: 28px; height: 12px; flex: none; --src: #8fb8d8; }
  .swatch.src-ready { height: 4px; }
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
</style>
