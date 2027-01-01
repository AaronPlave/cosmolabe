<script lang="ts">
  import { CameraModeName } from '@cosmolabe/three';
  import { cameraFrameLabel } from '../lib/camera-summary';
  import { shell } from '../lib/shell.svelte';
  import { entry, openEntry, rail, railWidth } from '../lib/tool-registry.svelte';
  import { CONTEXT_MARGIN, CONTEXT_ROOM, CONTEXT_ROOM_TARGET, placeContext } from '../lib/context-bar';
  import { workspace } from '../lib/workspace.svelte';
  import type { PluginOverlay } from '@cosmolabe/three';
  import { vs, clearLookAt, getRenderer, stopFlight, releaseSurfaceTarget } from '../lib/viewer-state.svelte';
  import { ArrowRight, Camera, X } from 'lucide-svelte';

  const frameLabel = $derived(cameraFrameLabel());

  const following = $derived(!!(vs.flight || vs.trackedBodyName || vs.lookAtBodyName || vs.surfaceTarget) || vs.cameraMode !== CameraModeName.FREE_ORBIT);

  let barWidth = $state(0);
  let barHeight = $state(0);

  /** Clear of the docked panels at either side. */
  const place = $derived.by(() => {
    if (!following || shell.layout === 'compact' || workspace.width <= 0) return null;
    const own = railWidth(rail.expanded, shell.coarsePointer);
    const { left, right } = shell.dockWidth;
    return placeContext({
      width: workspace.width, rail: own, bar: barWidth,
      left: own + (left > 0 ? CONTEXT_MARGIN + left : 0),
      right: right > 0 ? CONTEXT_MARGIN + right : 0,
      room: vs.surfaceTarget ? CONTEXT_ROOM_TARGET : CONTEXT_ROOM,
    });
  });
  $effect(() => {
    shell.contextStrip = place?.strip ? barHeight + 8 : 0;
    return () => { shell.contextStrip = 0; };
  });

  const clear = $derived.by(() => {
    if (place) return `left: ${place.left}px; max-width: ${place.maxWidth}px; width: max-content; translate: none`;
    // Clear of the side sheet a phone in landscape uses.
    return shell.layout === 'compact' && shell.wide && shell.sheetHeight > 0
      ? 'left: 0.5rem; right: calc(var(--size-side-sheet) + 1rem); width: fit-content; max-width: none; translate: none' : undefined;
  });

  /** Collect plugin overlays grouped by corner position */
  function getPluginOverlays(): Record<string, PluginOverlay[]> {
    const r = getRenderer();
    if (!r) return {};
    const groups: Record<string, PluginOverlay[]> = {};
    for (const plugin of r.getPlugins()) {
      if (!plugin.ui?.overlays) continue;
      for (const overlay of plugin.ui.overlays) {
        if (!groups[overlay.position]) groups[overlay.position] = [];
        groups[overlay.position].push(overlay);
      }
    }
    // Sort by order within each group
    for (const pos in groups) {
      groups[pos].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    }
    return groups;
  }

  function renderOverlay(overlay: PluginOverlay): string | null {
    const r = getRenderer();
    if (!r) return null;
    const result = overlay.render(vs.et, r.getContext());
    if (result == null) return null;
    if (typeof result === 'string') return result;
    // HTMLElement — return its outerHTML
    return result.outerHTML;
  }
</script>

<!-- View context belongs to the viewport rather than either panel dock. Keeping
     it top-centred gives tracking, look-at, a flight in progress and reference
     frame one stable home without competing with the rail or timeline. It gives way
     to what is docked beside it, and never covers it (`context-bar.ts`). -->
{#if following}
  <div bind:offsetWidth={barWidth} bind:offsetHeight={barHeight} data-scene-occluder class="view-context pointer-events-auto absolute left-1/2 top-3 z-10 flex max-w-[calc(100%-7rem)] -translate-x-1/2 items-center" style={clear}>
    {#if vs.flight}
      <!-- The flight owns the camera until it lands; a drag, a zoom, a movement
           key, Escape or this button stops it where it is. -->
      <span class="context-label" aria-live="polite">Flying to</span>
      <span class="context-value truncate">{vs.flight.target ?? 'viewpoint'}</span>
      <button class="context-clear" aria-label="Stop flight" title="Stop flight (Esc)" onclick={stopFlight}>
        <X size={12} />
      </button>
      <span class="context-divider" aria-hidden="true"></span>
    {:else if vs.trackedBodyName || vs.lookAtBodyName}
      <span class="context-label">Tracking</span>
      <span class="context-value truncate">{vs.trackedBodyName ?? 'Free camera'}</span>
      {#if vs.lookAtBodyName}
        <ArrowRight class="context-arrow" size={13} aria-hidden="true" />
        <span class="context-value truncate">{vs.lookAtBodyName}</span>
        <button class="context-clear" aria-label="Clear look-at target" title="Clear look-at target" onclick={clearLookAt}>
          <X size={12} />
        </button>
      {/if}
      <span class="context-divider" aria-hidden="true"></span>
    {/if}
    {#if vs.surfaceTarget}
      <!-- The surface point navigated to (#190): the target on the body,
           not the camera's position, which the readout never shows. -->
      {@const t = vs.surfaceTarget}
      <!-- One group, so a narrow bar wraps the target whole, label and all. -->
      <span class="context-group">
      <span class="context-label">Target</span>
      <!-- Never truncated: a cut-off hemisphere letter changes the place.
           Full precision and the entered convention are in the tooltip. -->
      <span
        class="target-value"
        title={[`${t.place?.name ? t.place.name + ' · ' : ''}${t.bodyName} ${t.coordinates}`, t.convention, t.surface, ...t.notes].join('\n')}
      >
        {#if t.place}<span class="named-target">{t.place.name}</span>
        {:else}<span class="target-wide">{t.label.wide.lat}, {t.label.wide.lon}</span>
        <span class="target-narrow">{t.label.narrow.lat}, {t.label.narrow.lon}</span>{/if}
      </span>
      <!-- Releases the point and aims at the tracked body's centre,
           keeping the camera location, selection and time. -->
      <button class="context-clear" aria-label="Clear surface target" title="Clear surface target" onclick={releaseSurfaceTarget}>
        <X size={12} />
      </button>
      </span>
      <span class="context-divider" aria-hidden="true"></span>
    {/if}
    <!-- The way into the Camera panel, which shows the same state in full. -->
    {#if entry('camera').availability().state === 'ready'}
      <button class="context-group context-open min-w-0" title="Open the Camera panel" aria-label="Camera: {frameLabel}" onclick={() => openEntry(entry('camera'))}>
        <span class="context-label">Frame</span>
        <span class="frame-value truncate">{frameLabel}</span>
        <Camera class="context-camera" size={13} aria-hidden="true" />
      </button>
    {:else}
      <span class="context-group min-w-0"><span class="context-label">Frame</span><span class="frame-value truncate">{frameLabel}</span></span>
    {/if}
  </div>
{/if}


<!-- Script caption (`displayNote`).
     `{#if}`-guarded, never mounted-and-hidden: an always-rendered box with a
     backdrop-blur would bleed into every visual-regression golden.
     Plain interpolation, never {@html} — unlike the plugin overlay below, this
     text comes from a script or an embed host. -->
{#if vs.note}
  <div
    class="absolute left-1/2 -translate-x-1/2 z-10 max-w-[70%] pointer-events-none"
    style="bottom: calc(var(--size-dock-base) + 3rem)"
  >
    <p class="m-0 px-3 py-1.5 rounded-md bg-black/70 backdrop-blur-sm border border-border text-center text-[13px] leading-snug text-text-primary whitespace-pre-wrap">
      {vs.note}
    </p>
  </div>
{/if}


<!-- Plugin overlays (rendered per corner) -->
{#each Object.entries(getPluginOverlays()) as [position, overlays]}
  <!-- Plugin corners clear the rail and the timeline the same way. -->
  {@const posStyle = {
    'top-left': 'top: 2.5rem; left: calc(var(--size-rail) + 1rem)',
    'top-right': 'top: 0.625rem; right: 0.75rem',
    'bottom-left': 'left: calc(var(--size-rail) + 1rem); bottom: calc(var(--size-dock-base) + 0.5rem)',
    'bottom-right': 'right: 0.75rem; bottom: calc(var(--size-dock-base) + 0.5rem)',
  }[position] ?? 'top: 0.625rem; left: calc(var(--size-rail) + 1rem)'}
  <div class="absolute z-10 flex flex-col gap-1 pointer-events-none" style={posStyle}>
    {#each overlays as overlay (overlay.id)}
      {@const html = renderOverlay(overlay)}
      {#if html}
        <div class="text-[11px] text-text-secondary font-mono pointer-events-auto">
          <!-- eslint-disable-next-line svelte/no-at-html-tags -- plugin HTML is a documented escape hatch (PluginUI.ts), and plugins already run with full page access -->
          {@html html}
        </div>
      {/if}
    {/each}
  </div>
{/each}

<style>
  .context-open { border: 0; background: transparent; padding: 0; font: inherit; color: inherit; cursor: pointer; }
  .context-open:hover .frame-value { color: var(--color-text-primary); }
  .context-open :global(.context-camera) { flex: none; color: var(--color-text-muted); stroke-width: 1.75; }
  .context-open:hover :global(.context-camera) { color: var(--color-text-primary); }
  .context-open:focus-visible { outline: 1px solid var(--color-border-strong); outline-offset: 2px; }
  .view-context {
    min-height: 34px;
    padding: 0 10px;
    gap: 8px;
    border: 1px solid var(--color-border-default);
    border-radius: var(--radius-md);
    background: color-mix(in srgb, var(--color-panel) 92%, transparent);
    box-shadow: 0 4px 18px rgba(0, 0, 0, 0.24);
    backdrop-filter: blur(8px);
    color: var(--color-text-secondary);
  }

  .context-label {
    flex: none;
    font-family: var(--font-sans);
    font-size: var(--text-metadata);
    font-weight: 600;
    line-height: 1;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--color-text-faint);
  }

  .context-value {
    min-width: 0;
    max-width: 180px;
    font-family: var(--font-sans);
    font-size: var(--text-label);
    font-weight: 600;
    line-height: 1;
    color: var(--color-text-primary);
  }

  .context-group {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .target-value {
    flex: none;
    white-space: nowrap;
    font-family: var(--font-mono);
    font-size: var(--text-label);
    font-variant-numeric: tabular-nums;
    line-height: 1;
    color: var(--color-text-primary);
  }
  .target-narrow { display: none; }

  :global(.context-arrow) {
    flex: none;
    color: var(--color-text-muted);
    stroke-width: 1.75;
  }

  .context-divider {
    align-self: stretch;
    width: 1px;
    margin: 7px 2px;
    background: var(--color-border-subtle);
  }

  .frame-value {
    min-width: 0;
    max-width: 200px;
    font-family: var(--font-mono);
    font-size: var(--text-label);
    font-variant-numeric: tabular-nums;
    line-height: 1;
    color: var(--color-text-secondary);
  }

  .context-clear {
    display: grid;
    width: 20px;
    height: 20px;
    flex: none;
    place-items: center;
    margin-left: -4px;
    padding: 0;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: var(--color-text-faint);
    cursor: pointer;
  }

  .context-clear:hover {
    background: var(--color-control-hover);
    color: var(--color-text-primary);
  }

  .context-clear:focus-visible {
    outline: 1px solid var(--color-border-strong);
    outline-offset: 1px;
  }

  @media (max-width: 719px) {
    .view-context {
      left: 8px;
      right: 8px;
      top: 8px;
      max-width: none;
      /* Tailwind's -translate-x-1/2 is the `translate` property, which
         `transform: none` leaves in place: pinned to both edges, the bar was
         still shifted half its width off the left of a phone screen. */
      transform: none;
      translate: none;
      /* A phone is too narrow for tracking, target and frame on one line:
         wrap onto a second rather than cut a coordinate off. */
      flex-wrap: wrap;
      row-gap: 6px;
      padding-block: 7px;
    }

    .context-value,
    .frame-value {
      max-width: none;
    }

    /* Two places at a phone width, so the pair fits whole beside the rest. */
    .target-wide { display: none; }
    .target-narrow { display: inline; }
  }

  .named-target { display: block; max-width: min(240px, 42cqw); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

</style>
