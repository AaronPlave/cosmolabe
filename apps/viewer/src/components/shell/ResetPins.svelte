<script lang="ts">
  /** The compact rail's one option, in More. The expanded rail has it beside its pins. */
  import { pinsAreDefault, rail, resetPins } from '../../lib/tool-registry.svelte';
</script>

<button class="option" aria-disabled={pinsAreDefault() ? 'true' : undefined} onclick={() => { if (!pinsAreDefault()) resetPins(); }}>
  <span>Reset pinned tools</span><span class="value">{pinsAreDefault() ? 'Default' : `${rail.pins.length} pinned`}</span>
</button>

<style>
  .option {
    display: flex;
    flex-shrink: 0;
    align-items: center;
    justify-content: space-between;
    min-height: var(--tool-row, 36px);
    padding: 0 10px;
    border: none;
    border-radius: 5px;
    background: none;
    color: var(--color-text-secondary);
    font-size: 12.5px;
    text-align: left;
    cursor: pointer;
  }
  .option:hover:not([aria-disabled='true']) { background: var(--color-control-hover); color: var(--color-text-primary); }
  .option[aria-disabled='true'] { cursor: default; }
  .value { font-size: 11px; }
</style>
