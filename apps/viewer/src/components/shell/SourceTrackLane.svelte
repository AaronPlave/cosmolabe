<script lang="ts">
  /**
   * The source and coverage track for one entity (#344 owner review, §4).
   *
   * A combined row says where the entity's state comes from across the
   * window; expanded, it splits into Position and Attitude channels. Each
   * row has two bands that are never merged:
   *
   * - the tall band is **provenance** (reconstructed, predicted, simulated,
   *   unknown; mixed where the channels differ), told apart by pattern and a
   *   short word, not by colour alone;
   * - the thin band under it is **readiness** (resident, pending, not
   *   fetched, failed, stale, gap, unavailable), each with its own dash.
   *
   * Everything comes from metadata (`Universe.stateAvailability` and the
   * scene's kernel buffer); nothing is fetched to draw it, and nothing is
   * inferred from where the playhead is. A click on the row seeks there like
   * any other axis click; the readout rail describes the span under the
   * pointer or the clock.
   */
  import { vs } from '../../lib/viewer-state.svelte';
  import { getUniverse } from '../../lib/loader';
  import { timeline, ghostEt, focusTrack, TL_HEAD_PX } from '../../lib/timeline.svelte';
  import {
    sampleChannel, combineChannels, withBuffer, describeSegment, FOLLOW_TRACKED,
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
    height?: number | null;
  }

  let { entity, track, wide, height = null }: Props = $props();
  let menu = $state<ReturnType<typeof TrackMenu>>();
  let expanded = $state(false);
  let legendOpen = $state(false);

  const follows = $derived(entity === FOLLOW_TRACKED);
  const body = $derived(follows ? vs.trackedBodyName : entity);
  const rowId = $derived(track.id);
  const focused = $derived(timeline.focusedTrack === track.id);
  const SUB = 22;
  const base = $derived(height ?? (wide ? 26 : TL_HEAD_PX + 26));
  const H = $derived(expanded ? base + SUB * 2 : base);

  // Sampled over the window; the revisions re-read it when host state or the
  // kernel pool changes. Bounded: ~120 reads a channel plus edge refinement.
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
    const hasAttitude = !!u.getBody(body)?.rotation;
    let position = sampleChannel(read('position'), start, end, 120);
    let attitude = hasAttitude ? sampleChannel(read('attitude'), start, end, 120) : null;
    const kb = vs.kernelBuffer;
    if (kb && position) position = withBuffer(position, kb.buffer(start, end));
    if (kb && attitude) {
      // Outside every attitude kernel's coverage there is no attitude to
      // fetch: unavailable there, not a failure.
      const gaps = kb.attitudeGaps(start, end);
      attitude = attitude.map(s => s.readiness === 'failed' && s.reason === 'error'
        && gaps.some(([a, b]) => s.start >= a && s.end <= b)
        ? { ...s, readiness: 'unavailable' as const, message: 'No attitude kernel covers this span.' } : s);
    }
    if (!position) return null;
    return { position, attitude, combined: combineChannels(position, attitude) };
  });

  const span = $derived(vs.scrubMax - vs.scrubMin);
  const left = (s: { start: number }) => ((s.start - vs.scrubMin) / span) * 100;
  const width = (s: { start: number; end: number }) => Math.max(0, (s.end - s.start) / span) * 100;
  let plotWidth = $state(0);
  const SHORT: Record<string, string> = { reconstructed: 'Recon', predicted: 'Pred', simulated: 'Sim', unknown: '?', mixed: 'Mixed' };
  const wordFits = (s: { start: number; end: number }) => width(s) / 100 * (plotWidth || 0) >= 44;

  const label = $derived(follows ? `Source · tracked${body ? ` (${body})` : ''}` : `Source · ${entity}`);

  function at<T extends { start: number; end: number }>(list: readonly T[] | null | undefined, et: number): T | null {
    return list?.find(s => et >= s.start && et <= s.end) ?? null;
  }
  const inspected = $derived(ghostEt());
  const readout = $derived.by(() => {
    if (!body) return { text: 'Nothing tracked', value: false };
    if (!channels) return { text: 'No state', value: false };
    const et = inspected ?? vs.et;
    const c = at(channels.combined, et);
    if (!c) return { text: 'Outside window', value: false };
    return { text: c.cls ? `${SHORT[c.cls] === '?' ? 'Unknown' : SOURCE_CLASS_LABELS[c.cls].split(':')[0]}${c.readiness !== 'resident' ? ` · ${READINESS_LABELS[c.readiness]}` : ''}` : READINESS_LABELS[c.readiness], value: true };
  });
  const describeCombined = (c: CombinedSegment) => [
    c.position ? describeSegment(c.position, 'position') : null,
    c.attitude ? describeSegment(c.attitude, 'attitude') : null,
  ].filter(Boolean).join('; ');
  // For screen readers: the spans in words, bounded.
  const summary = $derived(channels ? channels.combined.slice(0, 24).map(describeCombined) : []);
</script>

{#snippet band(segs: readonly (SourceSegment | CombinedSegment)[], top: number, h: number)}
  <div class="src-band" style="top: {top}px; height: {h}px" aria-hidden="true">
    {#each segs as s, i (i)}
      {@const cls = s.cls}
      <div class="src-seg cls-{cls ?? 'none'}" class:partial={'partial' in s && s.partial}
        style="left: {left(s)}%; width: {width(s)}%">
        {#if cls && wordFits(s)}<span class="src-word">{SHORT[cls]}</span>{/if}
      </div>
      <div class="src-ready r-{s.readiness}" style="left: {left(s)}%; width: {width(s)}%"></div>
    {/each}
  </div>
{/snippet}

<div
  class="tl-row source-lane"
  class:stacked={!wide}
  class:inspected={timeline.hoverRow === rowId}
  class:focused
  data-tl-row={rowId}
  style="height: {H}px"
>
  <div data-tl-no-axis class="tl-label">
    <button class="src-expand" onclick={() => { expanded = !expanded; }} aria-expanded={expanded}
      aria-label={expanded ? 'Collapse position and attitude channels' : 'Expand into position and attitude channels'}>{expanded ? '▾' : '▸'}</button>
    <button class="tl-label-main" onclick={() => focusTrack(track.id)} aria-pressed={focused}
      oncontextmenu={e => menu?.contextMenu(e)} title="{label}: where position and attitude come from, and whether they can be shown">
      <span class="tl-primary">{label}</span>
    </button>
    <span class="tl-label-controls">
      <button class="src-legend-btn" onclick={() => { legendOpen = !legendOpen; }} aria-expanded={legendOpen}
        aria-controls="legend-{track.id}" aria-label="Legend for source and coverage" title="Legend">?</button>
      <TrackMenu bind:this={menu} {track} size={wide ? 11 : 13} />
    </span>
    {#if expanded}
      <span class="src-sub" style="top: {base}px">Position</span>
      <span class="src-sub" style="top: {base + SUB}px">Attitude</span>
    {/if}
  </div>

  <div class="tl-plot src-plot" data-tl-plot bind:clientWidth={plotWidth}>
    {#if channels}
      {@render band(channels.combined, 3, base - 6)}
      {#if expanded}
        {@render band(channels.position, base + 2, SUB - 4)}
        {#if channels.attitude}{@render band(channels.attitude, base + SUB + 2, SUB - 4)}
        {:else}<div class="src-none" style="top: {base + SUB + 2}px; height: {SUB - 4}px">No attitude model</div>{/if}
      {/if}
      <ul class="sr-only" aria-label="{label} spans">
        {#each summary as line, i (i)}<li>{line}</li>{/each}
      </ul>
    {:else}
      <div class="src-none" style="top: 3px; height: {base - 6}px">{body ? `No state for ${body}` : 'No tracked entity'}</div>
    {/if}
    {#if !wide}<PlotCursor />{/if}
  </div>

  <div data-tl-no-axis class="tl-readout">
    {#if readout.value}
      <span class="tl-num" class:preview={inspected != null}>{readout.text}</span>
    {:else}
      <span class="tl-secondary">{readout.text}</span>
    {/if}
  </div>

  {#if legendOpen}
    <div class="src-legend" id="legend-{track.id}" role="region" aria-label="Source and coverage legend" data-tl-no-axis>
      <div class="src-legend-head">Provenance <span class="tl-secondary">(tall band, as each product declares it)</span></div>
      <ul>
        {#each ['reconstructed', 'predicted', 'simulated', 'unknown', 'mixed'] as const as c (c)}
          <li><span class="swatch src-seg cls-{c}"></span>{SOURCE_CLASS_LABELS[c]}</li>
        {/each}
        <li><span class="swatch src-seg cls-reconstructed partial"></span>Partial: one channel cannot be shown</li>
        <li><span class="swatch src-seg cls-none"></span>Nothing to show</li>
      </ul>
      <div class="src-legend-head">Readiness <span class="tl-secondary">(thin band; position includes the scene's kernel buffer)</span></div>
      <ul>
        {#each Object.entries(READINESS_LABELS) as [r, text] (r)}
          <li><span class="swatch src-ready r-{r}"></span>{text}</li>
        {/each}
      </ul>
      <button class="quiet" onclick={() => { legendOpen = false; }}>Close</button>
    </div>
  {/if}
</div>

<style>
  .source-lane { position: relative; }
  .src-plot { position: relative; }
  .src-band { position: absolute; left: 0; right: 0; pointer-events: none; }
  .src-seg {
    position: absolute; top: 0; bottom: 4px;
    display: flex; align-items: center; justify-content: center; overflow: hidden;
    border-radius: 1px; --src: #8fb8d8;
  }
  .src-ready { position: absolute; bottom: 0; height: 3px; }
  .src-word { font-size: 10px; font-weight: 600; color: #0c1116; background: rgba(255, 255, 255, 0.7); padding: 0 3px; border-radius: 2px; }
  /* Provenance: a distinct pattern each, so colour is never the only cue. */
  .cls-reconstructed { background: var(--src); }
  .cls-predicted { background: repeating-linear-gradient(135deg, var(--src) 0 3px, transparent 3px 7px); box-shadow: inset 0 0 0 1px var(--src); }
  .cls-simulated { background: radial-gradient(var(--src) 1.2px, transparent 1.6px) 0 0 / 6px 6px; box-shadow: inset 0 0 0 1px var(--src); }
  .cls-unknown { background: transparent; outline: 1px dashed var(--src); outline-offset: -1px; }
  .cls-mixed { background: linear-gradient(var(--src) 0 50%, transparent 50%), repeating-linear-gradient(135deg, var(--src) 0 3px, transparent 3px 7px); box-shadow: inset 0 0 0 1px var(--src); }
  .cls-none { background: transparent; }
  .src-seg.partial { border-right: 2px solid #f0b25a; border-left: 2px solid #f0b25a; }
  /* Readiness: dashes, not hues alone. */
  .r-resident { background: rgba(200, 220, 235, 0.55); }
  .r-pending { background: repeating-linear-gradient(90deg, #d8c27a 0 6px, transparent 6px 9px); }
  .r-not-fetched { background: repeating-linear-gradient(90deg, rgba(200, 220, 235, 0.55) 0 2px, transparent 2px 5px); }
  .r-failed { background: repeating-linear-gradient(90deg, #e0675b 0 3px, #2a1412 3px 4px); }
  .r-stale { background: repeating-linear-gradient(90deg, #c69be6 0 10px, transparent 10px 12px); }
  .r-gap { background: transparent; border-inline: 2px solid rgba(200, 220, 235, 0.8); }
  .r-unavailable { background: transparent; }
  .src-none { position: absolute; left: 4px; display: flex; align-items: center; font-size: 11px; color: var(--text-secondary, #9aa7b2); }
  .src-expand, .src-legend-btn {
    border: 0; background: transparent; color: inherit; padding: 0 4px; cursor: pointer; font-size: 11px;
  }
  .src-legend-btn { border: 1px solid rgba(255, 255, 255, 0.3); border-radius: 50%; width: 15px; height: 15px; padding: 0; line-height: 13px; }
  .src-sub { position: absolute; left: 22px; font-size: 11px; color: var(--text-secondary, #9aa7b2); line-height: 22px; }
  .src-legend {
    position: absolute; z-index: 20; left: 8px; bottom: calc(100% + 4px); width: min(360px, 90vw);
    background: #151b22; border: 1px solid rgba(255, 255, 255, 0.15); border-radius: 6px; padding: 8px 10px; font-size: 12px;
  }
  .src-legend ul { list-style: none; margin: 4px 0 8px; padding: 0; display: grid; gap: 3px; }
  .src-legend li { display: flex; align-items: center; gap: 8px; }
  .src-legend-head { font-weight: 600; }
  .swatch { position: relative; inset: auto; display: inline-block; width: 28px; height: 12px; flex: none; }
  .swatch.src-ready { height: 4px; }
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
</style>
