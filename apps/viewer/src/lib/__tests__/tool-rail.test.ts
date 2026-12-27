import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'svelte/server';
import type { Component } from 'svelte';
import ToolRail from '../../components/shell/ToolRail.svelte';
import ToolFlyout from '../../components/shell/ToolFlyout.svelte';
import PhoneBar from '../../components/shell/PhoneBar.svelte';
import ToolsSheet from '../../components/shell/ToolsSheet.svelte';
import { shell, closeAllTools, disableTool, minimizePanel, openTool, setLayout, PANEL_KEYS } from '../shell.svelte';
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
  it('is ten fixed buttons and then the pins', () => {
    expect(buttons(railHtml()).map((b) => b.label)).toEqual([
      'Open catalog', 'Search commands', 'Explore', 'Analyze', 'Observe', 'Surface', 'Views', 'Display', 'More', 'Expand the tool rail',
      'Bodies', 'Events', 'Geometry',
    ]);
  });

  it('keeps an open tool in reach at the end while it is open, pinned or not', () => {
    openTool('camera');
    minimizePanel('camera');
    openTool('events');
    const markup = railHtml();
    expect(buttons(markup).map((b) => b.label).slice(10)).toEqual(['Bodies', 'Events', 'Geometry', 'Camera']);
    expect(button(markup, 'Camera').attrs).toContain('data-state="minimized"');
    expect(button(markup, 'Camera').attrs).toContain('has-stowed');
  });

  it('leaves off pins a short window has no room for, and never a launcher', () => {
    rail.pins = ['catalog', 'camera', 'events', 'measure', 'layers', 'script'];
    workspace.height = 560;
    const labels = buttons(railHtml()).map((b) => b.label);
    expect(labels.slice(0, 10)).toContain('More');
    expect(labels.length).toBeGreaterThanOrEqual(10);
    expect(labels.length).toBeLessThan(16);
  });

  it('marks open and minimized tools on the pin and on the category', () => {
    openTool('events');
    openTool('measure');
    minimizePanel('measure');
    const markup = railHtml();
    const marks = (label: string) => [...button(markup, label).inner.matchAll(/data-mark="(\w+)"/g)].map((m) => m[1]);
    expect(marks('Analyze')).toEqual(['showing', 'minimized']);
    expect(button(markup, 'Events').attrs).toContain('has-open');
    expect(button(markup, 'Geometry').attrs).toContain('has-stowed');
    expect(button(markup, 'Bodies').attrs).not.toMatch(/has-/);
    expect(button(markup, 'Events').attrs).toContain('aria-pressed="true"');
    expect(button(markup, 'Geometry').attrs).toContain('aria-pressed="false"');
    expect(markup).toMatch(/<span id="[^"]*-analyze" hidden[^>]*>Events showing, Geometry minimized<\/span>/);
    expect(button(markup, 'Analyze').attrs).toContain('has-open');
  });

  it('shows a fault on More while Diagnostics is not pinned', () => {
    viewerLog.activeFaultId = 3;
    const more = button(railHtml(), 'More');
    expect(railHtml()).toMatch(/-more" hidden[^>]*>a fault is active</);
    expect(more.inner).toContain('rail-fault');
  });

  it('expanded, names every tool in its group, with what is open first', () => {
    rail.expanded = true;
    openTool('camera');
    minimizePanel('camera');
    const markup = railHtml();
    const labels = buttons(markup).map((b) => b.label);
    expect(labels.slice(0, 5)).toEqual(['Collapse the tool rail', 'Open catalog', 'Search commands', 'Camera, Minimized', 'Close Camera']);
    for (const name of ['Explore', 'Bodies', 'Navigate', 'Analyze', 'Events', 'Timeline profile', 'Display', 'More', 'Diagnostics']) expect(labels, name).toContain(name);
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
    expect(buttons(railHtml()).map((b) => b.label)).toEqual(['Search commands', 'Analyze', 'More', 'Expand the tool rail']);
  });
});

describe('a flyout', () => {
  it('names each tool, says what it does or where it is, and offers its pin', () => {
    openTool('events');
    const markup = html(ToolFlyout, { category: 'analyze', onDone: () => {} });
    expect(buttons(markup).map((b) => b.label)).toEqual([
      'Events', 'Close Events', 'Pin Events', 'Geometry', 'Pin Geometry', 'Probe point', 'Pin Probe point', 'Timeline profile', 'Pin Timeline profile',
    ]);
    expect(button(markup, 'Events').inner).toContain('Showing');
    expect(button(markup, 'Geometry').inner).toContain('Distances, angles and axes');
    expect(button(markup, 'Probe point').inner).toContain('<kbd');
    expect(button(markup, 'Pin Events').attrs).toContain('aria-pressed="true"');
    expect(button(markup, 'Pin Probe point').attrs).toContain('aria-pressed="false"');
  });

  it('puts no control inside another', () => {
    for (const category of ['explore', 'analyze', 'observe', 'surface', 'views', 'more']) {
      for (const b of buttons(html(ToolFlyout, { category, onDone: () => {} }))) expect(b.inner).not.toMatch(/<(button|a|input|select)\b/);
    }
  });

  it('keeps an unavailable tool focusable, with its reason as its description', () => {
    const markup = html(ToolFlyout, { category: 'observe', onDone: () => {} });
    const observations = button(markup, 'Observations');
    expect(observations.attrs).toContain('aria-disabled="true"');
    const described = /aria-describedby="([^"]+)"/.exec(observations.attrs)?.[1];
    expect(observations.inner).toContain(`id="${described}"`);
    expect(observations.inner).toContain('None in this catalog');
  });

  it('has the rail’s own options under More', () => {
    const markup = html(ToolFlyout, { category: 'more', onDone: () => {} });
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
    expect(button(bar(), 'Tools').attrs).toContain('a fault is active');
  });

  it('keeps Tools, and not the panel buttons, where a host turned panels off', () => {
    workspace.ui.analysisPanels = false;
    workspace.ui.catalogBrowser = false;
    expect(buttons(bar()).map((b) => b.label)).toEqual(['Search commands', 'Tools']);
  });
});
