<script lang="ts">
  /**
   * The camera's status in the view context, and the way to change it (#224):
   * the everyday modes, the few actions that belong to being near a surface,
   * and the way on to the Camera panel. Opens by a click, a tap or M.
   */
  import * as Popover from '$lib/components/ui/popover';
  import SegmentedControl from '$lib/components/ui/segmented-control.svelte';
  import { ChevronDown } from 'lucide-svelte';
  import { COMMON_MODES, activeMode, chooseCameraMode, modeShortcut, modeUnavailable } from '../lib/camera-modes';
  import { cameraFrameLabel } from '../lib/camera-summary';
  import { shortcutFor } from '../lib/keymap';
  import { openTool } from '../lib/shell.svelte';
  import { vs, flyToBody, levelHorizon, returnToOrbit, setExplorationDrag, surfaceBodyName } from '../lib/viewer-state.svelte';
  import type { ExplorationDrag } from '@cosmolabe/three';

  const active = $derived(activeMode());
  const label = $derived(cameraFrameLabel());
  const surface = $derived((void vs.exploring, void vs.cameraMode, void vs.trackedBodyName, surfaceBodyName()));
  const nearGround = $derived(active.id === 'auto' && vs.exploring !== 'orbit');
  const unavailable = $derived((void vs.frameTick, Object.fromEntries(COMMON_MODES.map(m => [m.id, modeUnavailable(m.id)]))));
  let message = $state('');

  const DRAGS: Record<ExplorationDrag, string> = {
    auto: 'Drag moves over the ground, or orbits the target or vehicle you are at.',
    move: 'Drag moves over the ground.',
    orbit: 'Drag orbits the target, the vehicle, or the spot you press on.',
    look: 'Drag looks around from where the camera is.',
  };

  const chooseDrag = (drag: string) => setExplorationDrag(drag as ExplorationDrag);
  function choose(id: (typeof COMMON_MODES)[number]['id']) {
    message = chooseCameraMode(id) ?? '';
    if (!message) vs.cameraModesOpen = false;
  }
  function act(action: () => unknown) {
    action();
    vs.cameraModesOpen = false;
  }
</script>

<Popover.Root bind:open={vs.cameraModesOpen} onOpenChange={() => { message = ''; }}>
  <Popover.Trigger class="camera-status" aria-label="Camera: {label}. Choose camera mode" title="Choose camera mode ({shortcutFor('cam:modes')})">
    <span class="camera-status-label">Camera</span>
    <span class="camera-status-value">{label}</span>
    <ChevronDown size={12} aria-hidden="true" />
  </Popover.Trigger>
  <Popover.Content align="end" sideOffset={10} class="w-72 gap-2 p-2" aria-label="Camera mode">
    <div role="radiogroup" aria-label="Camera mode" class="flex flex-col">
      {#each COMMON_MODES as mode (mode.id)}
        {@const why = unavailable[mode.id]}
        <button type="button" role="radio" aria-checked={active.id === mode.id} class="mode" disabled={!!why} onclick={() => choose(mode.id)}>
          <span class="mode-name">{mode.label}<kbd>{modeShortcut(mode)}</kbd></span>
          <span class="mode-help">{why ? `Not now: ${why}.` : mode.help}</span>
        </button>
      {/each}
      {#if !COMMON_MODES.includes(active)}
        <button type="button" role="radio" aria-checked="true" class="mode" onclick={() => act(() => openTool('camera'))}>
          <span class="mode-name">{active.label}</span>
          <span class="mode-help">{active.help}</span>
        </button>
      {/if}
    </div>
    {#if message}<p class="m-0 px-2 text-metadata text-error" role="alert">{message}</p>{/if}

    {#if nearGround}
      <div class="section">
        <span class="section-label" id="drag-does">Drag</span>
        <SegmentedControl label="What a drag does" value={vs.explorationDrag} options={Object.keys(DRAGS)} onValueChange={chooseDrag} />
        <span class="mode-help">{DRAGS[vs.explorationDrag]}</span>
      </div>
    {/if}

    <div class="actions">
      {#if vs.leftVehicleName}
        {@const vehicle = vs.leftVehicleName}
        <button type="button" class="action" onclick={() => act(() => flyToBody(vehicle))}>Back to {vehicle}</button>
      {/if}
      {#if surface}
        <button type="button" class="action" title="Fly up to a view of all of {surface}" onclick={() => act(returnToOrbit)}>Return to orbit</button>
      {/if}
      <button type="button" class="action" disabled={active.id !== 'auto' && active.id !== 'free-orbit'} title="Level the horizon; looking straight down, put north up ({shortcutFor('cam:level')})" onclick={() => act(levelHorizon)}>Level horizon</button>
      <button type="button" class="action" title="Every camera mode, tracking, aim and field of view" onclick={() => act(() => openTool('camera'))}>More…</button>
    </div>
  </Popover.Content>
</Popover.Root>

<style>
  :global(.camera-status) {
    display: flex; min-width: 0; align-items: center; gap: 6px;
    margin: 0 -6px; padding: 6px; border: 0; border-radius: 4px;
    background: transparent; font: inherit; color: var(--color-text-secondary); cursor: pointer;
  }
  :global(.camera-status:hover) { background: var(--color-control-hover); color: var(--color-text-primary); }
  :global(.camera-status:focus-visible) { outline: 1px solid var(--color-border-strong); outline-offset: 1px; }
  .camera-status-label {
    flex: none; font-family: var(--font-sans); font-size: var(--text-metadata); font-weight: 600; line-height: 1;
    letter-spacing: 0.08em; text-transform: uppercase; color: var(--color-text-faint);
  }
  .camera-status-value {
    min-width: 0; max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    font-family: var(--font-sans); font-size: var(--text-label); font-weight: 600; line-height: 1.2; color: var(--color-text-primary);
  }
  .mode {
    display: flex; flex-direction: column; gap: 2px; min-height: 44px; padding: 6px 8px; border: 1px solid transparent; border-radius: 4px;
    background: transparent; text-align: left; cursor: pointer; color: var(--color-text-secondary);
  }
  .mode:hover:not(:disabled) { background: var(--color-control-hover); }
  .mode[aria-checked='true'] { border-color: var(--color-border-strong); background: var(--color-control-active); }
  .mode:disabled { cursor: not-allowed; opacity: 0.6; }
  .mode:focus-visible, .action:focus-visible { outline: 1px solid var(--color-border-strong); outline-offset: 1px; }
  .mode-name { display: flex; align-items: center; justify-content: space-between; font-size: var(--text-label); font-weight: 600; color: var(--color-text-primary); }
  .mode-name kbd { border: 1px solid var(--color-border-subtle); border-radius: 3px; padding: 0 5px; font-family: var(--font-mono); font-size: var(--text-metadata); font-weight: 400; color: var(--color-text-muted); }
  .mode-help { font-size: var(--text-metadata); line-height: 1.35; color: var(--color-text-muted); }
  .section { display: flex; flex-direction: column; gap: 4px; padding: 6px 8px 0; border-top: 1px solid var(--color-border-subtle); }
  .section-label { font-size: var(--text-metadata); font-weight: 600; color: var(--color-text-secondary); }
  .actions { display: flex; flex-wrap: wrap; gap: 4px; padding: 6px 4px 0; border-top: 1px solid var(--color-border-subtle); }
  .action {
    flex: 1 1 auto; min-height: 36px; padding: 4px 8px; border: 1px solid var(--color-border-default); border-radius: 4px;
    background: var(--color-surface-3, transparent); font-size: var(--text-label); color: var(--color-text-secondary); cursor: pointer;
  }
  .action:hover:not(:disabled) { background: var(--color-control-hover); color: var(--color-text-primary); }
  .action:disabled { cursor: not-allowed; opacity: 0.45; }
</style>
