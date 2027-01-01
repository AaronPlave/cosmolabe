<script lang="ts">
  /**
   * The desktop and tablet tool rail (#341): what acts at once, then a category of
   * tools per button, then the tools the user pinned.
   *
   * The rail opens things and never contains them (#59). What changed is how
   * many buttons that takes: a tool belongs to a category, and the category's
   * flyout names it, so adding a tool adds no icon. Display opens directly
   * because it is the one tool every scene uses.
   *
   * Only the pins change, and only when the user changes them; they come last and
   * on their own ground, so none is taken for a category or moves one. What happens
   * to be open is one button, Open tools, with a count and a list, not icons that
   * come and go. A short window gets smaller buttons, then leaves off pins rather
   * than clipping them: each is still in its flyout.
   *
   * There is one flyout, which moves and changes its contents, rather than one per
   * launcher. It is the rail's own and not the shared popover, because it can be a
   * hover preview: it opens without taking focus, follows the pointer along the
   * rail, and must not animate again each time (`flyout-intent.ts`).
   *
   * Expanded, the rail is `ToolDirectory`. A phone has `PhoneBar`. All three read
   * the same registry.
   */
  import { tick } from 'svelte';
  import { prefersReducedMotion } from 'svelte/motion';
  import { mergeProps } from 'bits-ui';
  import { ChevronsRight, FolderOpen, PanelsTopLeft, Search } from 'lucide-svelte';
  import * as Tooltip from '$lib/components/ui/tooltip';
  import { shell } from '../../lib/shell.svelte';
  import { shortcutFor } from '../../lib/keymap';
  import { vs } from '../../lib/viewer-state.svelte';
  import { createFlyoutIntent } from '../../lib/flyout-intent';
  import { keepPress, ownKeys } from '../../lib/own-keys';
  import { toWorkspace, workspace } from '../../lib/workspace.svelte';
  import {
    CATEGORIES, RAIL_GAP, RAIL_PADDING, entriesIn, isFaulted, openEntries, pinnedEntries, pinsThatFit, rail,
    railButton, reasonOf, setRailExpanded, shortcutOf, stateOf, toggleEntry, type LauncherId, type ToolEntry,
  } from '../../lib/tool-registry.svelte';
  import Tip from './Tip.svelte';
  import ToolDirectory from './ToolDirectory.svelte';
  import ToolFlyout from './ToolFlyout.svelte';
  import ToolMark from './ToolMark.svelte';

  let { onOpenSearch }: { onOpenSearch: () => void } = $props();

  const uid = $props.id();
  const categories = $derived(CATEGORIES.filter((c) => entriesIn(c.id).length > 0));
  const direct = $derived(entriesIn('direct'));
  const opened = $derived(openEntries());

  /** The rail's room: down to the timeline, less the gap it keeps from it. */
  const height = $derived(workspace.height > 0 ? workspace.height - shell.chromeBottom - 8 : Infinity);
  /** The button that expands the rail, Open catalog, Search, Display, Open tools and the categories. */
  const fixed = $derived(2 + (workspace.ui.catalogBrowser ? 1 : 0) + direct.length + (workspace.ui.analysisPanels ? 1 : 0) + categories.length);
  const button = $derived(railButton(height, fixed, shell.coarsePointer));
  const pins = $derived(pinnedEntries().slice(0, pinsThatFit(height, button, fixed)));

  // ── The flyout ──

  let nav = $state<HTMLElement | null>(null);
  let flyout = $state<HTMLElement | null>(null);
  let flyoutHeight = $state(0);
  const launcherOf = (id: string) => nav?.querySelector<HTMLElement>(`[data-launcher="${id}"]`) ?? null;

  const isOpen = $derived(shell.launcher !== null);
  /** What it shows, kept while it fades out. */
  let category = $state<LauncherId>('explore');
  $effect.pre(() => { if (shell.launcher) category = shell.launcher as LauncherId; });

  /** Counts the expanded list's scrolling, which moves the launcher under its flyout. */
  let scrolled = $state(0);
  function onScroll() {
    scrolled++;
    const at = shell.launcher && launcherOf(shell.launcher);
    const list = at && at.closest('[data-tool-list]');
    if (!list) return;
    // Beside nothing, it would belong to nothing.
    const middle = at.getBoundingClientRect().top + at.offsetHeight / 2;
    const { top, bottom } = list.getBoundingClientRect();
    if (middle < top || middle > bottom) shell.launcher = null;
  }

  /** Beside its launcher, and moved up as far as it takes to end above the timeline. */
  const top = $derived.by(() => {
    if (!isOpen) return null;
    void button;
    void scrolled;
    const launcher = launcherOf(category);
    if (!launcher) return null;
    const at = toWorkspace(0, launcher.getBoundingClientRect().top).y - 6;
    return Math.max(8, Math.min(at, height - flyoutHeight));
  });
  let placed = $state(8);
  $effect.pre(() => { if (top !== null) placed = top; });

  const intent = createFlyoutIntent({
    current: () => shell.launcher,
    show: (id) => { shell.launcher = id; },
    hide: () => { shell.launcher = null; },
    box: () => flyout?.getBoundingClientRect() ?? null,
  });
  $effect(() => intent.cancel);

  /** Only a mouse hovers, and one that is dragging the scene is not pointing at the rail. */
  const hovers = (e: PointerEvent) => e.pointerType === 'mouse' && e.buttons === 0;

  function onRailMove(e: PointerEvent) {
    if (!hovers(e)) return;
    const at = { x: e.clientX, y: e.clientY };
    const id = (e.target as Element | null)?.closest('[data-launcher]')?.getAttribute('data-launcher') ?? null;
    // A rule between two buttons is on the way from one to the next, not a way out.
    const between = !rail.expanded && !(e.target as Element | null)?.closest('button');
    if (id !== over && !between) {
      over = id;
      if (id) intent.enter(id, at);
      else intent.leave(at);
    }
    intent.move(at);
  }
  /** The launcher under the mouse. */
  let over: string | null = null;
  function onLeave(e: PointerEvent) {
    if (e.pointerType !== 'mouse') return;
    over = null;
    intent.leave(e.currentTarget === nav ? { x: e.clientX, y: e.clientY } : undefined);
  }

  function press(id: LauncherId) {
    // The keyboard goes into what a press opened. A hover never moves it.
    if (intent.press(id)) void tick().then(focusFirst);
  }
  function focusFirst() {
    (flyout?.querySelector<HTMLElement>('[data-tool-row]') ?? flyout)?.focus({ preventScroll: true });
  }

  /** The chosen tool opened something that holds focus itself. */
  let handoff = false;
  function onDone(e: ToolEntry) {
    handoff = !!e.takesFocus;
    shell.launcher = null;
  }

  // Closing it gives the keyboard back to its launcher, before the flyout goes and
  // takes the focus with it.
  let was: string | null = null;
  $effect.pre(() => {
    const now = shell.launcher;
    if (was && !now) {
      intent.cancel();
      const active = (nav?.getRootNode() as Document | ShadowRoot | undefined)?.activeElement;
      if (!handoff && active && flyout?.contains(active)) launcherOf(was)?.focus({ preventScroll: true });
      handoff = false;
    }
    was = now;
  });

  // Hidden with the rest of the chrome, it comes back closed.
  $effect(() => () => { shell.launcher = null; });

  /** What belongs to the flyout: itself, and the launchers, which switch or close it. */
  const isOurs = (at: EventTarget | null | undefined) =>
    at instanceof Node && (flyout?.contains(at) || !!(nav?.contains(at) && (at as Element).closest?.('[data-launcher]')));

  /** A press anywhere else, a pin on this rail included, dismisses it and still does what it was for. */
  function onOutsidePress(e: PointerEvent) {
    if (shell.launcher && !isOurs(e.composedPath()[0])) shell.launcher = null;
  }

  /** So does tabbing on past its last control. */
  function onFocusOut(e: FocusEvent) {
    if (e.relatedTarget && !isOurs(e.relatedTarget)) shell.launcher = null;
  }

  function onKeys(e: KeyboardEvent, node: HTMLElement) {
    keepPress(e, node);
    if (e.key === 'Escape' && shell.launcher) {
      e.preventDefault();
      e.stopPropagation();
      shell.launcher = null;
      return;
    }
    const id = (e.target as Element | null)?.closest('[data-launcher]')?.getAttribute('data-launcher') as LauncherId | undefined;
    if (!id || (e.key !== 'ArrowRight' && !(e.key === 'ArrowDown' && shell.launcher === id))) return;
    // Into the flyout, rather than stepping the clock.
    e.preventDefault();
    if (shell.launcher === id) { intent.hold(); focusFirst(); }
    else press(id);
  }

  /** In from the rail on opening, out faster, and neither when it only changes category. */
  function slide(_node: Element, _params: undefined, { direction }: { direction?: 'in' | 'out' | 'both' } = {}) {
    if (prefersReducedMotion.current) return { duration: 0 };
    return direction === 'out'
      ? { duration: 70, css: (t: number) => `opacity: ${t}` }
      : { duration: 160, easing: (t: number) => 1 - (1 - t) ** 3, css: (t: number, u: number) => `opacity: ${t}; transform: translateX(${-8 * u}px)` };
  }

  // ── Names ──

  const describe = (entries: ToolEntry[]) => entries.filter((e) => stateOf(e) !== 'closed').map((e) => `${e.label} ${stateOf(e)}`);

  function noteOf(e: ToolEntry): string | null {
    return reasonOf(e) ?? (isFaulted(e) ? 'A fault is active' : stateOf(e) === 'minimized' ? 'Minimized' : null);
  }
</script>

<svelte:window onpointerdowncapture={onOutsidePress} />

<!-- No tooltip on a launcher: its flyout is one, and names what is in it. -->
{#snippet launcher(id: LauncherId, label: string, Icon: ToolEntry['icon'], entries: ToolEntry[])}
  {@const states = entries.map(stateOf).filter((s) => s !== 'closed')}
  {@const faulted = id !== 'open' && entries.some(isFaulted)}
  {@const described = [...describe(entries), ...(faulted ? ['a fault is active'] : [])].join(', ')}
  <button
    class="rail-btn"
    data-rail-item={id}
    data-launcher={id}
    aria-label={label}
    aria-describedby={described ? `${uid}-${id}` : undefined}
    aria-haspopup="dialog"
    aria-expanded={isOpen && shell.launcher === id}
    aria-controls={isOpen && shell.launcher === id ? `${uid}-flyout` : undefined}
    onclick={() => press(id)}
  >
    <Icon size={16} aria-hidden="true" />
    {#if id === 'open'}
      {#if states.length}<span class="rail-count" aria-hidden="true">{states.length}</span>{/if}
    {:else if states.length}
      <!-- One quiet mark for the category; its flyout says which tool. -->
      <span class="rail-mark"><ToolMark state={states.includes('showing') ? 'showing' : 'minimized'} size={4} /></span>
    {/if}
    {#if faulted}<span class="rail-fault" aria-hidden="true">!</span>{/if}
  </button>
  {#if described}<span id="{uid}-{id}" hidden>{described}</span>{/if}
{/snippet}

{#snippet tool(e: ToolEntry)}
  {@const Icon = e.icon}
  {@const state = stateOf(e)}
  <Tip name={e.label} shortcut={shortcutOf(e)} note={noteOf(e)} disabled={isOpen}>
    {#snippet children(tip)}
      <button
        {...mergeProps(tip, { onclick: () => { shell.launcher = null; toggleEntry(e); } })}
        class="rail-btn"
        class:faulted={isFaulted(e)}
        data-rail-item={e.id}
        data-state={state}
        aria-label={e.label}
        aria-pressed={e.state ? state === 'showing' : undefined}
        aria-disabled={reasonOf(e) ? 'true' : undefined}
      >
        <Icon size={16} aria-hidden="true" />
        {#if state === 'minimized'}<span class="rail-mark"><ToolMark {state} size={5} /></span>{/if}
      </button>
    {/snippet}
  </Tip>
{/snippet}

<Tooltip.Provider delayDuration={450} disableHoverableContent ignoreNonKeyboardFocus>
<nav
  bind:this={nav}
  use:ownKeys={onKeys}
  data-scene-occluder
  aria-label="Tools"
  class="rail pointer-events-auto"
  class:expanded={rail.expanded}
  style="--rail-button: {button}px; --rail-gap: {RAIL_GAP}px; --rail-pad: {RAIL_PADDING}px; --tool-row: {button + RAIL_GAP}px; --rail-room: {height === Infinity ? '100cqh' : `${height}px`}"
  onscrollcapture={onScroll}
  onpointermove={onRailMove}
  onpointerleave={onLeave}
>
  {#if rail.expanded}
    <ToolDirectory {onOpenSearch} onOpenTools={() => press('open')} />
  {:else}
    <Tip name="Show tool names" disabled={isOpen}>
      {#snippet children(tip)}
        <button {...mergeProps(tip, { onclick: () => setRailExpanded(true) })} class="rail-btn" data-rail-item="expand" aria-label="Expand the tool rail">
          <ChevronsRight size={16} aria-hidden="true" />
        </button>
      {/snippet}
    </Tip>
    {#if workspace.ui.catalogBrowser}
      <!-- The catalog browser (#94) replaces the scene; Bodies lists what is in it. -->
      <Tip name="Open catalog" shortcut={shortcutFor('catalog:open')} note={vs.catalogName ? `Current: ${vs.catalogName}` : null} disabled={isOpen}>
        {#snippet children(tip)}
          <button {...mergeProps(tip, { onclick: () => { shell.launcher = null; shell.catalogBrowserOpen = true; } })} class="rail-btn"
            aria-haspopup="dialog" aria-expanded={shell.catalogBrowserOpen} aria-label="Open catalog">
            <FolderOpen size={16} aria-hidden="true" />
          </button>
        {/snippet}
      </Tip>
    {/if}
    <Tip name="Search commands" shortcut={shortcutFor('search:open')} disabled={isOpen}>
      {#snippet children(tip)}
        <button {...mergeProps(tip, { onclick: () => { shell.launcher = null; onOpenSearch(); } })} class="rail-btn" aria-label="Search commands">
          <Search size={16} aria-hidden="true" />
        </button>
      {/snippet}
    </Tip>
    {#each direct as e (e.id)}{@render tool(e)}{/each}
    {#if workspace.ui.analysisPanels}{@render launcher('open', 'Open tools', PanelsTopLeft, opened)}{/if}

    <div class="rail-divider"></div>
    {#each categories as c (c.id)}{@render launcher(c.id, c.label, c.icon, entriesIn(c.id))}{/each}

    {#if pins.length}
      <div class="rail-pins" role="group" aria-label="Pinned tools">{#each pins as e (e.id)}{@render tool(e)}{/each}</div>
    {/if}
  {/if}
</nav>

{#if isOpen}
  <div
    bind:this={flyout}
    bind:offsetHeight={flyoutHeight}
    id="{uid}-flyout"
    class="rail-flyout pointer-events-auto"
    role="dialog"
    tabindex="-1"
    aria-label={CATEGORIES.find((c) => c.id === category)?.label ?? 'Open tools'}
    data-flyout={category}
    data-scene-occluder
    style="top: {placed}px; max-height: {height === Infinity ? '100%' : `${height - 8}px`}"
    in:slide
    out:slide
    use:ownKeys={onKeys}
    onpointerenter={() => intent.inside()}
    onpointerleave={onLeave}
    onpointerdown={() => intent.hold()}
    onfocusin={() => intent.hold()}
    onfocusout={onFocusOut}
  >
    <ToolFlyout {category} {onDone} />
  </div>
{/if}
</Tooltip.Provider>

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

  .rail-btn {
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
  .rail-btn:hover:not([aria-disabled='true']) {
    color: var(--color-text-primary);
    background: var(--color-control-hover);
  }
  /* The gaps are only to look at: a press or a hover between two buttons is on one. */
  .rail-btn::after { content: ''; position: absolute; inset: calc(var(--rail-gap) / -2) -6px; }
  .rail-btn:active:not([aria-disabled='true']) { transform: scale(0.94); }
  .rail-btn[aria-disabled='true'] { opacity: 0.5; cursor: default; }
  /* Monochrome: selection and mission data own the strong colors in this UI, chrome
     does not. Filled in means showing for a tool; for a launcher, only that its own
     flyout is open. */
  .rail-btn[aria-pressed='true'] {
    color: var(--color-text-primary);
    background: var(--color-control-pressed);
    box-shadow: inset 0 0 0 1px var(--color-border-strong);
  }
  .rail-btn[aria-expanded='true'] {
    color: var(--color-text-primary);
    background: var(--color-control-hover);
  }
  .rail-btn.faulted { color: var(--color-error); }
  .rail-btn :global(svg) { flex-shrink: 0; stroke-width: 1.75; }

  /* The user's own, on ground of their own. The rule and its room are `RAIL_RULE`. */
  .rail-pins {
    display: flex;
    flex-direction: column;
    flex-shrink: 0;
    gap: var(--rail-gap);
    margin: 4px -5px 0;
    padding: 6px 5px 0;
    border-top: 1px solid var(--color-border-active);
  }

  /* Rows are a button and its gap tall, so an icon is where it was in the compact rail. */
  .rail.expanded { gap: 0; padding: calc(var(--rail-pad) - var(--rail-gap) / 2) 0 0; overflow: hidden; }
  .rail-flyout {
    --tool-row: 36px;
    position: absolute;
    left: calc(var(--size-rail) + 6px);
    z-index: 26;
    width: 320px;
    max-width: calc(100% - var(--size-rail) - 14px);
    box-sizing: border-box;
    padding: 6px;
    overflow-y: auto;
    border: 1px solid var(--color-border-default);
    border-radius: 8px;
    background: var(--color-popover, var(--color-panel-raised));
    box-shadow: 0 8px 28px rgba(0, 0, 0, 0.36);
    outline: none;
    /* Categories differ in length and in where they start. It moves to the next
       one at once, which reads as one flyout changing, not as another arriving. */
    transition: none;
  }
  @media (pointer: coarse) { .rail-flyout { --tool-row: 46px; } }
  .rail-mark { position: absolute; right: 5px; bottom: 5px; display: flex; opacity: 0.75; }
  .rail-count {
    position: absolute;
    right: 2px;
    bottom: 2px;
    min-width: 13px;
    box-sizing: border-box;
    padding: 0 3px;
    border-radius: 7px;
    background: var(--color-control-pressed);
    color: var(--color-text-primary);
    font-family: var(--font-sans);
    font-size: 9.5px;
    font-weight: 500;
    font-variant-numeric: tabular-nums;
    line-height: 13px;
    text-align: center;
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
    margin: 5px 3px;
    background: var(--color-border-active);
  }
</style>
