<script lang="ts">
  /**
   * Renders the open `panel` surfaces for one dock, in the order they were
   * opened rather than in source order.
   *
   * That distinction is the whole point of the open stack: the panel you just
   * opened lands at the bottom of the dock and is the one Escape closes, no
   * matter where its component happens to sit in this file.
   */
  import {
    shell, openToolsWith, closeTool, isToolOpen, toggleTool, toolDef,
  } from '../../lib/shell.svelte';
  import BodyDrawer from '../BodyDrawer.svelte';
  import DisplaySettings from '../DisplaySettings.svelte';
  import ObservationsPanel from '../ObservationsPanel.svelte';
  import EventFinder from '../EventFinder.svelte';
  import DebugPanel from '../DebugPanel.svelte';
  import MeasurementPanel from '../MeasurementPanel.svelte';
  import ScriptConsole from '../ScriptConsole.svelte';
  import SurfaceLayersPanel from '../SurfaceLayersPanel.svelte';
  import SurfacePlannerPanel from '../SurfacePlannerPanel.svelte';
  import NavigatePanel from '../NavigatePanel.svelte';
  import InstrumentViewPanel from '../InstrumentViewPanel.svelte';
  import AskPanel from '../AskPanel.svelte';
  import CameraPanel from '../CameraPanel.svelte';

  interface Props {
    /** `all` is the compact case, where the shell picks one sheet instead. */
    dock: 'left' | 'right' | 'all';
  }

  let { dock }: Props = $props();

  const panels = $derived.by(() => {
    // Compact shows exactly the active sheet. Every other open tool stays open
    // with its state intact and is one rail press away — the alternative, which
    // this replaced, scrolled all of them into one tall sheet and left the
    // scene a strip at the top.
    if (shell.layout === 'compact') {
      const active = shell.activeSheet;
      if (active == null || active === 'info' || active === 'probe') return [];
      const def = toolDef(active);
      return def.presentation === 'panel' && shell.openTools.includes(active) ? [def] : [];
    }
    return openToolsWith('panel', dock === 'all' ? undefined : dock);
  });
</script>

{#each panels as tool (tool.id)}
  {#if tool.id === 'catalog'}
    <BodyDrawer onClose={() => closeTool('catalog')} />
  {:else if tool.id === 'layers'}
    <SurfaceLayersPanel onClose={() => closeTool('layers')} />
  {:else if tool.id === 'planner'}
    <SurfacePlannerPanel onClose={() => closeTool('planner')} />
  {:else if tool.id === 'navigate'}
    <NavigatePanel onClose={() => closeTool('navigate')} />
  {:else if tool.id === 'camera'}
    <CameraPanel onClose={() => closeTool('camera')} />
  {:else if tool.id === 'events'}
    <EventFinder onClose={() => closeTool('events')} />
  {:else if tool.id === 'observations'}
    <ObservationsPanel onClose={() => closeTool('observations')} />
  {:else if tool.id === 'ask'}
    <AskPanel onClose={() => closeTool('ask')} />
  {:else if tool.id === 'script'}
    <ScriptConsole onClose={() => closeTool('script')} />
  {:else if tool.id === 'debug'}
    <DebugPanel onClose={() => closeTool('debug')} />
  {:else if tool.id === 'measure'}
    <MeasurementPanel onClose={() => closeTool('measure')} />
  {:else if tool.id === 'instrument'}
    <InstrumentViewPanel onClose={() => closeTool('instrument')} />
  {:else if tool.id === 'display'}
    <DisplaySettings
      onClose={() => closeTool('display')}
      debugActive={isToolOpen('debug')}
      onToggleDebug={() => toggleTool('debug')}
    />
  {/if}
{/each}
