<script lang="ts">
  /**
   * The members of a timeline cluster that can't be zoomed apart any further
   * (they share an instant, or the window is already at its narrowest), as a
   * choice (#344 owner review): choosing one is a deliberate choice of that
   * record. A cluster never silently stands in for one arbitrary member.
   */
  import { tick } from 'svelte';

  interface Props {
    /** What the menu is called, e.g. "4 exposures". */
    label: string;
    onChoose: (id: string) => void;
  }

  let { label, onChoose }: Props = $props();

  let menu = $state<HTMLDivElement>();
  let items = $state<{ id: string; label: string; detail?: string }[]>([]);
  let left = $state(0);
  let bottom = $state(0);

  /** Open over `anchor` with `members`. */
  export async function open(anchor: HTMLElement, members: { id: string; label: string; detail?: string }[]) {
    items = members;
    const r = anchor.getBoundingClientRect();
    left = Math.max(8, Math.min(r.left, innerWidth - 268));
    bottom = innerHeight - r.top + 6;
    await tick();
    menu?.showPopover();
    menu?.querySelector<HTMLButtonElement>('button')?.focus();
  }
  function choose(id: string) {
    menu?.hidePopover();
    onChoose(id);
  }
  function onKey(event: KeyboardEvent) {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const buttons = [...menu!.querySelectorAll<HTMLButtonElement>('button')];
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
    buttons[(i + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
  }
</script>

<div bind:this={menu} popover="auto" class="cluster-choice" role="menu" aria-label={label} tabindex="-1"
  style={`left:${left}px; bottom:${bottom}px`} data-tl-no-axis onkeydown={onKey}>
  {#each items as item (item.id)}
    <button role="menuitem" onclick={() => choose(item.id)}>
      <span>{item.label}</span>{#if item.detail}<small>{item.detail}</small>{/if}
    </button>
  {/each}
</div>

<style>
  .cluster-choice { position:fixed; top:auto; right:auto; margin:0; width:260px; max-height:min(300px, 50vh); overflow-y:auto; padding:4px; border:1px solid var(--color-chrome-border); border-radius:6px; background:var(--color-surface-1); color:var(--color-text-primary); box-shadow:0 4px 18px #0008; font-size:var(--text-label); }
  .cluster-choice:not(:popover-open) { display:none; }
  .cluster-choice button { display:flex; flex-direction:column; gap:1px; width:100%; padding:5px 8px; border-radius:3px; text-align:left; }
  .cluster-choice button:hover, .cluster-choice button:focus-visible { background:var(--color-control-hover); }
  .cluster-choice span, .cluster-choice small { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .cluster-choice small { color:var(--color-text-secondary); font-variant-numeric:tabular-nums; }
</style>
