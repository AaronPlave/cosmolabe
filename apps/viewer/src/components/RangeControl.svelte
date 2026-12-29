<script lang="ts" module>
  export interface RangeControlProps {
    /** Visible window span, seconds. */
    span: number;
    /** The whole navigable range, seconds. */
    baseSpan: number;
    /** The window's actual extent, e.g. "2005-01-14 09:10 – 11:10". */
    extent?: string;
    /** The preset span last chosen, seconds; a manual zoom clears it. */
    chosen?: number | null;
    /** The base range is a mission's extent, not plain data coverage: names it "Mission" rather than "Full range". */
    baseIsMission?: boolean;
    /** Framing presets offered under the named ranges. */
    fitOptions?: readonly { label: string; onSelect: () => void }[];
    /** The mission overview strip along the track; omitted where it has no toggle. */
    overview?: boolean;
    onOverviewChange?: (on: boolean) => void;
    /** Follow playhead, a setting of the view; omitted where it has none. */
    follow?: boolean;
    onFollowChange?: (on: boolean) => void;
    onRecenter?: () => void;
    onSetZoom?: (seconds: number) => void;
    onResetZoom?: () => void;
    /** Zoom in or out a step, about the playhead if it's in view, else the window's centre. */
    onZoom?: (direction: 'in' | 'out') => void;
    canZoomIn?: boolean;
    canZoomOut?: boolean;
    /** The window's exact start and end, UTC, for the Custom range fields. */
    windowStart?: string;
    windowEnd?: string;
    /** Shows exactly the typed range; returns why it can't, or null once applied. */
    onApplyRange?: (start: string, end: string) => string | null;
  }
</script>

<script lang="ts">
  /**
   * The timeline's one range control (#344): names the window it frames
   * with a real name (Hour, Day, Week, Month, Year, Mission, or the span
   * itself after a manual zoom). Its popover is built from the shared
   * primitives (#344 Dec 29 review, AGENTS.md): a Time range header with the
   * window's exact extent, zoom steps, the named ranges, a Custom range form
   * in UTC, the fit options and the view settings.
   */
  import { CalendarRange, Check, ChevronDown, Minus, Plus } from 'lucide-svelte';
  import { untrack } from 'svelte';
  import * as Popover from '$lib/components/ui/popover';
  import { Button, buttonVariants } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Separator } from '$lib/components/ui/separator';
  import { Kbd } from '$lib/components/ui/kbd';
  import { cn } from '$lib/utils.js';
  import { activeRange, availablePresets, rangeName } from '../lib/timeline-range';

  interface Props extends RangeControlProps {
    /** `caption`: in the expanded toolbar. `inline`: beside the collapsed ruler, in a fixed slot. */
    variant?: 'inline' | 'caption';
  }

  let {
    span, baseSpan, extent = '', chosen = null, baseIsMission = true, variant = 'inline', fitOptions = [],
    overview, onOverviewChange, follow, onFollowChange, onRecenter, onSetZoom, onResetZoom,
    onZoom, canZoomIn = true, canZoomOut = true, windowStart = '', windowEnd = '', onApplyRange,
  }: Props = $props();

  let open = $state(false);
  const name = $derived(rangeName(span, baseSpan, chosen, baseIsMission));
  const active = $derived(activeRange(span, baseSpan, chosen));
  const presets = $derived(availablePresets(baseSpan));
  // Beside the collapsed ruler the name sits in a slot as wide as its
  // longest possible value here, so a new name never moves the axis; no
  // wider than that.
  const nameSlot = $derived(baseIsMission ? '7.5ch' : '10.5ch');

  // Custom range: a draft taken when the popover opens, never reset by the
  // window moving underneath it (Follow, a zoom), kept with its error until
  // it's applied or the popover closes (#344 Dec 29).
  let draftStart = $state(''), draftEnd = $state(''), draftError = $state<string | null>(null);
  let wasOpen = false;
  $effect(() => {
    const isOpen = open;
    if (isOpen && !wasOpen) untrack(() => { draftStart = windowStart; draftEnd = windowEnd; draftError = null; });
    wasOpen = isOpen;
  });
  function applyDraft(e: SubmitEvent) {
    e.preventDefault();
    draftError = onApplyRange?.(draftStart.trim(), draftEnd.trim()) ?? null;
    if (!draftError) open = false;
  }

  function choose(fn: (() => void) | undefined) {
    open = false;
    fn?.();
  }
  const uid = $props.id();
</script>

<Popover.Root bind:open>
  <Popover.Trigger
    class={cn(buttonVariants({ variant: 'ghost', size: 'toolbar' }), 'range-btn', variant === 'inline' ? 'range-inline' : 'range-caption')}
    aria-label={`Time range: ${name}${extent ? `, ${extent}` : ''}`}
    title="Time range"
  >
    <span class="range-icon" aria-hidden="true"><CalendarRange /></span>
    <span class="range-name" style={variant === 'inline' ? `min-width: ${nameSlot}` : undefined}>{name}</span>
    <ChevronDown class="text-muted-foreground" />
  </Popover.Trigger>
  <Popover.Content side="top" sideOffset={8} collisionPadding={8}
    class="range-popover w-[min(300px,calc(100vw-16px))] max-h-(--bits-popover-content-available-height) overflow-y-auto">
    <Popover.Header>
      <Popover.Title>Time range</Popover.Title>
      {#if extent}<Popover.Description class="font-mono tabular-nums text-muted-foreground">{extent}</Popover.Description>{/if}
    </Popover.Header>

    {#if onZoom}
      <div class="flex items-center gap-1">
        <Button variant="outline" size="icon-sm" disabled={!canZoomOut} aria-label="Zoom out" title="Zoom out (−)" onclick={() => onZoom?.('out')}><Minus /></Button>
        <Button variant="outline" size="icon-sm" disabled={!canZoomIn} aria-label="Zoom in" title="Zoom in (+)" onclick={() => onZoom?.('in')}><Plus /></Button>
        <span class="ui-meta ml-auto">Keys <Kbd>−</Kbd> <Kbd>+</Kbd>, or pinch</span>
      </div>
    {/if}

    <div class="grid grid-cols-3 gap-1" role="radiogroup" aria-label="Named ranges">
      {#each presets as preset (preset.id)}
        <Button variant="ghost" size="sm" role="radio" aria-checked={active === preset.id} onclick={() => choose(() => onSetZoom?.(preset.seconds))}>{preset.label}</Button>
      {/each}
      <Button variant="ghost" size="sm" role="radio" aria-checked={active === 'mission'} onclick={() => choose(onResetZoom)}>{baseIsMission ? 'Mission' : 'Full range'}</Button>
    </div>

    {#if onApplyRange}
      <Separator />
      <form class="flex flex-col gap-1.5" onsubmit={applyDraft} aria-labelledby="{uid}-custom" novalidate>
        <p id="{uid}-custom" class="ui-label">Custom range · UTC</p>
        <label class="flex flex-col gap-0.5 ui-meta" for="{uid}-start">Start</label>
        <Input id="{uid}-start" class="font-mono tabular-nums" bind:value={draftStart} spellcheck={false} autocomplete="off"
          placeholder="2004-07-01 00:00:00" aria-invalid={draftError ? true : undefined} aria-describedby={draftError ? `${uid}-error` : undefined} />
        <label class="flex flex-col gap-0.5 ui-meta" for="{uid}-end">End</label>
        <Input id="{uid}-end" class="font-mono tabular-nums" bind:value={draftEnd} spellcheck={false} autocomplete="off"
          placeholder="2004-07-02 00:00:00" aria-invalid={draftError ? true : undefined} aria-describedby={draftError ? `${uid}-error` : undefined} />
        {#if draftError}<p id="{uid}-error" class="ui-meta text-destructive" role="alert">{draftError}</p>{/if}
        <Button type="submit" variant="secondary" size="sm" class="self-end">Apply range</Button>
      </form>
    {/if}

    {#if fitOptions.length}
      <Separator />
      <div class="flex flex-col">
        {#each fitOptions as option}
          <Button variant="ghost" size="sm" class="justify-start" onclick={() => choose(option.onSelect)}>{option.label}</Button>
        {/each}
      </div>
    {/if}

    {#if overview !== undefined || follow !== undefined}
      <Separator />
      <div class="flex flex-col">
        {#if follow !== undefined}
          <Button variant="ghost" size="sm" class="justify-between" aria-pressed={follow}
            title="While playing, the window slides to keep the playhead in view"
            onclick={() => choose(() => onFollowChange?.(!follow))}>
            Follow playhead<span class="range-check">{#if follow}<Check />{/if}</span>
          </Button>
          {#if !follow}
            <Button variant="ghost" size="sm" class="justify-between" onclick={() => choose(onRecenter)}>
              Recenter on playhead<Kbd>.</Kbd>
            </Button>
          {/if}
        {/if}
        {#if overview !== undefined}
          <Button variant="ghost" size="sm" class="justify-between" aria-pressed={overview}
            onclick={() => choose(() => onOverviewChange?.(!overview))}>
            Mission overview<span class="range-check">{#if overview}<Check />{/if}</span>
          </Button>
        {/if}
      </div>
    {/if}
  </Popover.Content>
</Popover.Root>

<style>
  /* Layout only: the control's look is the shared Button's toolbar size. */
  :global(.range-btn) { flex: none; justify-content: flex-start; }
  :global(.range-btn) .range-name { text-align: left; color: var(--color-text-secondary); }
  .range-icon { display: none; }
  /* On a phone the collapsed ruler needs the room: beside it the range is
     an icon (its name is in the label and the popover). */
  @media (max-width: 480px) {
    :global(.range-btn.range-inline) .range-name { display: none; }
    :global(.range-btn.range-inline) .range-icon { display: inline-flex; }
  }
  .range-check { display: inline-flex; width: 14px; }
</style>
