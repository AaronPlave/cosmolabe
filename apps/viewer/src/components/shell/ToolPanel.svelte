<script lang="ts">
  /** The panel for one tool. `WorkspacePanels` decides where it goes. */
  import { closeTool, isToolOpen, toggleTool, type ToolId } from '../../lib/shell.svelte';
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

  let { id }: { id: ToolId } = $props();
</script>

{#if id === 'catalog'}
  <BodyDrawer onClose={() => closeTool('catalog')} />
{:else if id === 'layers'}
  <SurfaceLayersPanel onClose={() => closeTool('layers')} />
{:else if id === 'planner'}
  <SurfacePlannerPanel onClose={() => closeTool('planner')} />
{:else if id === 'navigate'}
  <NavigatePanel onClose={() => closeTool('navigate')} />
{:else if id === 'camera'}
  <CameraPanel onClose={() => closeTool('camera')} />
{:else if id === 'events'}
  <EventFinder onClose={() => closeTool('events')} />
{:else if id === 'observations'}
  <ObservationsPanel onClose={() => closeTool('observations')} />
{:else if id === 'ask'}
  <AskPanel onClose={() => closeTool('ask')} />
{:else if id === 'script'}
  <ScriptConsole onClose={() => closeTool('script')} />
{:else if id === 'debug'}
  <DebugPanel onClose={() => closeTool('debug')} />
{:else if id === 'measure'}
  <MeasurementPanel onClose={() => closeTool('measure')} />
{:else if id === 'instrument'}
  <InstrumentViewPanel onClose={() => closeTool('instrument')} />
{:else if id === 'display'}
  <DisplaySettings
    onClose={() => closeTool('display')}
    debugActive={isToolOpen('debug')}
    onToggleDebug={() => toggleTool('debug')}
  />
{/if}
