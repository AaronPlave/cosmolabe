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
    /** Zoom in or out a step, about the playhead if it's in view, else the window's center. */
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
  import SegmentedControl from '$lib/components/ui/segmented-control.svelte';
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
  // In both places the control sits in a slot as wide as its longest
  // possible name here ("Mission", "119 min", "1000 yr"; or "Full range"):
  // the button keeps its natural width with the chevron beside the name, and
  // the slot's surplus comes after it, so a zoom never changes the slot's
  // width or moves the axis (#344 Jan 1).
  const nameSlot = $derived(baseIsMission ? '8ch' : '11ch');

  // Custom range: a draft taken when the popover opens, never reset by the
  // window moving underneath it (Follow, a zoom), kept with its error until
  // it's applied or the popover closes (#344 Dec 29).
  let draftStart = $state(''), draftEnd = $state(''), draftError = $state<string | null>(null);
  let wasOpen = false;
  $effect(() => {
    const isOpen = open;
    // The heading says UTC, so the fields don't repeat it; typing it is still accepted.
    if (isOpen && !wasOpen) untrack(() => { draftStart = withoutUtc(windowStart); draftEnd = withoutUtc(windowEnd); draftError = null; });
    wasOpen = isOpen;
  });
  function applyDraft(e: SubmitEvent) {
    e.preventDefault();
    draftError = onApplyRange?.(draftStart.trim(), draftEnd.trim()) ?? null;
    if (!draftError) open = false;
  }

  const withoutUtc = (t: string) => t.replace(/\s*UTC$/i, '');
  function choose(fn: (() => void) | undefined) {
    open = false;
    fn?.();
  }
  const uid = $props.id();
</script>

<Popover.Root bind:open>
  <Popover.Trigger
    class={cn(buttonVariants({ variant: 'toolbar', size: 'toolbar' }), 'range-btn', variant === 'inline' ? 'range-inline' : 'range-caption')}
    aria-label={`Time range: ${name}${extent ? `, ${extent}` : ''}`}
    title="Time range"
    style="--range-slot: calc({nameSlot} + 34px)"
  >
    <span class="range-icon" aria-hidden="true"><CalendarRange /></span>
    <span class="range-name">{name}</span>
    <ChevronDown class="text-muted-foreground" />
  </Popover.Trigger>
  <!-- Anchored at the button's start, and the button is a fixed width, so
       zooming from inside the open popover never moves it (#344 Jan 2). -->
  <Popover.Content side="top" align="start" sideOffset={8} collisionPadding={8}
    class="range-popover w-[min(320px,calc(100vw-16px))] gap-4 p-4 max-h-(--bits-popover-content-available-height) overflow-y-auto">
    <Popover.Header class="gap-1.5">
      <Popover.Title>Time range</Popover.Title>
      {#if extent}<Popover.Description class="ui-meta font-mono tabular-nums">{extent}</Popover.Description>{/if}
    </Popover.Header>

    {#if onZoom}
      <div class="flex flex-col gap-1.5">
        <div class="grid grid-cols-2 gap-2">
          <Button variant="outline" disabled={!canZoomOut} onclick={() => onZoom?.('out')}><Minus />Zoom out</Button>
          <Button variant="outline" disabled={!canZoomIn} onclick={() => onZoom?.('in')}><Plus />Zoom in</Button>
        </div>
        <!-- One quiet hint for the other ways to zoom (#344 Dec 31). -->
        <p class="ui-meta text-muted-foreground">Or press <Kbd muted>−</Kbd> <Kbd muted>+</Kbd>, scroll or pinch on the timeline</p>
      </div>
    {/if}

    <SegmentedControl label="Named ranges" columns={3}
      options={[...presets.map(p => ({ value: p.id, label: p.label })), { value: 'mission', label: baseIsMission ? 'Mission' : 'Full range' }]}
      value={active ?? ''}
      onValueChange={id => choose(() => { if (id === 'mission') onResetZoom?.(); else onSetZoom?.(presets.find(p => p.id === id)!.seconds); })} />

    {#if onApplyRange}
      <Separator />
      <form class="flex flex-col gap-2" onsubmit={applyDraft} aria-labelledby="{uid}-custom" novalidate>
        <p id="{uid}-custom" class="range-section">Custom range (UTC)</p>
        <div class="flex flex-col gap-1">
          <label class="ui-meta" for="{uid}-start">Start</label>
          <Input id="{uid}-start" class="font-mono tabular-nums" bind:value={draftStart} spellcheck={false} autocomplete="off"
            placeholder="2004-07-01 00:00:00" aria-invalid={draftError ? true : undefined} aria-describedby={draftError ? `${uid}-error` : undefined} />
        </div>
        <div class="flex flex-col gap-1">
          <label class="ui-meta" for="{uid}-end">End</label>
          <Input id="{uid}-end" class="font-mono tabular-nums" bind:value={draftEnd} spellcheck={false} autocomplete="off"
            placeholder="2004-07-02 00:00:00" aria-invalid={draftError ? true : undefined} aria-describedby={draftError ? `${uid}-error` : undefined} />
        </div>
        {#if draftError}<p id="{uid}-error" class="ui-meta text-destructive" role="alert">{draftError}</p>{/if}
        <Button type="submit" variant="secondary" class="self-end">Apply range</Button>
      </form>
    {/if}

    {#if fitOptions.length}
      <Separator />
      <div class="flex flex-col gap-0.5">
        {#each fitOptions as option}
          <Button variant="menuitem" class="justify-start font-normal" onclick={() => choose(option.onSelect)}>{option.label}</Button>
        {/each}
      </div>
    {/if}

    {#if overview !== undefined || follow !== undefined}
      <Separator />
      <div class="flex flex-col gap-0.5">
        {#if follow !== undefined}
          <Button variant="menuitem" class="justify-between font-normal" aria-pressed={follow}
            title="While playing, the window slides to keep the playhead in view"
            onclick={() => choose(() => onFollowChange?.(!follow))}>
            Follow playhead<span class="range-check">{#if follow}<Check />{/if}</span>
          </Button>
          {#if !follow}
            <Button variant="menuitem" class="justify-between font-normal" onclick={() => choose(onRecenter)}>
              Recenter on playhead<Kbd muted>.</Kbd>
            </Button>
          {/if}
        {/if}
        {#if overview !== undefined}
          <Button variant="menuitem" class="justify-between font-normal" aria-pressed={overview}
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
  /* Layout only: the control's look is the shared Button's toolbar size.
     The button itself is the fixed slot, as wide as the longest name here
     plus the chevron, with the name and chevron together at its start and
     the surplus after them; the popover anchors to its start. A zoom never
     changes its width, moves the axis or moves the open popover (#344 Jan 2). */
  :global(.range-btn) { flex: none; width: var(--range-slot); min-width: 0; justify-content: flex-start; }
  /* The same foreground as the speed and Tracks labels (#344 Jan 1). */
  :global(.range-btn) .range-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: left; }
  .range-icon { display: none; }
  /* On a phone the collapsed ruler needs the room: beside it the range is
     an icon (its name is in the label and the popover). */
  @media (max-width: 480px) {
    :global(.range-btn.range-inline) .range-name { display: none; }
    :global(.range-btn.range-inline) .range-icon { display: inline-flex; }
    :global(.range-btn.range-inline) { width: auto; }
  }
  .range-check { display: inline-flex; width: 14px; }
  .range-section { margin: 0; color: var(--color-text-primary); font-size: var(--text-label); font-weight: 500; }
</style>
