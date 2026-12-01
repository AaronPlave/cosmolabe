<script lang="ts">
  import type { Snippet } from 'svelte';

  let { children }: { children: Snippet } = $props();
</script>

<details class="border-t border-border pt-2">
  <summary class="cursor-pointer select-none rounded-sm font-medium focus-visible:outline-ring">Source details</summary>
  <dl class="mt-2 grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-x-3 gap-y-1.5 text-xs [&_dd]:wrap-anywhere [&_dt]:text-text-secondary">
    {@render children()}
  </dl>
</details>
