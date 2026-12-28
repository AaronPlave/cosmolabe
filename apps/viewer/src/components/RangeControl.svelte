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
  }
</script>

<script lang="ts">
  /**
   * The timeline's one range control (#344): names the window it frames
   * with a real name — Hour, Day, Week, Month, Year, Mission, or the span
   * itself after a manual zoom — and its actual extent; its menu holds the
   * named ranges, the fit options and the overview toggle. Beside the track
   * when collapsed, in the axis caption when expanded.
   */
  import { CalendarRange, Check, ChevronDown } from 'lucide-svelte';
  import * as Popover from '$lib/components/ui/popover';
  import { activeRange, availablePresets, rangeName } from '../lib/timeline-range';

  interface Props extends RangeControlProps {
    /** `caption`: quiet, sized for the axis caption, and shows the extent. */
    variant?: 'inline' | 'caption';
  }

  let {
    span, baseSpan, extent = '', chosen = null, baseIsMission = true, variant = 'inline', fitOptions = [],
    overview, onOverviewChange, follow, onFollowChange, onRecenter, onSetZoom, onResetZoom,
  }: Props = $props();

  let open = $state(false);
  const name = $derived(rangeName(span, baseSpan, chosen, baseIsMission));
  const active = $derived(activeRange(span, baseSpan, chosen));
  const presets = $derived(availablePresets(baseSpan));

  function choose(fn: (() => void) | undefined) {
    open = false;
    fn?.();
  }
</script>

<Popover.Root bind:open>
  <Popover.Trigger
    class="tl-control range-btn {variant === 'inline' ? 'range-inline' : 'range-caption'}"
    aria-label={`Time range: ${name}${extent ? `, ${extent}` : ''}. Pinch or Ctrl/⌘+scroll over the timeline to zoom.`}
  >
    <span class="range-icon" aria-hidden="true"><CalendarRange size={13} /></span>
    <span class="range-name">{name}</span>
    <span class="range-chevron" aria-hidden="true"><ChevronDown size={12} /></span>
  </Popover.Trigger>
  <Popover.Portal>
    <Popover.Content side="top" sideOffset={8} class="w-max min-w-40 max-w-[calc(100cqw-16px)] p-1">
      <div class="flex flex-col gap-0.5" role="menu" aria-label="Time range">
        {#if extent}<p class="range-heading">{extent}</p>{/if}
        <p class="range-hint">Pinch or Ctrl/⌘+scroll over the timeline to zoom</p>
        {#each presets as preset (preset.id)}
          <button class="zoom-preset" role="menuitemradio" aria-checked={active === preset.id}
            onclick={() => choose(() => onSetZoom?.(preset.seconds))}>
            <span>{preset.label}</span>{#if active === preset.id}<Check size={12} />{/if}
          </button>
        {/each}
        <button class="zoom-preset" role="menuitemradio" aria-checked={active === 'mission'} onclick={() => choose(onResetZoom)}>
          <span>{baseIsMission ? 'Mission' : 'Full range'}</span>{#if active === 'mission'}<Check size={12} />{/if}
        </button>
        {#if fitOptions.length}
          <div class="border-t border-border mt-0.5 pt-0.5">
            {#each fitOptions as option}
              <button class="zoom-preset" role="menuitem" onclick={() => choose(option.onSelect)}>{option.label}</button>
            {/each}
          </div>
        {/if}
        {#if overview !== undefined || follow !== undefined}
          <div class="border-t border-border mt-0.5 pt-0.5">
            {#if follow !== undefined}
              <button class="zoom-preset" role="menuitemcheckbox" aria-checked={follow}
                title="While playing, the window slides to keep the playhead in view"
                onclick={() => choose(() => onFollowChange?.(!follow))}>
                <span>Follow playhead</span>{#if follow}<Check size={12} />{/if}
              </button>
              {#if !follow}
                <button class="zoom-preset" role="menuitem" onclick={() => choose(onRecenter)}>
                  <span>Recenter on playhead</span><span class="range-key">.</span>
                </button>
              {/if}
            {/if}
            {#if overview !== undefined}
              <button class="zoom-preset" role="menuitemcheckbox" aria-checked={overview}
                onclick={() => choose(() => onOverviewChange?.(!overview))}>
                <span>Mission overview</span>{#if overview}<Check size={12} />{/if}
              </button>
            {/if}
          </div>
        {/if}
      </div>
    </Popover.Content>
  </Popover.Portal>
</Popover.Root>

<style>
  /* The range is a control, not microcopy: 12 px beside the track, 11 px in
     the quieter axis caption (10 px stays for the caption's date labels). */
  /* One non-wrapping row: name and chevron together, the chevron never
     shrinks or drops to a second line (#344 Dec 27). The modifier classes
     are unambiguous: a bare `inline` was Tailwind's display: inline. */
  :global(.range-btn) {
    display: inline-flex;
    flex-wrap: nowrap;
    align-items: center;
    gap: 4px;
    font-size: var(--text-label);
    white-space: nowrap;
  }
  .range-chevron { display: inline-flex; flex: none; }
  /* A fixed slot: "Mission", "Day" or "3 hr 20 min" never resizes the
     axis beside it. The full extent is in the title and the menu. */
  :global(.range-btn.range-inline),
  :global(.range-btn.range-caption) {
    flex: none;
    width: 11ch;
  }
  :global(.range-btn) .range-name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  /* Like the speed control: the label and its chevron together, left in
     the reserved slot (#344 Dec 28). The clock beside it aligns on its own. */
  :global(.range-btn.range-inline),
  :global(.range-btn.range-caption) {
    justify-content: flex-start;
  }
  /* Beside the collapsed scrubber the axis comes first: no inset padding or
     border, and a narrower slot on a phone (the full name is in the title
     and the menu). */
  :global(.range-btn.range-inline) {
    padding: 0 2px;
    border-width: 0;
  }
  .range-icon { display: none; }
  /* On a phone the collapsed scrubber needs the room: beside it the range
     is an icon (its name is in the title, the label and the menu). */
  @media (max-width: 480px) {
    :global(.range-btn.range-inline) { width: auto; gap: 1px; }
    :global(.range-btn.range-inline) .range-name { display: none; }
    :global(.range-btn.range-inline) .range-icon { display: inline-flex; }
  }
  .range-name {
    color: var(--color-text-secondary);
  }
  .range-key {
    color: var(--color-text-muted);
  }
  .range-hint {
    margin: 0 0 2px;
    padding: 0 8px 3px;
    color: var(--color-text-muted);
    font-size: var(--text-metadata);
    white-space: nowrap;
  }
  .range-heading {
    margin: 0;
    padding: 3px 8px;
    color: var(--color-text-muted);
    font-family: var(--font-mono);
    font-size: var(--text-metadata);
    white-space: nowrap;
  }
  .zoom-preset {
    display: flex;
    width: 100%;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 3px 8px;
    border: none;
    border-radius: 3px;
    background: none;
    color: var(--color-text-secondary);
    font-family: var(--font-mono);
    font-size: var(--text-interface);
    text-align: left;
    white-space: nowrap;
    cursor: pointer;
    transition: background 0.1s, color 0.1s;
  }
  .zoom-preset:hover {
    background: var(--color-surface-3);
    color: var(--color-text-primary);
  }
</style>
