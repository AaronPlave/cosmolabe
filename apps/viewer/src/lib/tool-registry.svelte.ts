/**
 * Where every tool is found, and what choosing it does (#341).
 *
 * One list feeds the rail's flyouts, its pins, the phone's Tools sheet, search
 * and the keyboard, so a tool added here is discoverable everywhere without a
 * permanent icon. The panels themselves stay in `shell.svelte.ts`; this module
 * adds the entries that are not panels (the probe, a profile, a view link) and
 * the two ways of pressing any of them:
 *
 * - `toggleEntry` opens, restores or puts away. Every ordinary control for a tool
 *   uses it: pins, rows in the expanded rail and in a category's flyout, shortcuts.
 *   `I` alone opens, as it always has.
 * - `openEntry` opens, restores or raises, and never closes. It is for whatever
 *   takes someone to a tool: the list of open tools, search results, links from the
 *   inspector and the phone's Tools sheet.
 */
import { tick } from 'svelte';
import {
  Compass, ChartSpline, Telescope, Mountain, Bookmark, Ellipsis, ChartLine, Crosshair, Info, Link, Keyboard,
} from 'lucide-svelte';
import {
  shell, clearFloatsOf, restoreFloats, toolDef, toolState, openTool, closeTool, toggleTool, isToolOpen, isToolAvailable, setTimelineDepth,
  type IconComponent, type ToolId, type ToolState,
} from './shell.svelte';
import { vs, getRenderer, openBodyInfo, closeBodyInfo, bodyInfoVisible, toggleBodyInfo, setProbeActive } from './viewer-state.svelte';
import { shareBlocked, shareView } from './share-link.svelte';
import { loadPrefs, savePrefs } from './persistence';
import { shortcutFor } from './keymap';
import { resettable } from './session.svelte';
import { viewerLog } from './viewer-log.svelte';
import { workspace } from './workspace.svelte';

export const CATEGORIES = [
  { id: 'explore', label: 'Explore', icon: Compass },
  { id: 'analyze', label: 'Analyze', icon: ChartSpline },
  { id: 'observe', label: 'Observe', icon: Telescope },
  { id: 'surface', label: 'Surface', icon: Mountain },
  { id: 'views', label: 'Views', icon: Bookmark },
  { id: 'more', label: 'More', icon: Ellipsis },
] as const;

export type CategoryId = (typeof CATEGORIES)[number]['id'];

/** What a flyout can list: a category, or whatever is open now. */
export type LauncherId = CategoryId | 'open';

/**
 * - `hidden`: this deployment or host does not have it, so it is not mentioned.
 * - `absent`: the open catalog has nothing for it. Listed with the reason, so
 *   its absence is explained, but not kept on the rail.
 * - `blocked`: not at this moment. Shown in place everywhere, with the reason.
 */
export type Availability =
  | { state: 'ready' }
  | { state: 'hidden' }
  | { state: 'absent' | 'blocked'; reason: string };

export interface ToolEntry {
  id: string;
  /** `direct` has its own place on the rail, and no pin. */
  category: CategoryId | 'direct';
  label: string;
  /** For the narrow places: a labeled rail, the phone's bar. Part of `label`. */
  short: string;
  description: string;
  icon: IconComponent;
  /** `keymap.ts` id. */
  binding?: string;
  availability: () => Availability;
  /** Absent for an action, which has nothing to be open. */
  state?: () => ToolState;
  /** What "showing" means for this entry, where the word itself would be wrong. */
  showingText?: string;
  open: () => void;
  toggle?: () => void;
  close?: () => void;
  /** Opens a surface that takes focus itself, so the launcher must not take it back. */
  takesFocus?: boolean;
}

const READY: Availability = { state: 'ready' };
const HIDDEN: Availability = { state: 'hidden' };

/** Tool panels, the inspector and the probe go together when a host turns panels off. */
const needsPanels = (): Availability => (workspace.ui.analysisPanels ? READY : HIDDEN);

/**
 * As `needsPanels`, and absent where the open catalog has nothing for it. `has`
 * reads what the catalog declares, never what has loaded: a streamed scene has an
 * instrument before it has the instrument's pointing, and that is not absence.
 */
function whereCatalogHas(has: () => boolean, reason: string): Availability {
  if (!workspace.ui.analysisPanels) return HIDDEN;
  return !vs.sceneLoaded || has() ? READY : { state: 'absent', reason };
}

function panel(
  id: ToolId, category: ToolEntry['category'], description: string,
  more: Partial<Pick<ToolEntry, 'short' | 'binding' | 'availability' | 'open'>> = {},
): ToolEntry {
  const def = toolDef(id);
  const open = more.open ?? (() => openTool(id));
  return {
    id, category, description, label: def.label, icon: def.icon, short: def.label, availability: needsPanels,
    ...more,
    state: () => toolState(id),
    open,
    toggle: () => (isToolOpen(id) ? toggleTool(id) : open()),
    close: () => closeTool(id),
  };
}

export const ENTRIES: readonly ToolEntry[] = [
  panel('catalog', 'explore', 'Objects in the open catalog', { binding: 'tool:catalog' }),
  panel('navigate', 'explore', 'Go to a place or coordinates'),
  panel('camera', 'explore', 'Mode, tracking and field of view'),
  {
    id: 'info', category: 'explore', label: 'Body info', short: 'Info', icon: Info,
    description: 'Readouts for the selected body',
    availability: needsPanels,
    state: () => (!vs.bodyInfoOpen ? 'closed' : bodyInfoVisible() ? 'showing' : 'minimized'),
    // Already open, it follows the selection as it is, even when that is nothing.
    open: () => (vs.bodyInfoOpen ? openBodyInfo(vs.selectedBodyName) : openBodyInfo()),
    toggle: toggleBodyInfo,
    close: closeBodyInfo,
  },

  panel('events', 'analyze', 'Find approaches and occultations'),
  panel('measure', 'analyze', 'Distances, angles and axes'),
  {
    id: 'probe', category: 'analyze', label: 'Probe point', short: 'Probe', icon: Crosshair,
    description: 'Click a surface to read it',
    binding: 'probe:toggle',
    availability: needsPanels,
    state: () => (vs.probeActive ? 'showing' : 'closed'),
    showingText: 'On: click a surface',
    open: () => setProbeActive(true),
    toggle: () => setProbeActive(!vs.probeActive),
    close: () => setProbeActive(false),
  },
  {
    id: 'profile', category: 'analyze', label: 'Timeline profile', short: 'Profile', icon: ChartLine,
    description: 'Plot a value along the timeline',
    availability: () => (workspace.ui.timeline ? READY : HIDDEN),
    takesFocus: true,
    open: () => {
      setTimelineDepth('expanded');
      // The form's button exists only once the timeline has expanded.
      void tick().then(() => { shell.profileFormOpen = true; });
    },
  },

  panel('observations', 'observe', 'Search archives, show footprints', {
    availability: () => {
      if (!workspace.ui.analysisPanels || !workspace.ui.observationBrowser) return HIDDEN;
      return isToolAvailable('observations') ? READY : { state: 'absent', reason: 'None in this catalog' };
    },
    open: () => {
      // The inspector opens it filtered to a body; from here it lists them all.
      if (!isToolOpen('observations')) shell.observationTarget = null;
      openTool('observations');
    },
  }),
  panel('instrument', 'observe', 'See through a sensor', {
    short: 'Instrument', binding: 'instr:open',
    availability: () => whereCatalogHas(() => vs.bodies.some((b) => b.role === 'instrument') || !!getRenderer()?.getSensorNames().length, 'No instruments in this catalog'),
  }),

  panel('layers', 'surface', 'Imagery, places and drawings', { short: 'Layers' }),
  panel('planner', 'surface', 'Plan surface data builds', {
    short: 'Planner',
    availability: () => whereCatalogHas(() => vs.bodies.some((b) => getRenderer()?.getBodyMesh(b.name)?.body.geometryType === 'Globe'), 'No globe in this catalog'),
  }),

  {
    id: 'link', category: 'views', label: 'Copy view link', short: 'Link', icon: Link,
    description: 'Share this camera and time',
    // A view link addresses this viewer's page; an embedding host's page is not one.
    availability: () => {
      if (workspace.embedded) return HIDDEN;
      const reason = shareBlocked();
      return reason ? { state: 'blocked', reason } : READY;
    },
    open: () => { void shareView(); },
  },
  {
    // Lives in the Camera panel until saved views have their own (#223).
    id: 'views', category: 'views', label: 'Saved views', short: 'Views', icon: Bookmark,
    description: 'Return to a saved or catalog view',
    availability: needsPanels,
    open: () => { shell.savedViewsOpen = true; openTool('camera'); },
  },

  panel('display', 'direct', 'Labels, trajectories and lighting'),

  panel('ask', 'more', 'Control the viewer in words', {
    short: 'Ask',
    availability: () => (workspace.ui.analysisPanels && isToolAvailable('ask') ? READY : HIDDEN),
  }),
  panel('script', 'more', 'Write and run viewer actions', { binding: 'tool:script' }),
  panel('debug', 'more', 'Log, faults and performance'),
  {
    id: 'keys', category: 'more', label: 'Keyboard shortcuts', short: 'Shortcuts', icon: Keyboard,
    description: 'Every key, by group',
    binding: 'help:toggle',
    // Nothing to list where the host has turned the keys off.
    availability: () => (workspace.ui.shortcuts ? READY : HIDDEN),
    takesFocus: true,
    open: () => { void tick().then(() => { shell.shortcutsOpen = true; }); },
    toggle: () => { shell.shortcutsOpen = !shell.shortcutsOpen; },
  },
];

export function entry(id: string): ToolEntry {
  const found = ENTRIES.find((e) => e.id === id);
  if (!found) throw new Error(`unknown tool entry: ${id}`);
  return found;
}

export function shortcutOf(e: ToolEntry): string | undefined {
  return e.binding ? shortcutFor(e.binding) : undefined;
}

export function stateOf(e: ToolEntry): ToolState {
  return e.state?.() ?? 'closed';
}

/** Why an entry that is listed cannot be used, or null. */
export function reasonOf(e: ToolEntry): string | null {
  const a = e.availability();
  return 'reason' in a ? a.reason : null;
}

export function isFaulted(e: ToolEntry): boolean {
  return e.id === 'debug' && viewerLog.activeFaultId !== null;
}

/** The line under an entry's name: why not, what is wrong, where it is, or what it does. */
export function statusOf(e: ToolEntry): string {
  const reason = reasonOf(e);
  if (reason) return reason;
  if (isFaulted(e)) return 'A fault is active';
  const state = stateOf(e);
  if (state === 'showing') return e.showingText ?? 'Showing';
  if (state === 'minimized') return 'Minimized';
  return e.description;
}

export function entriesIn(category: ToolEntry['category']): ToolEntry[] {
  return ENTRIES.filter((e) => e.category === category && e.availability().state !== 'hidden');
}

/** Open, restore or raise. Never closes. */
export function openEntry(e: ToolEntry): void {
  if (e.availability().state !== 'ready') return;
  e.open();
}

/** As `openEntry`, except that a showing entry is put away. */
export function toggleEntry(e: ToolEntry): void {
  if (e.availability().state !== 'ready') return;
  (e.toggle ?? e.open)();
}

// ── Pins ──

export const DEFAULT_PINS: readonly string[] = ['catalog', 'events', 'measure'];

/** The expanded rail starts as a short list of groups, with the first one open. */
export const DEFAULT_FOLDED: readonly string[] = CATEGORIES.map((c) => c.id).filter((id) => id !== 'explore');

export const rail = $state({
  /** Ids as stored: one this build or catalog does not have is kept, not shown. */
  pins: [...DEFAULT_PINS] as string[],
  /** Names and groups beside the icons, instead of flyouts. */
  expanded: false,
  /** Groups folded in the expanded rail: `DEFAULT_FOLDED` until the user folds or opens one. */
  folded: [] as string[],
});
resettable(rail);

/** Read the stored rail. Called as the workspace mounts, so a remount sees the last choice. */
export function loadRail(): void {
  const { pinnedTools, railExpanded, railFoldedGroups } = loadPrefs();
  rail.pins = Array.isArray(pinnedTools)
    ? [...new Set(pinnedTools.filter((id) => typeof id === 'string'))]
    : [...DEFAULT_PINS];
  rail.expanded = railExpanded === true;
  // An empty list is a choice too: every group open.
  rail.folded = Array.isArray(railFoldedGroups) ? railFoldedGroups.filter((id) => typeof id === 'string') : [...DEFAULT_FOLDED];
}

export function isPinned(id: string): boolean {
  return rail.pins.includes(id);
}

export function togglePin(id: string): void {
  rail.pins = isPinned(id) ? rail.pins.filter((p) => p !== id) : [...rail.pins, id];
  savePrefs({ pinnedTools: [...rail.pins] });
}

export function pinsAreDefault(): boolean {
  return rail.pins.length === DEFAULT_PINS.length && DEFAULT_PINS.every(isPinned);
}

export function resetPins(): void {
  rail.pins = [...DEFAULT_PINS];
  savePrefs({ pinnedTools: null });
}

export function setRailExpanded(on: boolean): void {
  rail.expanded = on;
  shell.launcher = null;
  const viewport = { width: workspace.width, height: workspace.height };
  // Looking at the list is not a reason to rearrange the workspace, so what had to
  // move out of its way goes back.
  if (viewport.width > 0) {
    if (on) clearFloatsOf(railWidth(true, shell.coarsePointer), viewport);
    else restoreFloats(viewport);
  }
  savePrefs({ railExpanded: on });
}

export function toggleGroup(id: string): void {
  rail.folded = rail.folded.includes(id) ? rail.folded.filter((g) => g !== id) : [...rail.folded, id];
  savePrefs({ railFoldedGroups: [...rail.folded] });
}

/** Every open tool, showing or put away, in registry order. */
export function openEntries(): ToolEntry[] {
  return ENTRIES.filter((e) => e.availability().state !== 'hidden' && stateOf(e) !== 'closed');
}

/** Pins in registry order, so pinning one never moves another past it. */
export function pinnedEntries(): ToolEntry[] {
  return ENTRIES.filter((e) => {
    if (e.category === 'direct' || !isPinned(e.id)) return false;
    const { state } = e.availability();
    return state === 'ready' || state === 'blocked';
  });
}

// ── Rail geometry ──

export const RAIL_GAP = 2;
export const RAIL_PADDING = 10;
/** A rule and the gap after it. */
export const RAIL_RULE = 11 + RAIL_GAP;

/** Room for the longest name in full, its shortcut and its pin. */
export const RAIL_EXPANDED_WIDTH = 240;
/** A finger cannot hover for a row's buttons, so there they have room of their own. */
export const RAIL_EXPANDED_TOUCH_WIDTH = 288;

export function railWidth(expanded: boolean, coarse: boolean): number {
  if (expanded) return coarse ? RAIL_EXPANDED_TOUCH_WIDTH : RAIL_EXPANDED_WIDTH;
  return coarse ? 58 : 50;
}

/** One rule, between what acts at once and the categories. */
const used = (buttons: number, button: number) => 2 * RAIL_PADDING + buttons * (button + RAIL_GAP) + RAIL_RULE;

/**
 * How tall a button is in a rail of `height` that must show `fixed` of them.
 * A short window gets smaller ones rather than a rail that scrolls; a finger
 * keeps its 44 px, because a screen that short uses the phone layout instead.
 */
export function railButton(height: number, fixed: number, coarse: boolean): number {
  if (coarse) return 44;
  return [36, 32, 28].find((size) => used(fixed, size) <= height) ?? 26;
}

/**
 * How many pins a rail of `height` has room for after its fixed buttons. The rest
 * are left off rather than clipped: each is still in its category.
 */
export function pinsThatFit(height: number, button: number, fixed: number): number {
  return Math.max(0, Math.floor((height - used(fixed, button) - RAIL_RULE) / (button + RAIL_GAP)));
}
