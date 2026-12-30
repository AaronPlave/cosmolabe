<script lang="ts">
  /**
   * A track's actions (#344): Edit, Hide, Remove from timeline and, for an
   * analysis, Delete — the same list the track manager offers
   * (`trackActions`). One quiet ⋯ button per row label, shown on hover or
   * focus, and the same menu on right-click or the context-menu key, so rows
   * carry no wall of icons. Delete asks first, in the menu.
   */
  import { buttonVariants } from '$lib/components/ui/button';
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
  import { cn } from '$lib/utils.js';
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

  // The shared dropdown menu (#344 Dec 29, AGENTS.md): its own keyboard
  // handling, focus and dismissal. A right-click opens the same menu at the
  // pointer instead of at the button.
  let open = $state(false);
  let confirming = $state<TrackAction | null>(null);
  let pointAnchor = $state<{ getBoundingClientRect: () => DOMRect } | null>(null);
  const actions = $derived(only ? [...extra] : [...extra, ...trackActions(track, { hidden })]);
  $effect(() => { if (!open) { confirming = null; pointAnchor = null; } });

  /** The row's context menu: right-click or the context-menu key. */
  export function contextMenu(event: MouseEvent) {
    event.preventDefault();
    const target = event.currentTarget as HTMLElement | null;
    const r = target?.getBoundingClientRect();
    const x = event.clientX || r?.left || 0, y = event.clientY || (r ? r.bottom : 0);
    pointAnchor = { getBoundingClientRect: () => DOMRect.fromRect({ x, y, width: 0, height: 0 }) };
    open = true;
  }
  function run(action: TrackAction, e: Event) {
    // A destructive action asks first, in the menu: keep it open for that.
    if (action.confirm && confirming !== action) {
      e.preventDefault();
      confirming = action;
      return;
    }
    confirming = null;
    action.run();
  }
</script>

<DropdownMenu.Root bind:open>
  <DropdownMenu.Trigger class={cn(buttonVariants({ variant: 'ghost', size: 'icon-row' }), 'text-muted-foreground track-menu-btn')}
    aria-label={name} title={only ? name : 'Track actions (right-click the label too)'}>
    <Ellipsis />
  </DropdownMenu.Trigger>
  <DropdownMenu.Content align="start" customAnchor={pointAnchor ?? undefined} class="min-w-44 max-w-64" data-tl-no-axis aria-label={name}>
    {#if confirming}
      <p class="ui-meta max-w-60 px-2 py-1 whitespace-normal">{confirming.confirm}</p>
      <DropdownMenu.Item class="text-destructive" onSelect={e => run(confirming!, e)}>{confirming.label.replace('…', '')}</DropdownMenu.Item>
      <DropdownMenu.Item onSelect={e => { e.preventDefault(); confirming = null; }}>Cancel</DropdownMenu.Item>
    {:else}
      {#each actions as action (action.id)}
        <DropdownMenu.Item class={action.danger ? 'text-destructive' : ''} onSelect={e => run(action, e)}>{action.label}</DropdownMenu.Item>
      {/each}
    {/if}
  </DropdownMenu.Content>
</DropdownMenu.Root>
