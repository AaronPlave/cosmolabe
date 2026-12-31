<script lang="ts">
  /**
   * The navigator's footer when no track has focus (#344 Dec 31): the same
   * shell and primitives as `TimelineNavigator`, so the dock's height never
   * jumps when a track gains or loses focus. Choosing a track focuses it; no
   * record is selected for the user, and stepping stays off until there is a
   * track to step.
   */
  import { buttonVariants } from '$lib/components/ui/button';
  import * as Select from '$lib/components/ui/select/index.js';
  import { cn } from '$lib/utils.js';
  import { ChevronLeft, ChevronRight } from 'lucide-svelte';
  import type { TimelineTrackAdapter } from '../../lib/timeline-track-adapters';

  interface Props {
    tracks: readonly TimelineTrackAdapter[];
    compact?: boolean;
    onTrackChange: (id: string) => void;
  }
  let { tracks, compact = false, onTrackChange }: Props = $props();
  const name = (t: TimelineTrackAdapter) => t.descriptor.entity && !t.descriptor.label.includes(t.descriptor.entity)
    ? `${t.descriptor.entity} · ${t.descriptor.label}` : t.descriptor.label;
</script>

<div class="navigator" class:compact role="toolbar" aria-label="Timeline navigator" data-tl-no-axis>
  <Select.Root type="single" value="" onValueChange={v => { if (v) onTrackChange(v); }}>
    <Select.Trigger size="sm" class="nav-track" aria-label="Choose a track to navigate">
      <span class="truncate text-muted-foreground">Choose track</span>
    </Select.Trigger>
    <Select.Content align="start" class="max-w-80" data-tl-no-axis>
      {#each tracks as t (t.descriptor.id)}
        <Select.Item value={t.descriptor.id} label={name(t)}>{name(t)}</Select.Item>
      {/each}
    </Select.Content>
  </Select.Root>
  <button class={cn(buttonVariants({ variant: 'ghost', size: 'icon-row' }), 'text-muted-foreground')} aria-label="Previous record" disabled><ChevronLeft /></button>
  <span class="nav-empty">No activity selected</span>
  <button class={cn(buttonVariants({ variant: 'ghost', size: 'icon-row' }), 'text-muted-foreground')} aria-label="Next record" disabled><ChevronRight /></button>
</div>

<style>
  /* The same footer as TimelineNavigator's, so the two swap without a shift. */
  .navigator { display:flex; align-items:center; gap:3px; min-width:0; padding:3px 6px; border-top:1px solid var(--color-divider-structural); font-size:var(--text-label); }
  .navigator :global(.nav-track) { flex:none; max-width:180px; }
  .nav-empty { flex:1 1 200px; max-width:320px; min-width:0; padding:0 6px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--color-text-muted); }
</style>
