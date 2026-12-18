<script lang="ts" module>
  import type { ImageryBounds } from '@cosmolabe/control';

  export function formatBounds([w, s, e, n]: ImageryBounds): string {
    const lon = (v: number) => `${Math.abs(v).toFixed(2)}°${v < 0 ? 'W' : 'E'}`;
    const lat = (v: number) => `${Math.abs(v).toFixed(2)}°${v < 0 ? 'S' : 'N'}`;
    return `${lon(w)}–${lon(e)}, ${lat(s)}–${lat(n)}`;
  }
</script>

<script lang="ts">
  import type { Snippet } from 'svelte';

  let { children }: { children: Snippet } = $props();
</script>

<details class="border-t border-border pt-2">
  <summary class="cursor-pointer select-none rounded-sm font-medium focus-visible:outline-ring">Source details</summary>
  <dl class="mt-3 grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] items-baseline gap-x-4 gap-y-2 text-xs [&_dd]:wrap-anywhere [&_dt]:text-text-secondary">
    {@render children()}
  </dl>
</details>
