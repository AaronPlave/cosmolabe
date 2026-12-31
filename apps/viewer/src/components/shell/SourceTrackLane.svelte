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
  import { buttonVariants } from '$lib/components/ui/button';
  import { cn } from '$lib/utils.js';
  import { ChevronDown, ChevronRight, CircleHelp } from 'lucide-svelte';
  import { Badge } from '$lib/components/ui/badge';
  import * as Popover from '$lib/components/ui/popover';
  import { vs } from '../../lib/viewer-state.svelte';
  import { getUniverse } from '../../lib/loader';
  import { timeline, ghostEt, toggleTrackFocus, TL_HEAD_PX } from '../../lib/timeline.svelte';
  import {
    channelBands, toPixels, bandIndexAt, exactAt, exactText, bandDetail, primaryText, detailLines, coverageCache, exactCache, FOLLOW_TRACKED,
    type Band, type CoverageContext,
  } from '../../lib/source-coverage';
  import { coverageRevision } from '../../lib/scene-buffer.svelte';
  import { etToUtcString } from '../../lib/viewer-state.svelte';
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
  // How to read time an inventory doesn't cover: a streamed scene's loaded
  // pool isn't the archive; the body's existence and its centre's own
  // coverage (one level, from the same cache) bound what is held.
  const ctx = $derived.by((): CoverageContext => {
    const revision = coverageRevision();
    return {
      streaming: !!vs.kernelBuffer, existence: inventory?.existence, center: inventory?.center ?? null,
      // A span's own centre (a composite arc's) wins over the parent; each is
      // read from the shared cache, one level deep.
      inventoryOf: name => { const u = getUniverse(); return u && u.getBody(name) ? coverageCache.get(u, name, revision).position : null; },
    };
  });
  const attitudeCtx = $derived<CoverageContext>({ streaming: ctx.streaming, existence: ctx.existence });
  // The window's bands, for drawing only: cached spans intersected, merged to pixels.
  const raw = $derived.by(() => {
    if (!inventory) return null;
    const start = vs.scrubMin, end = vs.scrubMax;
    return {
      position: channelBands(inventory.position, start, end, ctx),
      attitude: inventory.attitude ? channelBands(inventory.attitude, start, end, attitudeCtx) : null,
    };
  });
  // Which band holds the playhead: an index, so playback re-merges only when
  // the playhead crosses into another band, never per frame.
  const pinPosition = $derived(raw ? bandIndexAt(raw.position, vs.et) : undefined);
  const pinAttitude = $derived(raw?.attitude ? bandIndexAt(raw.attitude, vs.et) : undefined);
  const bands = $derived.by(() => {
    if (!raw) return null;
    const start = vs.scrubMin, end = vs.scrubMax, w = plotWidth || 1000;
    // The band under the playhead is never merged away: the row there says
    // what its readout says (#344 Dec 27).
    const position = toPixels(raw.position, start, end, w, pinPosition);
    const attitude = raw.attitude ? toPixels(raw.attitude, start, end, w, pinAttitude) : null;
    return { position, attitude };
  });

  const span = $derived(vs.scrubMax - vs.scrubMin);
  const left = (b: Band) => ((b.start - vs.scrubMin) / span) * 100;
  const width = (b: Band) => Math.max(0, (b.end - b.start) / span) * 100;

  // Always names the body it describes, even under a group header, so it
  // is never a guess whether this is the spacecraft, a planet or the
  // tracked entity.
  const label = $derived(follows ? (body ? `Data coverage · ${body} (tracked)` : 'Data coverage · tracked entity')
    : `Data coverage · ${entity}`);

  const inspected = $derived(ghostEt());
  const et = $derived(inspected ?? vs.et);
  // The inventory at the inspected time (context): the same at any zoom,
  // inside or outside the window.
  const atP = $derived(inventory ? exactAt(inventory.position, et, ctx) : null);
  const atA = $derived(inventory ? (inventory.attitude ? exactAt(inventory.attitude, et, attitudeCtx) : undefined) : null);
  // The exact answer at the inspected time: the viewer's own availability,
  // which follows the active arc's centre and frame chain. One read per
  // inspected time and revision, shared by the row and its channels.
  const exact = $derived.by(() => {
    const revision = coverageRevision();
    const u = getUniverse();
    if (!u || !body || !u.getBody(body)) return null;
    // Shared with every row asking about this body at this time.
    return exactCache.get(u, body, et, revision);
  });
  // Which time the readout answers for, said in its details.
  const whenLine = $derived(`At ${etToUtcString(et)} (${inspected != null ? 'the time under the pointer' : 'the playhead'})`);
  const combined = $derived(!body ? 'Nothing tracked' : !inventory ? 'No such body' : primaryText(exact?.position ?? null, exact ? exact.attitude : null, atA));
  const fullDetail = $derived(!inventory ? [] : [`${body}`, whenLine, ...detailLines(exact?.position ?? null, exact ? exact.attitude : null, atP, atA)]);
  /** A readout worth drawing the eye: anything but plain loaded or analytic data. */
  const exceptional = (text: string) => /^(Load failed|Loading|Not loaded|Centre missing|No data|Coverage unknown|Fallback)/.test(text);
  const channelText = (ch: 'position' | 'attitude') => ch === 'attitude' && !inventory?.attitude ? 'No attitude model'
    : exactText(ch === 'position' ? exact?.position : exact?.attitude, ch === 'position' ? atP : atA);
  const channelLines = (ch: 'position' | 'attitude') => {
    if (ch === 'attitude' && !inventory?.attitude) return ['This body has no attitude model.'];
    const x = ch === 'position' ? exact?.position : exact?.attitude;
    const inv = ch === 'position' ? atP : atA;
    return [whenLine, `${ch === 'position' ? 'Position' : 'Attitude'}: ${exactText(x, inv)}${x?.message && (!x.available || x.fallbackFrame) ? ` (${x.message})` : ''}`, ...(inv ? [bandDetail(inv, ch)] : [])];
  };

  // The legend lists only what this row shows.
  const present = $derived.by(() => {
    const set = new Set<string>();
    for (const b of [...(bands?.position ?? []), ...(bands?.attitude ?? [])]) set.add(b.state === 'usable' && b.notMeasured ? 'usable-hatched' : b.state);
    return set;
  });
  const LEGEND: { key: string; cls: string; text: string }[] = [
    { key: 'usable', cls: 's-usable', text: 'Loaded' },
    { key: 'usable-hatched', cls: 's-usable hatched', text: 'Loaded, declared predicted or simulated' },
    { key: 'analytic', cls: 's-analytic', text: 'Analytic model, always available' },
    { key: 'declared', cls: 's-declared', text: 'Expected coverage: a declared range, not verified as loaded' },
    { key: 'dependency', cls: 's-dependency', text: 'Loaded, but the centre it is placed relative to is missing here' },
    { key: 'not-loaded', cls: 's-not-loaded', text: 'Not loaded (known data, not asked for)' },
    { key: 'loading', cls: 's-loading', text: 'Loading (requested)' },
    { key: 'problem', cls: 's-problem', text: 'Load failed' },
    { key: 'undetermined', cls: 's-undetermined', text: 'Coverage unknown' },
    { key: 'gap', cls: 's-gap', text: 'No data' },
  ];
  const details = (list: readonly Band[] | null | undefined, channel: 'position' | 'attitude') => (list ?? []).slice(0, 16).map(b => bandDetail(b, channel));
  // Simplification to pixels is a drawing detail: no extra mark for it, so
  // nothing reads as a state the legend doesn't name (#344 Dec 30). The
  // hover reads the exact inventory.
  const cls = (b: Band) => `s-${b.state}${b.notMeasured ? ' hatched' : ''}`;
</script>

{#snippet lane(list: readonly Band[], top: string, h: string)}
  <div class="cov-lane" style="top: {top}; height: {h}" aria-hidden="true">
    {#each list as b, i (i)}
      {#if b.state !== 'gap'}<div class="cov {cls(b)}" style="left: {left(b)}%; width: max(1px, {width(b)}%)"></div>{/if}
    {/each}
  </div>
{/snippet}

{#snippet readoutCell(text: string, lines: readonly string[], heading: string)}
  <!-- A concise state; hover, focus or click opens the full readout. -->
  <div data-tl-no-axis class="tl-readout">
    <Popover.Root>
      <Popover.Trigger class="cov-readout {inspected != null ? 'preview' : ''} {exceptional(text) ? 'exceptional' : ''}" title={lines.join('\n')} aria-label="{heading}: {text}. Details">{text}</Popover.Trigger>
      <Popover.Portal>
        <Popover.Content side="top" sideOffset={6} collisionPadding={8} class="cov-detail w-[min(320px,calc(100vw-16px))] p-3">
          <p class="cov-detail-head">{heading} · {etToUtcString(et)}</p>
          <ul>{#each lines as line}<li>{line}</li>{/each}</ul>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  </div>
{/snippet}

<div class="source-lane">
  <!-- Expanded, this row is the section's header (name and combined state)
       and each channel below draws the only plot of its data. -->
  <div class="tl-row" class:stacked={!wide} class:focused class:inspected={timeline.hoverRow === track.id} class:header-only={expanded}
    data-tl-row={track.id} data-tl-resize-base style="height: {H}px">
    <div data-tl-no-axis class="tl-label has-disclosure">
      <!-- The chevron and the name are one grid item: a stacked row lays the
           label out with display: contents, and a loose chevron there took a
           cell of its own and pushed the name and the band out of the row. -->
      <span class="src-head">
      <button class="tl-disclosure src-toggle" onclick={() => { expanded = !expanded; }} aria-expanded={expanded}
        aria-label={expanded ? 'Hide position and attitude rows' : 'Show position and attitude rows'}>
        {#if expanded}<ChevronDown size={12} />{:else}<ChevronRight size={12} />{/if}
      </button>
      <button class="tl-label-main" onclick={() => toggleTrackFocus(track.id)} aria-pressed={focused}
        oncontextmenu={e => menu?.contextMenu(e)} title="{label}: is there usable position and attitude data, and where it comes from — {focused ? 'selected; click again to clear' : 'click to select this track'}">
        <!-- The kind of row, then whose: a tracked-entity row says so before
             the name, so the two kinds stay apart when the name truncates. -->
        <span class="tl-primary">Data coverage</span>
        <!-- Grouped by body, the group heading names it: only a tracked
             row keeps its designation, which tells it from the fixed one. -->
        {#if showEntity}
          <span class="tl-secondary src-entity">{#if follows}<Badge variant="secondary" class="src-tracked">Tracked</Badge>{/if}<span class="src-name">{follows ? (body ?? 'none') : entity}</span></span>
        {:else if follows}
          <span class="tl-secondary src-entity"><Badge variant="secondary" class="src-tracked">Tracked</Badge></span>
        {/if}
        <span class="sr-only">{follows ? `tracked body ${body ?? 'none'}` : entity}</span>
      </button>
      </span>
      <span class="tl-label-controls">
        <Popover.Root>
          <Popover.Trigger class={cn(buttonVariants({ variant: 'ghost', size: 'icon-row' }), 'text-muted-foreground')} aria-label="What this row's marks mean" title="Legend">
            <CircleHelp />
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
        <TrackMenu bind:this={menu} {track} />
      </span>
    </div>
    <div class="tl-plot src-plot" data-tl-plot bind:clientWidth={plotWidth}>
      {#if bands && !expanded}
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
      {:else if !bands}
        <div class="src-none">{body ? `No body named ${body}` : 'No tracked entity'}</div>
      {/if}
      {#if !wide}<PlotCursor />{/if}
    </div>
    {@render readoutCell(combined, fullDetail, label)}
  </div>

  {#if expanded && bands}
    {#each [['position', 'Position', bands.position], ['attitude', 'Attitude', bands.attitude]] as const as [ch, name, list] (ch)}
      <div class="tl-row src-channel" class:stacked={!wide} class:focused data-tl-row="{track.id}:{ch}" style="height: {channelH}px">
        <div data-tl-no-axis class="tl-label level-3 src-channel-label"><span class="tl-secondary">{name}</span></div>
        <div class="tl-plot src-plot" data-tl-plot>
          {#if list}{@render lane(list, '0', '100%')}
          {:else}<div class="src-none">No attitude model</div>{/if}
          {#if !wide}<PlotCursor />{/if}
        </div>
        {@render readoutCell(channelText(ch), channelLines(ch), `${name} · ${body ?? ''}`)}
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
  .s-declared { box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--cov) 60%, transparent); }
  .s-dependency { background: color-mix(in srgb, var(--cov) 30%, transparent); box-shadow: inset 0 -2px 0 color-mix(in srgb, #e0b062 70%, transparent); }
  /* Quiet solid fills, no periodic patterns that read as ruler ticks. */
  .s-analytic { background: color-mix(in srgb, var(--cov) 38%, transparent); }
  .s-not-loaded { background: color-mix(in srgb, var(--cov) 20%, transparent); }
  .s-loading { background: color-mix(in srgb, #e0b062 55%, transparent); }
  .s-problem { background: color-mix(in srgb, #e0675b 70%, transparent); }
  .s-undetermined { background: rgb(255 255 255 / 6%); }
  .s-gap { background: transparent; box-shadow: inset 0 0 0 1px rgb(255 255 255 / 12%); }
  .header-only .src-plot { visibility: hidden; }
  .src-none { position: absolute; inset: 0; display: flex; align-items: center; padding-left: 4px; font-size: var(--text-label); color: var(--color-text-muted); }
  /* One line at any width: the name truncates, the chevron and legend stay. */
  .source-lane :global(.tl-label) { flex-wrap: nowrap; min-width: 0; }
  .source-lane :global(.tl-label-main) { min-width: 0; overflow: hidden; }
  .src-head { display: flex; align-items: stretch; align-self: stretch; flex: 1; min-width: 0; }
  .src-head > :global(.tl-disclosure) { align-self: center; }
  .tl-row.stacked .src-head { grid-area: label; align-self: stretch; padding-left: var(--tl-indent, 0px); }
  .tl-row.stacked .src-head :global(.tl-label-main) { padding-left: 0; }
  /* Stacked, the readout shares the label line: quieter and capped, so the
     name always shows. */
  .tl-row.stacked :global(.tl-readout) { max-width: 46vw; }
  .tl-row.stacked :global(.tl-readout .tl-num) { font-family: inherit; font-size: var(--text-label); }
  /* The name gives way first: the kind of row and its Tracked qualifier keep
     their width, a long body name ends in an ellipsis (the full label is in
     the title) (#344 Dec 29). */
  /* The row's kind ("Data coverage") and its Tracked badge keep their width;
     the body name gives way first (#344 Dec 31). */
  .source-lane :global(.tl-label-main .tl-primary) { flex: none; white-space: nowrap; }
  .source-lane :global(.tl-label-controls) { flex: none; }
  /* A long readout ends in an ellipsis; it never loses its start. */
  .source-lane :global(.tl-readout .tl-num) { max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
  /* Position and Attitude read as children by their indent, not by a rule
     of their own (#344 Dec 31). */
  .tl-row.src-channel { border-top-color: transparent; }
  .tl-row.stacked .src-channel-label .tl-secondary { grid-area: label; align-self: center; padding-left: calc(var(--tl-indent, 0px) + var(--tl-chevron-col) + var(--tl-indent-step)); }
  :global(.cov-legend) { font-size: var(--text-label); }
  :global(.cov-legend) ul { list-style: none; margin: 6px 0 0; padding: 0; display: grid; gap: 4px; }
  :global(.cov-legend) li { display: flex; align-items: center; gap: 8px; color: var(--color-text-secondary); }
  :global(.cov-legend) .cov-legend-head { margin: 0; color: var(--color-text-muted); }
  .swatch { position: relative; display: inline-block; width: 26px; height: 10px; flex: none; }
  /* Readouts are quieter than the track names; an exceptional state (load
     failed, loading, not loaded, centre missing) is emphasized. */
  :global(.cov-readout) { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 0 2px; border-radius: 3px; cursor: help; color: var(--color-text-muted); background: none; border: none; font-family: var(--font-sans); font-size: var(--text-metadata); text-align: right; }
  :global(.cov-readout.exceptional) { color: var(--color-text-secondary); font-weight: 500; }
  /* Never narrower than its Tracked badge: the body name gives way, the badge never clips (#344 Dec 30). */
  .src-entity { display: inline-flex; align-items: center; gap: 4px; flex: 1 1 0; min-width: min-content; white-space: nowrap; }
  .src-entity :global(.src-tracked) { flex: none; height: 16px; padding: 0 5px; }
  .src-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  :global(.cov-readout:hover), :global(.cov-readout:focus-visible) { background: var(--color-control-hover); }
  :global(.cov-detail) { font-size: var(--text-label); }
  :global(.cov-detail) .cov-detail-head { margin: 0 0 4px; color: var(--color-text-muted); font-family: var(--font-mono); font-variant-numeric: tabular-nums; }
  :global(.cov-detail) ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 3px; color: var(--color-text-secondary); }
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
</style>
