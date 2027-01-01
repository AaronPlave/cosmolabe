<script lang="ts">
  /**
   * The Camera tool (#224): mode, tracking, aim and framing up front; presets,
   * held moves and saved views behind disclosure. Every action goes through the same viewer-state verbs as
   * the keyboard, palette, HUD and scripts; this panel keeps no camera state of
   * its own. Opening it changes nothing about the view.
   */
  import { Save, Download, Upload } from 'lucide-svelte';
  import { bodyChoices, vs, getRenderer, setFov, trackBody, lookAtBody, clearLookAt, frameBody, flyToTracked, resetCamera, applyViewpoint } from '../lib/viewer-state.svelte';
  import { presentationControl } from '../lib/presentation-control';
  import { exportCameraView, importCameraViewFromFile } from '../lib/camera-view-io';
  import { shortcutFor } from '../lib/keymap';
  import { COMMON_MODES, FRAME_LOCKED_MODES, activeMode, chooseCameraMode, modeUnavailable } from '../lib/camera-modes';
  import { toolDef } from '../lib/shell.svelte';
  import InstrumentPanel from './shell/InstrumentPanel.svelte';
  import CameraControls from './shell/CameraControls.svelte';
  import Separator from '$lib/components/ui/separator/separator.svelte';

  interface Props { onClose: () => void }
  let { onClose }: Props = $props();

  const bodies = $derived(bodyChoices().map(b => b.name));
  const tracked = $derived(vs.trackedBodyName);
  const mode = $derived(activeMode());
  const unavailable = $derived((void vs.frameTick, Object.fromEntries([...COMMON_MODES, ...FRAME_LOCKED_MODES].map(m => [m.id, modeUnavailable(m.id)]))));

  let viewsOpen = $state(false);
  let message = $state('');
  function run(label: string, ok: boolean) { message = ok ? '' : `${label} isn’t available right now.`; }

  const chooseMode = (id: string) => { message = chooseCameraMode(id as typeof mode.id) ?? ''; };

  // ── FOV: read the renderer's live projection, so wheel, permalink and host changes show ──
  let fov = $state(60);
  $effect(() => { void vs.frameTick; const r = getRenderer(); if (r) fov = r.camera.fov; });
  const fovLocked = $derived(vs.cameraMode === 'instrument');

  // ── Named viewpoints: the existing entry point, not a second manager ──
  let viewpoints = $state<{ name: string }[]>([]);
  let selectedViewpoint = $state('');
  let vpCounter = $state(0);
  const refreshViewpoints = () => { viewpoints = getRenderer()?.cameraController.getViewpoints().map(v => ({ name: v.name })) ?? []; };
  $effect(() => { void vs.bodies; refreshViewpoints(); });

  const select = 'ui-control w-full min-w-0 rounded border border-border bg-surface-3 px-1.5 py-1 text-text-primary';
  const btn = 'ui-control flex min-h-8 items-center justify-center gap-1 rounded border border-border bg-surface-3 px-2 text-text-primary hover:bg-border-active hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40';
</script>

<InstrumentPanel key="camera" title="Camera" width={toolDef('camera').width} {onClose}>
  <!-- Mode, tracking and aim: the selects are the current state -->
  <section class="flex flex-col gap-1.5 px-3 py-2" aria-label="Camera mode, tracking and aim">
    <select class={select} aria-label="Camera mode" title={mode.help} value={mode.id} onchange={(e) => { chooseMode(e.currentTarget.value); e.currentTarget.value = mode.id; }}>
      {#each [{ label: 'Explore', modes: COMMON_MODES }, { label: 'Hold to a frame', modes: FRAME_LOCKED_MODES }] as group (group.label)}
        <optgroup label={group.label}>
          {#each group.modes as m (m.id)}
            {@const why = unavailable[m.id]}
            <option value={m.id} disabled={!!why}>{m.label}{why ? ` — ${why}` : ''}</option>
          {/each}
        </optgroup>
      {/each}
    </select>
    <p class="helper mt-0">{mode.help}</p>
    <div class="grid grid-cols-2 gap-1.5">
      <label class="flex min-w-0 flex-col gap-0.5 text-metadata text-text-muted">Tracking
        <select class={select} value={tracked ?? ''} title="The object the camera follows" onchange={(e) => run('Tracking that object', trackBody(e.currentTarget.value))}>
          {#if !tracked}<option value="" disabled>Nothing</option>{/if}
          {#each bodies as name (name)}<option value={name}>{name}</option>{/each}
        </select>
      </label>
      <label class="flex min-w-0 flex-col gap-0.5 text-metadata text-text-muted">Looking at
        <select class={select} value={vs.lookAtBodyName ?? ''} title="Aim at an object independent of tracking" onchange={(e) => { const v = e.currentTarget.value; if (!v) clearLookAt(); else if (v !== vs.lookAtBodyName) lookAtBody(v); }}>
          <option value="">{tracked ?? 'Nothing'}</option>
          {#each bodies as name (name)}<option value={name}>{name}</option>{/each}
        </select>
      </label>
    </div>
    <div class="mt-0.5 truncate text-metadata text-text-muted" title="Frame and Fly to act on the tracked object">Go to {tracked ?? 'the tracked object'}</div>
    <div class="grid grid-cols-2 gap-1">
      <button class={btn} disabled={!tracked} title="Fit the tracked object in view. Clears the Looking-at aim." onclick={() => run('Frame', frameBody())}>Frame</button>
      <button class={btn} disabled={!tracked} title="Animate to the framed view of the tracked object. Clears the Looking-at aim. {shortcutFor('cam:fly-to') ?? ''}" onclick={() => run('Fly to', flyToTracked())}>Fly to</button>
    </div>
    {#if message}<p class="helper text-error" role="alert">{message}</p>{/if}
    <label class="flex items-center gap-2 text-xs text-text-primary">
      <span>FOV</span>
      <input type="range" class="fov-slider min-w-15 flex-1" min="1" max="120" value={fov} disabled={fovLocked}
        title={fovLocked ? 'The sensor sets the field of view in Instrument mode' : undefined}
        oninput={(e) => { fov = Number(e.currentTarget.value); setFov(fov); }} />
      <span class="ui-readout min-w-7 text-right text-text-secondary">{Math.round(fov)}&deg;</span>
    </label>
    <button class="self-start text-metadata text-text-muted underline hover:text-text-primary disabled:no-underline disabled:opacity-40" disabled={vs.cameraMode === 'free-orbit' && !tracked && !vs.lookAtBodyName} onclick={resetCamera} title="Back to free orbit, releasing look-at">Reset camera</button>
  </section>

  <Separator class="my-1" />

  <!-- Less frequent controls, collapsed until wanted -->
  <details class="px-3 py-1" bind:open={viewsOpen}>
    <summary class="ui-section-label cursor-pointer select-none">Views and movement</summary>
    <!-- Mounted only while open: its availability checks resolve views against the clock. -->
    {#if viewsOpen}<CameraControls />{/if}
  </details>

  {#if viewpoints.length > 0}
    <Separator class="my-1" />
    <details class="px-3 py-1">
      <summary class="ui-section-label cursor-pointer select-none">Saved views</summary>
      <select class="{select} my-1" aria-label="Viewpoint" bind:value={selectedViewpoint}
        onchange={() => { if (selectedViewpoint) applyViewpoint(selectedViewpoint, { animate: true }); }}>
        <option value="">-- select --</option>
        {#each viewpoints as vp (vp.name)}<option value={vp.name}>{vp.name}</option>{/each}
      </select>
      <div class="grid grid-cols-3 gap-1">
        <button class={btn} title="Save current view to session" aria-label="Save current view" onclick={() => {
          vpCounter++; const name = `Saved ${vpCounter}`;
          presentationControl.saveBookmark(name); refreshViewpoints(); selectedViewpoint = name;
        }}><Save size={12} /></button>
        <button class={btn} title="Download current view as JSON" aria-label="Download view" onclick={() => { const r = getRenderer(); if (r) exportCameraView(r); }}><Download size={12} /></button>
        <button class={btn} title="Load view from JSON file" aria-label="Load view" onclick={async () => { const r = getRenderer(); if (!r) return; await importCameraViewFromFile(r); refreshViewpoints(); }}><Upload size={12} /></button>
      </div>
    </details>
  {/if}
</InstrumentPanel>

<style>
  .helper { margin: 3px 0 0; font-size: var(--text-metadata); line-height: 1.35; color: var(--color-text-muted); }
  .fov-slider { height: 16px; appearance: none; background: transparent; cursor: pointer; }
  .fov-slider:disabled { opacity: 0.4; cursor: not-allowed; }
  .fov-slider::-webkit-slider-runnable-track { height: 3px; border-radius: 2px; background: var(--color-border-strong); }
  .fov-slider::-webkit-slider-thumb { width: 10px; height: 10px; margin-top: -3.5px; appearance: none; border: 1px solid var(--color-border-strong); border-radius: 50%; background: var(--color-text-secondary); }
  .fov-slider::-moz-range-track { height: 3px; border-radius: 2px; background: var(--color-border-strong); }
  .fov-slider::-moz-range-thumb { width: 10px; height: 10px; border: 1px solid var(--color-border-strong); border-radius: 50%; background: var(--color-text-secondary); }
</style>
