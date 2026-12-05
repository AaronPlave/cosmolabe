import { describe, expect, it, vi } from 'vitest';
import { FakeViewer } from './__tests__/fake-host.js';
import { resultText, runAgent, AgentTransportError, type AgentResponse } from './agent-loop.js';
import { createCapabilityTools } from './capabilities.js';
import { execute } from './execute.js';
import { parse } from './parse.js';
import { builtinEventKinds } from '@cosmolabe/core';
import type { ScriptEventQuery, ScriptEventReference, ScriptEventFocusReceipt } from './contracts.js';
import { quote } from './snapshot.js';

describe('Event Finder shared script and capability path', () => {
  const reference = { scene: 1, query: 'q', id: 'result-0', revision: 3 };
  it('stops a script before capture on a stale computed reference and reports unsupported hosts', async () => {
    const host = new FakeViewer(), capture = vi.spyOn(host, 'screenshot');
    host.focusEventResult = (ref, anchor = 'inspect') => ({ status: 'stale-result', reference: ref, anchor, observation: host.getEventVisualization() });
    const source = `focusEventResult ${quote(JSON.stringify(reference))} start\nscreenshot`;
    await expect(execute(parse(source), host)).rejects.toThrow('Event focus stale-result');
    expect(capture).not.toHaveBeenCalled();
    Object.assign(host, { focusEventResult: undefined });
    await expect(execute(parse(source), host)).rejects.toThrow('not supported');
  });
  it('discovers the native methods, records partial visualization honestly and respects host-owned effects', async () => {
    const host = new FakeViewer();
    const read = host.getEventVisualization.bind(host);
    let selected = false;
    host.focusEventResult = (ref, anchor = 'inspect') => { selected = true; return { status: 'partial', reference: ref, anchor, observation: host.getEventVisualization() }; };
    host.getEventVisualization = () => ({ ...read(), selected: selected ? reference : null });
    const tools = createCapabilityTools(host), task = tools.begin();
    expect(tools.listCapabilities({ domain: 'events', limit: 12, query: 'getEventResultPage' }).items.some(c => c.id === 'events.getEventResultPage')).toBe(true);
    await task.call('describeCapabilities', { ids: ['events.focusEventResult', 'events.getEventVisualization'] });
    const result = await task.call('focusEventResult', { reference: JSON.stringify(reference), anchor: 'inspect' });
    // Focus selects; the selection is observed, so the receipt is complete. Drawing is presentation's business.
    expect(result).toMatchObject({ ok: true, outcome: { report: { status: 'met' } }, receipt: { status: 'completed', verification: 'observed', observation: { state: { events: { selected: reference, status: 'partial', renderer: null } } } } });
    tools.dispose();
    selected = false;
    const owned = createCapabilityTools(host, { omitted: { 'events.focusEventResult': 'Host owns event selection/time' } });
    expect(owned.describeCapabilities(['events.focusEventResult'])[0]).toMatchObject({ available: false });
    expect((await owned.begin().call('focusEventResult', { reference: JSON.stringify(reference) })).ok).toBe(false);
    expect(selected).toBe(false); owned.dispose();
  });
  it('requests a small default model page and preserves explicit pagination without inflating provider result budgets', async () => {
    const host = new FakeViewer();
    const read = host.getEventResultPage.bind(host);
    host.getEventResultPage = vi.fn((_id?: string, opts?: { offset?: number; limit?: number }) => ({ ...read(), total: 100, nextOffset: (opts?.offset ?? 0) + (opts?.limit ?? 1) }));
    const tools = createCapabilityTools(host, { surface: 'fixed' });
    const task = tools.begin();
    const page = await task.call('getEventResultPage', { query: 'q' });
    expect(host.getEventResultPage).toHaveBeenCalledWith('q', { offset: undefined, limit: 1 });
    expect(JSON.parse(resultText(page, 6000))).not.toHaveProperty('code', 'result-too-large');
    await task.call('getEventResultPage', { query: 'q', offset: 6, limit: 2 });
    expect(host.getEventResultPage).toHaveBeenLastCalledWith('q', { offset: 6, limit: 2 });
    expect(await task.call('getEventResultPage', { query: 'q', limit: 100 })).toMatchObject({ ok: true });
    expect(host.getEventResultPage).toHaveBeenLastCalledWith('q', { offset: undefined, limit: 5 });
    tools.dispose();
  });
  it('verifies Event Finder search completion separately from native draw and rejects false host success', async () => {
    const host = new FakeViewer();
    const definition = { id: 'q', label: 'Approach', enabled: true, visible: true, query: { id: 'q', kind: 'closest-approach', bodies: { observer: 'Cassini', target: 'Titan' }, window: { start: 0, end: 100 } } };
    const info = { status: 'available' as const, definition, coverage: null, error: null, provenance: null };
    Object.assign(host, { getEventQueryInfo: () => info,
      getEventSearch: () => ({ scene: 1, query: 'q', status: 'complete', progress: null, error: null, selected: null }),
      getEventResultPage: () => ({ status: 'no-results', total: 0, offset: 0, nextOffset: null, items: [], query: info }) });
    const tools = createCapabilityTools(host, { allowAuthoring: true, confirmAuthoring: async () => true });
    expect(await tools.call('upsertEventQuery', { definition: JSON.stringify(definition) })).toMatchObject({ ok: true, receipt: { status: 'completed', verification: 'observed' } });
    expect(await tools.call('runEventQuery', { id: 'q' })).toMatchObject({ ok: true, receipt: { status: 'completed', warnings: [] } });
    host.getEventQueryInfo = () => ({ ...info, status: 'unavailable', coverage: { status: 'available', exact: true, windows: [{ start: 10, end: 90 }], problems: [], caveats: [] }, error: { code: 'missing-coverage', message: 'private diagnostic' } });
    expect(await tools.call('upsertEventQuery', { definition: JSON.stringify(definition) })).toMatchObject({ ok: true, summary: expect.stringContaining('correct the window before running'), data: { query: { status: 'unavailable', coverage: { windows: [{ start: 10, end: 90 }] }, error: { code: 'missing-coverage' } } } });
    host.getEventQueryInfo = () => ({ ...info, definition: { ...definition, query: { ...definition.query, window: { start: 0, end: 50 } } } });
    expect(await tools.call('upsertEventQuery', { definition: JSON.stringify(definition) })).toMatchObject({ ok: false });
    // A host that reports success while this query's own results were never computed.
    Object.assign(host, { getEventSearch: () => ({ query: 'different', status: 'complete' }), getEventResultPage: () => ({ status: 'not-searched', total: 0, offset: 0, nextOffset: null, items: [], query: info }) });
    expect(await tools.call('runEventQuery', { id: 'q' })).toMatchObject({ ok: false });
    tools.dispose();
  });
  it('projects query/coverage/metric provenance without private solver text, URLs, frame names or arbitrary parameters', async () => {
    const host = new FakeViewer(), secret = 'https://private.example/token?secret=yes';
    host.getEventQueryInfo = () => ({ status: 'unavailable', definition: { id: 'q', label: secret, enabled: true, visible: true,
      query: { id: 'q', kind: 'closest-approach', bodies: { observer: 'Titan', target: 'Saturn' }, window: { start: 0, end: 100 }, step: 10, abcorr: 'NONE', params: { scope: 'local', maxRangeKm: 1000, arbitrary: secret } } },
      coverage: { status: 'unknown', exact: false, windows: [], problems: [secret], caveats: [secret] },
      error: { code: 'provider-error', message: secret }, provenance: { source: 'loaded-spice-kernels', kernelCount: 2, kernelRevision: 3, contextFrame: secret, calculationFrames: [secret], timeUnit: 'ET seconds past J2000', stepUnit: 's', abcorr: 'NONE', limitations: [secret] } });
    host.getEventResultPage = () => ({ status: 'ready', total: 1, offset: 0, nextOffset: null, query: host.getEventQueryInfo(), items: [{ reference, event: { id: reference.id, queryId: 'q', kind: 'closest-approach', label: secret, bodies: { target: 'Saturn' }, temporality: 'instant', et: 42,
      metrics: [{ key: 'range', label: secret, value: 123, unit: 'km' }, { key: secret, label: secret, value: 2, unit: secret }] } }] });
    const tools = createCapabilityTools(host), task = tools.begin();
    await task.call('describeCapabilities', { ids: ['events.getEventQueryInfo', 'events.getEventResultPage'] });
    const info = await task.call('getEventQueryInfo', { query: 'q' });
    const page = await task.call('getEventResultPage', { query: 'q', limit: 1 });
    expect(info).toMatchObject({ ok: true, data: { definition: { params: { scope: 'local', maxRangeKm: 1000 } }, provenance: { contextFrame: null, calculationFrames: [null] } } });
    expect(page).toMatchObject({ ok: true, data: { items: [{ reference, metrics: [{ key: 'range', value: 123, unit: 'km' }] }] } });
    expect(JSON.stringify([info, page])).not.toContain(secret); tools.dispose();
  });
});

describe('bounded Ask event presentation', () => {
  const use = (name: string, input: unknown): AgentResponse['content'][number] => ({ type: 'tool_use', id: name, name, input });
  const batch = (...content: AgentResponse['content']): AgentResponse => ({ stop: 'tool_use', content });
  const goal = use('checkGoal', { require: [] });
  const bodies = { observer: 'Europa Clipper', front: 'Europa', back: 'Sun' };
  const prompt = 'show me when clipper is shadowed by europa';

  function setup() {
    const host = new FakeViewer();
    host.listObjects = () => Object.values(bodies);
    let definition: ScriptEventQuery | null = null;
    let selected: { scene: number; query: string; id: string; revision: number } | null = null;
    const window = { start: 0, end: 2000 };
    const kind = builtinEventKinds().get('occultation')!;
    Object.assign(host, {
      getEventSearchOptions: () => ({ kinds: [{ kind: kind.kind, label: kind.label, roles: kind.roles, params: [], step: 20, abcorr: 'NONE' }],
        catalogWindow: window, suggestedWindow: window, coverage: { status: 'available', exact: true, windows: [window] } }),
    });
    host.upsertEventQuery = vi.fn(input => { definition = input; return true; });
    let revision = 3;
    host.getEventQueryInfo = () => ({ status: 'available', definition, coverage: null, error: null, provenance: null });
    host.getEventResultPage = () => ({ status: 'ready', items: definition ? [{
      reference: { scene: 1, query: definition.id, id: 'shadow', revision },
      event: { temporality: 'interval', kind: 'occultation', state: 'full', start: 1000, end: 1517,
        id: 'shadow', queryId: definition.id, label: 'Shadow', bodies },
    }] : [], total: 1, offset: 0, nextOffset: null, query: host.getEventQueryInfo() });
    const run = vi.spyOn(host, 'runEventQuery');
    const viz = host.getEventVisualization.bind(host);
    host.getEventVisualization = () => ({ ...viz(), selected, playing: false, et: selected ? 1258.5 : -1,
      presentation: { tracked: 'Europa', reference: 'Europa', participants: [{
        object: 'Europa', inView: false, drawEnabled: true, ndc: [2, 0, 0],
      }] },
    });
    host.presentEventResult = vi.fn(async (reference: ScriptEventReference): Promise<ScriptEventFocusReceipt> => {
      const current = reference.scene === host.scene?.id && reference.revision === revision && reference.query === definition?.id && reference.id === 'shadow';
      if (current) selected = reference;
      return { status: current ? 'partial' : 'stale-result', reference, anchor: 'middle', observation: host.getEventVisualization() };
    });
    const tools = createCapabilityTools(host, { allowAuthoring: true, surface: 'fixed' });
    return { host, run, tools, revision: () => ++revision };
  }

  it('salvages the computed interval after the model budget stops and continues using the typed reference', async () => {
    const { tools, host, run, revision } = setup();
    const send = vi.fn().mockResolvedValueOnce(batch(goal, use('findEvent', { kind: 'occultation', bodies })))
      .mockRejectedValueOnce(new AgentTransportError('test quota', 'cost_budget_exhausted', 429));
    const initial = await runAgent({ tools, prompt, transport: { send } });
    const event = initial.result.facts.find(f => f.kind === 'event-result');
    expect(event).toMatchObject({ interval: { durationSeconds: 517, state: 'full', presentation: 'incomplete' } });
    expect(initial.outcome).toMatchObject({ kind: 'error', code: 'cost_budget_exhausted' });
    expect(initial.answer).toMatch(/Europa blocked Sun.*8\.62 minutes.*couldn’t complete the camera view/s);
    expect(run).toHaveBeenCalledOnce();
    expect(host.upsertEventQuery).toHaveBeenCalledWith(expect.objectContaining({ query: expect.objectContaining({ window: { start: 0, end: 2000 }, bodies }) }), { scene: 1 });

    const reference = event?.kind === 'event-result' ? event.interval!.reference : null;
    const present = use('invokeCapability', { id: 'events.presentEventResult', input: { reference } });
    const read = use('describeCapabilities', { ids: ['events.presentEventResult'] });
    const continuation = vi.fn().mockResolvedValueOnce(batch(read, goal)).mockResolvedValueOnce(batch(present))
      .mockResolvedValue({ stop: 'end', content: [{ type: 'text', text: 'The computed eclipse interval is still selected. The camera view is incomplete.' }] });
    await runAgent({ tools, history: initial.messages, prompt: 'continue', transport: { send: continuation } });
    expect(JSON.stringify(continuation.mock.calls[0][0].messages)).toContain('Native computed intervals');
    expect(host.presentEventResult).toHaveBeenLastCalledWith(reference, undefined, expect.any(Object));
    expect(run).toHaveBeenCalledOnce();

    revision();
    const task = tools.begin();
    expect(await task.call('invokeCapability', { id: 'events.presentEventResult', input: { reference: 'shadow' } })).toMatchObject({ ok: false, code: 'invalid-input' });
    expect(await task.call('invokeCapability', { id: 'events.presentEventResult', input: { reference } })).toMatchObject({ ok: false, code: 'failed' });
    tools.dispose();
  });
  it('keeps a checked comparison when one interval could not be presented', async () => {
    const { tools, host } = setup();
    const readPage = host.getEventResultPage.bind(host);
    host.getEventResultPage = (query?: string) => {
      const page = readPage();
      if (query !== 'earlier') return page;
      const item = page.items[0]!;
      return {
        ...page, total: 2, items: [400, 700].map((start, i) => ({
          reference: { ...item.reference, query, id: `other-${i}` },
          event: { ...item.event, id: `other-${i}`, queryId: query, temporality: 'interval', start, end: start + 300 },
        })),
      };
    };
    const comparison = 'The earlier shadow lasted 5 minutes. The later shadow lasted about 8.6 minutes, roughly 3.6 minutes longer.';
    const send = vi.fn().mockResolvedValueOnce(batch(goal, use('findEvent', { kind: 'occultation', bodies })))
      .mockResolvedValueOnce(batch(use('describeCapabilities', { ids: ['events.getEventResultPage'] })))
      .mockResolvedValueOnce(batch(use('invokeCapability', { id: 'events.getEventResultPage', input: { query: 'earlier', limit: 2 } })))
      .mockResolvedValueOnce({ stop: 'end', content: [{ type: 'text', text: comparison }] });
    const result = await runAgent({ tools, prompt: 'Compare the shadow durations and show the later one.', transport: { send } });
    const intervals = result.result.facts.flatMap(f => f.kind === 'event-result' && f.interval ? [f.interval] : []);
    expect(intervals.map(i => i.durationSeconds)).toEqual([517, 300, 300]);
    expect(intervals[0]?.presentation).toBe('incomplete');
    expect(result.answer).toBe(`${comparison}\n\nThe viewer did not verify a complete camera presentation for the occultation starting at 2000-01-01 12:15:35 UTC.`);
    expect(result.messages.at(-1)?.content).toEqual([{ type: 'text', text: result.answer }]);
    expect(result.result.answerSource).toBe('model');
    expect(send).toHaveBeenCalledTimes(4);
    tools.dispose();
  });
  it('does not present an interval that finishes after Stop', async () => {
    const { tools, host } = setup();
    let finish!: () => void;
    host.runEventQuery = id => new Promise(resolve => {
      finish = () => resolve({ query: id, scene: 1, status: 'complete', error: null, progress: null, selected: null });
    });
    const task = tools.begin();
    const pending = task.call('findEvent', { kind: 'occultation', bodies });
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    task.cancel();
    finish();
    expect(await pending).toMatchObject({ ok: false, code: 'cancelled' });
    expect(host.presentEventResult).not.toHaveBeenCalled();
    tools.dispose();
  });

});
