<script lang="ts">
  /**
   * The desktop and tablet tool rail (#341): a short, fixed set of launchers,
   * then the tools the user pinned.
   *
   * The rail opens things and never contains them (#59). What changed is how
   * many buttons that takes: a tool belongs to a category, and the category's
   * flyout names it, so adding a tool adds no icon. Display opens directly
   * because it is the one tool every scene uses.
   *
   * Pins come last, so pinning never moves a launcher. Those a short window has
   * no room for are left off, not clipped: each is still in its flyout.
   *
   * A launcher carries one mark for each open tool in its category, and its
   * pressed ground only while its flyout is open. A phone has `PhoneBar`
   * instead, over the same registry.
   */
  import { FolderOpen, Search } from 'lucide-svelte';
  import * as Popover from '$lib/components/ui/popover';
  import { shell } from '../../lib/shell.svelte';
  import { shortcutFor } from '../../lib/keymap';
  import { vs } from '../../lib/viewer-state.svelte';
  import { keepPress, ownKeys } from '../../lib/own-keys';
  import { workspace } from '../../lib/workspace.svelte';
  import {
    CATEGORIES, RAIL_GAP, RAIL_PADDING, entriesIn, isFaulted, pinnedEntries, pinsThatFit, rail, railMetrics, reasonOf, shortcutOf, stateOf,
    toggleEntry, type CategoryId, type ToolEntry,
  } from '../../lib/tool-registry.svelte';
  import ToolFlyout from './ToolFlyout.svelte';
  import ToolMark from './ToolMark.svelte';
  import ShortcutsPopover from './ShortcutsPopover.svelte';

  let { onOpenSearch }: { onOpenSearch: () => void } = $props();

  const launchers = $derived(CATEGORIES.filter((c) => c.id !== 'more' && entriesIn(c.id).length > 0));
  const more = $derived(CATEGORIES.filter((c) => c.id === 'more' && entriesIn(c.id).length > 0));
  const direct = $derived(entriesIn('direct'));
  const metrics = $derived(railMetrics(rail.labels, shell.coarsePointer));

  /** The rail's room: down to the timeline, less the gap it keeps from it. */
  const height = $derived(workspace.height - shell.chromeBottom - 8);
  const pins = $derived.by(() => {
    const all = pinnedEntries();
    if (workspace.height <= 0) return all; // not measured yet
    const buttons = (workspace.ui.catalogBrowser ? 1 : 0) + 1 + launchers.length + direct.length + more.length;
    return all.slice(0, pinsThatFit(height, metrics.button, buttons, 2));
  });

  /** Each launcher's button. The popover places its flyout by this, so every one is bound. */
  const refs = $state(Object.fromEntries(CATEGORIES.map((c) => [c.id, null])) as Record<CategoryId, HTMLElement | null>);

  /** The chosen tool opened something that holds focus itself. */
  let handoff = false;

  function onDone(e: ToolEntry) {
    handoff = !!e.takesFocus;
    shell.launcher = null;
  }

  /** What has focus in `el`'s own tree: the page, or an embedding's shadow root. */
  function focusedNear(el: HTMLElement | null): Element | null {
    return (el?.getRootNode() as Document | ShadowRoot | undefined)?.activeElement ?? null;
  }

  /**
   * Focus the first row, once. The popover enters its focus scope twice as it
   * opens, and can queue the second focus for the frame after the first. An
   * arrow key pressed in between would then be undone, so whether focus is
   * already inside is decided when the frame comes, not when it is queued.
   */
  function takeFocus(e: Event, id: CategoryId) {
    e.preventDefault();
    requestAnimationFrame(() => {
      const launcher = refs[id];
      if (shell.launcher !== id || !launcher || focusedNear(launcher)?.closest('[data-popover-content]')) return;
      (launcher.getRootNode() as Document | ShadowRoot).querySelector<HTMLElement>(`[data-flyout="${id}"] [data-tool-row]`)?.focus();
    });
  }

  /**
   * Back to the launcher, unless the user has already put focus elsewhere. Done
   * here rather than by the popover, which looks for it in the page's document
   * and so misses it inside an embedding's shadow root.
   */
  function returnFocus(e: Event, id: CategoryId) {
    e.preventDefault();
    // The popover re-enters its focus scope as it opens, which is not a close.
    if (shell.launcher === id) return;
    if (handoff) { handoff = false; return; }
    const launcher = refs[id];
    const active = focusedNear(launcher);
    if (!active || active === document.body || active.closest('[data-popover-content]')) launcher?.focus();
  }

  // Hidden with the rest of the chrome, it comes back closed.
  $effect(() => () => { shell.launcher = null; });

  function openIn(id: CategoryId): ToolEntry[] {
    return entriesIn(id).filter((e) => stateOf(e) !== 'closed');
  }

  function categoryTitle(label: string, open: ToolEntry[], faulted: boolean): string {
    const parts = open.map((e) => `${e.label} ${stateOf(e)}`);
    if (faulted) parts.push('a fault is active');
    return parts.length ? `${label}: ${parts.join(', ')}` : label;
  }

  function toolTitle(e: ToolEntry): string {
    const shortcut = shortcutOf(e);
    const name = shortcut ? `${e.label} (${shortcut})` : e.label;
    const state = stateOf(e);
    const note = reasonOf(e) ?? (isFaulted(e) ? 'a fault is active' : state === 'minimized' ? 'minimized' : null);
    return note ? `${name}: ${note}` : name;
  }
</script>

{#snippet launcher(c: (typeof CATEGORIES)[number])}
  {@const Icon = c.icon}
  {@const open = openIn(c.id)}
  {@const faulted = entriesIn(c.id).some(isFaulted)}
  <Popover.Root
    bind:open={() => shell.launcher === c.id, (o) => { if (o) shell.launcher = c.id; else if (shell.launcher === c.id) shell.launcher = null; }}
  >
    <Popover.Trigger class="rail-btn" data-rail-item={c.id} aria-label={c.label} title={categoryTitle(c.label, open, faulted)}
      bind:ref={refs[c.id]}>
      <Icon size={16} aria-hidden="true" />
      {#if rail.labels}<span class="rail-label">{c.label}</span>{/if}
      {#if open.length}<span class="rail-marks">{#each open as e (e.id)}<ToolMark state={stateOf(e)} size={5} />{/each}</span>{/if}
      {#if faulted}<span class="rail-fault" aria-hidden="true">!</span>{/if}
    </Popover.Trigger>
    <Popover.Content
      role="dialog"
      side="right"
      align="start"
      sideOffset={12}
      collisionPadding={{ top: 8, left: 8, right: 8, bottom: shell.chromeBottom + 8 }}
      onOpenAutoFocus={(e) => takeFocus(e, c.id)}
      onCloseAutoFocus={(e) => returnFocus(e, c.id)}
      class="block max-h-(--bits-popover-content-available-height) w-[320px] overflow-y-auto border border-border-default bg-popover p-1.5 shadow-xl"
      aria-label={c.label}
      data-flyout={c.id}
      data-scene-occluder
    >
      <ToolFlyout category={c.id} {onDone} />
    </Popover.Content>
  </Popover.Root>
{/snippet}

{#snippet tool(e: ToolEntry)}
  {@const Icon = e.icon}
  {@const state = stateOf(e)}
  <button
    class="rail-btn"
    class:faulted={isFaulted(e)}
    data-rail-item={e.id}
    data-state={state}
    aria-label={e.label}
    aria-pressed={e.state ? state === 'showing' : undefined}
    aria-disabled={reasonOf(e) ? 'true' : undefined}
    title={toolTitle(e)}
    onclick={() => toggleEntry(e)}
  >
    <Icon size={16} aria-hidden="true" />
    {#if rail.labels}<span class="rail-label">{e.short}</span>{/if}
    {#if state !== 'closed'}<span class="rail-marks"><ToolMark {state} size={5} /></span>{/if}
  </button>
{/snippet}

<nav
  use:ownKeys={keepPress}
  data-scene-occluder
  aria-label="Tools"
  class="rail pointer-events-auto"
  style="--rail-button: {metrics.button}px; --rail-gap: {RAIL_GAP}px; --rail-pad: {RAIL_PADDING}px"
>
  {#if workspace.ui.catalogBrowser}
    <!-- The catalog browser (#94) replaces the scene; Bodies lists what is in it. -->
    <button
      class="rail-btn"
      aria-haspopup="dialog"
      aria-expanded={shell.catalogBrowserOpen}
      aria-label="Open catalog"
      title={vs.catalogName ? `Open catalog (O). Current: ${vs.catalogName}` : 'Open catalog (O)'}
      onclick={() => (shell.catalogBrowserOpen = true)}
    >
      <FolderOpen size={16} aria-hidden="true" />
      {#if rail.labels}<span class="rail-label">Open</span>{/if}
    </button>
  {/if}
  <button class="rail-btn" aria-label="Search commands" title="Search commands ({shortcutFor('search:open')})" onclick={onOpenSearch}>
    <Search size={16} aria-hidden="true" />
    {#if rail.labels}<span class="rail-label">Search</span>{/if}
  </button>

  <div class="rail-divider"></div>
  {#each launchers as c (c.id)}{@render launcher(c)}{/each}

  <div class="rail-divider"></div>
  {#each direct as e (e.id)}{@render tool(e)}{/each}
  {#each more as c (c.id)}{@render launcher(c)}{/each}

  {#if pins.length}
    <div class="rail-divider"></div>
    {#each pins as e (e.id)}{@render tool(e)}{/each}
  {/if}
</nav>

<ShortcutsPopover anchor={refs.more} side="right" />

<style>
  .rail {
    position: absolute;
    top: 0;
    left: 0;
    z-index: 20;
    display: flex;
    flex-direction: column;
    gap: var(--rail-gap);
    width: var(--size-rail);
    height: fit-content;
    max-height: calc(100% - var(--size-bottom-chrome) - 8px);
    box-sizing: border-box;
    padding: var(--rail-pad) 6px;
    border-right: 1px solid var(--color-chrome-border);
    border-bottom: 1px solid var(--color-chrome-border);
    border-bottom-right-radius: var(--radius-md);
    background: var(--color-panel);
    box-shadow: inset -1px 0 rgba(255, 255, 255, 0.015);
    backdrop-filter: blur(8px);
    /* Pins give way before this is needed; it is for a window too short for the
       launchers themselves. */
    overflow-y: auto;
    scrollbar-width: none;
  }
  .rail::-webkit-scrollbar { display: none; }

  /* Global because the launchers are rendered by the popover's trigger. */
  .rail :global(.rail-btn) {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 3px;
    width: 100%;
    height: var(--rail-button);
    flex-shrink: 0;
    padding: 0;
    border: none;
    border-radius: 6px;
    background: none;
    color: var(--color-text-secondary);
    cursor: pointer;
    transition:
      color var(--duration-chrome) var(--ease-chrome),
      background var(--duration-chrome) var(--ease-chrome),
      transform var(--duration-chrome) var(--ease-chrome);
  }
  .rail :global(.rail-btn:hover:not([aria-disabled='true'])) {
    color: var(--color-text-primary);
    background: var(--color-control-hover);
  }
  .rail :global(.rail-btn:active:not([aria-disabled='true'])) { transform: scale(0.94); }
  .rail :global(.rail-btn[aria-disabled='true']) { opacity: 0.5; cursor: default; }
  /* Active state is monochrome and low-salience: selection and mission data
     own the strong colors in this UI, chrome does not. */
  .rail :global(.rail-btn[aria-pressed='true']),
  .rail :global(.rail-btn[aria-expanded='true']) {
    color: var(--color-chrome-active);
    background: var(--color-chrome-active-bg);
  }
  .rail :global(.rail-btn.faulted) { color: var(--color-error); }
  .rail :global(.rail-btn svg) { flex-shrink: 0; stroke-width: 1.75; }

  .rail-label {
    max-width: 100%;
    overflow: hidden;
    font-family: var(--font-sans);
    font-size: 10px;
    font-weight: 500;
    line-height: 12px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .rail-marks {
    position: absolute;
    right: 0;
    bottom: 2px;
    left: 0;
    display: flex;
    justify-content: center;
    gap: 3px;
  }
  .rail-fault {
    position: absolute;
    top: 3px;
    right: 3px;
    width: 13px;
    height: 13px;
    border-radius: 50%;
    background: var(--color-error);
    color: var(--color-control);
    font-size: 10px;
    font-weight: 600;
    line-height: 13px;
    text-align: center;
  }
  .rail-divider {
    flex-shrink: 0;
    height: 1px;
    margin: 5px 7px;
    background: var(--color-border-default);
  }
</style>
