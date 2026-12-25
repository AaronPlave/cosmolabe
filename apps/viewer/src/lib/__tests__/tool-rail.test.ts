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
  rail.labels = false;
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
  it('is nine fixed entries and then the pins', () => {
    expect(buttons(railHtml()).map((b) => b.label)).toEqual([
      'Open catalog', 'Search commands', 'Explore', 'Analyze', 'Observe', 'Surface', 'Views', 'Display', 'More',
      'Bodies', 'Events', 'Geometry',
    ]);
  });

  it('leaves off pins a short window has no room for, and never a launcher', () => {
    rail.pins = ['catalog', 'camera', 'events', 'measure', 'layers', 'script'];
    workspace.height = 560;
    const labels = buttons(railHtml()).map((b) => b.label);
    expect(labels.slice(0, 9)).toContain('More');
    expect(labels.length).toBeGreaterThanOrEqual(9);
    expect(labels.length).toBeLessThan(15);
  });

  it('marks open and minimized tools on the pin and on the category', () => {
    openTool('events');
    openTool('measure');
    minimizePanel('measure');
    const markup = railHtml();
    const marks = (label: string) => [...button(markup, label).inner.matchAll(/data-mark="(\w+)"/g)].map((m) => m[1]);
    expect(marks('Analyze')).toEqual(['showing', 'minimized']);
    expect(marks('Events')).toEqual(['showing']);
    expect(marks('Geometry')).toEqual(['minimized']);
    expect(marks('Bodies')).toEqual([]);
    expect(button(markup, 'Events').attrs).toContain('aria-pressed="true"');
    expect(button(markup, 'Geometry').attrs).toContain('aria-pressed="false"');
    expect(button(markup, 'Analyze').attrs).toContain('title="Analyze: Events showing, Geometry minimized"');
  });

  it('shows a fault on More while Diagnostics is not pinned', () => {
    viewerLog.activeFaultId = 3;
    const more = button(railHtml(), 'More');
    expect(more.attrs).toContain('a fault is active');
    expect(more.inner).toContain('rail-fault');
  });

  it('prints names under the icons when asked', () => {
    rail.labels = true;
    const markup = railHtml();
    expect(button(markup, 'Analyze').inner).toContain('>Analyze</span>');
    expect(button(markup, 'Search commands').inner).toContain('>Search</span>');
  });

  it('drops the catalog button and the empty categories a host has turned off', () => {
    Object.assign(workspace.ui, { catalogBrowser: false, analysisPanels: false });
    workspace.embedded = true;
    expect(buttons(railHtml()).map((b) => b.label)).toEqual(['Search commands', 'Analyze', 'More']);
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
    expect(markup).toContain('Show labels on the rail');
    expect(markup).toMatch(/role="switch" aria-checked="false"/);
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
    expect(labels.slice(0, 2)).toEqual(['Close tools', 'Events, Showing']);
    for (const label of ['Bodies', 'Navigate', 'Camera', 'Body info', 'Events', 'Geometry', 'Probe point', 'Timeline profile', 'Observations', 'Instrument view',
      'Surface layers', 'Surface planner', 'Copy view link', 'Saved views', 'Display', 'Script', 'Diagnostics', 'Keyboard shortcuts']) expect(labels).toContain(label);
  });

  it('keeps Tools, and not the panel buttons, where a host turned panels off', () => {
    workspace.ui.analysisPanels = false;
    workspace.ui.catalogBrowser = false;
    expect(buttons(bar()).map((b) => b.label)).toEqual(['Search commands', 'Tools']);
  });
});
