<script lang="ts">
  import { Kbd } from '$lib/components/ui/kbd';
  /** Keyboard reference for the rail's help popover, grouped, with what is unavailable in the current camera mode marked. */
  import { KEYMAP } from '../../lib/keymap';
  import { vs, getRenderer } from '../../lib/viewer-state.svelte';

  // Dolly, crane and WASD flight need a camera that is not placed by its frame.
  const movesAvailable = $derived((vs.cameraMode, getRenderer()?.cameraController.acceptsOrbitMoves ?? false));
  const needsMoves = (id: string) => id.startsWith('camera:') || id.startsWith('cam:dolly-') || id.startsWith('cam:crane-');

  const shown = KEYMAP.filter(binding => !binding.alias);
  const groups = $derived([...new Set(shown.map(binding => binding.category))].map(category => ({
    category,
    bindings: shown.filter(binding => binding.category === category).map(binding => ({
      ...binding,
      unavailable: needsMoves(binding.id) && !movesAvailable,
    })),
  })));
</script>

<div class="flex max-h-[min(32rem,calc(100cqh-1.5rem))] flex-col gap-3 overflow-y-auto">
  {#each groups as group (group.category)}
    <section aria-label={group.category}>
      <h3 class="mb-1 text-metadata font-semibold uppercase text-text-faint">{group.category}</h3>
      <dl class="m-0 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        {#each group.bindings as binding (binding.id)}
          <dt class="m-0 self-center">
            <Kbd muted={binding.unavailable}>{binding.display}</Kbd>
          </dt>
          <dd class="m-0 self-center text-xs {binding.unavailable ? 'text-text-muted' : 'text-text-secondary'}">
            {binding.label}{#if binding.unavailable}<span class="block text-metadata">Not in this camera mode</span>{/if}
          </dd>
        {/each}
      </dl>
    </section>
  {/each}
</div>
