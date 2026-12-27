<script lang="ts">
  /**
   * The desktop and tablet tool rail (#341): a short, fixed set of launchers, then
   * the tools the user pinned, then any other tool that is open.
   *
   * The rail opens things and never contains them (#59). What changed is how
   * many buttons that takes: a tool belongs to a category, and the category's
   * flyout names it, so adding a tool adds no icon. Display opens directly
   * because it is the one tool every scene uses.
   *
   * What the user can change comes last, so it never moves a launcher. A short
   * window gets smaller buttons, then leaves off what does not fit rather than
   * clipping it: each is still in its flyout.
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
  import { ChevronsRight, FolderOpen, Search } from 'lucide-svelte';
  import { shell } from '../../lib/shell.svelte';
  import { shortcutFor } from '../../lib/keymap';
  import { vs } from '../../lib/viewer-state.svelte';
  import { createFlyoutIntent } from '../../lib/flyout-intent';
  import { keepPress, ownKeys } from '../../lib/own-keys';
  import { toWorkspace, workspace } from '../../lib/workspace.svelte';
  import {
    CATEGORIES, RAIL_GAP, RAIL_PADDING, RAIL_RULE, entriesIn, extrasThatFit, isFaulted, isPinned, openEntries, pinnedEntries, rail,
    railButton, reasonOf, setRailExpanded, shortcutOf, stateOf, toggleEntry, type CategoryId, type ToolEntry,
  } from '../../lib/tool-registry.svelte';
  import ToolDirectory from './ToolDirectory.svelte';
  import ToolFlyout from './ToolFlyout.svelte';
  import ToolMark from './ToolMark.svelte';

  let { onOpenSearch }: { onOpenSearch: () => void } = $props();

  const uid = $props.id();
  const launchers = $derived(CATEGORIES.filter((c) => c.id !== 'more' && entriesIn(c.id).length > 0));
  const more = $derived(CATEGORIES.filter((c) => c.id === 'more' && entriesIn(c.id).length > 0));
  const direct = $derived(entriesIn('direct'));

  /** The rail's room: down to the timeline, less the gap it keeps from it. */
  const height = $derived(workspace.height > 0 ? workspace.height - shell.chromeBottom - 8 : Infinity);
  /** Open, Search, the launchers, Display, More and the button that expands the rail. */
  const fixed = $derived((workspace.ui.catalogBrowser ? 1 : 0) + 2 + launchers.length + direct.length + more.length);
  const button = $derived(railButton(height, fixed, shell.coarsePointer));
  const pinned = $derived(pinnedEntries());
  const others = $derived(openEntries().filter((e) => e.category !== 'direct' && !isPinned(e.id)));
  const room = $derived(extrasThatFit(height - (pinned.length && others.length ? RAIL_RULE : 0), button, fixed));
  const pins = $derived(pinned.slice(0, room));
  const open = $derived(others.slice(0, room - pins.length));

  // ── The flyout ──

  let nav = $state<HTMLElement | null>(null);
  let flyout = $state<HTMLElement | null>(null);
  let flyoutHeight = $state(0);
  const refs = $state(Object.fromEntries(CATEGORIES.map((c) => [c.id, null])) as Record<CategoryId, HTMLElement | null>);

  const isOpen = $derived(shell.launcher !== null && !rail.expanded);
  /** What it shows, kept while it fades out. */
  let category = $state<CategoryId>('explore');
  $effect.pre(() => { if (shell.launcher) category = shell.launcher as CategoryId; });

  /** Beside its launcher, and moved up as far as it takes to end above the timeline. */
  const top = $derived.by(() => {
    void rail.pins.length;
    const launcher = refs[category];
    if (!launcher || !isOpen) return null;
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
    if (id !== over) {
      over = id;
      if (id) intent.enter(id, at);
      else intent.leave();
    }
    intent.move(at);
  }
  /** The launcher under the mouse. */
  let over: string | null = null;
  function onLeave(e: PointerEvent) {
    if (e.pointerType !== 'mouse') return;
    over = null;
    intent.leave();
  }

  function press(id: CategoryId) {
    // The keyboard goes into what a press opened. A hover never moves it.
    if (intent.press(id)) void tick().then(focusFirst);
  }
  function focusFirst() {
    flyout?.querySelector<HTMLElement>('[data-tool-row]')?.focus({ preventScroll: true });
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
      if (!handoff && active && flyout?.contains(active)) refs[was as CategoryId]?.focus({ preventScroll: true });
      handoff = false;
    }
    was = now;
  });

  // Hidden with the rest of the chrome, it comes back closed.
  $effect(() => () => { shell.launcher = null; });

  /** A press anywhere else dismisses it, and still does what it was for. */
  function onOutsidePress(e: PointerEvent) {
    if (!shell.launcher) return;
    const path = e.composedPath();
    if ((nav && path.includes(nav)) || (flyout && path.includes(flyout))) return;
    shell.launcher = null;
  }

  /** So does tabbing on past its last control. */
  function onFocusOut(e: FocusEvent) {
    const to = e.relatedTarget as Node | null;
    if (to && !flyout?.contains(to) && !nav?.contains(to)) shell.launcher = null;
  }

  function onKeys(e: KeyboardEvent, node: HTMLElement) {
    keepPress(e, node);
    if (e.key === 'Escape' && shell.launcher) {
      e.preventDefault();
      e.stopPropagation();
      shell.launcher = null;
      return;
    }
    const id = (e.target as Element | null)?.closest('[data-launcher]')?.getAttribute('data-launcher') as CategoryId | undefined;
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
      ? { duration: 90, css: (t: number) => `opacity: ${t}` }
      : { duration: 160, easing: (t: number) => 1 - (1 - t) ** 3, css: (t: number, u: number) => `opacity: ${t}; transform: translateX(${-8 * u}px)` };
  }

  // ── Names ──

  function launcherState(id: CategoryId, faulted: boolean): string | undefined {
    const parts = entriesIn(id).filter((e) => stateOf(e) !== 'closed').map((e) => `${e.label} ${stateOf(e)}`);
    if (faulted) parts.push('a fault is active');
    return parts.length ? parts.join(', ') : undefined;
  }

  function toolTitle(e: ToolEntry): string {
    const shortcut = shortcutOf(e);
    const name = shortcut ? `${e.label} (${shortcut})` : e.label;
    const state = stateOf(e);
    const note = reasonOf(e) ?? (isFaulted(e) ? 'a fault is active' : state === 'minimized' ? 'minimized' : null);
    return note ? `${name}: ${note}` : name;
  }
</script>

<svelte:window onpointerdowncapture={onOutsidePress} />

{#snippet launcher(c: (typeof CATEGORIES)[number])}
  {@const Icon = c.icon}
  {@const states = entriesIn(c.id).map(stateOf).filter((s) => s !== 'closed')}
  {@const faulted = entriesIn(c.id).some(isFaulted)}
  {@const described = launcherState(c.id, faulted)}
  <!-- No tooltip: the flyout is one, and names what is in it. -->
  <button
    bind:this={refs[c.id]}
    class="rail-btn"
    class:has-open={states.includes('showing')}
    class:has-stowed={states.length > 0 && !states.includes('showing')}
    data-rail-item={c.id}
    data-launcher={c.id}
    aria-label={c.label}
    aria-describedby={described ? `${uid}-${c.id}` : undefined}
    aria-haspopup="dialog"
    aria-expanded={isOpen && shell.launcher === c.id}
    aria-controls={isOpen && shell.launcher === c.id ? `${uid}-flyout` : undefined}
    onclick={() => press(c.id)}
  >
    <Icon size={16} aria-hidden="true" />
    {#if states.length}<span class="rail-marks">{#each states as s, i (i)}<ToolMark state={s} size={5} />{/each}</span>{/if}
    {#if faulted}<span class="rail-fault" aria-hidden="true">!</span>{/if}
  </button>
  {#if described}<span id="{uid}-{c.id}" hidden>{described}</span>{/if}
{/snippet}

{#snippet tool(e: ToolEntry)}
  {@const Icon = e.icon}
  {@const state = stateOf(e)}
  <button
    class="rail-btn"
    class:has-open={state === 'showing'}
    class:has-stowed={state === 'minimized'}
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
  </button>
{/snippet}

<nav
  bind:this={nav}
  use:ownKeys={onKeys}
  data-scene-occluder
  aria-label="Tools"
  class="rail pointer-events-auto"
  class:expanded={rail.expanded}
  style="--rail-button: {button}px; --rail-gap: {RAIL_GAP}px; --rail-pad: {RAIL_PADDING}px"
  onpointermove={onRailMove}
  onpointerleave={onLeave}
>
  {#if rail.expanded}
    <ToolDirectory {onOpenSearch} />
  {:else}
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
      </button>
    {/if}
    <button class="rail-btn" aria-label="Search commands" title="Search commands ({shortcutFor('search:open')})" onclick={onOpenSearch}>
      <Search size={16} aria-hidden="true" />
    </button>

    <div class="rail-divider"></div>
    {#each launchers as c (c.id)}{@render launcher(c)}{/each}

    <div class="rail-divider"></div>
    {#each direct as e (e.id)}{@render tool(e)}{/each}
    {#each more as c (c.id)}{@render launcher(c)}{/each}
    <button class="rail-btn" data-rail-item="expand" aria-label="Expand the tool rail" title="Show tool names" onclick={() => setRailExpanded(true)}>
      <ChevronsRight size={16} aria-hidden="true" />
    </button>

    {#if pins.length}
      <div class="rail-divider"></div>
      {#each pins as e (e.id)}{@render tool(e)}{/each}
    {/if}
    {#if open.length}
      <!-- Not pinned, so here only while they are open: a panel put away stays in reach. -->
      <div class="rail-divider"></div>
      <div class="rail-open" role="group" aria-label="Open tools">{#each open as e (e.id)}{@render tool(e)}{/each}</div>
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
    aria-label={CATEGORIES.find((c) => c.id === category)?.label}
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
  .rail-btn:active:not([aria-disabled='true']) { transform: scale(0.94); }
  .rail-btn[aria-disabled='true'] { opacity: 0.5; cursor: default; }
  /* Active state is monochrome and low-salience: selection and mission data
     own the strong colors in this UI, chrome does not. */
  .rail-btn[aria-pressed='true'],
  .rail-btn[aria-expanded='true'] {
    color: var(--color-chrome-active);
    background: var(--color-chrome-active-bg);
  }
  .rail-btn.faulted { color: var(--color-error); }
  .rail-btn :global(svg) { flex-shrink: 0; stroke-width: 1.75; }

  /* An open tool, or a category with one, is brighter and has an edge; hollow is
     put away. Seen before a 5 px mark is. */
  .rail-btn.has-open, .rail-btn.has-stowed { color: var(--color-text-primary); }
  .rail-btn.has-open::before, .rail-btn.has-stowed::before {
    position: absolute;
    top: 22%;
    bottom: 22%;
    left: -5px;
    width: 3px;
    box-sizing: border-box;
    border: 1px solid var(--color-chrome-active);
    border-radius: 2px;
    background: var(--color-chrome-active);
    content: '';
  }
  .rail-btn.has-stowed::before { background: none; }
  .rail-open { display: flex; flex-direction: column; gap: var(--rail-gap); }

  .rail.expanded { gap: 0; padding: 0; overflow: hidden; }
  .rail-flyout {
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
