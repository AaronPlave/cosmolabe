<script lang="ts">
  import { ToggleGroup } from 'bits-ui';
  /**
   * One choice of a few, shown side by side. An option is its value (shown
   * capitalized) or a value with its own label, shown as written.
   */
  type Option = string | { value: string; label: string };
  interface Props {
    value: string; options: readonly Option[]; label: string; onValueChange: (value: string) => void;
    /** Lay the options out in this many equal columns (rows of them), e.g. 3 for two rows of three. */
    columns?: number;
  }
  let { value, options, label, onValueChange, columns }: Props = $props();
  const items = $derived(options.map(o => typeof o === 'string' ? { value: o, label: o, raw: true } : { ...o, raw: false }));
</script>

<ToggleGroup.Root type="single" bind:value={() => value, next => { if (next) onValueChange(next); }} aria-label={label}>
  {#snippet child({ props })}
    <div {...props} role="radiogroup" class="segmented-control" class:grid-columns={!!columns} style={columns ? `grid-template-columns: repeat(${columns}, minmax(max-content, 1fr))` : undefined}>
      {#each items as item (item.value)}
        <ToggleGroup.Item value={item.value} class="ui-control segment {item.raw ? 'capitalize' : ''}">{item.label}</ToggleGroup.Item>
      {/each}
    </div>
  {/snippet}
</ToggleGroup.Root>

<style>
  /* Each option at least as wide as its own label and padding, sharing any
     room left equally; a narrow container wraps them rather than letting a
     label spill out of its segment (#344 Dec 30). */
  :global(.segmented-control) { display: flex; flex-wrap: wrap; padding: 2px; gap: 2px; border: 1px solid var(--color-chrome-border); border-radius: 5px; background: var(--color-surface-1); }
  :global(.segmented-control.grid-columns) { display: grid; }
  :global(.segmented-control .segment) { flex: 1 1 0; min-width: max-content; padding: 4px 8px; border: 1px solid transparent; border-radius: 3px; cursor: pointer; color: var(--color-text-secondary); white-space: nowrap; user-select: none; }
  :global(.segmented-control .segment:hover) { background: var(--color-hover); }
  /* Selected: a plain tonal fill, no inner border (#344 Jan 1). */
  :global(.segmented-control .segment[data-state='on']) { background: var(--color-control-pressed); color: var(--color-text-primary); }
  :global(.segmented-control .segment:focus-visible) { outline: 2px solid var(--color-primary-accent); outline-offset: -1px; }
</style>
