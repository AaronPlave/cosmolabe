import { describe, expect, it } from 'vitest';
import { FakeViewer } from './__tests__/fake-host.js';
import { createCapabilityTools } from './capabilities.js';

describe('observation image projections (#150) through the control API', () => {
  it('lists projections with their record identity and shows, hides and removes them with observed outcomes', async () => {
    const host = new FakeViewer();
    const tools = createCapabilityTools(host, { allowAuthoring: true, confirmAuthoring: async () => true });
    const task = tools.begin();
    const id = 'ISS NAC → Titan#co-iss-n1';
    await task.call('describeCapabilities', { ids: ['observations.listObservationProjections', 'observations.setObservationProjection', 'observations.removeObservationProjection'] });
    const list = await task.call('invokeCapability', { id: 'observations.listObservationProjections', input: {} });
    expect(list).toMatchObject({ ok: true, data: { items: [{ id, observation: 'ISS NAC → Titan', recordId: 'co-iss-n1', provenance: 'observed', display: 'drawn' }] } });
    const hide = await task.call('invokeCapability', { id: 'observations.setObservationProjection', input: { id, visible: false, opacity: 0.5 } });
    expect(hide).toMatchObject({ ok: true });
    expect(host.projections[0]).toMatchObject({ visible: false, opacity: 0.5 });
    expect(hide).toMatchObject({ receipt: { verification: 'observed', status: 'completed' } });
    const always = await task.call('invokeCapability', { id: 'observations.setObservationProjection', input: { id, visible: true, timeDisplay: 'always' } });
    expect(always).toMatchObject({ ok: true, receipt: { verification: 'observed', status: 'completed' } });
    expect(host.projections[0]).toMatchObject({ timeDisplay: 'always', displayWindow: { startEt: null, endEt: null }, pinned: false });
    const removed = await task.call('invokeCapability', { id: 'observations.removeObservationProjection', input: { id } });
    expect(removed).toMatchObject({ ok: true });
    expect(host.projections).toHaveLength(0);
    tools.dispose();
  });

  it('lists declared image products and projects one from its record alone, with its provenance and pose source', async () => {
    const host = new FakeViewer();
    const tools = createCapabilityTools(host, { allowAuthoring: true, confirmAuthoring: async () => true });
    const task = tools.begin();
    await task.call('describeCapabilities', { ids: ['observations.listObservationImages', 'observations.showObservationImage'] });
    const listed = await task.call('invokeCapability', { id: 'observations.listObservationImages', input: {} });
    expect(listed).toMatchObject({ ok: true, data: { items: [{ observation: 'Sim → Phoebe', recordId: 'sim-1', provenance: 'simulated', acquisition: 'explicit', projected: false }] } });
    const shown = await task.call('invokeCapability', { id: 'observations.showObservationImage', input: { observation: 'Sim → Phoebe', recordId: 'sim-1' } });
    expect(shown).toMatchObject({ ok: true, receipt: { verification: 'observed', status: 'completed' } });
    expect(host.projections.find(p => p.id === 'Sim → Phoebe#sim-1')).toMatchObject({ provenance: 'simulated', poseSource: 'explicit', surface: 'mesh' });
    // Show means show: hide it, then show it again; its opacity survives.
    await task.call('describeCapabilities', { ids: ['observations.setObservationProjection'] });
    await task.call('invokeCapability', { id: 'observations.setObservationProjection', input: { id: 'Sim → Phoebe#sim-1', visible: false, opacity: 0.4 } });
    const reshown = await task.call('invokeCapability', { id: 'observations.showObservationImage', input: { observation: 'Sim → Phoebe', recordId: 'sim-1' } });
    expect(reshown).toMatchObject({ ok: true, receipt: { verification: 'observed', status: 'completed' } });
    expect(host.projections.find(p => p.id === 'Sim → Phoebe#sim-1')).toMatchObject({ visible: true, opacity: 0.4 });
    const missing = await task.call('invokeCapability', { id: 'observations.showObservationImage', input: { observation: 'Sim → Phoebe', recordId: 'nope' } });
    expect(missing).toMatchObject({ ok: false });
    tools.dispose();
  });
});
