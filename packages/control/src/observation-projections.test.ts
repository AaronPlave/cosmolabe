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
    const removed = await task.call('invokeCapability', { id: 'observations.removeObservationProjection', input: { id } });
    expect(removed).toMatchObject({ ok: true });
    expect(host.projections).toHaveLength(0);
    tools.dispose();
  });
});
