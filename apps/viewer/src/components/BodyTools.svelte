<script lang="ts">
  /** The tools that act on the selected body, one press from its readouts. */
  import { panelView, getRenderer } from '../lib/viewer-state.svelte';
  import { entry, openEntry, type ToolEntry } from '../lib/tool-registry.svelte';
  import { hasSurfaceLayers, observationsOf, requestObservations, sensorsOn, showBodyLayers } from '../lib/body-tools';
  import { presentationControl } from '../lib/presentation-control';

  const vs = panelView('info');

  let { bodyName }: { bodyName: string } = $props();

  // The renderer is not reactive, so this follows it a few times a second.
  const tick = $derived((void vs.frameTick, Math.floor(performance.now() / 500)));
  const sensors = $derived((void tick, sensorsOn(bodyName, vs.bodies, getRenderer()?.getSensorNames() ?? [])));
  const layers = $derived((void tick, hasSurfaceLayers(bodyName)));
  const observations = $derived((void vs.observationRevision, observationsOf(bodyName)));

  const links = $derived.by(() => {
    const all: { tool: ToolEntry; title: string; go: () => void }[] = [
      { tool: entry('camera'), title: 'Mode, tracking and field of view', go: () => openEntry(entry('camera')) },
    ];
    if (sensors.length) all.push({ tool: entry('instrument'), title: `See through ${sensors.length > 1 ? 'its instruments' : sensors[0]}`, go: () => {
      // Already looking through one of its sensors: keep that one.
      if (!vs.instrumentSensor || !sensors.includes(vs.instrumentSensor)) presentationControl.selectInstrument(sensors[0]);
      openEntry(entry('instrument'));
    } });
    if (observations) all.push({ tool: entry('observations'), title: observations === 'scene' ? `Observations of ${bodyName}` : `Search the archives for ${bodyName}`, go: () => {
      openEntry(entry('observations'));
      requestObservations(bodyName);
    } });
    if (layers) all.push({ tool: entry('layers'), title: `Layers on ${bodyName}`, go: () => { showBodyLayers(bodyName); openEntry(entry('layers')); } });
    return all.filter((l) => l.tool.availability().state === 'ready');
  });
</script>

{#if links.length}
  <div class="mt-2 border-t border-border pt-2" role="group" aria-label="Tools for {bodyName}">
    <div class="ui-section-label mb-1">Tools for {bodyName}</div>
    <div class="flex flex-wrap gap-1">
      {#each links as { tool, title, go } (tool.id)}
        {@const Icon = tool.icon}
        <button class="ui-control flex min-h-8 items-center gap-1.5 rounded border border-border bg-surface-3 px-2 text-text-primary hover:bg-border-active" {title} onclick={go}>
          <Icon size={13} aria-hidden="true" />{tool.label}
        </button>
      {/each}
    </div>
  </div>
{/if}
