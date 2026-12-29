<script lang="ts">
  /**
   * Every open panel, once, and the docks they sit in.
   *
   * The panels are rendered here in one stable list and their elements are placed
   * into the dock the layout calls for. Rendering them inside each dock instead
   * made a new panel for every change of dock, sheet or window size, which ended
   * a running script and emptied searches and forms. `InstrumentPanel` decides
   * what is on screen; this decides only where.
   */
  import { untrack } from 'svelte';
  import { shell, openToolsWith, toolDef, TOOLS, type PanelKey } from '../../lib/shell.svelte';
  import { placeInOrder } from '../../lib/slot-order';
  import BodyInfoPanel from '../BodyInfoPanel.svelte';
  import ProbePanel from '../ProbePanel.svelte';
  import PanelDock from './PanelDock.svelte';
  import ToolPanel from './ToolPanel.svelte';

  const compact = $derived(shell.layout === 'compact');
  let left = $state<HTMLElement | null>(null);
  let right = $state<HTMLElement | null>(null);
  let sheet = $state<HTMLElement | null>(null);

  /** In table order, so opening or raising one never moves another's component. */
  const open = $derived(TOOLS.filter((t) => t.presentation === 'panel' && shell.openTools.includes(t.id)));

  const slots = new Map<PanelKey, HTMLElement>();
  const ids = (dock: 'left' | 'right') => openToolsWith('panel', dock).map((t) => t.id);

  function arrange() {
    const all = shell.openTools.filter((id) => toolDef(id).presentation === 'panel');
    const docks: [HTMLElement | null, PanelKey[]][] = compact
      ? [[sheet, [...all, 'info', 'probe']]]
      : [[left, ids('left')], [right, ['info', ...ids('right'), 'probe']]];
    for (const [dock, keys] of docks) {
      if (dock) placeInOrder(dock, keys.flatMap((key) => slots.get(key) ?? []));
    }
  }
  $effect(arrange);

  function slot(node: HTMLElement, key: PanelKey) {
    slots.set(key, node);
    untrack(arrange);
    return { destroy() { slots.delete(key); } };
  }
</script>

<!-- One layer for every dock. With a `z-index` of its own, each dock would hold
     its floating panels together, and one lifted out of the left dock could never
     come in front of one lifted out of the right. -->
<div class="pointer-events-none absolute inset-0 z-15">
  <PanelDock side="left" bind:el={left} />
  <PanelDock side="right" bind:el={right} />
  <PanelDock side="sheet" bind:el={sheet} />
</div>

<div class="contents" use:slot={'info'}><BodyInfoPanel /></div>
<div class="contents" use:slot={'probe'}><ProbePanel width={240} /></div>
{#each open as tool (tool.id)}
  <div class="contents" use:slot={tool.id}><ToolPanel id={tool.id} /></div>
{/each}
