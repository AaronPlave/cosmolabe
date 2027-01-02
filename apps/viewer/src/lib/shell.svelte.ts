/**
 * Shell state — which contextual tool surfaces are open, where they are, and
 * how much of themselves they are currently showing.
 *
 * This is the state half of Cosmolabe's 3D-first workspace (#59): the scene is
 * the continuous base layer, and everything here describes instruments that
 * overlay it. It deliberately holds no scene state — time, selection, display
 * options and the rest stay in `viewer-state.svelte.ts`, and the shell reads
 * them like any other consumer.
 *
 * Two ideas carry most of the weight:
 *
 * - **A panel's place is not fixed.** Panels open into a dock, and the dock is
 *   a default rather than an address: drag one by its header and it floats,
 *   where it can be moved and resized. This is not a window manager — there is
 *   no z-order to manage, no tiling, no persistence — it is a rectangle and two
 *   constraints (`panel-geometry.ts`).
 * - **Minimized is not closed.** An instrument you want out of the way keeps
 *   its search, its selection and its form; only its body is hidden. Closing is
 *   the separate, destructive act.
 * - **The user's attention has an order.** `panelOrder` records which panel was
 *   touched most recently. It answers two questions with one list: which
 *   floating panel draws on top, and which surface Escape dismisses.
 */
import { Globe, Radar, Images, Settings, Bug, Ruler, Terminal, Layers, LandPlot, MapPin, Aperture, MessageCircleQuestionMark, Camera } from 'lucide-svelte';
import { clampFloat, type FloatRect, type Viewport } from './panel-geometry';
import { resettable } from './session.svelte';

/**
 * What a rail icon is. Taken from a concrete icon rather than written as
 * `Component`, because lucide-svelte still ships legacy class components and
 * the two signatures are not assignable.
 */
export type IconComponent = typeof Globe;

/**
 * The contextual tool surfaces the rail can open.
 *
 * There is no `measure` tool any more: its time-series charts are timeline
 * profile rows (#65), its close-approach list is the event finder's, and the
 * live two-body readout is each profile row's value at the playhead. #57's
 * interactive measurement returns as its own tool rather than as a second
 * analysis entry point beside the timeline.
 */
export const TOOL_IDS = ['catalog', 'navigate', 'layers', 'planner', 'camera', 'events', 'observations', 'measure', 'instrument', 'ask', 'script', 'display', 'debug'] as const;

export type ToolId = (typeof TOOL_IDS)[number];

export function isToolId(value: string): value is ToolId {
  return (TOOL_IDS as readonly string[]).includes(value);
}

/**
 * Everything that can be a panel, which is not the same as everything the rail
 * opens: the body info panel follows the selection and the surface-pick readout
 * follows a click, so neither is a tool, but both are instruments the user
 * should be able to move and minimize like any other.
 */
export const PANEL_KEYS = [...TOOL_IDS, 'info', 'probe'] as const;

export type PanelKey = (typeof PANEL_KEYS)[number];

/**
 * How a surface presents itself.
 *
 * `panel` is the default and the one #59 asks new analysis features to use. The
 * The union leaves room for genuinely transient surfaces, but every current
 * tool is a panel: consistent chrome and placement are more valuable than the
 * catalog and display settings keeping their legacy drawer/menu shells.
 */
export type ToolPresentation = 'panel' | 'drawer' | 'menu';

export interface ToolDef {
  id: ToolId;
  label: string;
  icon: IconComponent;
  presentation: ToolPresentation;
  /** Which dock a `panel` surface opens into, before the user moves it. */
  dock: 'left' | 'right';
  /** Panel width in px at the desktop layout; ignored when compact. */
  width: number;
  /**
   * Offered only when something enables it (`enableTool`): the Ask prompt
   * exists only where a deployment or host configured a model.
   */
  optional?: boolean;
}

/**
 * Tool surfaces and their placement. Keyboard bindings live in `keymap.ts`;
 * where each one is found (category, pins, search) lives in
 * `tool-registry.svelte.ts`. This table owns only the panels themselves.
 */
export const TOOLS: readonly ToolDef[] = [
  // The bodies of the open catalog. Named for what it lists: "catalog" is what
  // Open catalog replaces.
  { id: 'catalog', label: 'Bodies',  icon: Globe,    presentation: 'panel',  dock: 'left',  width: 300 },
  // A place on a body by latitude and longitude (#190). A panel, not a
  // dialog: it stays beside the scene for trying the next place or view.
  { id: 'navigate', label: 'Navigate', icon: MapPin,  presentation: 'panel',  dock: 'left',  width: 288 },
  // Imagery and vector layers per body, in one place (#198).
  { id: 'layers',  label: 'Surface layers', icon: Layers, presentation: 'panel', dock: 'left', width: 340 },
  // Authoring surface data plans (#250): opt-in, never opened by default, and
  // separate from Surface layers, which keeps everyday visibility and styling.
  { id: 'planner', label: 'Surface planner', icon: LandPlot, presentation: 'panel', dock: 'left', width: 380 },
  // Camera state and controls (#224). Opening it changes nothing about the view; `M` still cycles modes.
  { id: 'camera', label: 'Camera', icon: Camera, presentation: 'panel', dock: 'right', width: 340 },
  { id: 'events',  label: 'Events',   icon: Radar,    presentation: 'panel',  dock: 'left',  width: 384 },
  { id: 'observations', label: 'Observations', icon: Images, presentation: 'panel', dock: 'left', width: 390, optional: true },
  { id: 'measure', label: 'Geometry', icon: Ruler, presentation: 'panel', dock: 'right', width: 344 },
  // The view from a physical instrument (#192): a second camera, not a
  // replacement for the main one, so it is a window like any other tool.
  { id: 'instrument', label: 'Instrument view', icon: Aperture, presentation: 'panel', dock: 'right', width: 440 },
  // Natural-language control (#311), only where a model is configured. Cmd/Ctrl-K
  // stays the command palette; Script remains the deterministic way to author
  // the same actions.
  { id: 'ask', label: 'Ask Cosmolabe', icon: MessageCircleQuestionMark, presentation: 'panel', dock: 'right', width: 360, optional: true },
  { id: 'script',  label: 'Script',   icon: Terminal, presentation: 'panel',  dock: 'right', width: 380 },
  { id: 'display', label: 'Display',  icon: Settings, presentation: 'panel',  dock: 'right', width: 240 },
  { id: 'debug',   label: 'Diagnostics', icon: Bug,   presentation: 'panel',  dock: 'right', width: 260 },
];

export function toolDef(id: ToolId): ToolDef {
  const def = TOOLS.find((t) => t.id === id);
  // Unreachable through `ToolId`, but `find` is typed as possibly-undefined and
  // a non-null assertion would hide a genuine mistake in a hand-written table.
  if (!def) throw new Error(`unknown tool: ${id}`);
  return def;
}

/** Per-panel placement, independent of whether the panel is currently open. */
export interface PanelRuntime {
  /** Showing its header only. The body's state is untouched. */
  minimized: boolean;
  /** Non-null once the user drags the panel out of its dock. */
  float: FloatRect | null;
  /**
   * Filling the workspace, for panels that offer it. A presentation over the
   * dock/float placement, not a replacement: collapsing returns the panel to
   * wherever it was.
   */
  expanded: boolean;
}

function seedPanels(): Record<PanelKey, PanelRuntime> {
  return Object.fromEntries(
    PANEL_KEYS.map((key) => [key, { minimized: false, float: null, expanded: false }]),
  ) as Record<PanelKey, PanelRuntime>;
}

/**
 * The shell's own reactive state. Same shape as `vs`: one `$state` object whose
 * properties are mutated, never reassigned.
 */
export const shell = $state({
  /**
   * Open surfaces, least-recently-opened first. The order is load-bearing
   * twice: it is the dock's stacking order, and its end is what Escape closes.
   */
  openTools: [] as ToolId[],

  /**
   * Placement for every panel, seeded up front so a panel never has to create
   * its own entry while rendering.
   */
  panels: seedPanels(),

  /**
   * Focus order, least-recently-touched first.
   *
   * Not the same list as `openTools`: it covers the selection-driven panels too,
   * it survives closing, and it moves when a panel is merely clicked. Opening a
   * panel is one way to reach the top of it; using one is the other.
   */
  panelOrder: [] as PanelKey[],

  /**
   * Which panels are currently rendered. A panel registers itself, so the shell
   * does not have to model why each one is on screen — the info panel follows
   * the selection and the pick readout follows a click, and neither condition
   * belongs here.
   *
   * Mounted is not the same as visible: a minimized panel still renders its
   * header.
   */
  mounted: Object.fromEntries(PANEL_KEYS.map((k) => [k, false])) as Record<PanelKey, boolean>,

  /**
   * `compact` is the phone/narrow presentation. It is a presentation switch over
   * the same state, not a separate feature model — #59's requirement, and what
   * keeps a second mobile-only code path from appearing.
   */
  layout: 'desktop' as 'desktop' | 'compact',

  /**
   * The one panel showing when compact.
   *
   * A phone has room for one instrument and the scene, and not for both plus a
   * stack of others: the first version scrolled every open panel into one tall
   * sheet, which buried the scene the shell exists to keep primary. Other open
   * tools stay open and keep their state; the rail switches between them.
   */
  activeSheet: null as PanelKey | null,

  /**
   * The keyboard-shortcut strip in the timeline dock. Chrome rather than an
   * analysis surface, so it is a flag here rather than a `ToolId` — it docks
   * nowhere and stacks with nothing.
   */
  shortcutsOpen: false,

  /**
   * The catalog browser overlay (issue #94). A flag here rather than local to
   * any one surface, since the home screen's Browse, the rail's folder
   * button, the command palette and the `O` shortcut all open it.
   */
  catalogBrowserOpen: false,

  /**
   * Progressive analysis depth on the timeline. `transport` is the minimal time
   * strip, event marks on its track included; `expanded` adds the secondary
   * transport, a lane per event query, and the continuous-profile rows (#65),
   * all on the same axis.
   */
  timelineDepth: 'transport' as 'transport' | 'expanded',

  /**
   * Measured height of the bottom chrome, in px — the timeline dock on desktop,
   * the combined timeline-and-rail dock when compact.
   *
   * Measured rather than declared because it is not a constant the shell gets to
   * pick: it grows with the expanded lane region, with the shortcut strip, and
   * at a phone width with a transport that wraps. The first version used rem
   * constants, and the wrapped transport promptly grew under the rail and
   * swallowed its clicks.
   */
  chromeBottom: 0,

  /**
   * Measured height of the compact sheet, in px; 0 when none shows. Tools
   * floating over the scene (the Draw bar) sit above it rather than over it.
   */
  sheetHeight: 0,

  /** Measured width of what is docked at each side, in px; 0 when nothing is. */
  dockWidth: { left: 0, right: 0 },
  /**
   * Room the docks leave along the top, in px, for the tracking readout where
   * there is not enough between them (`context-bar.ts`); otherwise 0.
   */
  contextStrip: 0,

  /** The body Observations was last opened for, or null for all of them. */
  observationTarget: null as string | null,
  /** Counts those requests, so asking again for the same body is still a request. */
  observationRequest: 0,

  /** The rail category whose flyout is open. One at a time. */
  launcher: null as string | null,

  /**
   * The phone's Tools sheet. It covers the active sheet rather than replacing
   * it: closing it hands back what was there, and choosing a tool closes it.
   */
  toolsSheetOpen: false,

  /** Zen mode: every surface is put out of sight, and none is closed. */
  zen: false,

  /**
   * Compact on its side (a phone in landscape): the sheet sits beside the scene
   * and the timeline and tools share one row, since height is what is short.
   */
  wide: false,

  /** The tool most recently opened, which the phone's last button names. */
  lastTool: 'catalog' as ToolId,

  /** The timeline's Add profile form, opened from its header or as a tool. */
  profileFormOpen: false,

  /** The Camera panel's Saved views section. */
  savedViewsOpen: false,

  /** The primary pointer is a finger, so targets are touch-sized at any width. */
  coarsePointer: false,

  /** Optional tools switched on for this session; see `ToolDef.optional`. */
  enabledTools: [] as ToolId[],
});
resettable(shell);

/** Offer an optional tool. */
export function enableTool(id: ToolId) {
  if (!shell.enabledTools.includes(id)) shell.enabledTools.push(id);
}

export function disableTool(id: ToolId) {
  closeTool(id);
  shell.enabledTools = shell.enabledTools.filter(tool => tool !== id);
}

/** Whether the rail, palette and shortcuts offer `id`. */
export function isToolAvailable(id: ToolId): boolean {
  return !toolDef(id).optional || shell.enabledTools.includes(id);
}

/** The tools this session offers, in table order. */
export function availableTools(): ToolDef[] {
  return TOOLS.filter((t) => isToolAvailable(t.id));
}

// ── Open / close ──

export function isToolOpen(id: ToolId): boolean {
  return shell.openTools.includes(id);
}

/** Opens `id`, or raises it to the top of the stack if already open. */
export function openTool(id: ToolId) {
  if (!isToolAvailable(id)) return;
  closeToolSilently(id);
  shell.openTools.push(id);
  shell.panels[id].minimized = false;
  raisePanel(id);
  shell.lastTool = id;
  shell.toolsSheetOpen = false;
  if (shell.layout === 'compact') shell.activeSheet = id;
}

function closeToolSilently(id: ToolId) {
  const i = shell.openTools.indexOf(id);
  if (i >= 0) shell.openTools.splice(i, 1);
}

/** Work that ends with a tool, registered by the module that owns it. */
const closeHandlers: { id: ToolId; end: () => void }[] = [];

/**
 * Run `end` whenever `id` closes, by any path — its button, Escape, the rail
 * or `closeAllTools`. Minimizing is not closing.
 */
export function onToolClose(id: ToolId, end: () => void) {
  closeHandlers.push({ id, end });
}

export function closeTool(id: ToolId) {
  const wasOpen = isToolOpen(id);
  closeToolSilently(id);
  if (wasOpen) for (const handler of closeHandlers) if (handler.id === id) handler.end();
  // Minimizing is a view state and closing resets it, so reopening a panel does
  // not hand it back collapsed. Its float rect survives: where the user put an
  // instrument is a preference, not a transient.
  shell.panels[id].minimized = false;
  shell.panels[id].expanded = false;
  if (shell.activeSheet === id) shell.activeSheet = lastOpenPanel();
}

function lastOpenPanel(): ToolId | null {
  for (let i = shell.openTools.length - 1; i >= 0; i--) {
    const id = shell.openTools[i];
    if (toolDef(id).presentation === 'panel' && !shell.panels[id].minimized) return id;
  }
  return null;
}

export type ToolState = 'closed' | 'showing' | 'minimized';

/**
 * Closed, showing, or open but put away. On a phone every open tool that is not
 * the sheet is put away.
 */
export function toolState(id: ToolId): ToolState {
  if (!isToolOpen(id)) return 'closed';
  if (isMinimized(id)) return 'minimized';
  if (shell.layout === 'compact' && shell.activeSheet !== id) return 'minimized';
  return 'showing';
}

/**
 * What a pin or a shortcut does (a flyout row or a search result only ever
 * opens: `tool-registry.svelte.ts`), which differs by layout because the layouts
 * answer different questions.
 *
 * Desktop asks "is this instrument on my workspace?" — so a second press closes
 * it, and a press on a minimized one brings it back rather than closing
 * something the user cannot currently see.
 *
 * Compact asks "which instrument am I looking at?" — so a press on the visible
 * one puts it away without losing it, and a press on any other switches to it.
 */
export function toggleTool(id: ToolId) {
  const runtime = shell.panels[id];
  if (!isToolOpen(id)) {
    openTool(id);
    return;
  }
  if (shell.layout === 'compact') {
    // Under the Tools sheet the active sheet is not what the user is looking at.
    if (shell.activeSheet === id && !shell.toolsSheetOpen) minimizePanel(id);
    else activateSheet(id);
    return;
  }
  if (runtime.minimized) {
    runtime.minimized = false;
    openTool(id); // raise
    return;
  }
  closeTool(id);
}

export function closeAllTools() {
  for (const id of [...shell.openTools]) closeTool(id);
  shell.openTools.length = 0;
  shell.activeSheet = null;
}

/** Open surfaces of one presentation, in the order they should be laid out. */
export function openToolsWith(presentation: ToolPresentation, dock?: 'left' | 'right'): ToolDef[] {
  return shell.openTools
    .map(toolDef)
    .filter((t) => t.presentation === presentation && (dock === undefined || t.dock === dock));
}

// ── Focus order ──

/**
 * Brings a panel to the front of the focus order. Called when a panel is
 * clicked or dragged, and when one is opened.
 */
export function raisePanel(key: PanelKey) {
  const i = shell.panelOrder.indexOf(key);
  // `i >= 0` guards the empty list, where `indexOf` and `length - 1` are both
  // -1 and the "already on top" test would swallow the first raise.
  if (i >= 0 && i === shell.panelOrder.length - 1) return; // on top; don't churn
  if (i >= 0) shell.panelOrder.splice(i, 1);
  shell.panelOrder.push(key);
}

/** Where a floating panel sits in the stack. */
export const FLOAT_Z_BASE = 16;

/**
 * A floating panel's `z-index`, from its place in the focus order.
 *
 * It orders panels among themselves only: they all sit in one layer
 * (`WorkspacePanels`), which is what keeps them under the rail and the menus.
 */
export function panelZIndex(key: PanelKey): number {
  const i = shell.panelOrder.indexOf(key);
  return FLOAT_Z_BASE + (i < 0 ? 0 : Math.min(i, PANEL_KEYS.length - 1));
}

/** An expanded panel is over every floating one. */
export const EXPANDED_Z = FLOAT_Z_BASE + PANEL_KEYS.length;

/** A panel reports whether it is on screen at all. */
export function setPanelMounted(key: PanelKey, value: boolean) {
  shell.mounted[key] = value;
}

/** Rendered and showing its body — what a user would point at and call open. */
export function isPanelVisible(key: PanelKey): boolean {
  return shell.mounted[key] && !shell.panels[key].minimized;
}

/**
 * The surface Escape should dismiss: the most recently touched panel that is
 * actually on screen.
 *
 * Escape used to take the end of `openTools`, which is neither — it ignored the
 * selection-driven panels entirely, and on a phone it could close a tool the
 * user could not see while the sheet in front of them stayed put.
 */
export function topVisiblePanel(): PanelKey | null {
  for (let i = shell.panelOrder.length - 1; i >= 0; i--) {
    const key = shell.panelOrder[i];
    if (isPanelVisible(key)) return key;
  }
  // Nothing has been touched yet but something may still be on screen — a panel
  // opened by a keyboard shortcut and never clicked, for instance.
  return PANEL_KEYS.find(isPanelVisible) ?? null;
}

// ── Minimize ──

export function isMinimized(key: PanelKey): boolean {
  return shell.panels[key].minimized;
}

export function minimizePanel(key: PanelKey) {
  shell.panels[key].minimized = true;
  shell.panels[key].expanded = false;
  // Compact shows one sheet, so minimizing the visible one gives the scene the
  // whole screen rather than promoting the next panel into its place.
  if (shell.activeSheet === key) shell.activeSheet = null;
}

export function restorePanel(key: PanelKey) {
  shell.panels[key].minimized = false;
  raisePanel(key);
  shell.toolsSheetOpen = false;
  if (shell.layout === 'compact') shell.activeSheet = key;
  if (isToolId(key)) shell.lastTool = key;
}

export function toggleMinimized(key: PanelKey) {
  if (shell.panels[key].minimized) restorePanel(key);
  else minimizePanel(key);
}

// ── Expanded ──

export function isExpanded(key: PanelKey): boolean {
  return shell.panels[key].expanded;
}

/** The expanded panel on screen, if any — it covers every other panel. */
export function expandedPanel(): PanelKey | null {
  return PANEL_KEYS.find((key) => shell.panels[key].expanded && isPanelVisible(key)) ?? null;
}

export function toggleExpanded(key: PanelKey) {
  shell.panels[key].expanded = !shell.panels[key].expanded;
  if (shell.panels[key].expanded) restorePanel(key);
}

// ── Compact sheets ──

export function activateSheet(key: PanelKey | null) {
  shell.activeSheet = key;
  if (key) {
    shell.panels[key].minimized = false;
    raisePanel(key);
    shell.toolsSheetOpen = false;
    if (isToolId(key)) shell.lastTool = key;
  }
}

// ── Floating ──

export function isFloating(key: PanelKey): boolean {
  return shell.panels[key].float !== null;
}

export function floatOf(key: PanelKey): FloatRect | null {
  return shell.panels[key].float;
}

export function setFloat(key: PanelKey, rect: FloatRect, viewport: Viewport) {
  shell.panels[key].float = clampFloat(rect, viewport);
}

/** Sends a floating panel back to its dock, discarding the rect. */
export function dockPanel(key: PanelKey) {
  shell.panels[key].float = null;
}

/**
 * Re-clamps every floating panel, for when the viewport changes under them —
 * a resized window or a rotated phone must not strand a panel off-screen.
 */
export function reclampFloats(viewport: Viewport) {
  // Judged from the viewport passed in, not from `shell.layout`: `resize` and
  // the `matchMedia` listener fire in no guaranteed order, so on the way down
  // to a phone width this ran once while the layout still said `desktop` and
  // flattened every stored rect against a 390px viewport before compact was
  // even entered. The argument is the only thing here that is certainly current.
  //
  // At these widths the rects are a stored desktop arrangement rather than
  // anything on screen (see `setLayout`), and clamping them would destroy it.
  if (layoutFor(viewport.width, viewport.height, shell.coarsePointer) === 'compact') return;
  for (const key of PANEL_KEYS) {
    const rect = shell.panels[key].float;
    if (rect) shell.panels[key].float = clampFloat(rect, viewport);
  }
}

/** Where `clearFloatsOf` found each panel it moved, and where it left it. */
const displaced = new Map<PanelKey, { from: number; to: number }>();

/** Moves floating panels out from under a rail that has just grown to `left` px wide. */
export function clearFloatsOf(left: number, viewport: Viewport) {
  displaced.clear();
  for (const key of PANEL_KEYS) {
    const from = shell.panels[key].float;
    if (!from || from.x >= left) continue;
    const to = clampFloat({ ...from, x: left + 12 }, viewport);
    shell.panels[key].float = to;
    displaced.set(key, { from: from.x, to: to.x });
  }
}

/** Puts back what `clearFloatsOf` moved, unless the user has moved it since. */
export function restoreFloats(viewport: Viewport) {
  for (const [key, { from, to }] of displaced) {
    const rect = shell.panels[key].float;
    if (rect?.x === to) shell.panels[key].float = clampFloat({ ...rect, x: from }, viewport);
  }
  displaced.clear();
}

// ── Layout ──

export function setLayout(layout: 'desktop' | 'compact') {
  if (shell.layout === layout) return;
  shell.layout = layout;
  // Each belongs to one layout; neither has anywhere to be in the other.
  shell.launcher = null;
  shell.toolsSheetOpen = false;
  // Float rects are kept, not cleared. Compact ignores them — a phone-width
  // screen has nowhere to float anything — but narrowing a window and widening
  // it again should hand back the workspace the user arranged, not a pile of
  // panels back in their docks. `reclampFloats` leaves them alone while compact
  // for the same reason: clamping a desktop rect to a phone viewport would
  // destroy it on the way through.
  if (layout === 'compact') {
    shell.activeSheet = lastOpenPanel();
    if (shell.activeSheet && isToolId(shell.activeSheet)) shell.lastTool = shell.activeSheet;
  }
}

export function setTimelineDepth(depth: 'transport' | 'expanded') {
  shell.timelineDepth = depth;
}

/** The width up to which the shell uses its compact presentation. */
export const COMPACT_MAX_WIDTH = 767;

/**
 * The height up to which a touch screen does too, whatever its width: a phone on
 * its side has the width of a small laptop and room for a third of its rail. A
 * mouse keeps the rail, which has smaller buttons and shrinks them to fit.
 */
export const COMPACT_MAX_TOUCH_HEIGHT = 600;

/** The presentation for a workspace of this size. */
export function layoutFor(width: number, height: number, coarse: boolean): 'desktop' | 'compact' {
  return width <= COMPACT_MAX_WIDTH || (coarse && height <= COMPACT_MAX_TOUCH_HEIGHT) ? 'compact' : 'desktop';
}

/** Whether a compact workspace of this size is on its side; see `shell.wide`. */
export function isWide(width: number, height: number): boolean {
  return width >= 640 && width > height && height <= COMPACT_MAX_TOUCH_HEIGHT;
}

/**
 * Binds `shell.layout` to the viewport. Returns a teardown, and is a
 * no-op where `matchMedia` is absent (tests, non-DOM hosts) so importing this
 * module never requires a browser.
 */
export function watchLayout(): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
  const mq = window.matchMedia(`(max-width: ${COMPACT_MAX_WIDTH}px), (pointer: coarse) and (max-height: ${COMPACT_MAX_TOUCH_HEIGHT}px)`);
  const apply = () => setLayout(mq.matches ? 'compact' : 'desktop');
  apply();
  mq.addEventListener('change', apply);
  return () => mq.removeEventListener('change', apply);
}

/** Binds `shell.coarsePointer`, like `watchLayout`: a teardown, and a no-op without `matchMedia`. */
export function watchPointer(): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
  const mq = window.matchMedia('(pointer: coarse)');
  const apply = () => { shell.coarsePointer = mq.matches; };
  apply();
  mq.addEventListener('change', apply);
  return () => mq.removeEventListener('change', apply);
}
