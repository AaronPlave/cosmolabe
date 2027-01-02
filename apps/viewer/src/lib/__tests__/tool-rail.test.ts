import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'svelte/server';
import type { Component } from 'svelte';
import ToolRail from '../../components/shell/ToolRail.svelte';
import ToolFlyout from '../../components/shell/ToolFlyout.svelte';
import * as Tooltip from '$lib/components/ui/tooltip';
import PhoneBar from '../../components/shell/PhoneBar.svelte';
import ToolsSheet from '../../components/shell/ToolsSheet.svelte';
import { shell, closeAllTools, closeTool, disableTool, minimizePanel, openTool, setLayout, PANEL_KEYS } from '../shell.svelte';
import { rail, DEFAULT_PINS } from '../tool-registry.svelte';
import { vs } from '../viewer-state.svelte';
import { viewerLog } from '../viewer-log.svelte';
import { ALL_UI, workspace } from '../workspace.svelte';

// Reads the page's address as it loads, which a test has none of.
vi.mock('../view-link', () => ({ copyViewLink: vi.fn() }));

/**
 * What each surface actually renders: names, states and nesting. Rendered to
 * markup, since the suite has no browser; focus and pointer behavior are for
 * `scripts/test-tool-rail.mjs`, which has one.
 */

const html = (component: unknown, props: Record<string, unknown> = {}) =>
  render(component as Component<Record<string, unknown>>, { props }).body;

interface Button { label: string; attrs: string; inner: string }

function buttons(markup: string): Button[] {
  return [...markup.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].map(([, attrs, inner]) => ({
    attrs, inner,
    label: /aria-label="([^"]*)"/.exec(attrs)?.[1] ?? inner.replace(/<[^>]*>/g, '').trim(),
  }));
}

const button = (markup: string, label: string) => {
  const found = buttons(markup).find((b) => b.label === label);
  if (!found) throw new Error(`no button "${label}"`);
  return found;
};

/** On its own a flyout has none of the rail around it, and its tooltips need their provider. */
const flyoutHtml = (category: string) => html(Tooltip.Provider, {
  children: (renderer: unknown) => (ToolFlyout as unknown as (r: unknown, props: unknown) => void)(renderer, { category, onDone: () => {} }),
});

const railHtml = () => html(ToolRail, { onOpenSearch: () => {} });

beforeEach(() => {
  setLayout('desktop');
  closeAllTools();
  disableTool('observations');
  disableTool('ask');
  for (const key of PANEL_KEYS) shell.panels[key].minimized = false;
  shell.toolsSheetOpen = false;
  shell.launcher = null;
  shell.lastTool = 'catalog';
  shell.chromeBottom = 36;
  rail.pins = [...DEFAULT_PINS];
  rail.expanded = false;
  rail.folded = [];
  workspace.embedded = false;
  workspace.width = 1440;
  workspace.height = 900;
  Object.assign(workspace.ui, ALL_UI);
  vs.bodyInfoOpen = false;
  vs.probeActive = false;
  vs.assetsReady = true;
  viewerLog.activeFaultId = null;
});

describe('the desktop rail', () => {
  const FIXED = ['Expand the tool rail', 'Open catalog', 'Search commands', 'Display', 'Open tools', 'Explore', 'Analyze', 'Observe', 'Surface', 'Views', 'More'];

  it('is eleven fixed buttons and then the pins', () => {
    expect(buttons(railHtml()).map((b) => b.label)).toEqual([...FIXED, 'Bodies', 'Events', 'Geometry']);
    expect(railHtml()).toMatch(/role="group" aria-label="Pinned tools"/);
  });

  it('has the same buttons whatever is open, and counts and names what is', () => {
    const before = buttons(railHtml()).map((b) => b.label);
    expect(button(railHtml(), 'Open tools').inner).not.toContain('rail-count');
    openTool('camera');
    minimizePanel('camera');
    openTool('events');
    const markup = railHtml();
    expect(buttons(markup).map((b) => b.label)).toEqual(before);
    expect(button(markup, 'Open tools').inner).toMatch(/rail-count[^>]*>2</);
    expect(markup).toMatch(/-open" hidden[^>]*>Camera minimized, Events showing</);
  });

  it('leaves off pins a short window has no room for, and never a launcher', () => {
    rail.pins = ['catalog', 'camera', 'events', 'measure', 'layers', 'script'];
    workspace.height = 560;
    const labels = buttons(railHtml()).map((b) => b.label);
    expect(labels.slice(0, 11)).toEqual(FIXED);
    expect(labels.length).toBeLessThan(17);
  });

  it('fills in a pin that is showing, rings one put away, and gives a category one mark', () => {
    openTool('events');
    openTool('measure');
    minimizePanel('measure');
    const markup = railHtml();
    const marks = (label: string) => [...button(markup, label).inner.matchAll(/data-mark="(\w+)"/g)].map((m) => m[1]);
    expect(marks('Analyze')).toEqual(['showing']);
    expect(marks('Events')).toEqual([]);
    expect(marks('Geometry')).toEqual(['minimized']);
    expect(marks('Explore')).toEqual([]);
    expect(button(markup, 'Events').attrs).toContain('aria-pressed="true"');
    expect(button(markup, 'Geometry').attrs).toContain('aria-pressed="false"');
    expect(markup).toMatch(/<span id="[^"]*-analyze" hidden[^>]*>Events showing, Geometry minimized<\/span>/);
    closeTool('events');
    expect([...button(railHtml(), 'Analyze').inner.matchAll(/data-mark="(\w+)"/g)].map((m) => m[1])).toEqual(['minimized']);
  });

  it('uses no browser tooltip', () => {
    expect(railHtml()).not.toMatch(/ title="/);
    rail.expanded = true;
    expect(railHtml()).not.toMatch(/ title="/);
    expect(flyoutHtml('more')).not.toMatch(/ title="/);
  });

  it('shows a fault on More while Diagnostics is not pinned', () => {
    viewerLog.activeFaultId = 3;
    const more = button(railHtml(), 'More');
    expect(railHtml()).toMatch(/-more" hidden[^>]*>a fault is active</);
    expect(more.inner).toContain('rail-fault');
  });

  it('expanded, is in the same order, with every tool named in its group', () => {
    rail.expanded = true;
    const before = buttons(railHtml()).map((b) => b.label);
    expect(before.slice(0, 6)).toEqual(['Collapse the tool rail', 'Open catalog', 'Search commands', 'Display', 'Open tools', 'Explore']);
    for (const name of ['Bodies', 'Navigate', 'Analyze', 'Events', 'Timeline profile', 'More', 'Diagnostics']) expect(before, name).toContain(name);
    // The pins come last here too, whichever groups are folded.
    const pinned = () => buttons(railHtml().split('aria-label="Pinned tools"')[1]).map((b) => b.label);
    expect(pinned()).toEqual(['Bodies', 'Pin Bodies', 'Events', 'Pin Events', 'Geometry', 'Pin Geometry']);
    rail.folded = ['explore', 'analyze'];
    expect(pinned()).toHaveLength(6);
    rail.folded = [];
    rail.pins = ['events', 'camera'];
    expect(pinned()).toEqual(['Reset pinned tools', 'Camera', 'Pin Camera', 'Events', 'Pin Events']);
    rail.pins = [];
    expect(pinned()).toEqual(['Reset pinned tools']);
    expect(railHtml()).toContain('Pin a tool from its row');
    rail.pins = ['observations'];
    expect(railHtml()).toContain('None of them are in this catalog');
    rail.pins = [...DEFAULT_PINS];
    openTool('camera');
    minimizePanel('camera');
    const markup = railHtml();
    // Opening a tool adds its close button, and moves no row.
    expect(buttons(markup).map((b) => b.label).filter((l) => l !== 'Close Camera')).toEqual(before);
    expect(button(markup, 'Camera').inner).toContain('data-mark="minimized"');
    expect(markup).toMatch(/-open"[^>]*>1</);
    expect(button(markup, 'Bodies').inner).toContain('<kbd');
    for (const b of buttons(markup)) expect(b.inner).not.toMatch(/<(button|a|input|select)\b/);
  });

  it('expanded, a folded group keeps its tools out of the way and says a fault is in it', () => {
    rail.expanded = true;
    rail.folded = ['more'];
    viewerLog.activeFaultId = 3;
    const markup = railHtml();
    expect(button(markup, 'More').attrs).toContain('aria-expanded="false"');
    expect(button(markup, 'More').inner).toContain('Fault');
    expect(markup).toMatch(/aria-label="More tools" hidden/);
  });

  it('drops the catalog button and the empty categories a host has turned off', () => {
    Object.assign(workspace.ui, { catalogBrowser: false, analysisPanels: false });
    workspace.embedded = true;
    expect(buttons(railHtml()).map((b) => b.label)).toEqual(['Expand the tool rail', 'Search commands', 'Analyze', 'More']);
  });
});

describe('a flyout', () => {
  it('names each tool, says what it does or where it is, and offers its pin', () => {
    openTool('events');
    const markup = flyoutHtml('analyze');
    expect(buttons(markup).map((b) => b.label)).toEqual([
      'Events', 'Pin Events', 'Geometry', 'Pin Geometry', 'Probe point', 'Pin Probe point', 'Timeline profile', 'Pin Timeline profile',
    ]);
    expect(button(markup, 'Events').inner).toContain('Showing');
    // Pressed again it closes, as a pin does, and says so. An action is never pressed in.
    expect(button(markup, 'Events').attrs).toContain('aria-pressed="true"');
    expect(button(markup, 'Geometry').attrs).toContain('aria-pressed="false"');
    expect(button(markup, 'Timeline profile').attrs).not.toContain('aria-pressed');
    expect(button(markup, 'Geometry').inner).toContain('Distances, angles and axes');
    expect(button(markup, 'Probe point').inner).toContain('<kbd');
    expect(button(markup, 'Pin Events').attrs).toContain('aria-pressed="true"');
    expect(button(markup, 'Pin Probe point').attrs).toContain('aria-pressed="false"');
  });

  it('puts no control inside another', () => {
    for (const category of ['explore', 'analyze', 'observe', 'surface', 'views', 'more']) {
      for (const b of buttons(flyoutHtml(category))) expect(b.inner).not.toMatch(/<(button|a|input|select)\b/);
    }
  });

  it('keeps an unavailable tool focusable, with its reason as its description', () => {
    const markup = flyoutHtml('observe');
    const observations = button(markup, 'Observations');
    expect(observations.attrs).toContain('aria-disabled="true"');
    const described = /aria-describedby="([^"]+)"/.exec(observations.attrs)?.[1];
    expect(observations.inner).toContain(`id="${described}"`);
    expect(observations.inner).toContain('None in this catalog');
  });

  it('lists what is open, whichever category it is from, and says so when nothing is', () => {
    const list = () => flyoutHtml('open');
    expect(list()).toContain('Nothing is open.');
    openTool('layers');
    openTool('camera');
    minimizePanel('camera');
    expect(buttons(list()).map((b) => b.label)).toEqual(['Camera', 'Close Camera', 'Pin Camera', 'Surface layers', 'Close Surface layers', 'Pin Surface layers']);
    expect(button(list(), 'Camera').inner).toContain('Minimized');
  });

  it('fills no row of the open list, and writes a state only where it says something', () => {
    openTool('layers');
    openTool('camera');
    minimizePanel('camera');
    vs.probeActive = true;
    const markup = flyoutHtml('open');
    expect(markup).not.toMatch(/class="row[^"]* showing/);
    const written = (label: string) => /<span class="note[^"]*"[^>]*>([^<]*)</.exec(button(markup, label).inner)?.[1];
    expect(written('Surface layers')).toBeUndefined();
    expect(written('Camera')).toBe('Minimized');
    // A mode is on or off, not open or closed.
    expect(written('Probe point')).toBe('On: click a surface');
    expect(buttons(markup).map((b) => b.label)).toContain('Turn off Probe point');
    for (const [label, state] of [['Surface layers', 'Showing'], ['Camera', 'Minimized']]) expect(button(markup, label).inner).toMatch(new RegExp(`class="unseen[^"]*"[^>]*>${state}<`));
  });

  it('has the rail’s own options under More', () => {
    const markup = flyoutHtml('more');
    expect(markup).toContain('Reset pinned tools');
  });
});

describe('the phone', () => {
  beforeEach(() => setLayout('compact'));
  const bar = () => html(PhoneBar, { onOpenSearch: () => {} });

  it('has five labeled buttons', () => {
    expect(buttons(bar()).map((b) => b.label)).toEqual(['Open catalog', 'Search commands', 'Tools', 'Body info', 'Bodies']);
    for (const text of ['Open', 'Search', 'Tools', 'Info', 'Bodies']) expect(bar()).toContain(`>${text}</span>`);
  });

  it('gives the last button to the tool last used, and counts what is open', () => {
    openTool('events');
    openTool('layers');
    const markup = bar();
    expect(button(markup, 'Surface layers').attrs).toContain('aria-pressed="true"');
    expect(button(markup, 'Tools').inner).toMatch(/class="badge[^"]*"[^>]*>2</);
    minimizePanel('layers');
    expect(button(bar(), 'Surface layers').attrs).toContain('aria-pressed="false"');
  });

  it('names every tool in the sheet, open ones first', () => {
    openTool('events');
    const labels = buttons(html(ToolsSheet)).map((b) => b.label);
    expect(labels.slice(0, 3)).toEqual(['Close tools', 'Events, Showing', 'Close Events']);
    for (const label of ['Bodies', 'Navigate', 'Camera', 'Body info', 'Events', 'Geometry', 'Probe point', 'Timeline profile', 'Observations', 'Instrument view',
      'Surface layers', 'Surface planner', 'Copy view link', 'Saved views', 'Display', 'Script', 'Diagnostics', 'Keyboard shortcuts']) expect(labels).toContain(label);
  });

  it('leads with a fault, in words', () => {
    viewerLog.activeFaultId = 2;
    const markup = html(ToolsSheet);
    expect(buttons(markup)[1].inner).toContain('A fault is active');
    expect(bar()).toMatch(/-tools" hidden[^>]*>a fault is active</);
  });

  it('keeps Tools, and not the panel buttons, where a host turned panels off', () => {
    workspace.ui.analysisPanels = false;
    workspace.ui.catalogBrowser = false;
    expect(buttons(bar()).map((b) => b.label)).toEqual(['Search commands', 'Tools']);
  });
});
