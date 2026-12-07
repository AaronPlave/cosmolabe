import { beforeEach, describe, expect, it } from 'vitest';
import { vs, selectBody, openBodyInfo, closeBodyInfo, bodyInfoVisible, effectiveCompactSheet, toggleBodyInfo } from '../viewer-state.svelte';
import { shell, setLayout, minimizePanel } from '../shell.svelte';

beforeEach(() => { closeBodyInfo(); selectBody(null); vs.trackedBodyName = 'Moon'; });
describe('explicit body inspection', () => {
  it.each(['desktop', 'compact'] as const)('keeps selection and visibility independent in %s', layout => {
    setLayout(layout);
    selectBody('Mars');
    expect(vs.bodyInfoOpen).toBe(false);
    openBodyInfo();
    expect(vs.bodyInfoOpen).toBe(true);
    const order = [...shell.panelOrder];
    selectBody('Moon');
    expect(vs.bodyInfoOpen).toBe(true);
    expect(shell.panelOrder).toEqual(order);
    closeBodyInfo();
    expect(vs.selectedBodyName).toBe('Moon');
    expect(vs.trackedBodyName).toBe('Moon');
    selectBody('Mars');
    expect(vs.bodyInfoOpen).toBe(false);
  });
  it('uses tracked body only when inspection is explicitly requested', () => {
    expect(vs.bodyInfoOpen).toBe(false);
    openBodyInfo();
    expect(vs.selectedBodyName).toBe('Moon');
    expect(vs.bodyInfoOpen).toBe(true);
  });
});

it('restores minimized and compact-stowed inspection and releases its active sheet on close', () => {
  setLayout('compact');
  openBodyInfo('Mars');
  selectBody(null);
  expect(vs.bodyInfoOpen).toBe(true);
  expect(vs.selectedBodyName).toBeNull();
  minimizePanel('info');
  toggleBodyInfo();
  expect(bodyInfoVisible()).toBe(true);
  expect(vs.selectedBodyName).toBeNull();
  shell.activeSheet = 'events';
  expect(bodyInfoVisible()).toBe(false);
  toggleBodyInfo();
  expect(shell.activeSheet).toBe('info');
  toggleBodyInfo();
  expect(shell.activeSheet).toBeNull();
  expect(vs.bodyInfoOpen).toBe(false);
});

it('uses the compact fallback for an inspector opened before resizing', () => {
  setLayout('desktop');
  openBodyInfo('Mars');
  setLayout('compact');
  expect(shell.activeSheet).toBeNull();
  expect(effectiveCompactSheet()).toBe('info');
  expect(bodyInfoVisible()).toBe(true);
  toggleBodyInfo();
  expect(effectiveCompactSheet()).toBeNull();
  expect(vs.selectedBodyName).toBe('Mars');
});
