<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { HTMLDetailsAttributes } from 'svelte/elements';

  /**
   * The panel's one collapsible section: a native details/summary with the
   * section-label summary, its native disclosure marker, keyboard behaviour
   * and focus ring, separated from what is above by the shared divider.
   * `actions` sit on the summary row, outside the toggle (Imagery's Add).
   */
  let {
    open = $bindable(false),
    summary,
    actions,
    children,
    divider = true,
    class: className = '',
    ...rest
  }: {
    open?: boolean;
    summary: Snippet;
    actions?: Snippet;
    children: Snippet;
    /** Draw the section divider above (off inside a padded list of sections). */
    divider?: boolean;
    class?: string;
  } & Omit<HTMLDetailsAttributes, 'open' | 'children' | 'class'> = $props();
</script>

<div class="collapsible-section {className}" class:divided={divider} class:with-actions={!!actions}>
  <details bind:open {...rest}>
    <summary class="ui-section-label cursor-pointer select-none rounded-sm focus-visible:outline-ring">{@render summary()}</summary>
    {@render children()}
  </details>
  {#if actions}{@render actions()}{/if}
</div>

<style>
  /* Disclosure headings match the panels' section headings: medium weight,
   * one step above row labels in size and contrast. */
  summary.ui-section-label {
    color: var(--color-text-secondary);
    font-size: var(--text-label);
    letter-spacing: 0.04em;
  }
  .divided {
    margin-top: 0.5rem;
    border-top: 1px solid var(--color-border);
    padding-top: 0.5rem;
  }
  /* With actions, the summary row and the actions share one line and the
   * open content spans beneath both. */
  .with-actions {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    grid-template-rows: minmax(22px, auto) auto;
  }
  .with-actions > details {
    display: grid;
    grid-area: 1 / 1 / span 2 / -1;
    grid-template-columns: subgrid;
    grid-template-rows: subgrid;
  }
  .with-actions summary { align-self: center; grid-area: 1 / 1; }
  .with-actions > details::details-content { grid-area: 2 / 1 / auto / -1; }
  .with-actions > :global(:not(details)) { grid-area: 1 / 2; align-self: center; }
</style>
