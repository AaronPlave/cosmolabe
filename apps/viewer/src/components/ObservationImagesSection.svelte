<script lang="ts">
  /**
   * Observation images projected on the selected body (#150): each on or off, its opacity, and its
   * detector edge outlined over the drawn images while its row is hovered (the images themselves are
   * unchanged: same order, same draw admission). A stopgap for comparing a few
   * acquisitions; browsing and inspecting records belongs to the observation browser (#408).
   */
  import { vs, getRenderer, etToUtcString } from '../lib/viewer-state.svelte';
  import { observationProjectionControl as control } from '../lib/observation-projection-control';

  /** Bumped by every change made here; the list also refreshes four times a second. */
  let rev = $state(0);
  let tick = $derived((void vs.frameTick, Math.floor(performance.now() / 250)));

  let images = $derived.by(() => {
    void tick; void rev;
    const body = vs.selectedBodyName;
    return body ? control.listObservationProjections().filter(p => p.target === body) : [];
  });
  let shown = $derived(images.filter(p => p.visible).length);

  function set(id: string, patch: { visible?: boolean; opacity?: number; timeDisplay?: 'observation' | 'always' }) {
    control.setObservationProjection(id, patch);
    rev++;
  }
  function setAll(visible: boolean) {
    for (const p of images) control.setObservationProjection(p.id, { visible });
    rev++;
  }
  /** The hovered row. Rows vanish without a mouseleave when the body or scene changes, so only a listed image is highlighted. */
  let hovered = $state<string | null>(null);
  $effect(() => { void vs.selectedBodyName; void vs.catalogName; hovered = null; });
  $effect(() => {
    const layer = getRenderer()?.observationProjections;
    if (layer) layer.highlighted = hovered && images.some(p => p.id === hovered) ? hovered : null;
  });
  $effect(() => () => { const layer = getRenderer()?.observationProjections; if (layer) layer.highlighted = null; });

  const NOTES: Record<string, string> = {
    'outside-display-window': 'Outside its time window',
    'outside-view': 'Out of view',
    'occlusion-pending': 'Preparing',
    'placeholder-surface': 'Waiting for the surface',
    'missing-surface': 'No surface to drape on',
  };
</script>

{#if images.length}
  <div class="mt-2 border-t border-border pt-2">
    <div class="flex items-center justify-between gap-2">
      <span class="ui-section-label">Observation images
        <span class="ui-meta ms-1 normal-case tracking-normal font-normal">{shown} of {images.length} shown</span>
      </span>
      <input type="checkbox" class="size-3.5" checked={shown === images.length} indeterminate={shown > 0 && shown < images.length}
        aria-label="Show all observation images" title="Show or hide all, to compare with the surface beneath"
        onchange={event => setAll(event.currentTarget.checked)} />
    </div>
    <ul class="flex flex-col gap-1 pt-1" aria-label="Observation images">
      {#each images as p (p.id)}
        {@const note = p.visible ? NOTES[p.display] ?? (p.state === 'unavailable' ? 'Unavailable' : null) : null}
        <li class="image" class:off={!p.visible} onmouseenter={() => (hovered = p.id)} onmouseleave={() => (hovered = null)}>
          <label class="flex items-center gap-1.5">
            <input type="checkbox" checked={p.visible} aria-label="Show {p.productId ?? p.recordId ?? p.id}"
              onchange={event => set(p.id, { visible: event.currentTarget.checked })} />
            <span class="name ui-body text-text-primary" title={p.productId ?? p.id}>{p.productId ?? p.recordId ?? p.id}</span>
          </label>
          <div class="ui-meta indent" title="{p.provenance}, {p.poseSource} pose ({p.correction}){p.derivation ? `: ${p.derivation}` : ''}">
            {etToUtcString(p.acquisitionEt)} · {p.provenance}{#if note} · <span class="text-warning">{note}</span>{/if}
          </div>
          {#if p.visible}
            <input type="range" class="appearance-slider indent" min="0" max="1" step="0.05" value={p.opacity}
              aria-label="Opacity of {p.productId ?? p.id}" oninput={event => set(p.id, { opacity: Number(event.currentTarget.value) })} />
            <label class="ui-meta indent flex items-center gap-1.5">
              <input type="checkbox" checked={p.timeDisplay === 'always'} aria-label="Show {p.productId ?? p.id} at all times"
                onchange={event => set(p.id, { timeDisplay: event.currentTarget.checked ? 'always' : 'observation' })} />
              Show at all times
            </label>
          {/if}
        </li>
      {/each}
    </ul>
  </div>
{/if}

<style>
  .name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .image.off .name { color: var(--color-text-muted); }
  .indent { margin-inline-start: 1.25rem; width: calc(100% - 1.25rem); }
</style>
