/**
 * Command registry — all actions accessible via the command palette.
 * Combines built-in commands with plugin-contributed commands.
 */
import type { UniverseRenderer } from '@cosmolabe/three';
import {
  vs, bodyChoices, togglePlay, reverse, faster, slower, stepForward, stepBackward,
  setDisplayOption, setObservationDisplay, cycleCamera, flyToTracked, frameBody, stopFlight, resetCamera, getRenderer,
  clearProbePin, navigateToSurfacePoint, showNextInstrument, applyViewPreset,
} from './viewer-state.svelte';
import { exportCameraView, importCameraViewFromFile } from './camera-view-io';
import { shell } from './shell.svelte';
import { CATEGORIES, ENTRIES, entry, openEntry, shortcutOf, stateOf, toggleEntry } from './tool-registry.svelte';
import { workspace } from './workspace.svelte';
import { getUniverse } from './loader';
import { showReference } from './spatial-measurements.svelte';
import { shortcutFor } from './keymap';
import { recordViewerLog } from './viewer-log.svelte';
import { geo, clearGeographicSelection, findFeature, goToFeature } from './geographic-layers.svelte';
import { drawBody, startDrawing } from './geographic-editing.svelte';
import { geographicFeatureName } from '@cosmolabe/core';
import { observationProjectionControl } from './observation-projection-control';

export interface Command {
  id: string;
  label: string;
  shortcut?: string;
  category: string;
  /** Where else it is found, shown beside the label. */
  hint?: string;
  /** Matched by search as well as the label. */
  keywords?: string;
  execute: (renderer: UniverseRenderer) => void;
}

/** Whether a search for `query` (lower case, trimmed) finds `command`. */
export function matchesCommand(command: Command, query: string): boolean {
  if (command.label.toLowerCase().includes(query)) return true;
  // Short queries match labels only: "in" is in most descriptions.
  return query.length > 2 && !!command.keywords?.toLowerCase().includes(query);
}

const r0 = getRenderer;

const usable = (id: string) => entry(id).availability().state === 'ready';

/**
 * Every tool the rail, its flyouts and the Tools sheet offer, from the same
 * registry. Choosing one opens, restores or raises it, and never closes it; the
 * probe, a mode, says so when a press will end it.
 */
export function getToolCommands(): Command[] {
  return ENTRIES.filter(e => e.availability().state === 'ready').map((e): Command => {
    const ending = e.id === 'probe' && stateOf(e) === 'showing';
    const category = CATEGORIES.find(c => c.id === e.category);
    return {
      id: `tool:${e.id}`,
      label: ending ? 'Stop probing' : e.label,
      hint: category?.label,
      keywords: `${e.description} ${category?.label ?? ''}`,
      shortcut: shortcutOf(e),
      category: 'Tools',
      execute: () => (ending ? toggleEntry(e) : openEntry(e)),
    };
  });
}

/** Built-in commands */
function getBuiltinCommands(): Command[] {
  const center = vs.trackedBodyName ?? vs.selectedBodyName;
  return [
    // Catalog
    ...(workspace.ui.catalogBrowser ? [{ id: 'catalog:open', label: 'Open catalog…', shortcut: shortcutFor('catalog:open'), category: 'Catalog', execute: () => { shell.catalogBrowserOpen = true; } }] : []),

    ...getToolCommands(),

    // Time
    { id: 'time:play', label: vs.playing ? 'Pause' : 'Play', shortcut: shortcutFor('time:play'), category: 'Time', execute: () => togglePlay() },
    { id: 'time:reverse', label: 'Reverse', shortcut: shortcutFor('time:reverse'), category: 'Time', execute: () => reverse() },
    { id: 'time:faster', label: 'Faster', shortcut: shortcutFor('time:faster'), category: 'Time', execute: () => faster() },
    { id: 'time:slower', label: 'Slower', shortcut: shortcutFor('time:slower'), category: 'Time', execute: () => slower() },
    { id: 'time:step-fwd', label: 'Step forward', shortcut: shortcutFor('time:step-fwd'), category: 'Time', execute: () => stepForward() },
    { id: 'time:step-back', label: 'Step backward', shortcut: shortcutFor('time:step-back'), category: 'Time', execute: () => stepBackward() },

    // Camera
    { id: 'cam:fly-to', label: 'Fly to tracked body', shortcut: shortcutFor('cam:fly-to'), category: 'Camera', execute: () => flyToTracked() },
    { id: 'cam:fly-overview', label: 'Fly to tracked body via overview', category: 'Camera', execute: () => flyToTracked('overview') },
    { id: 'cam:frame', label: 'Frame tracked body', category: 'Camera', execute: () => frameBody() },
    ...(center ? (['top', 'sun', 'velocity'] as const).filter(preset => applyViewPreset(preset, center, { place: false }).ok).map(preset => ({
      id: `cam:preset:${preset}`,
      label: `${preset[0].toUpperCase()}${preset.slice(1)} view of ${center}`,
      category: 'Camera',
      execute: () => { const r = applyViewPreset(preset, center); if (!r.ok) recordViewerLog('warning', 'Camera view', `${preset} view of ${center} unavailable: ${r.reason}`); },
    })) : []),
    // These two are a panel's own actions, so they are offered where the panel is.
    ...(usable('navigate') ? [{ id: 'cam:go-to-coordinates', label: 'Go to coordinates…', category: 'Camera', execute: () => { vs.navigateMode = 'coordinates'; openEntry(entry('navigate')); } }] : []),
    ...(vs.flight ? [{ id: 'cam:stop-flight', label: 'Stop camera flight', shortcut: shortcutFor('cam:escape'), category: 'Camera', execute: () => stopFlight() }] : []),
    { id: 'cam:cycle', label: 'Cycle camera mode', shortcut: shortcutFor('cam:cycle'), category: 'Camera', execute: () => cycleCamera() },
    { id: 'cam:reset', label: 'Reset to Free Orbit', shortcut: shortcutFor('cam:escape'), category: 'Camera', execute: () => resetCamera() },
    { id: 'cam:export', label: 'Export camera view (download JSON)', category: 'Camera', execute: (r) => exportCameraView(r) },
    { id: 'cam:import', label: 'Import camera view (from file)', category: 'Camera', execute: (r) => { void importCameraViewFromFile(r); } },

    // Display
    { id: 'disp:traj', label: vs.showTrajectories ? 'Hide trajectories' : 'Show trajectories', shortcut: shortcutFor('disp:traj'), category: 'Display', execute: () => setDisplayOption('trajectories', !vs.showTrajectories) },
    { id: 'disp:labels', label: vs.showLabels ? 'Hide labels' : 'Show labels', shortcut: shortcutFor('disp:labels'), category: 'Display', execute: () => setDisplayOption('labels', !vs.showLabels) },
    { id: 'disp:grid', label: vs.showGrid ? 'Hide grid' : 'Show grid', shortcut: shortcutFor('disp:grid'), category: 'Display', execute: () => setDisplayOption('grid', !vs.showGrid) },
    { id: 'disp:axes', label: vs.showAxes ? 'Hide axes' : 'Show axes', shortcut: shortcutFor('disp:axes'), category: 'Display', execute: () => setDisplayOption('axes', !vs.showAxes) },

    // Observations are contextual (shown while active, or when selected); this
    // keeps every one up to the clock instead — the pin-everything path.
    { id: 'disp:observations-all', label: r0()?.getObservationsVisualizer().showingAll ? 'Show only active observations' : 'Show all observations', category: 'Display', execute: (r) => {
      const v = r.getObservationsVisualizer();
      setObservationDisplay({ accumulate: !v.showingAll });
    }},

    // Developer stopgap until #408's observation browser: one contextual action for the selected
    // exposure's declared image product (#150), never one entry per image in the archive.
    ...observationProjectionControl.listObservationImages().filter(i => i.observation === vs.selectedObservation?.name
      && i.recordId === vs.selectedObservation.exposure?.recordId).map((i): Command => {
      const name = i.productId ?? i.recordId;
      return i.projected
        ? { id: `obs:image:${i.projectionId}`, label: `Remove image ${name} from ${i.target}`, category: 'Display', execute: () => { observationProjectionControl.removeObservationProjection(i.projectionId); } }
        : { id: `obs:image:${i.projectionId}`, label: `Project ${i.provenance ?? ''} image ${name} onto ${i.target}`.replace('  ', ' '), category: 'Display', execute: () => {
          try {
            const p = observationProjectionControl.showObservationImage(i.observation, i.recordId);
            recordViewerLog('info', 'observations', `Projected ${name} (${p.state}); shown while the clock is inside its observation`);
          } catch (e) { recordViewerLog('error', 'observations', `Could not project ${name}: ${e instanceof Error ? e.message : String(e)}`); }
        } };
    }),

    // Inspect
    ...(vs.probePin ? [
      { id: 'probe:clear', label: 'Clear probed point', category: 'Inspect', execute: () => clearProbePin() },
      ...(vs.probePin ? [{ id: 'probe:fly', label: 'Fly to probed point', category: 'Camera', execute: () => { if (vs.probePin) navigateToSurfacePoint(vs.probePin, { animate: true, from: 'pin', verb: 'frame' }); } }] : []),
    ] : []),

    // Surface layers
    ...(drawBody() ? [
      { id: 'draw:polygon', label: `Draw a polygon on ${drawBody()}`, category: 'Inspect', execute: () => startDrawing('polygon') },
      { id: 'draw:path', label: `Draw a path on ${drawBody()}`, category: 'Inspect', execute: () => startDrawing('line') },
      { id: 'draw:point', label: `Place a point on ${drawBody()}`, category: 'Inspect', execute: () => startDrawing('point') },
    ] : []),
    ...geographicSelectionCommands(),

    // Instrument
    // Sensor cycling is an explicit palette action, separate from open/focus.
    ...(usable('instrument') ? [{ id: 'instr:cycle', label: 'Next instrument sensor', category: 'Display', execute: () => showNextInstrument() }] : []),
  ];
}

/** Actions on the selected geographic feature, named after it. */
function geographicSelectionCommands(): Command[] {
  const found = findFeature(geo.selected);
  if (!found || !geo.selected) return [];
  const ref = geo.selected;
  const name = geographicFeatureName(found.feature);
  return [
    { id: 'layers:fly', label: `Fly to ${name}`, category: 'Inspect', execute: () => { goToFeature(ref); } },
    { id: 'layers:frame', label: `Frame ${name}`, category: 'Inspect', execute: () => { goToFeature(ref, { cut: true }); } },
    { id: 'layers:deselect', label: 'Clear surface feature selection', shortcut: 'Esc', category: 'Inspect', execute: () => { clearGeographicSelection(); } },
  ];
}

/** Reference geometry for the tracked body, through the same items the Measurements tool edits. */
function getReferenceCommands(): Command[] {
  const name = vs.trackedBodyName;
  const universe = getUniverse();
  const body = name ? universe?.getBody(name) : undefined;
  if (!name || !universe || !body) return [];
  const commands: Command[] = [
    { id: 'ref:velocity', label: `Show velocity of ${name}`, category: 'Analysis', execute: () => { showReference({ kind: 'velocity', object: name }); } },
  ];
  if (name !== 'Sun' && universe.getBody('Sun')) {
    commands.push({ id: 'ref:sun', label: `Show Sun direction from ${name}`, category: 'Analysis', execute: () => { showReference({ kind: 'sunDirection', object: name }); } });
  }
  if (body.rotation) {
    commands.push({ id: 'ref:axes', label: `Show body axes of ${name}`, category: 'Analysis', execute: () => { showReference({ kind: 'bodyAxes', object: name }); } });
  }
  return commands;
}

/** Collect plugin-contributed commands */
function getPluginCommands(): Command[] {
  const r = getRenderer();
  if (!r) return [];
  const ctx = r.getContext();
  const cmds: Command[] = [];

  for (const plugin of r.getPlugins()) {
    if (!plugin.ui?.commands) continue;
    for (const pc of plugin.ui.commands) {
      if (pc.enabled && !pc.enabled(ctx)) continue;
      cmds.push({
        id: `plugin:${pc.id}`,
        label: pc.label,
        shortcut: pc.shortcut,
        category: pc.category ?? 'Plugin',
        execute: () => pc.execute(ctx),
      });
    }
  }
  return cmds;
}

/** All commands (built-in + plugin) */
export function getCommands(): Command[] {
  const viewpoints: Command[] = (getRenderer()?.cameraController.getViewpoints() ?? []).map(v => ({
    id: `viewpoint:${v.name}`, label: v.name, category: 'Viewpoints',
    execute: r => { r.applyNamedViewpoint(v.name, { animate: true }); },
  }));
  return [...getBuiltinCommands(), ...viewpoints, ...getReferenceCommands(), ...getPluginCommands()];
}

/** All command categories (for palette grouping) */
export function getCommandCategories(): string[] {
  const cats = new Set(getCommands().map(c => c.category));
  // Ensure standard categories come first
  const ordered = ['Time', 'Camera', 'Display'];
  for (const c of cats) {
    if (!ordered.includes(c)) ordered.push(c);
  }
  return ordered.filter(c => cats.has(c));
}

/** Get body names for palette search */
export function getBodyCommands(): { name: string; category?: string }[] {
  return bodyChoices().map(b => ({ name: b.name, category: b.classification }));
}
