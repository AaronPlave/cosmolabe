<script lang="ts">
  /**
   * A track's actions (#344): Edit, Hide, Remove from timeline and, for an
   * analysis, Delete — the same list the track manager offers
   * (`trackActions`). One quiet ⋯ button per row label, shown on hover or
   * focus, and the same menu on right-click or the context-menu key, so rows
   * carry no wall of icons. Delete asks first, in the menu.
   */
  import { buttonVariants } from '$lib/components/ui/button';
  import { cn } from '$lib/utils.js';
  import { tick } from 'svelte';
  import { Ellipsis } from 'lucide-svelte';
  import type { TrackDescriptor } from '../../lib/timeline-tracks';
  import { trackActions, type TrackAction } from '../../lib/timeline-track-actions';

  interface Props {
    track: TrackDescriptor;
    hidden?: boolean;
    /** Context-specific actions listed first (the manager's Move up / down). */
    extra?: readonly TrackAction[];
    /** Only the `extra` actions (a group's menu), named `label`. */
    only?: boolean;
    label?: string;
  }

  let { track, hidden = false, extra = [], only = false, label }: Props = $props();
  const name = $derived(label ?? `${track.label} track actions`);

  const menuId = $props.id();
  let menu = $state<HTMLDivElement>();
  let button = $state<HTMLButtonElement>();
  let left = $state(0);
  let top = $state(0);
  let confirming = $state<TrackAction | null>(null);
  const actions = $derived(only ? [...extra] : [...extra, ...trackActions(track, { hidden })]);

  async function openAt(x: number, y: number) {
    if (!menu) return;
    confirming = null;
    left = Math.max(8, Math.min(x, innerWidth - 228));
    top = Math.max(8, Math.min(y, innerHeight - 200));
    menu.showPopover();
    await tick();
    menu.querySelector<HTMLButtonElement>('button')?.focus();
  }
  function openFromButton() {
    const r = button!.getBoundingClientRect();
    void openAt(r.left, r.bottom + 4);
  }
  /** The row's context menu: right-click or the context-menu key. */
  export function contextMenu(event: MouseEvent) {
    event.preventDefault();
    const target = event.currentTarget as HTMLElement | null;
    const r = target?.getBoundingClientRect();
    void openAt(event.clientX || r?.left || 0, event.clientY || (r ? r.bottom : 0));
  }
  function run(action: TrackAction) {
    if (action.confirm && confirming !== action) {
      confirming = action;
      return;
    }
    menu?.hidePopover();
    confirming = null;
    action.run();
  }
  function onKey(event: KeyboardEvent) {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const items = [...menu!.querySelectorAll<HTMLButtonElement>('button')];
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    items[(i + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
  }
</script>

<button bind:this={button} class={cn(buttonVariants({ variant: 'ghost', size: 'icon-row' }), 'text-muted-foreground track-menu-btn')} aria-haspopup="menu" aria-controls={menuId}
  aria-label={name} title={only ? name : 'Track actions (right-click the label too)'} onclick={openFromButton}>
  <Ellipsis />
</button>
<div bind:this={menu} id={menuId} popover="auto" class="track-menu" role="menu" aria-label={name}
  style={`left:${left}px; top:${top}px`} data-tl-no-axis tabindex="-1" onkeydown={onKey}
  ontoggle={e => { if ((e as ToggleEvent).newState === 'closed') confirming = null; }}>
  {#if confirming}
    <p class="confirm-text">{confirming.confirm}</p>
    <div class="confirm-actions">
      <button role="menuitem" class="danger" onclick={() => run(confirming!)}>{confirming.label.replace('…', '')}</button>
      <button role="menuitem" onclick={() => { confirming = null; }}>Cancel</button>
    </div>
  {:else}
    {#each actions as action (action.id)}
      <button role="menuitem" class:danger={action.danger} onclick={() => run(action)}>{action.label}</button>
    {/each}
  {/if}
</div>

<style>
  .track-menu { position:fixed; right:auto; bottom:auto; margin:0; min-width:180px; max-width:260px; padding:4px; border:1px solid var(--color-chrome-border); border-radius:6px; background:var(--color-surface-1); color:var(--color-text-primary); box-shadow:0 4px 18px #0008; font-size:var(--text-label); }
  .track-menu:not(:popover-open) { display:none; }
  .track-menu button { display:block; width:100%; padding:5px 8px; border-radius:3px; text-align:left; white-space:nowrap; color:var(--color-text-secondary); }
  .track-menu button:hover, .track-menu button:focus-visible { background:var(--color-control-hover); color:var(--color-text-primary); }
  .track-menu button.danger { color:var(--color-error); }
  .confirm-text { margin:4px 6px 6px; max-width:240px; white-space:normal; color:var(--color-text-secondary); }
  .confirm-actions { display:flex; gap:4px; }
  .confirm-actions button { text-align:center; }
</style>
