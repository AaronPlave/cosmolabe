import { describe, expect, it } from 'vitest';
import { etFromCalendarString } from '@cosmolabe/core';
import { createAgentTools, fixedAgentDefinitions, type AgentToolResult } from './agent.js';
import { VERBS } from './verbs.js';
import { AgentTransportError, runAgent, type AgentRequest, type AgentResponse, type AgentTransport } from './agent-loop.js';
import { FakeViewer } from './__tests__/fake-host.js';
import type { ScriptActivity, ScriptInstrument, ViewerControl } from './contracts.js';

const fail = (r: AgentToolResult) => {
  if (r.ok) throw new Error(`expected a failure, got ${r.summary}`);
  return r;
};

/** A microtask boundary, so a flight wait has subscribed before the test lands it. */
const tick = () => new Promise((r) => setTimeout(r, 0));

function land(host: FakeViewer, outcome: 'arrived' | 'stopped' | 'interrupted') {
  const flight = host.flight!;
  host.flight = null;
  if (outcome === 'arrived') host.tracked = flight.target;
  host.emit('flightEnd', { id: flight.id, target: flight.target, path: flight.path, outcome });
}

const FLIGHT_5: ScriptActivity = {
  id: 'ingenuity-flight-5', name: 'Flight 5', kind: 'flight', vehicle: 'Ingenuity', body: 'Mars', start: 100, end: 208,
  temporality: 'interval',
  provenance: { source: 'catalog', version: '1', authority: 'JPL', timing: 'reconstructed', limitations: 'none' },
};

describe('agent tools: discovery', () => {
  it('reports bounded physical instrument reasons independently of freshness and render errors', async () => {
    const instrument: ScriptInstrument = { sensor: 'NAC', spacecraft: 'Spacecraft', target: null,
      fov: null, viewFov: [1,1], pointing: 'unavailable', pointingUnavailable: "Spacecraft's attitude is unavailable at this time.",
      observation: 'synthetic-scene-view', observedEt: 123, fresh: false, renderError: null };
    const host = Object.assign(new FakeViewer(), { getInstrument: () => instrument });
    const tools = createAgentTools(host);
    expect(await tools.call('getInstrument', {})).toMatchObject({ ok: true, data: {
      pointingUnavailable: 'Attitude is unavailable at this time.', fresh: false, observedEt: 123, renderError: null,
    } });
    instrument.pointingUnavailable = 'NAC or its spacecraft has no state or attitude at this time.';
    expect(await tools.call('getInstrument', {})).toMatchObject({ data: { pointingUnavailable: 'Sensor or spacecraft state or attitude is unavailable at this time.' } });
    instrument.pointingUnavailable = 'NAC: geometry.mounting.boresight is zero.';
    expect(await tools.call('getInstrument', {})).toMatchObject({ data: { pointingUnavailable: 'geometry.mounting.boresight is zero.' } });
    instrument.pointingUnavailable = 'Private fault https://secret.example/file?token=secret /private/data';
    expect(await tools.call('getInstrument', {})).toMatchObject({ data: { pointingUnavailable: 'Physical pointing is unavailable; details remain local.' } });
    instrument.pointingUnavailable = null; instrument.pointing = 'spice'; instrument.renderError = 'Instrument frame could not be rendered.';
    expect(await tools.call('getInstrument', {})).toMatchObject({ data: { pointingUnavailable: null, pointing: 'spice', fresh: false, renderError: instrument.renderError } });
  });
  it('resolves every fixed camera tool to a registered callable host operation', () => {
    const host = new FakeViewer();
    // Measured-result navigation is a specialized tool with run/state checks,
    // not a scripting verb. Its execution is covered by trajectory-analysis-agent.
    expect(fixedAgentDefinitions().find(t => t.name === 'navigateToAnalysisResult')).toMatchObject({
      effect: 'camera', method: 'navigateToAnalysisResult',
    });
    for (const tool of fixedAgentDefinitions().filter(t => t.effect === 'camera' && t.name !== 'navigateToAnalysisResult')) {
      const spec = VERBS.get(tool.name)!;
      expect(spec, tool.name).toBeDefined();
      expect(tool.method).toBe(spec.method);
      expect(typeof (host as ViewerControl)[spec.method]).toBe('function');
      expect(Object.keys(tool.inputSchema.properties!)).toEqual(spec.params.map(p => p.name));
      expect(tool.inputSchema.required).toEqual(spec.params.filter(p => !p.optional).map(p => p.name));
    }
  });

  it('exposes and dispatches all four native orbital rotations with numeric angle and optional duration', async () => {
    const host = new FakeViewer();
    const tools = createAgentTools(host);
    expect(tools.list().map(t => t.name)).not.toContain('circleCenter');
    for (const direction of ['Right', 'Left', 'Up', 'Down']) {
      const name = `circleCenter${direction}`;
      expect(tools.list().find(t => t.name === name)).toMatchObject({
        effect: 'camera',
        inputSchema: {
          type: 'object', additionalProperties: false, required: ['degrees'],
          properties: { degrees: { type: 'number' }, seconds: { type: 'number' } },
        },
      });
      expect(fail(await tools.call(name, {})).code).toBe('invalid-input');
      expect(fail(await tools.call(name, { degrees: 'forty-five' })).code).toBe('invalid-input');
      expect(fail(await tools.call(name, { degrees: 45, seconds: 'two' })).code).toBe('invalid-input');
      expect(host.calls).toHaveLength(0);
      expect((await tools.call(name, { degrees: 45 })).ok).toBe(true);
      expect((await tools.call(name, { degrees: -30, seconds: 2 })).ok).toBe(true);
      expect(host.calls.splice(0)).toEqual([
        `circleCenter("${direction.toLowerCase()}", 45, undefined)`,
        `circleCenter("${direction.toLowerCase()}", -30, 2)`,
      ]);
    }
    Object.defineProperty(host, 'circleCenter', { value: undefined });
    expect(tools.list().some(t => t.name.startsWith('circleCenter'))).toBe(false);
  });

  it('lists only tools whose capability the host has', () => {
    const full = createAgentTools(new FakeViewer()).list().map((t) => t.name);
    expect(full).toEqual(expect.arrayContaining(['describeScene', 'resolve', 'searchPlaces', 'flyTo', 'gotoPlace', 'showImagery']));
    // Out of the curated set: files, raw poses, sequencing.
    expect(full).not.toEqual(expect.arrayContaining(['screenshot']));
    for (const name of ['record', 'setCamera', 'wait', 'runTo']) expect(full).not.toContain(name);

    const host = new FakeViewer() as Partial<FakeViewer>;
    delete (host as { searchPlaces?: unknown }).searchPlaces;
    Object.defineProperty(host, 'searchPlaces', { value: undefined });
    Object.defineProperty(host, 'gotoPlace', { value: undefined });
    const bare = createAgentTools(host as ViewerControl).list().map((t) => t.name);
    expect(bare).not.toContain('searchPlaces');
    expect(bare).not.toContain('gotoPlace');
  });

  it('describes every input as a closed schema', () => {
    for (const tool of createAgentTools(new FakeViewer()).list()) {
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(tool.description.length).toBeGreaterThan(10);
    }
    const flyTo = createAgentTools(new FakeViewer()).list().find((t) => t.name === 'flyTo')!;
    expect(flyTo.inputSchema.required).toEqual(['object']);
    expect(flyTo.inputSchema.properties!.path).toEqual({ type: 'string', enum: ['direct', 'overview'] });
  });
});

describe('agent tools: validation', () => {
  const tools = createAgentTools(new FakeViewer());

  it('rejects unknown fields, missing fields, wrong types and bad enums before anything runs', async () => {
    expect(fail(await tools.call('select', { object: 'Titan', extra: 1 }))).toMatchObject({ code: 'invalid-input', error: expect.stringContaining('unknown field "extra"') });
    expect(fail(await tools.call('select', {}))).toMatchObject({ code: 'invalid-input', error: expect.stringContaining('missing "object"') });
    expect(fail(await tools.call('setTimeRate', { rate: 'ten' }))).toMatchObject({ code: 'invalid-input', error: 'rate must be a number' });
    expect(fail(await tools.call('flyTo', { object: 'Titan', path: 'scenic' }))).toMatchObject({ code: 'invalid-input' });
    expect(fail(await tools.call('select', 'Titan'))).toMatchObject({ code: 'invalid-input' });
  });

  it('names a near miss for an unknown tool', async () => {
    expect(fail(await tools.call('flyto', { object: 'Titan' }))).toMatchObject({ code: 'unknown-tool', error: expect.stringContaining('"flyTo"') });
  });

  it('refuses unknown names with the scene\'s real ones, like a script line', async () => {
    const r = fail(await tools.call('select', { object: 'Titn' }));
    expect(r.code).toBe('refused');
    expect(r.error).toContain('did you mean "Titan"');
  });

  it('reports what the viewer threw', async () => {
    const host = new FakeViewer();
    const r = fail(await createAgentTools(host).call('gotoPlace', { place: '["titan-names","43"]' }));
    expect(r).toMatchObject({ code: 'failed', error: expect.stringContaining('frame mismatch') });
  });

  it('takes a time as a calendar string or seconds past J2000', async () => {
    const host = new FakeViewer();
    const calls: unknown[] = [];
    host.setTime = (when) => { calls.push(when); host.time = when.kind === 'et' ? when.et : etFromCalendarString(when.text); return true; };
    const t = createAgentTools(host);
    expect((await t.call('setTime', { when: '2021-04-30T19:00:00' })).ok).toBe(true);
    expect((await t.call('setTime', { when: 1000 })).ok).toBe(true);
    expect(calls).toEqual([{ kind: 'calendar', text: '2021-04-30T19:00:00' }, { kind: 'et', et: 1000 }]);
  });
});

describe('agent tools: scene context', () => {
  it('describes the scene, bounded, with explicit gaps', async () => {
    const host = new FakeViewer();
    host.objects = Array.from({ length: 100 }, (_, i) => `Object ${i}`);
    host.selected = 'Object 3';
    const r = await createAgentTools(host, { formatTime: () => '2000-01-01T12:00:00' }).call('describeScene', {});
    if (!r.ok) throw new Error(r.error);
    const data = r.data as Record<string, any>;
    expect(data.scene).toEqual({ id: 1, catalog: 'Cassini', ready: true });
    expect(data.time.utc).toBe('2000-01-01T12:00:00');
    expect(data.objects.total).toBe(100);
    expect(data.objects.names).toHaveLength(40);
    expect(data.selectedObject).toBe('Object 3');
    expect(data).not.toHaveProperty('selected');
    expect(data.unsupported).toEqual(['surface datasets']);
  });

  it('reports the imagery of the body in focus', async () => {
    const host = new FakeViewer();
    host.tracked = 'Titan';
    const r = await createAgentTools(host).call('describeScene', {});
    const imagery = (r as { data: Record<string, any> }).data.focusImagery;
    expect(imagery.layers.map((l: { id: string }) => l.id)).toEqual(['iss', 'radar']);
    expect(imagery.imageryOnly).toBe(true);
  });

  it('resolves across kinds and flags ambiguity', async () => {
    const host = new FakeViewer();
    (host as ViewerControl).listActivities = () => [FLIGHT_5, { ...FLIGHT_5, id: 'ingenuity-flight-6', name: 'Flight 6' }];
    const tools = createAgentTools(host);
    const one = await tools.call('resolve', { query: 'flight 5' });
    expect((one as { data: any }).data).toEqual({ candidates: [{ kind: 'activity', id: 'ingenuity-flight-5', label: 'Flight 5', detail: 'flight, Ingenuity' }], ambiguous: false, activityMatches:{total:1,returned:1,complete:true} });
    const many = await tools.call('resolve', { query: 'mare', kinds: ['place'] });
    expect((many as { data: any }).data.ambiguous).toBe(true);
    const typo = await tools.call('resolve', { query: 'Enceladas', kinds: ['object'] });
    expect((typo as { data: any }).data.candidates[0].id).toBe('Enceladus');
    const none = await tools.call('resolve', { query: 'Ingenuity', kinds: ['object'] });
    expect((none as { summary: string }).summary).toContain('Nothing in this scene');
  });

  it('carries place provenance and availability', async () => {
    const r = await createAgentTools(new FakeViewer()).call('searchPlaces', { query: 'ligeia' });
    expect((r as { data: any }).data[0]).toMatchObject({ name: 'Ligeia Mare', unavailable: expect.stringContaining('unavailable'), source: { kind: 'catalog', identity: null, revision: null } });
  });

  it('says plainly when a body has no imagery', async () => {
    const tools = createAgentTools(new FakeViewer());
    expect(await tools.call('getImagery', { object: 'Saturn' })).toMatchObject({ ok: true, summary: 'Saturn has no independently managed overlays. Use getSurfaceData for terrain, cube imagery and textures.' });
    expect(fail(await tools.call('getImagery', { object: 'Satrun' })).error).toContain('did you mean "Saturn"');
  });
});

describe('agent tools: completion, supersession, takeover, stale scenes', () => {
  it('returns from a flight when it arrives', async () => {
    const host = new FakeViewer();
    const pending = createAgentTools(host).call('flyTo', { object: 'Titan' });
    await tick();
    land(host, 'arrived');
    expect(await pending).toMatchObject({ ok: true, summary: expect.stringContaining('flyTo Titan: arrived at Titan.'), completion: { kind: 'flight', id: expect.any(Number), outcome: 'arrived' }, outcome: { report: { status: 'met' } } });
  });

  it('leaves the camera to a person who takes it, for the rest of the task', async () => {
    const host = new FakeViewer();
    const task = createAgentTools(host).begin();
    const pending = task.call('flyTo', { object: 'Titan' });
    await tick();
    land(host, 'interrupted');
    expect(fail(await pending)).toMatchObject({ code: 'interrupted' });
    const before = host.calls.length;
    expect(fail(await task.call('jumpTo', { object: 'Saturn' }))).toMatchObject({ code: 'interrupted' });
    expect(host.calls.length).toBe(before);
    // Non-camera work still runs.
    expect((await task.call('select', { object: 'Saturn' })).ok).toBe(true);
  });

  it('a newer task supersedes the one running', async () => {
    const host = new FakeViewer();
    const tools = createAgentTools(host);
    const first = tools.begin();
    const pending = first.call('flyTo', { object: 'Titan' });
    await tick();
    const second = tools.begin();
    expect(fail(await pending)).toMatchObject({ code: 'superseded' });
    expect(fail(await first.call('select', { object: 'Titan' }))).toMatchObject({ code: 'superseded' });
    expect((await second.call('select', { object: 'Titan' })).ok).toBe(true);
  });

  it('cancelling stops the flight it waits on', async () => {
    const host = new FakeViewer();
    const tools = createAgentTools(host);
    const task = tools.begin();
    const pending = task.call('flyTo', { object: 'Titan' });
    await tick();
    tools.cancel();
    expect(fail(await pending)).toMatchObject({ code: 'cancelled' });
    expect(host.calls).toContain('stopFlight()');
  });

  it('waits for its own flight, not for another command\'s end', async () => {
    const host = new FakeViewer();
    const task = createAgentTools(host).begin();
    const pending = task.call('flyTo', { object: 'Titan' });
    await tick();
    const own = host.flight!.id;
    // A host's flight ends (a different id): it is not this wait's end.
    host.emit('flightEnd', { id: own + 100, target: 'Saturn', path: 'direct', outcome: 'arrived' });
    await tick();
    let settled = false;
    void pending.then(() => { settled = true; });
    await tick();
    expect(settled).toBe(false);
    land(host, 'arrived');
    expect(await pending).toMatchObject({ ok: true, summary: expect.stringContaining('flyTo Titan: arrived at Titan.'), completion: { kind: 'flight', id: expect.any(Number), outcome: 'arrived' }, outcome: { report: { status: 'met' } } });
  });

  it('reports its flight stopped when another command replaces it, and does not wait on the replacement', async () => {
    const host = new FakeViewer();
    const tools = createAgentTools(host);
    const task = tools.begin();
    const pending = task.call('flyTo', { object: 'Titan' });
    await tick();
    const own = host.flight!;
    // A host starts its own flight; the agent's ends as stopped.
    host.flyTo('Saturn');
    host.emit('flightEnd', { id: own.id, target: own.target, path: own.path, outcome: 'stopped' });
    expect(fail(await pending)).toMatchObject({ code: 'failed', error: expect.stringContaining('stopped by another camera command') });
  });

  it('does not wait on a flight it did not start', async () => {
    const host = new FakeViewer();
    host.flyTo('Saturn'); // the host's own flight, already playing
    const task = createAgentTools(host).begin();
    // jumpTo starts no flight; the one playing is not this call's.
    expect(await task.call('jumpTo', { object: 'Titan' })).toMatchObject({ ok: true, summary: 'jumpTo Titan: done.' });
  });

  it('Stop ends the request only when no flight is its own', async () => {
    const host = new FakeViewer();
    const tools = createAgentTools(host);
    const task = tools.begin();
    // The model is still thinking when the host starts a flight.
    host.flyTo('Saturn');
    const flight = host.flight!.id;
    tools.cancel();
    expect(host.calls).not.toContain('stopFlight()');
    expect(host.flight?.id).toBe(flight);
    expect(fail(await task.call('select', { object: 'Titan' }))).toMatchObject({ code: 'cancelled' });
  });

  it('Stop does not stop a flight a host started after the task\'s own had ended', async () => {
    const host = new FakeViewer();
    const tools = createAgentTools(host);
    const task = tools.begin();
    const pending = task.call('flyTo', { object: 'Titan' });
    await tick();
    land(host, 'arrived');
    await pending;
    host.flyTo('Saturn');
    tools.cancel();
    expect(host.calls).not.toContain('stopFlight()');
    expect(host.flight?.target).toBe('Saturn');
  });

  it('refuses a place ref in a scene that replaced the one it was read from, even when the new scene reuses the ref', async () => {
    const host = new FakeViewer();
    const task = createAgentTools(host).begin();
    const place = host.places[0];
    host.scene = { id: 2, catalog: 'Other', ready: true }; // same layer and feature ids, a different catalog
    expect(fail(await task.call('gotoPlace', { place: place.ref }))).toMatchObject({ code: 'stale' });
    expect(host.calls.filter((c) => c.startsWith('gotoPlace'))).toEqual([]);
  });

  it('refuses to act on a scene loaded after the task began', async () => {
    const host = new FakeViewer();
    const task = createAgentTools(host).begin();
    host.scene = { id: 2, catalog: 'Cassini', ready: true };
    expect(fail(await task.call('select', { object: 'Titan' }))).toMatchObject({ code: 'stale' });
    expect(host.calls).toEqual([]);
  });

  it('ends a flight wait when the scene is replaced', async () => {
    const host = new FakeViewer();
    const task = createAgentTools(host).begin();
    const pending = task.call('flyTo', { object: 'Titan' });
    await tick();
    host.scene = { id: 2, catalog: 'Other', ready: false };
    host.emit('load', { objects: [] });
    expect(fail(await pending)).toMatchObject({ code: 'stale' });
  });

  it('refuses writes with no scene loaded', async () => {
    const host = new FakeViewer();
    host.scene = null;
    const tools = createAgentTools(host);
    expect(fail(await tools.call('select', { object: 'Titan' }))).toMatchObject({ code: 'no-scene' });
    expect(await tools.call('describeScene', {})).toMatchObject({ ok: true, summary: 'No scene is loaded.' });
  });
});

/** A scripted model: each reply in turn, recording what it was sent. */
class MockTransport implements AgentTransport {
  readonly requests: AgentRequest[] = [];
  constructor(private readonly replies: (AgentResponse | ((req: AgentRequest) => AgentResponse | Promise<AgentResponse>))[]) {}
  async send(request: AgentRequest): Promise<AgentResponse> {
    this.requests.push({ ...request, messages: [...request.messages] });
    const next = this.replies.shift();
    if (!next) throw new Error('mock transport: no reply left');
    return typeof next === 'function' ? next(request) : next;
  }
}

const use = (id: string, name: string, input: unknown) => ({ type: 'tool_use' as const, id, name, input });

describe('runAgent: the transport gives out partway', () => {
  const budget = () => new AgentTransportError('the model proxy answered 429: the proxy has spent its token budget', 'budget_exhausted', 429);
  const round = (n: number): AgentResponse => ({ stop: 'tool_use', content: [...(n === 1 ? [use('g', 'checkGoal', { require: [] })] : []), use(`s${n}`, 'select', { object: n % 2 ? 'Titan' : 'Saturn' })] });

  // A cap hit before any action, after one round, and after five.
  for (const rounds of [0, 1, 5]) {
    it(`after ${rounds} round${rounds === 1 ? '' : 's'}: an error with its code, a valid history, and no late calls`, async () => {
      const host = new FakeViewer();
      const replies: (AgentResponse | (() => never))[] = Array.from({ length: rounds }, (_, i) => round(i + 1));
      replies.push(() => { throw budget(); });
      const transport = new MockTransport(replies as never);
      const seen: string[] = [];
      const run = await runAgent({ transport, tools: createAgentTools(host), prompt: 'tour', onEvent: (e) => { if (e.type === 'tool-result') seen.push(`${e.name}:${e.result.ok}`); } });
      expect(run.outcome).toEqual({ kind: 'error', message: expect.stringContaining('token budget'), code: 'budget_exhausted' });
      // Only the rounds that ran acted, once each, and nothing ran after the failure.
      expect(seen.filter(s => s.startsWith('select'))).toEqual(Array(rounds).fill('select:true'));
      expect(host.calls.filter((c) => c.startsWith('select'))).toHaveLength(rounds);
      expect(transport.requests).toHaveLength(rounds + 1);
      // Ends on the last results (or the prompt), so the next request continues a valid conversation.
      expect(run.messages.at(-1)!.role).toBe('user');
      const toolUses = run.messages.flatMap((m) => m.content.filter((c) => c.type === 'tool_use'));
      const results = run.messages.flatMap((m) => m.content.filter((c) => c.type === 'tool_result'));
      expect(results).toHaveLength(toolUses.length);
    });
  }

  it('leaves a transport failure without a code as a plain error', async () => {
    const transport = new MockTransport([() => { throw new Error('boom'); }] as never);
    const run = await runAgent({ transport, tools: createAgentTools(new FakeViewer()), prompt: 'x' });
    expect(run.outcome).toEqual({ kind: 'error', message: 'boom' });
  });
});

describe('runAgent', () => {
  it.each(['The viewer is still on the Titan closest approach.', 'The viewer is unchanged, so the Titan result is still the one framed.'])('checks final selection on a no-change comparison: %s', async text => {
    const tools = createAgentTools(new FakeViewer());
    tools.inspect = () => ({ ok: true, summary: 'Current selection', facts: [{ kind: 'current-event', query: 'saturn-max', id: 'max', observer: 'Saturn', target: 'Cassini', utc: '2004-08-27T08:56:46Z' }] });
    const transport = new MockTransport([
      { stop: 'end', content: [{ type: 'text', text }] },
      { stop: 'end', content: [{ type: 'text', text }] },
    ]);
    const run = await runAgent({ transport, tools, prompt: 'compare that with the Titan encounter' });
    expect(JSON.stringify(transport.requests[0].messages.at(-1))).toContain('Current native selected event: Saturn–Cassini');
    expect(run.result.status).toBe('no-change');
    expect(run.result.answerSource).toBe('host-facts');
    expect(run.result.answerIssues[0]).toContain('native selected event is Saturn–Cassini');
    expect(run.answer).toContain('native selected event is Saturn–Cassini');
    expect(run.goals).toEqual([]);
    tools.dispose();
  });
  it('runs a multi-step request, reporting partial failure, with a valid history', async () => {
    const host = new FakeViewer();
    const transport = new MockTransport([
      { stop: 'tool_use', content: [{ type: 'provider', block: { type: 'thinking', thinking: '', signature: 's' } }, use('g', 'checkGoal', { require: [] }), use('a', 'select', { object: 'Titan' }), use('b', 'showImagery', { object: 'Titan', layer: 'ctx', visible: true })] },
      { stop: 'end', content: [{ type: 'text', text: 'Selected Titan; it has no "ctx" layer.' }] },
    ]);
    const events: string[] = [];
    const run = await runAgent({
      transport, tools: createAgentTools(host), prompt: 'select titan and show ctx',
      onEvent: (e) => events.push(e.type === 'tool-result' ? `${e.name}:${e.result.ok}` : e.type),
    });
    expect(run.outcome).toEqual({ kind: 'done' });
    expect(events).toEqual(['thinking', 'tool', 'checkGoal:true', 'tool', 'select:true', 'tool', 'showImagery:false', 'thinking', 'text']);
    expect(run.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    // The provider block went back untouched, and both calls got results.
    const second = transport.requests[1];
    expect(second.messages[1].content[0]).toEqual({ type: 'provider', block: { type: 'thinking', thinking: '', signature: 's' } });
    const results = second.messages[2].content;
    expect(results.map((r) => r.type === 'tool_result' && [r.toolUseId, r.isError])).toEqual([['g', false], ['a', false], ['b', true]]);
    expect(JSON.stringify(results[2])).toContain('layers: iss, radar');
  });

  it('stops at the step limit', async () => {
    const replies = Array.from({ length: 3 }, (_, i) => ({ stop: 'tool_use' as const, content: [use(`t${i}`, 'describeScene', {})] }));
    const run = await runAgent({ transport: new MockTransport(replies), tools: createAgentTools(new FakeViewer()), prompt: 'loop', maxSteps: 3 });
    expect(run.outcome).toEqual({ kind: 'step-limit' });
  });

  it('turns a transport failure into an outcome', async () => {
    const run = await runAgent({ transport: { send: async () => { throw new Error('502 from proxy'); } }, tools: createAgentTools(new FakeViewer()), prompt: 'hi' });
    expect(run.outcome).toEqual({ kind: 'error', message: '502 from proxy' });
    expect(run.messages).toHaveLength(1);
  });

  it('drops a reply that arrives after a newer request', async () => {
    const host = new FakeViewer();
    const tools = createAgentTools(host);
    const task = tools.begin();
    const transport = new MockTransport([() => {
      tools.begin(); // the person asked something else meanwhile
      return { stop: 'tool_use', content: [use('a', 'select', { object: 'Titan' })] };
    }]);
    const run = await runAgent({ transport, tools, task, prompt: 'select titan' });
    expect(run.outcome).toEqual({ kind: 'superseded' });
    expect(host.calls).toEqual([]);
    expect(run.messages.at(-1)!.role).toBe('user');
  });

  it('continues a conversation from its history', async () => {
    const tools = createAgentTools(new FakeViewer());
    const first = await runAgent({ transport: new MockTransport([{ stop: 'end', content: [{ type: 'text', text: 'Hi.' }] }]), tools, prompt: 'hello' });
    const transport = new MockTransport([{ stop: 'end', content: [{ type: 'text', text: 'Again.' }] }]);
    const second = await runAgent({ transport, tools, history: first.messages, prompt: 'again' });
    expect(transport.requests[0].messages).toHaveLength(3);
    expect(second.messages).toHaveLength(4);
  });
});

describe('runAgent: acceptance scenarios', () => {

  it('marks narration beside tool calls apart from the answer, and reports only what ran', async () => {
    const host = new FakeViewer();
    const transport = new MockTransport([
      { stop: 'tool_use', content: [{ type: 'text', text: 'The object Mars is clearly meant.' }, use('a', 'describeScene', {})] },
      { stop: 'tool_use', content: [use('b', 'resolve', { query: 'Titan' }), use('g', 'checkGoal', { require: [] }), use('c', 'select', { object: 'Titan' })] },
      { stop: 'end', content: [{ type: 'text', text: 'Selected Titan.' }] },
    ]);
    const texts: { text: string; final: boolean }[] = [];
    const results: string[] = [];
    const run = await runAgent({
      transport, tools: createAgentTools(host), prompt: 'select titan',
      onEvent: (e) => {
        if (e.type === 'text') texts.push({ text: e.text, final: e.final });
        if (e.type === 'tool-result') results.push(`${e.name}:${e.result.ok}`);
      },
    });
    expect(run.outcome).toEqual({ kind: 'done' });
    expect(texts).toEqual([{ text: 'The object Mars is clearly meant.', final: false }, { text: 'Selected Titan.', final: true }]);
    expect(results).toEqual(['describeScene:true', 'resolve:true', 'checkGoal:true', 'select:true']);
    expect(host.calls.filter((c) => c.startsWith('select'))).toHaveLength(1);
  });

  it('does not run a round\'s calls after the scene is replaced between rounds, and never touches the new scene', async () => {
    const host = new FakeViewer();
    const tools = createAgentTools(host);
    const transport = new MockTransport([
      () => ({ stop: 'tool_use', content: [use('g', 'checkGoal', { require: [] }), use('a', 'select', { object: 'Titan' })] }),
      () => {
        host.scene = { id: 2, catalog: 'Other', ready: true }; // a catalog loaded while the model was thinking
        return { stop: 'tool_use', content: [use('b', 'gotoPlace', { place: host.places[0].ref }), use('c', 'select', { object: 'Saturn' })] };
      },
      { stop: 'end', content: [{ type: 'text', text: 'unused' }] },
    ]);
    const results: [string, boolean, string | undefined][] = [];
    const run = await runAgent({
      transport, tools, prompt: 'go',
      onEvent: (e) => { if (e.type === 'tool-result') results.push([e.name, e.result.ok, e.result.ok ? undefined : e.result.code]); },
    });
    expect(results).toEqual([['checkGoal', true, undefined], ['select', true, undefined], ['gotoPlace', false, 'stale'], ['select', false, 'stale']]);
    expect(host.calls.filter((c) => c.startsWith('gotoPlace'))).toEqual([]);
    expect(host.calls.filter((c) => c.startsWith('select'))).toHaveLength(1);
    expect(run.outcome).toEqual({ kind: 'stale' });
  });

  it('reports ambiguity as candidates, with their kinds, and missing data as missing', async () => {
    const host = new FakeViewer();
    host.places.push({ ...host.places[0], ref: '["names","7"]', name: 'Titan', feature: '7' });
    const tools = createAgentTools(host);
    const two = await tools.call('resolve', { query: 'Titan' });
    expect(two).toMatchObject({ ok: true, summary: expect.stringContaining('2 candidates'), data: { ambiguous: true } });
    expect((two as { data: { candidates: { kind: string }[] } }).data.candidates.map((c) => c.kind).sort()).toEqual(['object', 'place']);
    // Nothing invented for a landing site the scene does not have.
    expect(await tools.call('resolve', { query: 'Atlantis landing' })).toMatchObject({ ok: true, summary: expect.stringContaining('Nothing in this scene matches'), data: { ambiguous: false, candidates: [] } });
    expect(await tools.call('searchPlaces', { query: 'Atlantis' })).toMatchObject({ ok: true, summary: '0 places found.' });
    // A place the viewer cannot reach is refused with its reason, not flown to.
    const refused = await tools.call('gotoPlace', { place: host.places[1].ref });
    expect(refused).toMatchObject({ ok: false });
    expect(host.calls.filter((c) => c.startsWith('gotoPlace')).length).toBeLessThanOrEqual(1);
  });

  it('keeps a scripted multi-step flight request honest: only a completed flight is reported arrived', async () => {
    const host = new FakeViewer();
    const tools = createAgentTools(host);
    const transport = new MockTransport([
      { stop: 'tool_use', content: [use('a', 'describeScene', {}), use('g', 'checkGoal', { require: [] }), use('b', 'flyTo', { object: 'Titan' })] },
      (req) => ({ stop: 'end', content: [{ type: 'text', text: JSON.stringify(req.messages.at(-1)!.content.map((c) => c.type === 'tool_result' && c.isError)) }] }),
    ]);
    const pending = runAgent({ transport, tools, prompt: 'fly to titan' });
    await tick();
    await tick();
    // The person takes the camera before it lands: the flight is reported interrupted, not arrived.
    land(host, 'interrupted');
    const run = await pending;
    expect(run.outcome).toEqual({ kind: 'done' });
    const toolResults = transport.requests[1].messages.at(-1)!.content;
    const fly = toolResults.find((c) => c.type === 'tool_result' && c.toolUseId === 'b');
    expect(JSON.stringify(fly)).toContain('interrupted');
    expect(JSON.stringify(fly)).not.toContain('arrived');
  });
});

// The Ingenuity at Jezero case: the activity says its site by name, the place layer has a place by that
// name with the source's own attributes, and nothing links them but the name.
class MissionViewer extends FakeViewer {
  readonly activities: ScriptActivity[] = [
    {
      ...FLIGHT_5, id: 'ingenuity:flight:5', name: 'Flight 5', start: 673687471, end: 673687579.2, site: 'Airfield B', mission: 'Mars 2020',
      references: { trajectory: 'Ingenuity' },
      provenance: { source: 'https://mars.nasa.gov/maps/location/?mission=M20', version: 'pinned', authority: 'estimated', timing: 'estimated', limitations: 'Observed horizontal path with estimated 3D playback, not precise flight telemetry.' },
    },
    { ...FLIGHT_5, id: 'ingenuity:flight:6', name: 'Flight 6', site: 'Airfield C', start: 675019097.7, end: 675019200 },
    { ...FLIGHT_5, id: 'ingenuity:flight:7', name: 'Flight 7', site: 'Airfield D', references: { location: '["ingenuity-sites","airfield-7"]' }, start: 676000000, end: 676000100 },
  ];
  selectedActivityId: string | null = null;
  /** A selection something else changes behind the caller's back. */
  loseSelection = false;
  constructor() {
    super();
    const site = (name: string, feature: string, fields: Record<string, string | number>) => ({
      ref: `["ingenuity-sites","${feature}"]`, name, body: 'Mars', layer: { id: 'ingenuity-sites', name: 'Ingenuity sites' }, feature, kind: 'mission-site',
      origin: 'mission/user' as const, latitude: 18.44266513, longitude: 77.4513883, fields,
      source: { kind: 'catalog' as const, identity: 'places/ingenuity-sites.geojson' }, unavailable: null,
    });
    this.places = [site('Airfield B', 'airfield-5', { Flight: 5, Earth_Date: 'May 7, 2021' }), site('Airfield D', 'airfield-7', { Flight: 7 })];
  }
  listActivities() { return this.activities; }
  getActivity(id: string) { return this.activities.find((a) => a.id === id); }
  getSelectedActivity() { return this.activities.find((a) => a.id === this.selectedActivityId); }
  selectActivity(id: string, _opts?: { scene?: number }) {
    if (!this.getActivity(id)) return false;
    this.selectedActivityId = this.loseSelection ? null : id;
    return true;
  }
  seekActivity(id: string, edge: 'start' | 'end' = 'start', _opts?: { scene?: number }) {
    const a = this.getActivity(id);
    if (!a) return false;
    this.time = a[edge];
    return true;
  }
}

describe('agent tools: where an activity happened', () => {
  const fmt = (et: number) => `ET ${et}`;
  const data = (r: AgentToolResult) => (r as { data: any }).data;

  it('lists an activity\'s site and references, and the places its name matches, saying it is a name match', async () => {
    const tools = createAgentTools(new MissionViewer(), { formatTime: fmt, metadata: {
      publicValue: value => value === 'Observed horizontal path with estimated 3D playback, not precise flight telemetry.',
      publicPlaceField: (key, value) => (key === 'Flight' && value === 5) || (key === 'Earth_Date' && value === 'May 7, 2021'),
    } });
    const activities = await Promise.all(new MissionViewer().activities.map(async a => data(await tools.call('getActivity', { activity: a.id }))));
    const [five, six, seven] = activities;
    expect(five).toMatchObject({
      id: 'ingenuity:flight:5', mission: 'Mars 2020', startUtc: 'ET 673687471',
      references: { trajectory: 'Ingenuity' },
      provenance: { timing: 'estimated', limitations: expect.stringContaining('not precise flight telemetry') },
      site: { name: 'Airfield B', link: 'name match', basis: expect.stringContaining('no direct place reference') },
    });
    // The place carries the source's own attributes, so the evidence is quotable, not inferred from a ref.
    expect(five.site.places).toEqual([expect.objectContaining({ ref: '["ingenuity-sites","airfield-5"]', name: 'Airfield B', fields: { Flight: 5, Earth_Date: 'May 7, 2021' } })]);
    // A site no place is named after is reported as having no place.
    expect(six.site).toMatchObject({ name: 'Airfield C', link: 'none', places: [], basis: expect.stringContaining('no place in this scene has the site\'s name') });
    // A record that points at a place says so.
    expect(seven.site).toMatchObject({ name: 'Airfield D', locationRef: '["ingenuity-sites","airfield-7"]', link: 'direct reference', places: [expect.objectContaining({ name: 'Airfield D' })] });
  });

  it('puts the same evidence in the scene description of the selected activity', async () => {
    const host = new MissionViewer();
    host.selectedActivityId = 'ingenuity:flight:5';
    const r = await createAgentTools(host, { formatTime: fmt }).call('describeScene', {});
    expect(data(r).selectedActivity).toMatchObject({ id: 'ingenuity:flight:5', startUtc: 'ET 673687471', site: { link: 'name match', places: [expect.objectContaining({ name: 'Airfield B' })] } });
  });

  it('resolves an activity with its site in the candidate detail', async () => {
    const r = await createAgentTools(new MissionViewer()).call('resolve', { query: 'flight 5', kinds: ['activity'] });
    expect(data(r).candidates[0]).toMatchObject({ detail: 'flight, Ingenuity, site Airfield B' });
  });
});

describe('agent tools: what a write leaves in place', () => {
  const fmt = (et: number) => `ET ${et}`;

  it('reads the selection back, so "selected" is what the viewer reports', async () => {
    const host = new MissionViewer();
    const tools = createAgentTools(host, { formatTime: fmt });
    expect(await tools.call('selectActivity', { activity: 'ingenuity:flight:5' })).toMatchObject({
      ok: true, outcome: { expected: [{ p: 'activity', id: 'ingenuity:flight:5' }], report: { status: 'met', checks: [{ detail: 'activity ingenuity:flight:5 selected' }] } },
    });
    expect(await tools.call('seekActivity', { activity: 'ingenuity:flight:5' })).toMatchObject({ ok: true, summary: expect.stringContaining('The clock now reads ET 673687471.') });
  });

  it('refuses to report a selection the viewer does not hold', async () => {
    const host = new MissionViewer();
    host.loseSelection = true; // something clears it between the write and the read
    const r = await createAgentTools(host).call('selectActivity', { activity: 'ingenuity:flight:5' });
    expect(r).toMatchObject({ ok: false, code: 'failed', error: expect.stringContaining('activity none selected') });
  });

  it('reads a place selection back after navigating', async () => {
    const host = new MissionViewer();
    const place = host.places[0];
    const r = await createAgentTools(host).call('gotoPlace', { place: place.ref });
    // The host's fake flight starts no animation, so this returns at once.
    expect(r).toMatchObject({ ok: true, outcome: { report: { status: 'met', checks: [{ detail: 'place Airfield B selected' }] } } });
  });

  it('Flight 5: select, seek, go to its site, then a final read agrees with every step', async () => {
    const host = new MissionViewer();
    const tools = createAgentTools(host, { formatTime: fmt });
    const transport = new MockTransport([
      { stop: 'tool_use', content: [use('a', 'listActivities', { vehicle: 'Ingenuity' })] },
      { stop: 'tool_use', content: [use('detail', 'getActivity', { activity: 'ingenuity:flight:5' })] },
      (req) => {
        const listed = JSON.parse((req.messages.at(-1)!.content[0] as { content: string }).content).data;
        return { stop: 'tool_use', content: [
          use('g', 'checkGoal', { require: [{ p: 'activity', id: listed.id }] }),
          use('b', 'selectActivity', { activity: listed.id }),
          use('c', 'seekActivity', { activity: listed.id }),
          use('d', 'gotoPlace', { place: listed.site.places[0].ref }),
        ] };
      },
      { stop: 'tool_use', content: [use('e', 'describeScene', {})] },
      (req) => {
        const scene = JSON.parse((req.messages.at(-1)!.content[0] as { content: string }).content).data;
        // The model's answer is built from the final read.
        return { stop: 'end', content: [{ type: 'text', text: `${scene.selectedActivity.name} selected; ${scene.selectedPlace.name}; ${scene.time.utc}; link ${scene.selectedActivity.site.link}.` }] };
      },
    ]);
    let answer = '';
    const results: [string, boolean][] = [];
    const run = await runAgent({
      transport, tools, prompt: 'Show me Flight 5, go to its landing site and tell me what is there',
      onEvent: (e) => { if (e.type === 'text' && e.final) answer = e.text; if (e.type === 'tool-result') results.push([e.name, e.result.ok]); },
    });
    expect(run.outcome).toEqual({ kind: 'done' });
    expect(results).toEqual([['listActivities', true], ['getActivity', true], ['checkGoal', true], ['selectActivity', true], ['seekActivity', true], ['gotoPlace', true], ['describeScene', true]]);
    expect(answer).toBe('Flight 5 selected; Airfield B; ET 673687471; link name match.');
    // And the viewer itself agrees.
    expect(host.getSelectedActivity()?.id).toBe('ingenuity:flight:5');
    expect(host.getSelectedPlace()?.name).toBe('Airfield B');
    expect(host.getTime()).toBe(673687471);
  });

  it('a flight with no place of that name gives the model nothing to navigate to', async () => {
    const tools = createAgentTools(new MissionViewer());
    const { data: six } = (await tools.call('getActivity', { activity: 'ingenuity:flight:6' })) as { data: { site: { link: string; places: unknown[] } } };
    expect(six.site).toMatchObject({ link: 'none', places: [] });
    expect((await tools.call('resolve', { query: 'Airfield C', kinds: ['place'] })) as { summary: string }).toMatchObject({ summary: expect.stringContaining('Nothing in this scene matches') });
  });
});



describe('review regressions: camera and clock ownership', () => {
  const data = (r: AgentToolResult) => (r as { data: any }).data;
  it('keeps a manual camera between tools, even after the owned flight arrived', async () => {
    const host = new FakeViewer();
    const tools = createAgentTools(host);
    const task = tools.begin();
    const flight = task.call('flyTo', { object: 'Titan' });
    await tick(); land(host, 'arrived');
    expect((await flight).ok).toBe(true);
    host.emit('cameraInput', {});
    const before = host.calls.length;
    expect(await task.call('jumpTo', { object: 'Saturn' })).toMatchObject({ ok: false, code: 'interrupted' });
    expect(host.calls).toHaveLength(before);
    expect((await task.call('describeScene', {})).ok).toBe(true);
    tools.dispose();
  });

  it('does not let earlier camera input prevent a new request', async () => {
    const host = new FakeViewer();
    const tools = createAgentTools(host);
    host.emit('cameraInput', {});
    expect((await tools.call('jumpTo', { object: 'Titan' })).ok).toBe(true);
    tools.dispose();
  });

  it('reports running and paused time without changing seek semantics', async () => {
    const host = new MissionViewer();
    host.setPlaying(true);
    const tools = createAgentTools(host);
    expect(await tools.call('seekActivity', { activity: 'ingenuity:flight:5' })).toMatchObject({ ok: true, summary: expect.stringContaining('Playback continues; this moment is not held') });
    expect(host.isPlaying()).toBe(true);
    await tools.call('setPlaying', { on: false });
    expect(await tools.call('seekActivity', { activity: 'ingenuity:flight:5', edge: 'end' })).toMatchObject({ ok: true, summary: expect.stringContaining('Playback is paused') });
    expect(host.isPlaying()).toBe(false);
  });

  it('respects a host refusing clock changes and reports its observed state', async () => {
    const host = new MissionViewer();
    host.setPlaying(true);
    host.setPlaying = () => false;
    host.seekActivity = () => false;
    const tools = createAgentTools(host);
    expect((await tools.call('setPlaying', { on: false })).ok).toBe(false);
    expect((await tools.call('seekActivity', { activity: 'ingenuity:flight:5' })).ok).toBe(false);
    expect(data(await tools.call('describeScene', {})).time.playing).toBe(true);
  });

  it('names activity and place selection when no object is selected', async () => {
    const host = new MissionViewer();
    host.selected = null;
    const tools = createAgentTools(host);
    await tools.call('selectActivity', { activity: 'ingenuity:flight:5' });
    await tools.call('gotoPlace', { place: host.places[0].ref, how: 'jump' });
    const result = await tools.call('describeScene', {});
    expect(result).toMatchObject({ ok: true, summary: expect.stringContaining('selected activity Flight 5') });
    expect(data(result)).toMatchObject({ selectedObject: null, selectedActivity: { name: 'Flight 5' }, selectedPlace: { name: 'Airfield B' } });
  });
});

describe('agent tools: provider metadata boundary', () => {
  it('delivers the surface-inventory limit to the provider when terrain is null', async () => {
    const host = new MissionViewer();
    (host as ViewerControl).getSurfaceData = () => ({ body: 'Titan', bodyFrame: null, surface: null,
      terrain: null, cubeImagery: null, textures: [], imageryProducts: [], overlays: [] });
    const tools = createAgentTools(host);
    const transport = new MockTransport([
      { stop: 'tool_use', content: [use('surface', 'getSurfaceData', { object: 'Titan' })] },
      { stop: 'end', content: [{ type: 'text', text: 'Physical clearance profiles are unsupported; physical surface availability is not assessed.' }] },
    ]);
    await runAgent({ tools, transport, prompt: 'Show physical surface height in the timeline' });
    const wire = JSON.stringify(transport.requests[1]);
    expect(wire).toContain('availability is not assessed');
    expect(wire).toContain('null terrain does not establish absent geometry');
    tools.dispose();
  });
  it.each(['https://internal.example/PATH_EMBEDDED_SECRET/catalog.json', '/Users/private/PATH_EMBEDDED_SECRET/catalog.json', 'relative/PATH_EMBEDDED_SECRET/catalog.json'])('withholds private metadata on every nested read and the next provider wire request: %s', async (identity) => {
    const host = new MissionViewer();
    const secret = 'PATH_EMBEDDED_SECRET';
    host.places[0] = { ...host.places[0], source: { kind: 'catalog', identity, revision: 'PRIVATE_REVISION' },
      fields: { PrivateMissionAttribute: 'PRIVATE_VALUE', Flight: 'PRIVATE_FIELD_VALUE', publicField: 5 } };
    host.selectedPlace = host.places[0].ref;
    host.selectedActivityId = host.activities[0].id;
    host.activities[0] = { ...host.activities[0], provenance: { ...host.activities[0].provenance,
      source: identity, version: 'PRIVATE_VERSION', limitations: '/Users/private/mission-data' } };
    host.tracked = 'Titan';
    const originalImagery = host.getImagery('Titan')!;
    host.getImagery = () => ({ ...originalImagery, layers: originalImagery.layers.map(l => ({ ...l,
      description: 'PRIVATE_DESCRIPTION', attribution: 'PRIVATE_ATTRIBUTION', source: { ...l.source, endpoint: identity } })) });
    const runtime = { ready: true, loaded: true, failedRequests: 0, drawn: true, coversView: null };
    const surface = { body: 'Titan', bodyFrame: 'IAU_MOON', surface: 'streamed' as const,
      terrain: { kind: 'terrain' as const, configured: true as const, endpoint: identity,
        source: { id: 'PUBLIC_DATASET', revision: 'PUBLIC_REVISION', kind: 'PRIVATE_KIND', attribution: 'PUBLIC_ATTRIBUTION', url: identity },
        frame: 'IAU_MOON', datum: { verticalDatum: 'ellipsoid', heightConvention: 'geodetic-normal' }, resolutionMeters: 10, runtime },
      cubeImagery: null, textures: [], imageryProducts: [], overlays: host.getImagery('Titan')!.layers };
    (host as ViewerControl).getSurfaceData = () => surface;
    const tools = createAgentTools(host, { metadata: {
      publicValue: value => ['PUBLIC_DATASET', 'PUBLIC_REVISION', 'PUBLIC_ATTRIBUTION'].includes(value),
      publicPlaceField: (key, value) => key === 'publicField' && value === 5,
    } });
    const calls = [use('scene', 'describeScene', {}), use('places', 'searchPlaces', { query: 'Airfield B' }),
      use('activities', 'listActivities', {}), use('detail', 'getActivity', { activity: host.activities[0].id }), use('surface', 'getSurfaceData', { object: 'Titan' }), use('imagery', 'getImagery', { object: 'Titan' })];
    const transport = new MockTransport([{ stop: 'tool_use', content: calls }, { stop: 'end', content: [{ type: 'text', text: 'Done' }] }]);
    expect((await runAgent({ tools, transport, prompt: 'Inspect this scene' })).outcome.kind).toBe('done');
    const wire = JSON.stringify(transport.requests[1]);
    for (const value of [secret, 'internal.example', 'PRIVATE_', '/Users/private', 'PrivateMissionAttribute', 'sourceSegment']) expect(wire).not.toContain(value);
    for (const value of ['PUBLIC_DATASET', 'PUBLIC_REVISION', 'PUBLIC_ATTRIBUTION', 'publicField', 'ellipsoid', 'geodetic-normal', 'estimated']) expect(wire).toContain(value);
    expect(wire).not.toContain('endpoint');
    // Filtering does not mutate trusted local records.
    expect(host.getPlace(host.places[0].ref)?.source.identity).toBe(identity);
    expect(host.getPlace(host.places[0].ref)?.fields?.PrivateMissionAttribute).toBe('PRIVATE_VALUE');
    tools.dispose();
  });
});

describe('compact activity collections', () => {
  const data = (r: AgentToolResult) => (r as { data: any }).data;
  it('ranks all 72 catalog flights, pages without repeats and keeps details on demand', async () => {
    const { readFileSync } = await import('node:fs');
    const catalog = JSON.parse(readFileSync(new URL('../../../apps/viewer/test-catalogs/ingenuity-jezero.json', import.meta.url), 'utf8'));
    const host = new MissionViewer();
    host.activities.splice(0, host.activities.length, ...catalog.activities);
    const tools = createAgentTools(host);
    const first = data(await tools.call('listActivities', { vehicle: 'Ingenuity', kind: 'flight', sort: 'duration', order: 'desc', limit: 1 }));
    expect(first).toMatchObject({ total: 72, returned: 1, nextOffset: 1, complete: false, missingDuration: 0 });
    expect(first.activities[0]).toMatchObject({ id: 'ingenuity:flight:12', durationSeconds: 169.5, timing: 'estimated' });
    expect(JSON.stringify(first)).not.toMatch(/site|references|limitations|sourceSegment/);
    const ids: string[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const page = data(await tools.call('listActivities', { vehicle: 'Ingenuity', sort: 'duration', order: 'desc', offset, limit: 13 }));
      ids.push(...page.activities.map((a: { id: string }) => a.id));
      offset = page.nextOffset;
    }
    expect(new Set(ids).size).toBe(72);
    expect(ids).toHaveLength(72);
    const detail = data(await tools.call('getActivity', { activity: first.activities[0].id }));
    expect(detail).toMatchObject({ name: 'Flight 12', references: { trajectory: 'Ingenuity' }, provenance: { timing: 'estimated' } });
    expect((await tools.call('getActivity', { activity: 'absent' })).ok).toBe(false);
    tools.dispose();
  });
  it('reads back a stated outcome, withholding an unapproved reason, and leaves an unknown one absent', async () => {
    const host = new MissionViewer();
    host.activities.splice(0, host.activities.length,
      { ...FLIGHT_5, id: 'failed', outcome: { status: 'failed', reason: 'Imager fault' } },
      { ...FLIGHT_5, id: 'private', start: 300, end: 310, outcome: { status: 'failed', reason: 'Private note' } },
      { ...FLIGHT_5, id: 'done', start: 400, end: 410, outcome: { status: 'completed' } },
      { ...FLIGHT_5, id: 'unknown', start: 500, end: 510 });
    const tools = createAgentTools(host, { metadata: { publicValue: value => value === 'Imager fault' } });
    expect(data(await tools.call('getActivity', { activity: 'failed' })).outcome).toEqual({ status: 'failed', reason: 'Imager fault' });
    expect(data(await tools.call('getActivity', { activity: 'private' })).outcome).toEqual({ status: 'failed', reason: null });
    expect(data(await tools.call('getActivity', { activity: 'done' })).outcome).toEqual({ status: 'completed' });
    expect('outcome' in data(await tools.call('getActivity', { activity: 'unknown' }))).toBe(false);
    const page = data(await tools.call('listActivities', {}));
    expect(page.activities.map((a: { id: string; outcome?: string }) => [a.id, a.outcome])).toEqual([['failed', 'failed'], ['private', 'failed'], ['done', 'completed'], ['unknown', undefined]]);
    expect('outcome' in page.activities[3]).toBe(false);
    tools.dispose();
  });
  it('reports missing duration metrics and keeps them last in either sort direction', async () => {
    const host = new MissionViewer();
    host.activities.splice(0, host.activities.length, { ...FLIGHT_5, id: 'point', temporality: 'instant' }, { ...FLIGHT_5, id: 'interval' });
    const tools = createAgentTools(host);
    for (const order of ['asc', 'desc']) {
      const page = data(await tools.call('listActivities', { sort: 'duration', order }));
      expect(page).toMatchObject({ missingDuration: 1, complete: true, nextOffset: null });
      expect(page.activities.map((a: { durationSeconds: number | null }) => a.durationSeconds)).toEqual([108, null]);
    }
    tools.dispose();
  });
});

describe('agent tools: mis-encoded model input', () => {
  it('takes numbers, booleans, arrays and JSON-text parameters the way models often send them, and nothing else', async () => {
    const host = new FakeViewer();
    const tools = createAgentTools(host, { vocabulary: 'catalog', allowAuthoring: true });
    expect(await tools.call('setTimeRate', { rate: '10' })).toMatchObject({ ok: true });
    expect(host.rate).toBe(10);
    expect(await tools.call('setPlaying', { on: 'false' })).toMatchObject({ ok: true });
    host.tracked = 'Titan';
    expect(await tools.call('frameObject', { object: null })).toMatchObject({ ok: true });
    // A JSON-text parameter sent as the object itself.
    expect(await tools.call('upsertMeasurement', { id: 'm', kind: 'distance', source: { kind: 'entity', bodyName: 'Titan' }, target: { kind: 'entity', bodyName: 'Saturn' }, vertex: null, visible: true })).toMatchObject({ ok: true });
    expect(host.listMeasurements().map(m => m.id)).toEqual(['m']);
    expect(fail(await tools.call('setTimeRate', { rate: '10x' })).code).toBe('invalid-input');
    expect(fail(await tools.call('select', JSON.parse('{"object":"Titan","__proto__":{}}'))).code).toBe('invalid-input');
  });
});

describe('scene evidence and numerical-navigation readback', () => {
  it('rejects unresolved aliases without declaring the scene body absent', async () => {
    const host = new FakeViewer(); host.objects = ['67P/Churyumov-Gerasimenko', 'Probe'];
    const tools = createAgentTools(host);
    expect(await tools.call('getViewComposition', { objects: ['67P'] })).toMatchObject({ ok: false, code: 'refused',
      data: { unknown: ['67P'], candidates: [{ name: '67P', matches: ['67P/Churyumov-Gerasimenko'] }] } });
    expect(await tools.call('getViewComposition', { objects: ['67P/Churyumov-Gerasimenko'] })).toMatchObject({ ok: true });
    tools.dispose();
  });
  it('publishes requested and observed ET plus measured-body context without extra seek gates', async () => {
    const host = Object.assign(new FakeViewer(), { getObjectState: () => ({ et: 123.456789, frame: 'ECLIPJ2000', center: 'Carrier', position: [0.003, 0.004, 0], positionAvailability: { status: 'available' } }) as never });
    host.objects = ['Probe', 'Carrier']; host.playing = false;
    const tools = createAgentTools(host);
    await tools.call('getObjectState', { object: 'Probe', center: 'Carrier', et: 123.456789 });
    expect(await tools.call('setTime', { when: 123.456789 })).toMatchObject({ ok: true,
      data: { requestedTime: 123.456789, observedEt: 123.456789, playing: false, numericalSubjects: ['Probe','Carrier'], composition: { objects: [{ object: 'Probe' }, { object: 'Carrier' }] } } });
    host.emit('load', { objects: [] });
    const result = await tools.call('setTime', { when: 200 });
    expect(result).toMatchObject({ ok: true, data: { observedEt: 200 } });
    expect(result.ok && (result.data as Record<string, unknown>).numericalSubjects).toBeUndefined();
    tools.dispose();
  });
});

it('adds and removes runtime imagery as observed, reversible display changes', async () => {
  const host = new FakeViewer();
  const tools = createAgentTools(host);
  const added = await tools.call('addImagery', {
    object: 'Titan',
    json: JSON.stringify({ kind: 'provider', provider: 'host-provider', product: 'mosaic' }),
  });
  expect(added).toMatchObject({ ok: true, data: { id: 'runtime-test' }, outcome: { report: { status: 'met' } } });
  expect(await tools.call('getImagery', { object: 'Titan' })).toMatchObject({
    ok: true, data: { layers: expect.arrayContaining([expect.objectContaining({ id: 'runtime-test' })]) },
  });
  expect(await tools.call('removeImagery', { object: 'Titan', layer: 'iss' })).toMatchObject({ ok: false });
  expect(await tools.call('removeImagery', { object: 'Titan', layer: 'runtime-test' })).toMatchObject({
    ok: true, outcome: { report: { status: 'met' } },
  });
  expect(host.getImagery('Titan')?.layers.map(l => l.id)).toEqual(['iss', 'radar']);
  tools.dispose();
});
