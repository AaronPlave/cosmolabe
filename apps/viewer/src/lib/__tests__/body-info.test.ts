import { beforeEach, describe, expect, it } from 'vitest';
import { vs, selectBody, openBodyInfo, closeBodyInfo } from '../viewer-state.svelte';
import { shell, setLayout } from '../shell.svelte';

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
