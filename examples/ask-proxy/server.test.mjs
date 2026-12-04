import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_PROXY_GUARDS, anthropicProvider, createProxy, fromAnthropicMessage, rateLimiter, toAnthropicRequest } from './server.mjs';
import { FALLBACK_BETA } from './anthropic.mjs';

const LIMITS = { model: 'claude-sonnet-5-5', maxTokens: 4096 };
const thinking = { type: 'thinking', thinking: '', signature: 'sig' };
const textBlock = { type: 'text', text: 'Going.', citations: null };
const WIRE = {
  version: 1,
  system: 'sys',
  tools: [{ name: 'flyTo', description: 'Fly.', effect: 'camera', inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false } }],
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'go' }] },
    { role: 'assistant', content: [{ type: 'provider', block: thinking }, { type: 'text', text: 'Going.', raw: textBlock }, { type: 'tool_use', id: 't1', name: 'flyTo', input: { object: 'Mars' } }] },
    { role: 'user', content: [{ type: 'tool_result', toolUseId: 't1', content: '{"summary":"arrived"}', isError: false }] },
  ],
};

describe('wire → Anthropic', () => {
  it('builds the body itself: its model, its cap, client tools only', () => {
    const { body } = toAnthropicRequest(WIRE, { ...LIMITS, cache: false });
    expect(body.model).toBe('claude-sonnet-5-5');
    expect(body.max_tokens).toBe(4096);
    // One model, nothing else: no provider-side fallback unless asked for.
    expect('fallbacks' in body).toBe(false);
    expect(body.tools).toEqual([{ name: 'flyTo', description: 'Fly.', input_schema: WIRE.tools[0].inputSchema }]);
    // Provider blocks and raw blocks go back exactly as the model sent them.
    expect(body.messages[1].content).toEqual([thinking, textBlock, { type: 'tool_use', id: 't1', name: 'flyTo', input: { object: 'Mars' } }]);
    expect(body.messages[2].content).toEqual([{ type: 'tool_result', tool_use_id: 't1', content: '{"summary":"arrived"}', is_error: false }]);
  });

  it('caches the stable prefix and the growing history, without touching the viewer\'s blocks', () => {
    const wire = JSON.parse(JSON.stringify(WIRE));
    const before = JSON.stringify(wire);
    const { body } = toAnthropicRequest(wire, LIMITS);
    const ephemeral = { type: 'ephemeral' };
    // After the system prompt (tools render before it), and on the last block only.
    expect(body.system).toEqual([{ type: 'text', text: 'sys', cache_control: ephemeral }]);
    expect(body.messages[2].content).toEqual([{ type: 'tool_result', tool_use_id: 't1', content: '{"summary":"arrived"}', is_error: false, cache_control: ephemeral }]);
    expect(JSON.stringify(body.messages).match(/cache_control/g)).toHaveLength(1);
    expect(JSON.stringify(wire)).toBe(before);
    // A model's own blocks go back untouched: a thinking block cannot carry a marker.
    expect(body.messages[1].content[0]).toEqual(thinking);
  });

  it('sends no cache markers when caching is off', () => {
    const { body } = toAnthropicRequest(WIRE, { ...LIMITS, cache: false });
    expect(body.system).toBe('sys');
    expect(JSON.stringify(body)).not.toContain('cache_control');
  });

  it('sets the effort level only when configured to', () => {
    expect(toAnthropicRequest(WIRE, LIMITS).body.output_config).toBeUndefined();
    expect(toAnthropicRequest(WIRE, { ...LIMITS, reasoningEffort: 'low' }).body.output_config).toEqual({ effort: 'low' });
  });

  it('requests provider-side model fallback only when configured to', () => {
    expect(toAnthropicRequest(WIRE, { ...LIMITS, fallback: true }).body.fallbacks).toBe('default');
    expect('fallbacks' in toAnthropicRequest(WIRE, { ...LIMITS, fallback: false }).body).toBe(false);
    expect(anthropicProvider.headers('k')).toEqual({ 'x-api-key': 'k', 'anthropic-version': '2023-06-01' });
    expect(anthropicProvider.headers('k', { fallback: true })['anthropic-beta']).toBe(FALLBACK_BETA);
  });

  it('ignores client attempts to choose model or tokens, and refuses malformed input', () => {
    expect(toAnthropicRequest({ ...WIRE, model: 'other', max_tokens: 1e6 }, LIMITS).body.model).toBe('claude-sonnet-5-5');
    expect(toAnthropicRequest({ ...WIRE, version: 2 }, LIMITS).error).toContain('wire version');
    expect(toAnthropicRequest({ ...WIRE, tools: [{ type: 'web_search_20260209', name: 'web_search' }] }, LIMITS).error).toContain('inputSchema');
    expect(toAnthropicRequest({ ...WIRE, messages: [{ role: 'user', content: [{ type: 'provider', block: {} }] }] }, LIMITS).error).toContain('assistant');
    expect(toAnthropicRequest({ ...WIRE, messages: [{ role: 'system', content: [] }] }, LIMITS).error).toBeTruthy();
    expect(toAnthropicRequest([], LIMITS).error).toBeTruthy();
  });
});

describe('Anthropic → wire', () => {
  it('keeps every block for replay and maps stop reasons', () => {
    const reply = fromAnthropicMessage({ stop_reason: 'tool_use', content: [thinking, textBlock, { type: 'tool_use', id: 'a', name: 'select', input: {} }] });
    expect(reply).toEqual({
      version: 1,
      stop: 'tool_use',
      content: [
        { type: 'provider', block: thinking },
        { type: 'text', text: 'Going.', raw: textBlock },
        { type: 'tool_use', id: 'a', name: 'select', input: {}, raw: { type: 'tool_use', id: 'a', name: 'select', input: {} } },
      ],
    });
    expect(fromAnthropicMessage({ stop_reason: 'end_turn', content: [] }).stop).toBe('end');
    expect(fromAnthropicMessage({ stop_reason: 'refusal', content: [] }).stop).toBe('refusal');
    expect(fromAnthropicMessage({ stop_reason: 'pause_turn', content: [] }).stop).toBe('other');
  });
});

describe('rate limit', () => {
  it('limits requests per minute', () => {
    let t = 0;
    const allow = rateLimiter(2, () => t);
    expect([allow('a'), allow('a'), allow('a'), allow('b')]).toEqual([true, true, false, true]);
    t = 60_000;
    expect(allow('a')).toBe(true);
  });
});

describe('ask proxy server', () => {
  let server;
  afterEach(() => server?.close());

  async function start(fetchImpl, extra = {}) {
    server = createProxy({ apiKey: 'secret', origins: ['http://viewer.test'], perMinute: 10, fetchImpl, ...LIMITS, ...extra });
    await new Promise((r) => server.listen(0, r));
    return `http://127.0.0.1:${server.address().port}/`;
  }
  const post = (url, body, origin = 'http://viewer.test') => fetch(url, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body) });

  it('answers in the wire format, with the server-held key upstream', async () => {
    const seen = [];
    const url = await start(async (u, init) => {
      seen.push(init);
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'Hi.' }], stop_reason: 'end_turn' }), { status: 200 });
    });
    const res = await post(url, WIRE);
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('http://viewer.test');
    expect(await res.json()).toEqual({ version: 1, stop: 'end', content: [{ type: 'text', text: 'Hi.', raw: { type: 'text', text: 'Hi.' } }], usage: expect.objectContaining({ inputTokens: expect.any(Number), outputTokens: expect.any(Number) }) });
    expect(seen[0].headers['x-api-key']).toBe('secret');
    // Nothing in the request asks the provider to choose another model.
    expect(seen[0].headers['anthropic-beta']).toBeUndefined();
    expect('fallbacks' in JSON.parse(seen[0].body)).toBe(false);
  });

  it('sends the fallback request and its beta header only when configured', async () => {
    const seen = [];
    const url = await start(async (u, init) => {
      seen.push(init);
      return new Response(JSON.stringify({ content: [], stop_reason: 'end_turn' }), { status: 200 });
    }, { fallback: true });
    await post(url, WIRE);
    expect(seen[0].headers['anthropic-beta']).toBe(FALLBACK_BETA);
    expect(JSON.parse(seen[0].body).fallbacks).toBe('default');
  });

  it('answers an escalated request with the configured escalation model; the client never names one', async () => {
    const models = [], usage = [];
    const url = await start(async (u, init) => {
      models.push(JSON.parse(init.body).model);
      return new Response(JSON.stringify({ content: [], stop_reason: 'end_turn' }), { status: 200 });
    }, { model: 'claude-haiku-5-5', escalationModel: 'claude-sonnet-5-5', onUsage: u => usage.push(u.requestedModel) });
    await post(url, WIRE);
    await post(url, { ...WIRE, escalated: true });
    await post(url, { ...WIRE, escalated: 'claude-opus-5-5', model: 'claude-opus-5-5' });
    expect(models).toEqual(['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']);
    expect(usage).toEqual(models);
  });

  it('reports an upstream failure without its credentials problem looking like the viewer\'s', async () => {
    const url = await start(async () => new Response(JSON.stringify({ error: { message: 'invalid x-api-key' } }), { status: 401 }));
    const res = await post(url, WIRE);
    expect(res.status).toBe(502);
    expect((await res.json()).error.message).toBe('model service 401: invalid x-api-key');
  });

  it('accounts for the tokens it spends and stops at its budget', async () => {
    const usage = [];
    let calls = 0;
    const url = await start(async () => {
      calls++;
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'Hi.' }], stop_reason: 'end_turn', usage: { input_tokens: 700, output_tokens: 300 } }), { status: 200 });
    }, { tokenBudget: 1500, onUsage: (u) => usage.push(u) });
    expect((await post(url, WIRE)).status).toBe(200);
    expect((await post(url, WIRE)).status).toBe(200);
    // 2000 spent against a 1500 budget: the next request is not sent upstream.
    const refused = await post(url, WIRE);
    expect(refused.status).toBe(429);
    // A code, not wording, says it is this proxy's own budget and not the provider's.
    expect((await refused.json()).error).toMatchObject({ code: 'budget_exhausted', message: expect.stringContaining('raw-token safety cap') });
    expect(calls).toBe(2);
    // The reply names no model here, so the answering model is not claimed.
    expect(usage).toEqual([
      { requestedModel: 'claude-sonnet-5-5', model: 'unknown', inputTokens: 700, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0, fallback: null, spent: 1000, stop: 'end_turn', estimatedUsd: null, estimatedSpentUsd: null },
      { requestedModel: 'claude-sonnet-5-5', model: 'unknown', inputTokens: 700, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0, fallback: null, spent: 2000, stop: 'end_turn', estimatedUsd: null, estimatedSpentUsd: null },
    ]);
  });

  it('counts every token processed against the budget, cached or not, and logs them apart', async () => {
    const usage = [];
    let calls = 0;
    const url = await start(async () => {
      calls++;
      return new Response(JSON.stringify({
        content: [], stop_reason: 'end_turn',
        usage: { input_tokens: 100, cache_creation_input_tokens: 400, cache_read_input_tokens: 1000, output_tokens: 50 },
      }), { status: 200 });
    }, { tokenBudget: 1500, onUsage: (u) => usage.push(u) });
    expect((await post(url, WIRE)).status).toBe(200);
    // 100 + 400 + 1000 + 50 = 1550 processed: over a 1500 budget though only 150 were uncached.
    expect(usage[0]).toMatchObject({ inputTokens: 100, cacheWriteTokens: 400, cacheReadTokens: 1000, outputTokens: 50, spent: 1550 });
    const refused = await post(url, WIRE);
    expect(refused.status).toBe(429);
    expect(calls).toBe(1);
  });

  it('allows heavily cached requests past the old raw cap on the example defaults', async () => {
    const usage = [];
    const url = await start(async () => new Response(JSON.stringify({ model: 'claude-haiku-5-5', content: [], stop_reason: 'end_turn',
      usage: { input_tokens: 10, cache_read_input_tokens: 1_100_000, cache_creation_input_tokens: 0, output_tokens: 100 } })), {
      ...DEFAULT_PROXY_GUARDS, onUsage: item => usage.push(item),
    });
    expect((await post(url, WIRE)).status).toBe(200);
    expect((await post(url, WIRE)).status).toBe(200);
    expect((await post(url, WIRE)).status).toBe(200);
    expect(usage.at(-1).spent).toBeGreaterThan(2_000_000);
    expect(usage.at(-1).estimatedSpentUsd).toBeLessThan(DEFAULT_PROXY_GUARDS.costBudgetUsd);
  });

  it('guards estimated cost separately from the raw-token count and refuses unknown pricing', async () => {
    const usage = [];
    let calls = 0;
    const url = await start(async () => {
      calls++;
      return new Response(JSON.stringify({ model: 'claude-sonnet-5-5', content: [], stop_reason: 'end_turn',
        usage: { input_tokens: 12, cache_read_input_tokens: 43231, cache_creation_input_tokens: 17898, output_tokens: 916 } }), { status: 200 });
    }, { tokenBudget: 500000, costBudgetUsd: 0.05, onUsage: u => usage.push(u) });
    expect((await post(url, WIRE)).status).toBe(200);
    expect(usage[0]).toMatchObject({ spent: 62057, estimatedUsd: expect.any(Number) });
    const refused = await post(url, WIRE);
    expect((await refused.json()).error.code).toBe('cost_budget_exhausted');
    expect(calls).toBe(1);
  });
  it('makes no provider call when a configured cost guard has no reviewed model price', async () => {
    let calls = 0;
    const url = await start(async () => { calls++; return new Response('{}'); }, { model: 'unpriced', costBudgetUsd: 1 });
    const refused = await post(url, WIRE);
    expect((await refused.json()).error.code).toBe('cost_budget_exhausted');
    expect(calls).toBe(0);
  });

  it('tells its own rate limit and a provider 429 apart by code', async () => {
    const own = await start(async () => new Response('{}'), { perMinute: 1 });
    await post(own, WIRE);
    const limited = await post(own, WIRE);
    expect(limited.status).toBe(429);
    expect((await limited.json()).error.code).toBe('rate_limited');
    server.close();
    const upstream = await start(async () => new Response(JSON.stringify({ error: { message: 'slow down' } }), { status: 429 }));
    const res = await post(upstream, WIRE);
    expect(res.status).toBe(429);
    expect((await res.json()).error).toEqual({ message: 'model service 429: slow down', code: 'upstream_error' });
  });

  it('reports whether the provider says a fallback served the reply, from usage.iterations', () => {
    const usage = (iterations) => anthropicProvider.usage({ model: 'm', stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 3, cache_creation_input_tokens: 2, iterations } });
    // The shape a real reply had: one plain message entry, no fallback entry.
    expect(usage([{ type: 'message', model: null }])).toMatchObject({ fallback: false, cacheReadTokens: 3, cacheWriteTokens: 2 });
    expect(usage([{ type: 'message', model: null }, { type: 'fallback_message', model: 'claude-opus-5-5' }]).fallback).toBe(true);
    expect(usage(undefined).fallback).toBeNull();
  });

  it('logs the model the provider says answered, apart from the one asked for', async () => {
    const usage = [];
    const url = await start(async () => new Response(JSON.stringify({
      model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Hi.' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 2 },
    }), { status: 200 }), { onUsage: (u) => usage.push(u) });
    await post(url, WIRE);
    expect(usage).toEqual([expect.objectContaining({ requestedModel: 'claude-sonnet-5-5', model: 'claude-opus-5-5', inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, fallback: null, spent: 12, stop: 'end_turn', estimatedUsd: 0.00008, estimatedSpentUsd: 0.00008 })]);
    // Only counts and model names: nothing of the conversation or the key.
    expect(JSON.stringify(usage)).not.toMatch(/secret|"go"|sys/);
  });

  it('bounds what a client may send: tools and system prompt', () => {
    const manyTools = Array.from({ length: 65 }, (_, i) => ({ ...WIRE.tools[0], name: `t${i}` }));
    expect(toAnthropicRequest({ ...WIRE, tools: manyTools }, LIMITS).error).toMatch(/at most 64/);
    expect(toAnthropicRequest({ ...WIRE, system: 'x'.repeat(20_001) }, LIMITS).error).toMatch(/at most 20000/);
  });

  it('refuses other origins and bad requests without calling upstream', async () => {
    let called = false;
    const url = await start(async () => { called = true; return new Response('{}'); });
    expect((await post(url, WIRE, 'http://evil.test')).status).toBe(403);
    expect((await post(url, { ...WIRE, version: 0 })).status).toBe(400);
    expect(called).toBe(false);
  });
});
