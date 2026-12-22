<script lang="ts">
  /**
   * The data coverage track for one entity (#344; re-reviews §6 and P1):
   * is there usable data at this time, and where does it come from?
   *
   * The combined row draws position over attitude (two thin lanes; one when
   * there is no attitude model), so "position only" reads without a legend.
   * Expanded, real Position and Attitude rows add their own readouts. A few
   * states: usable (solid; hatched when the product calls it predicted or
   * simulated), not loaded (muted dots), loading (amber, only for actual
   * requests), problem (red), no data (blank), coverage not declared (faint).
   * Sources and messages are in the readout and the screen-reader details.
   *
   * Everything comes from cached coverage inventories (`source-coverage`):
   * no state is evaluated and nothing is fetched to draw a row, playback
   * never rebuilds it, and a pan only intersects cached spans.
   */
  import { ChevronDown, ChevronRight, CircleHelp } from 'lucide-svelte';
  import * as Popover from '$lib/components/ui/popover';
  import { vs } from '../../lib/viewer-state.svelte';
  import { getUniverse } from '../../lib/loader';
  import { timeline, ghostEt, focusTrack, TL_HEAD_PX } from '../../lib/timeline.svelte';
  import {
    channelBands, toPixels, bandAt, bandText, bandDetail, combinedText, coverageCache, FOLLOW_TRACKED,
    type Band,
  } from '../../lib/source-coverage';
  import { sceneBuffer, coverageRevision } from '../../lib/scene-buffer.svelte';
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
  let plotWidth = $state(0);

  const follows = $derived(entity === FOLLOW_TRACKED);
  const body = $derived(follows ? vs.trackedBodyName : entity);
  const focused = $derived(timeline.focusedTrack === track.id);
  const H = $derived(height ?? (wide ? 22 : TL_HEAD_PX + 22));
  const channelH = $derived(wide ? 20 : TL_HEAD_PX + 20);

  // The entity's inventories: read once per kernel or host-data change,
  // shared with every other row (never per frame, never per pan).
  const inventory = $derived.by(() => {
    const revision = coverageRevision();
    const u = getUniverse();
    return u && body && u.getBody(body) ? coverageCache.get(u, body, revision) : null;
  });
  // The window's bands: an intersection of cached spans, merged to pixels.
  const bands = $derived.by(() => {
    if (!inventory) return null;
    const start = vs.scrubMin, end = vs.scrubMax, w = plotWidth || 1000;
    const scene = inventory.position?.basis === 'declared' || inventory.position?.basis === 'undetermined' ? sceneBuffer() : null;
    const position = toPixels(channelBands(inventory.position, start, end, scene), start, end, w);
    const attitude = inventory.attitude ? toPixels(channelBands(inventory.attitude, start, end, null), start, end, w) : null;
    return { position, attitude };
  });

  const span = $derived(vs.scrubMax - vs.scrubMin);
  const left = (b: Band) => ((b.start - vs.scrubMin) / span) * 100;
  const width = (b: Band) => Math.max(0, (b.end - b.start) / span) * 100;

  const label = $derived(follows ? (showEntity && body ? `Data coverage · tracked (${body})` : 'Data coverage · tracked entity')
    : showEntity ? `Data coverage · ${entity}` : 'Data coverage');

  const inspected = $derived(ghostEt());
  const et = $derived(inspected ?? vs.et);
  const atP = $derived(bands ? bandAt(bands.position, et) : null);
  const atA = $derived(bands?.attitude ? bandAt(bands.attitude, et) : bands ? undefined : null);
  const combined = $derived(!body ? 'Nothing tracked' : !bands ? 'No such body' : combinedText(atP, atA));

  // The legend lists only what this row shows.
  const present = $derived.by(() => {
    const set = new Set<string>();
    for (const b of [...(bands?.position ?? []), ...(bands?.attitude ?? [])]) set.add(b.state === 'usable' && b.notMeasured ? 'usable-hatched' : b.state);
    return set;
  });
  const LEGEND: { key: string; cls: string; text: string }[] = [
    { key: 'usable', cls: 's-usable', text: 'Usable' },
    { key: 'usable-hatched', cls: 's-usable hatched', text: 'Usable, declared predicted or simulated' },
    { key: 'not-loaded', cls: 's-not-loaded', text: 'Not loaded (may have data)' },
    { key: 'loading', cls: 's-loading', text: 'Loading' },
    { key: 'problem', cls: 's-problem', text: 'Problem: a request failed or a feed went quiet' },
    { key: 'undetermined', cls: 's-undetermined', text: 'Coverage not declared by the model' },
    { key: 'gap', cls: 's-gap', text: 'No data' },
  ];
  const details = (list: readonly Band[] | null | undefined, channel: 'position' | 'attitude') => (list ?? []).slice(0, 16).map(b => bandDetail(b, channel));
  const cls = (b: Band) => `s-${b.state}${b.notMeasured ? ' hatched' : ''}${b.merged ? ' merged' : ''}`;
</script>

{#snippet lane(list: readonly Band[], top: string, h: string)}
  <div class="cov-lane" style="top: {top}; height: {h}" aria-hidden="true">
    {#each list as b, i (i)}
      {#if b.state !== 'gap'}<div class="cov {cls(b)}" style="left: {left(b)}%; width: max(1px, {width(b)}%)"></div>{/if}
    {/each}
  </div>
{/snippet}

{#snippet readoutCell(text: string)}
  <div data-tl-no-axis class="tl-readout"><span class="tl-num" class:preview={inspected != null}>{text}</span></div>
{/snippet}

<div class="source-lane">
  <div class="tl-row" class:stacked={!wide} class:focused class:inspected={timeline.hoverRow === track.id}
    data-tl-row={track.id} data-tl-resize-base style="height: {H}px">
    <div data-tl-no-axis class="tl-label">
      <!-- The chevron and the name are one grid item: a stacked row lays the
           label out with display: contents, and a loose chevron there took a
           cell of its own and pushed the name and the band out of the row. -->
      <span class="src-head">
      <button class="tl-icon-btn src-toggle" onclick={() => { expanded = !expanded; }} aria-expanded={expanded}
        aria-label={expanded ? 'Hide position and attitude rows' : 'Show position and attitude rows'}>
        {#if expanded}<ChevronDown size={14} />{:else}<ChevronRight size={14} />{/if}
      </button>
      <button class="tl-label-main" onclick={() => focusTrack(track.id)} aria-pressed={focused}
        oncontextmenu={e => menu?.contextMenu(e)} title="{label}: is there usable position and attitude data, and where it comes from">
        <span class="tl-primary">{label}</span>
      </button>
      </span>
      <span class="tl-label-controls">
        <Popover.Root>
          <Popover.Trigger class="tl-icon-btn" aria-label="What this row's marks mean" title="Legend">
            <CircleHelp size={wide ? 12 : 14} />
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Content side="top" sideOffset={6} collisionPadding={8} class="cov-legend w-[min(300px,calc(100vw-16px))] max-h-[60vh] overflow-y-auto p-3">
              <p class="cov-legend-head">Upper lane position, lower lane attitude.</p>
              <ul>
                {#each LEGEND.filter(l => present.has(l.key) || l.key === 'usable') as l (l.key)}
                  <li><span class="swatch cov {l.cls}"></span>{l.text}</li>
                {/each}
              </ul>
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>
        <TrackMenu bind:this={menu} {track} size={wide ? 11 : 13} />
      </span>
    </div>
    <div class="tl-plot src-plot" data-tl-plot bind:clientWidth={plotWidth}>
      {#if bands}
        {#if bands.attitude}
          {@render lane(bands.position, '0', 'calc(50% - 1px)')}
          {@render lane(bands.attitude, 'calc(50% + 1px)', 'calc(50% - 1px)')}
        {:else}
          {@render lane(bands.position, '0', '100%')}
        {/if}
        <ul class="sr-only" aria-label="{label} spans">
          {#each details(bands.position, 'position') as line, i (`p${i}`)}<li>{line}</li>{/each}
          {#each details(bands.attitude, 'attitude') as line, i (`a${i}`)}<li>{line}</li>{/each}
        </ul>
      {:else}
        <div class="src-none">{body ? `No body named ${body}` : 'No tracked entity'}</div>
      {/if}
      {#if !wide}<PlotCursor />{/if}
    </div>
    {@render readoutCell(combined)}
  </div>

  {#if expanded && bands}
    {#each [['position', 'Position', bands.position], ['attitude', 'Attitude', bands.attitude]] as const as [ch, name, list] (ch)}
      <div class="tl-row src-channel" class:stacked={!wide} class:focused data-tl-row="{track.id}:{ch}" style="height: {channelH}px">
        <div data-tl-no-axis class="tl-label src-channel-label"><span class="tl-secondary">{name}</span></div>
        <div class="tl-plot src-plot" data-tl-plot>
          {#if list}{@render lane(list, '0', '100%')}
          {:else}<div class="src-none">No attitude model</div>{/if}
          {#if !wide}<PlotCursor />{/if}
        </div>
        {@render readoutCell(list ? bandText(bandAt(list, et)) : '—')}
      </div>
    {/each}
  {/if}
</div>

<style>
  .source-lane { display: flex; flex-direction: column; }
  .src-plot { position: relative; margin-block: 4px; }
  .cov-lane { position: absolute; left: 0; right: 0; pointer-events: none; }
  .cov { position: absolute; top: 0; bottom: 0; border-radius: 1px; --cov: #8fb8d8; }
  /* Few states, one meaning each. */
  .s-usable { background: color-mix(in srgb, var(--cov) 62%, transparent); }
  .s-usable.hatched { background: repeating-linear-gradient(135deg, color-mix(in srgb, var(--cov) 70%, transparent) 0 3px, transparent 3px 6px); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--cov) 55%, transparent); }
  .s-not-loaded { background: radial-gradient(color-mix(in srgb, var(--cov) 55%, transparent) 1px, transparent 1.4px) 0 50% / 5px 5px; }
  .s-loading { background: color-mix(in srgb, #e0b062 55%, transparent); }
  .s-problem { background: color-mix(in srgb, #e0675b 70%, transparent); }
  .s-undetermined { background: repeating-linear-gradient(90deg, rgb(255 255 255 / 7%) 0 1px, transparent 1px 6px); }
  .s-gap { background: transparent; box-shadow: inset 0 0 0 1px rgb(255 255 255 / 12%); }
  .cov.merged { box-shadow: inset 0 -2px 0 rgb(255 255 255 / 35%); }
  .src-none { position: absolute; inset: 0; display: flex; align-items: center; padding-left: 4px; font-size: var(--text-label); color: var(--color-text-muted); }
  .src-toggle { flex: none; }
  /* One line at any width: the name truncates, the chevron and legend stay. */
  .source-lane :global(.tl-label) { flex-wrap: nowrap; min-width: 0; }
  .source-lane :global(.tl-label-main) { min-width: 0; overflow: hidden; }
  .src-head { display: flex; align-items: center; flex: 1; min-width: 0; }
  .tl-row.stacked .src-head { grid-area: label; align-self: center; }
  /* Stacked, the readout shares the label line: quieter and capped, so the
     name always shows. */
  .tl-row.stacked :global(.tl-readout) { max-width: 46vw; }
  .tl-row.stacked :global(.tl-readout .tl-num) { font-family: inherit; font-size: var(--text-label); }
  .source-lane :global(.tl-label-main .tl-primary) { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .source-lane :global(.tl-label-controls) { flex: none; }
  /* A long readout ends in an ellipsis; it never loses its start. */
  .source-lane :global(.tl-readout .tl-num) { max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
  .src-channel-label { padding-left: calc(var(--tl-label-inset) + 18px); }
  .tl-row.stacked .src-channel-label .tl-secondary { grid-area: label; align-self: center; padding-left: 18px; }
  :global(.cov-legend) { font-size: var(--text-label); }
  :global(.cov-legend) ul { list-style: none; margin: 6px 0 0; padding: 0; display: grid; gap: 4px; }
  :global(.cov-legend) li { display: flex; align-items: center; gap: 8px; color: var(--color-text-secondary); }
  :global(.cov-legend) .cov-legend-head { margin: 0; color: var(--color-text-muted); }
  .swatch { position: relative; display: inline-block; width: 26px; height: 10px; flex: none; }
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
</style>
