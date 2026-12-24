<script lang="ts">
  /** The tools that act on the selected body, one press from its readouts. */
  import { vs, getRenderer } from '../lib/viewer-state.svelte';
  import { shell } from '../lib/shell.svelte';
  import { entry, openEntry, type ToolEntry } from '../lib/tool-registry.svelte';
  import { presentationControl } from '../lib/presentation-control';

  let { bodyName }: { bodyName: string } = $props();

  const body = $derived(vs.bodies.find((b) => b.name === bodyName));
  /** The body's own first sensor that the renderer can look through. */
  const sensor = $derived.by(() => {
    void vs.frameTick;
    const sensors = getRenderer()?.getSensorNames() ?? [];
    return vs.bodies.find((b) => b.role === 'instrument' && b.parentName === bodyName && sensors.includes(b.name))?.name;
  });
  const hasSurface = $derived.by(() => {
    void vs.frameTick;
    return getRenderer()?.getBodyMesh(bodyName)?.body.geometryType === 'Globe';
  });

  const links = $derived.by(() => {
    const all: { tool: ToolEntry; go: () => void }[] = [{ tool: entry('camera'), go: () => openEntry(entry('camera')) }];
    if (sensor) all.push({ tool: entry('instrument'), go: () => {
      // Already looking through another of its sensors: keep that one.
      const current = vs.bodies.find((b) => b.name === vs.instrumentSensor);
      if (current?.parentName !== bodyName) presentationControl.selectInstrument(sensor);
      openEntry(entry('instrument'));
    } });
    if (body?.role !== 'instrument') all.push({ tool: entry('observations'), go: () => { openEntry(entry('observations')); shell.observationTarget = bodyName; } });
    if (hasSurface) all.push({ tool: entry('layers'), go: () => openEntry(entry('layers')) });
    return all.filter((l) => l.tool.availability().state === 'ready');
  });
</script>

{#if links.length}
  <div class="mt-2 border-t border-border pt-2" role="group" aria-label="Tools for {bodyName}">
    <div class="ui-section-label mb-1">Tools for {bodyName}</div>
    <div class="flex flex-wrap gap-1">
      {#each links as { tool, go } (tool.id)}
        {@const Icon = tool.icon}
        <button class="ui-control flex min-h-8 items-center gap-1.5 rounded border border-border bg-surface-3 px-2 text-text-primary hover:bg-border-active" onclick={go}>
          <Icon size={13} aria-hidden="true" />{tool.label}
        </button>
      {/each}
    </div>
  </div>
{/if}
