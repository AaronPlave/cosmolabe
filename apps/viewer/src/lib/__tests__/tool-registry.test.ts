import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CATEGORIES, DEFAULT_PINS, ENTRIES, RAIL_GAP, RAIL_PADDING, RAIL_RULE, entriesIn, entry, isPinned, loadRail, openEntry, pinnedEntries,
  pinsAreDefault, pinsThatFit, rail, railMetrics, resetPins, setRailLabels, shortcutOf, stateOf, statusOf, toggleEntry, togglePin,
} from '../tool-registry.svelte';
import {
  TOOLS, PANEL_KEYS, shell, closeAllTools, disableTool, enableTool, isMinimized, isToolOpen, minimizePanel, openTool, setLayout,
} from '../shell.svelte';
import { getToolCommands, matchesCommand } from '../commands';
import { KEYMAP } from '../keymap';
import { loadPrefs, savePrefs } from '../persistence';
import { vs } from '../viewer-state.svelte';
import { viewerLog } from '../viewer-log.svelte';
import { ALL_UI, workspace } from '../workspace.svelte';

// Reads the page's address as it loads, which a test has none of.
vi.mock('../view-link', () => ({ copyViewLink: vi.fn() }));

/** What the stored preferences are read from and written to, in place of a browser's. */
const stored = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => { stored.set(k, v); } },
});

beforeEach(() => {
  stored.clear();
  loadRail();
  setLayout('desktop');
  closeAllTools();
  disableTool('observations');
  disableTool('ask');
  for (const key of PANEL_KEYS) shell.panels[key].minimized = false;
  shell.toolsSheetOpen = false;
  shell.launcher = null;
  shell.lastTool = 'catalog';
  shell.shortcutsOpen = false;
  shell.savedViewsOpen = false;
  workspace.embedded = false;
  Object.assign(workspace.ui, ALL_UI);
  vs.bodyInfoOpen = false;
  vs.probeActive = false;
  vs.assetsReady = true;
  vs.showLoading = false;
  viewerLog.activeFaultId = null;
});

const ids = (entries: { id: string }[]) => entries.map((e) => e.id);

describe('the registry', () => {
  it('gives every panel tool exactly one place, so none is reachable only by shortcut', () => {
    for (const tool of TOOLS) expect(ENTRIES.filter((e) => e.id === tool.id), tool.id).toHaveLength(1);
    expect(new Set(ids([...ENTRIES])).size).toBe(ENTRIES.length);
  });

  it('keeps everything the old rail offered', () => {
    enableTool('observations');
    enableTool('ask');
    const listed = [...entriesIn('direct'), ...CATEGORIES.flatMap((c) => entriesIn(c.id))].map((e) => e.label);
    for (const label of [
      'Bodies', 'Navigate', 'Surface layers', 'Surface planner', 'Camera', 'Events', 'Observations', 'Geometry', 'Instrument view',
      'Ask Cosmolabe', 'Script', 'Display', 'Diagnostics', 'Probe point', 'Body info', 'Copy view link', 'Keyboard shortcuts',
    ]) expect(listed).toContain(label);
  });

  it('names a category for every entry, and shows its shortcut from the keymap', () => {
    const known: string[] = [...CATEGORIES.map((c) => c.id), 'direct'];
    for (const e of ENTRIES) {
      expect(known, e.id).toContain(e.category);
      if (e.binding) expect(KEYMAP.some((k) => k.id === e.binding), e.id).toBe(true);
    }
    expect(shortcutOf(entry('catalog'))).toBe('B');
    expect(shortcutOf(entry('instrument'))).toBe('I');
    expect(shortcutOf(entry('events'))).toBeUndefined();
  });

  it('uses a short name that is part of the full one, so speech input can say either', () => {
    for (const e of ENTRIES) expect(e.label.toLowerCase(), e.id).toContain(e.short.toLowerCase());
  });
});

describe('pressing a tool', () => {
  it('opens, then leaves it open when it is chosen by name again', () => {
    openEntry(entry('events'));
    openEntry(entry('events'));
    expect(stateOf(entry('events'))).toBe('showing');
    expect(shell.openTools).toEqual(['events']);
  });

  it('restores a minimized tool instead of opening a second one', () => {
    openTool('events');
    minimizePanel('events');
    expect(stateOf(entry('events'))).toBe('minimized');
    openEntry(entry('events'));
    expect(isMinimized('events')).toBe(false);
    expect(shell.openTools).toEqual(['events']);
  });

  it('toggles from a pin or a shortcut: opens, closes, and restores what was put away', () => {
    const instrument = entry('instrument');
    toggleEntry(instrument);
    expect(isToolOpen('instrument')).toBe(true);
    toggleEntry(instrument);
    expect(isToolOpen('instrument')).toBe(false);
    toggleEntry(instrument);
    minimizePanel('instrument');
    toggleEntry(instrument);
    expect(stateOf(instrument)).toBe('showing');
  });

  it('treats Body info and the probe like the rest', () => {
    openEntry(entry('info'));
    openEntry(entry('info'));
    expect(stateOf(entry('info'))).toBe('showing');
    minimizePanel('info');
    expect(stateOf(entry('info'))).toBe('minimized');
    toggleEntry(entry('info'));
    expect(stateOf(entry('info'))).toBe('showing');
    toggleEntry(entry('info'));
    expect(vs.bodyInfoOpen).toBe(false);

    openEntry(entry('probe'));
    openEntry(entry('probe'));
    expect(vs.probeActive).toBe(true);
    expect(statusOf(entry('probe'))).toBe('On: click a surface');
    toggleEntry(entry('probe'));
    expect(vs.probeActive).toBe(false);
  });

  it('opens Observations unfiltered, without disturbing one the inspector already filtered', () => {
    enableTool('observations');
    shell.observationTarget = 'Saturn';
    openEntry(entry('observations'));
    expect(shell.observationTarget).toBeNull();
    shell.observationTarget = 'Titan';
    minimizePanel('observations');
    openEntry(entry('observations'));
    expect(shell.observationTarget).toBe('Titan');
  });

  it('opens Saved views in the Camera panel', () => {
    openEntry(entry('views'));
    expect(isToolOpen('camera')).toBe(true);
    expect(shell.savedViewsOpen).toBe(true);
  });
});

describe('availability', () => {
  it('explains a tool the catalog has nothing for, and does nothing when it is pressed', () => {
    const observations = entry('observations');
    expect(observations.availability()).toEqual({ state: 'absent', reason: 'None in this catalog' });
    expect(ids(entriesIn('observe'))).toContain('observations');
    openEntry(observations);
    toggleEntry(observations);
    expect(shell.openTools).toEqual([]);
  });

  it('does not mention Ask where no model is configured', () => {
    expect(ids(entriesIn('more'))).not.toContain('ask');
    enableTool('ask');
    expect(ids(entriesIn('more'))).toContain('ask');
  });

  it('follows the host: no view link, observations or panels where it turned them off', () => {
    enableTool('observations');
    workspace.embedded = true;
    expect(ids(entriesIn('views'))).toEqual(['views']);
    workspace.ui.observationBrowser = false;
    expect(ids(entriesIn('observe'))).toEqual(['instrument']);
    workspace.ui.analysisPanels = false;
    expect(CATEGORIES.filter((c) => entriesIn(c.id).length).map((c) => c.id)).toEqual(['analyze', 'more']);
    expect(ids(entriesIn('direct'))).toEqual([]);
    // A shortcut may not open what nothing would draw.
    toggleEntry(entry('catalog'));
    expect(shell.openTools).toEqual([]);
    workspace.ui.timeline = false;
    expect(ids(entriesIn('analyze'))).toEqual([]);
  });

  it('holds Copy view link while the catalog loads, and says why', () => {
    vs.showLoading = true;
    expect(statusOf(entry('link'))).toBe('Wait for the catalog to load');
  });

  it('says a fault is active on Diagnostics whether or not it is pinned', () => {
    viewerLog.activeFaultId = 7;
    expect(isPinned('debug')).toBe(false);
    expect(statusOf(entry('debug'))).toBe('A fault is active');
  });
});

describe('pins', () => {
  it('starts with Bodies, Events and Geometry', () => {
    expect(pinnedEntries().map((e) => e.label)).toEqual(['Bodies', 'Events', 'Geometry']);
    expect(pinsAreDefault()).toBe(true);
  });

  it('keeps registry order whatever order they were pinned in, and survives a reload', () => {
    togglePin('script');
    togglePin('camera');
    togglePin('events');
    expect(ids(pinnedEntries())).toEqual(['catalog', 'camera', 'measure', 'script']);
    rail.pins = [];
    loadRail();
    expect(ids(pinnedEntries())).toEqual(['catalog', 'camera', 'measure', 'script']);
  });

  it('remembers an empty rail as a choice, not as nothing stored', () => {
    for (const id of DEFAULT_PINS) togglePin(id);
    loadRail();
    expect(pinnedEntries()).toEqual([]);
    resetPins();
    loadRail();
    expect(pinsAreDefault()).toBe(true);
  });

  it('keeps a pin it cannot show, and shows it again when it can', () => {
    savePrefs({ pinnedTools: ['observations', 'a-tool-from-later', 'events', 'events'] });
    loadRail();
    expect(ids(pinnedEntries())).toEqual(['events']);
    togglePin('camera');
    expect(loadPrefs().pinnedTools).toEqual(['observations', 'a-tool-from-later', 'events', 'camera']);
    enableTool('observations');
    expect(ids(pinnedEntries())).toEqual(['camera', 'events', 'observations']);
  });

  it('falls back to the defaults for anything stored that is not a list', () => {
    stored.set('cosmolabe-viewer-prefs', JSON.stringify({ pinnedTools: 'events', railLabels: 'yes' }));
    loadRail();
    expect(pinsAreDefault()).toBe(true);
    expect(rail.labels).toBe(false);
  });

  it('stores the label choice beside the others without disturbing them', () => {
    savePrefs({ fov: 42 });
    setRailLabels(true);
    togglePin('camera');
    rail.labels = false;
    loadRail();
    expect(rail.labels).toBe(true);
    expect(loadPrefs().fov).toBe(42);
  });
});

describe('the rail on a short window', () => {
  const FIXED = 9;
  const used = (button: number, pins: number) =>
    2 * RAIL_PADDING + (FIXED + pins) * (button + RAIL_GAP) + (pins ? 3 : 2) * RAIL_RULE;

  it('leaves off exactly the pins that would not fit', () => {
    for (const [labels, coarse] of [[false, false], [true, false], [false, true]] as const) {
      const { button } = railMetrics(labels, coarse);
      for (let height = 200; height < 1000; height += 7) {
        const fit = pinsThatFit(height, button, FIXED, 2);
        if (fit > 0) expect(used(button, fit)).toBeLessThanOrEqual(height);
        expect(used(button, fit + 1)).toBeGreaterThan(height);
      }
    }
  });

  it('has room for the defaults on a 1280 by 720 window', () => {
    expect(pinsThatFit(720 - 36 - 8, railMetrics(false, false).button, FIXED, 2)).toBeGreaterThanOrEqual(DEFAULT_PINS.length);
  });

  it('gives touch its 44 px, labels or not', () => {
    expect(railMetrics(false, true).button).toBeGreaterThanOrEqual(44);
    expect(railMetrics(true, true).button).toBeGreaterThanOrEqual(44);
  });
});

describe('search', () => {
  it('finds every tool that can be used now, under one heading', () => {
    const labels = getToolCommands().map((c) => c.label);
    expect(labels).toEqual(ENTRIES.filter((e) => e.availability().state === 'ready').map((e) => e.label));
    expect(labels).not.toContain('Observations');
    for (const label of ['Bodies', 'Body info', 'Events', 'Geometry', 'Timeline profile', 'Surface planner', 'Copy view link', 'Display', 'Script', 'Diagnostics', 'Keyboard shortcuts']) {
      expect(labels).toContain(label);
    }
  });

  it('restores what it finds, and ends the probe only by saying so', () => {
    const run = (label: string) => getToolCommands().find((c) => c.label === label)?.execute(null as never);
    openTool('events');
    minimizePanel('events');
    run('Events');
    run('Events');
    expect(stateOf(entry('events'))).toBe('showing');
    run('Probe point');
    expect(vs.probeActive).toBe(true);
    run('Stop probing');
    expect(vs.probeActive).toBe(false);
  });

  it('matches a tool by what it does or where it lives, and short queries by name only', () => {
    const matching = (q: string) => getToolCommands().filter((c) => matchesCommand(c, q)).map((c) => c.label);
    expect(matching('occult')).toEqual(['Events']);
    expect(matching('surface')).toEqual(expect.arrayContaining(['Surface layers', 'Surface planner', 'Probe point']));
    expect(matching('ev')).toEqual(['Events']);
  });
});

describe('the phone', () => {
  beforeEach(() => setLayout('compact'));

  it('shows one tool at a time and counts the rest as put away', () => {
    openEntry(entry('events'));
    openEntry(entry('measure'));
    expect(stateOf(entry('measure'))).toBe('showing');
    expect(stateOf(entry('events'))).toBe('minimized');
  });

  it('closes the Tools sheet for a chosen tool, and hands back the sheet it covered otherwise', () => {
    openEntry(entry('events'));
    shell.toolsSheetOpen = true;
    expect(shell.activeSheet).toBe('events');
    openEntry(entry('measure'));
    expect(shell.toolsSheetOpen).toBe(false);
    expect(shell.activeSheet).toBe('measure');
  });

  it('brings the covered tool forward rather than putting it away', () => {
    openEntry(entry('events'));
    shell.toolsSheetOpen = true;
    toggleEntry(entry('events'));
    expect(shell.toolsSheetOpen).toBe(false);
    expect(stateOf(entry('events'))).toBe('showing');
  });

  it('remembers the last tool through Body info, which has its own button', () => {
    openEntry(entry('events'));
    openEntry(entry('info'));
    expect(shell.activeSheet).toBe('info');
    expect(shell.lastTool).toBe('events');
  });

  it('puts the sheet and the flyout away when the layout changes', () => {
    shell.toolsSheetOpen = true;
    setLayout('desktop');
    expect(shell.toolsSheetOpen).toBe(false);
    shell.launcher = 'more';
    setLayout('compact');
    expect(shell.launcher).toBeNull();
  });
});
