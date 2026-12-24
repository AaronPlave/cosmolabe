import { etFromCalendarString, etToDate } from '@cosmolabe/core';
import { describe, expect, it, vi } from 'vitest';
import { FakeViewer } from './__tests__/fake-host.js';
import { findClosestApproach } from './closest-approach.js';
import { createAgentTools } from './agent.js';
import { checkAnswer, factSummary } from './answer-check.js';
import { adopt } from './outcome.js';
import { resultText, runAgent, type AgentResponse } from './agent-loop.js';
import { createCapabilityTools } from './capabilities.js';
import type { ResultFact } from './agent.js';
import type { ScriptEventQuery, ScriptEventReference, ScriptEventResultPage, ScriptEventFocusReceipt, ScriptEventSearch, ScriptProfileData, ScriptActivity, ViewerControl } from './contracts.js';

const window = { start: 0, end: 100 };
function fixture(windows = [window]) {
  const host: ViewerControl & FakeViewer = new FakeViewer();
  let current: ScriptEventQuery | null = null, selected: ScriptEventReference | null = null;
  host.getEventSearchOptions = () => ({ kinds: [{ kind: 'closest-approach', label: 'Closest', roles: [], params: [], step: 10, abcorr: 'NONE' }], catalogWindow: { start: 0, end: 300 }, coverage: { status: 'available', exact: true, windows, caveats: [], problems: [] }, suggestedWindow: windows[0], error: null });
  host.upsertEventQuery = vi.fn(d => { current = d; return true; });
  host.getEventQueryInfo = () => ({ status: 'available', definition: current, coverage: host.getEventSearchOptions!().coverage, provenance: null, error: null });
  host.getEventResultPage = vi.fn((query = 'q'): ScriptEventResultPage => ({ status: 'ready', query: host.getEventQueryInfo(), ranking: { order: 'range-ascending', compared: 2 }, total: 2, offset: 0, nextOffset: 1, items: [{ reference: { scene: 1, revision: 1, query, id: 'closest' }, event: { id: 'closest', label: 'Closest', queryId: query, kind: 'closest-approach', temporality: 'instant', et: 50, bodies: current?.query.bodies ?? { observer: 'Cassini', target: 'Titan' }, metrics: [{ key: 'range', label: 'Range', value: 5, unit: 'km' }] } }] }));
  host.listEventResults = query => ({ total: 2, items: host.getEventResultPage!(query).items.map(i => i.event) });
  host.getEventVisualization = () => ({ scene: 1, selected, et: host.getTime(), playing: host.isPlaying(), selectedObject: null, highlightedBodies: [], timeline: { min: 0, max: 300, selectedInResults: !!selected, selectedInVisibleLane: !!selected }, renderer: selected ? { observedEt: host.getTime(), selected: { query: selected.query, id: selected.id }, markerGroups: 1, visibleGlyphs: 1, visibleSpans: 0, occultationVisible: false } : null, status: selected ? 'observed' : 'partial', presentation: { tracked: 'Titan', reference: 'Titan', participants: ['Cassini','Titan'].map(object => ({ object, ndc: [0,0,0], drawEnabled: true, inView: true })) }, limitations: [] });
  host.presentEventResult = vi.fn(async (reference: ScriptEventReference): Promise<ScriptEventFocusReceipt> => { selected = reference; host.setPlaying(false); host.setTime({ kind: 'et', et: 50 }); return { status: 'observed', reference, anchor: 'middle', observation: host.getEventVisualization() }; });
  host.findClosestApproach = (request, opts = {}) => findClosestApproach(host, request, opts);
  return host;
}
const request = { observer: 'Cassini', target: 'Titan', windowMode: 'coverage' as const };
const intervalRequest = { ...request, windowMode: 'interval' as const, start: 0, end: 100 };
const samples: ScriptProfileData = { scene: 1, id: 'profile', status: 'available', unsupported: null, quantity: 'range', unit: 'km', bodies: { observer: request.observer, target: request.target }, requestedWindow: window, window, samples: [{ et: 0, utc: '2000-01-01T12:00:00.000Z', value: 9 }, { et: 50, utc: '2000-01-01T12:00:50.000Z', value: 2.47 }, { et: 100, utc: '2000-01-01T12:01:40.000Z', value: 8 }], missing: 0, gaps: [], minimum: { et: 50, utc: '2000-01-01T12:00:50.000Z', value: 2.47 }, maximum: { et: 0, utc: '2000-01-01T12:00:00.000Z', value: 9 }, sampling: { method: 'uniform', requestedCount: 2, maxCount: 32, stepSeconds: 100, coverage: 'not-certified', interpolation: 'none' }, limitations: [] };

describe('bounded closest-approach composition', () => {
  it.each([
    { monotonic: false, coverage: { start: -5, end: 105 }, state: 'interval-boundary', label: 'search-window boundary' },
    { monotonic: true, coverage: window, state: 'coverage-boundary', label: 'source coverage boundary' },
  ])('selects a native $state maximum (monotonic=$monotonic)', async ({ monotonic, coverage, state, label }) => {
    const host = fixture([coverage]);
    const original = host.getEventResultPage!;
    host.getEventResultPage = vi.fn((query?: string, opts?: Parameters<NonNullable<ViewerControl['getEventResultPage']>>[1]) => {
      const page = original(query ?? 'q', opts);
      return { ...page, total: monotonic ? 1 : 3, items: [{ ...page.items[0], event: { ...page.items[0].event, et: 0, state, metrics: [{ key: 'range', label: 'Range', value: 50, unit: 'km' }] } }] };
    });
    const present = host.presentEventResult!;
    host.presentEventResult = vi.fn(async (reference: ScriptEventReference) => { const r = await present(reference); host.setTime({ kind: 'et', et: 0 }); return r; });
    const result = await findClosestApproach(host, { ...intervalRequest, extremum: 'farthest' });
    expect(result).toMatchObject({ status: 'computed', computedEventVerified: true, edgeMaximum: { et: 0, km: 50, location: state } });
    expect(host.getTime()).toBe(0);
    expect(result.result!.items[0].event).toMatchObject({ et: 0, state });
    expect(vi.mocked(host.upsertEventQuery!).mock.calls[0][0]).toMatchObject({ label: 'Farthest point', query: { params: { scope: 'local', extremum: 'maximum' } } });
    expect(result.limitations.join(' ')).toContain(`at a ${label}`);
  });
  it('does not establish insertion from a first observed Juno periapsis in truncated coverage (#382)', () => {
    // A loaded interval beginning years into the mission can expose a first
    // observed perijove, with no evidence of the earlier insertion epoch.
    const observed = { kind: 'event-result' as const, query: 'truncated-juno', id: 'p1', extremum: 'minimum' as const, observer: 'Jupiter', target: 'Juno', utc: '2025-01-01T00:00:00Z', rangeKm: 75000, altitudeKm: null, encounter: null, criterion: null, criterionBody: null, thresholdKm: null };
    expect(checkAnswer('The first observed Jupiter periapsis was orbit insertion.', [observed])).toContain('The first observed periapsis in loaded data does not establish orbit insertion; use a sourced epoch or explicitly disclose the observed-periapsis scope.');
    expect(checkAnswer('This is after the first observed Jupiter periapsis in loaded data, not an established orbit insertion epoch.', [observed])).toEqual([]);
    const guidance = createAgentTools(fixture());
    const description = guidance.list().find(t => t.name === 'findClosestApproach')!.description;
    expect(description).toMatch(/genuinely sourced|sourced.*epoch/);
    expect(description).toContain('coverage may start after insertion');
    guidance.dispose();
  });
  it('never calls a farthest result a closest approach in the viewer\'s own account (#381)', () => {
    const far = { kind: 'event-result' as const, query: 'f', id: 'f-0', extremum: 'maximum' as const, observer: 'Saturn', target: 'Cassini', utc: '2004-08-27T08:57:50Z', rangeKm: 9_095_760.6, altitudeKm: null, encounter: null, criterion: null, criterionBody: null, thresholdKm: null };
    expect(factSummary([far])).toBe('The viewer\'s farthest Saturn–Cassini turning point is 9.10e+6 km center to center on 2004-08-27: the largest computed range maximum in the searched window, not an all-time maximum.');
    expect(factSummary([far, { kind: 'range-edge', observer: 'Saturn', target: 'Cassini', km: 3e8, et: 0, utc: '2004-01-01T00:00:00Z' }])).toMatch(/larger, 3.00e\+8 km, at the 2004-01-01 search-window boundary/);
    const interval = { ...far, rangeLocation: 'interval-boundary' as const };
    const coverage = { ...far, rangeLocation: 'coverage-boundary' as const };
    expect(factSummary([interval])).toContain('a search-window boundary');
    expect(factSummary([coverage])).toContain('a source coverage boundary');
    expect(checkAnswer('The maximum is at the source coverage boundary, not a global maximum.', [interval])).toContain('The measured maximum is at a search-window boundary. The result does not establish a source coverage endpoint.');
    expect(checkAnswer('The maximum is at the source coverage boundary.', [coverage])).toEqual([]);
    expect(checkAnswer('Cassini is farthest from Saturn at about 9.1 million km on 2004-08-27.', [far])).toEqual([]);
    expect(checkAnswer('That is the largest of 84 hourly samples.', [far])).toContain('Event Finder reports computed range turning-point candidates from a step-limited search, not an hourly sampled profile. Do not describe its event count as a sample count.');
    // A genuine range-rate profile alongside an event can describe its own
    // uniform samples; the GF candidate count must not suppress that evidence.
    const rate = [0, 3600, 7200].map((et, i) => ({ et, utc: etToDate(et).toISOString(), value: i / 1000 }));
    expect(checkAnswer('The maximum among 3 hourly samples of range rate is 0.002 km/s; no missing samples.', [far,
      { kind: 'sampled-profile', observer: 'Saturn', target: 'Cassini', quantity: 'range-rate', unit: 'km/s', startUtc: rate[0].utc, endUtc: rate[2].utc, count: 3, missing: 0, samples: rate },
    ])).toEqual([]);
  });
  it('holds an incomplete presentation to its framing and drawing, so it cannot read as a clean success (#381)', async () => {
    const host = fixture();
    host.presentEventResult = vi.fn(async (reference: ScriptEventReference): Promise<ScriptEventFocusReceipt> => ({ status: 'partial', reference, anchor: 'middle', observation: host.getEventVisualization!() }));
    const tools = createAgentTools(host, { allowAuthoring: true }), task = tools.begin();
    const r = await task.call('findClosestApproach', { ...request, extremum: 'farthest' });
    expect(r).toMatchObject({ ok: true, data: { reason: 'presentation-incomplete' } });
    expect(r.outcome!.expected.map(p => p.p)).toEqual(['eventSelected', 'paused', 'eventEpoch', 'eventFramed', 'eventDrawn']);
    expect(tools.verify!(r.outcome!.expected).status).not.toBe('met');
    task.finish(); tools.dispose();
  });
  it('publishes the searched pieces so an answer citing a coverage gap or end date is not replaced (#381)', async () => {
    const host = fixture([window, { start: 200, end: 300 }]), tools = createAgentTools(host, { allowAuthoring: true }), task = tools.begin();
    const r = await task.call('findClosestApproach', { ...request, windowMode: 'interval', start: 50, end: 250, extremum: 'farthest' });
    const facts = (r as { facts?: ResultFact[] }).facts ?? [];
    expect(facts.filter(f => f.kind === 'event-window').length).toBeGreaterThanOrEqual(2);
    const end = (facts.filter(f => f.kind === 'event-window').at(-1) as { endUtc: string }).endUtc;
    expect(checkAnswer(`The search ran to ${end.slice(0, 10)} ${end.slice(11, 19)} UTC.`, facts)).toEqual([]);
    task.finish(); tools.dispose();
  });
  it('lets one request search the closest and then the farthest point of the same pair (#381)', async () => {
    const host = fixture(), tools = createAgentTools(host, { allowAuthoring: true }), task = tools.begin();
    expect(await task.call('findClosestApproach', request)).toMatchObject({ ok: true });
    expect(await task.call('findClosestApproach', { ...intervalRequest, extremum: 'farthest' })).toMatchObject({ ok: true, data: { status: 'computed' } });
    expect(await task.call('findClosestApproach', { ...request, extremum: 'farthest' })).toMatchObject({ ok: false, code: 'refused' });
    task.finish(); tools.dispose();
  });
  it('ranks the complete native set and verifies the actual result presentation', async () => {
    const host = fixture();
    const result = await findClosestApproach(host, request);
    expect(result).toMatchObject({ status: 'computed', candidates: 2, computedEventVerified: true, windows: [window], stepSeconds: 10 });
    expect(host.presentEventResult).toHaveBeenCalledOnce();
    expect(host.getTime()).toBe(50);
  });
  it('uses the requested interval even when discovery reports the wider catalog as unavailable', async () => {
    const host = fixture(), options = host.getEventSearchOptions!();
    host.getEventSearchOptions = () => ({ ...options, error: { code: 'unavailable' } });
    expect(await findClosestApproach(host, { ...request, windowMode: 'interval', start: 0, end: 100 })).toMatchObject({ status: 'computed' });
  });
  it('prevents another compound attempt for the pair, even with changed bounds', async () => {
    const host = fixture(), spy = vi.spyOn(host, 'findClosestApproach');
    const tools = createAgentTools(host, { allowAuthoring: true }), task = tools.begin();
    expect(await task.call('findClosestApproach', request)).toMatchObject({ ok: true });
    expect(await task.call('findClosestApproach', { ...request, windowMode: 'interval', start: 20, end: 80 })).toMatchObject({ ok: false, code: 'refused' });
    expect(spy).toHaveBeenCalledOnce();
    task.finish(); tools.dispose();
  });
  it('allows one corrected preflight, but never repeats an executed search', async () => {
    const host = fixture(), run = vi.spyOn(host, 'runEventQuery');
    const tools = createAgentTools(host, { allowAuthoring: true }), task = tools.begin();
    const rejected = await task.call('findClosestApproach', { ...request, windowMode: 'interval' });
    expect(rejected).toMatchObject({ data: { reason: 'invalid-window', searchStarted: false } });
    const initial = adopt([{ p: 'eventSelected', pick: 'closest', stated: true }], rejected.outcome!.expected).held;
    expect(tools.verify!(initial).status).toBe('unmet');
    const computed = await task.call('findClosestApproach', intervalRequest);
    expect(computed).toMatchObject({ data: { status: 'computed', searchStarted: true } });
    const corrected = adopt(initial, computed.outcome!.expected).held;
    expect(tools.verify!(corrected).status).toBe('met');
    expect(corrected.find(p => p.p === 'eventSelected')).toMatchObject({ pick: 'closest', stated: true });
    const named = adopt([{ p: 'eventSelected', query: 'person-named', stated: true }], rejected.outcome!.expected).held;
    expect(adopt(named, computed.outcome!.expected).held[0].query).toBe('person-named');
    expect(await task.call('findClosestApproach', request)).toMatchObject({ code: 'refused' });
    expect(run).toHaveBeenCalledOnce();
    task.finish(); tools.dispose();
  });
  it('bounds repeated rejected preflights without running the solver', async () => {
    const host = fixture(), run = vi.spyOn(host, 'runEventQuery');
    const tools = createAgentTools(host, { allowAuthoring: true }), task = tools.begin();
    await task.call('findClosestApproach', { ...request, windowMode: 'interval' });
    await task.call('findClosestApproach', { ...request, windowMode: 'interval', start: 900, end: 1000 });
    expect(await task.call('findClosestApproach', intervalRequest)).toMatchObject({ code: 'refused' });
    expect(run).not.toHaveBeenCalled(); task.finish(); tools.dispose();
  });
  it.each(['coverage', 'coarse', 'gap', 'boundary'] as const)('keeps %s samples exploratory without seeking or framing', async mode => {
    const host = fixture();
    host.runEventQuery = async query => ({ scene: 1, query, status: 'failed', progress: null, error: { code: 'search-failed', message: 'SPICE(UNKNOWNFRAME)' }, selected: null });
    host.sampleProfileData = () => ({ ...samples, ...(mode === 'gap' ? { missing: 1 } : mode === 'coarse' ? { sampling: { ...samples.sampling, stepSeconds: 100000 } } : mode === 'boundary' ? { minimum: samples.samples[0] as NonNullable<ScriptProfileData['minimum']> } : {}) });
    host.setTime({ kind: 'et', et: 17 }); host.setPlaying(true);
    const frame = vi.fn(() => true);
    const result = await findClosestApproach(host, mode === 'coverage' ? request : intervalRequest, {}, frame);
    expect(result).toMatchObject({ status: 'sampled', sampledEpochSelected: false, computedEventVerified: false, sampledView: null });
    expect(host.getTime()).toBe(17); expect(host.isPlaying()).toBe(true); expect(frame).not.toHaveBeenCalled();
    const tools = createAgentTools(host, { allowAuthoring: true });
    const response = await tools.call('findClosestApproach', mode === 'coverage' ? request : intervalRequest);
    expect(response.outcome?.expected.some(p => p.p === 'epoch' || p.p === 'paused')).toBe(false);
    tools.dispose();
  });
  it.each([request, intervalRequest])('preserves bounded sampled presentation against granular changes, and resets next request: %j', async queryRequest => {
    const host = fixture();
    host.runEventQuery = async query => ({ scene: 1, query, status: 'failed', progress: null, error: { code: 'search-failed', message: 'SPICE(UNKNOWNFRAME)' }, selected: null });
    host.sampleProfileData = () => samples;
    host.setTime({ kind: 'et', et: 17 });
    const tools = createAgentTools(host, { allowAuthoring: true }), task = tools.begin();
    await task.call('findClosestApproach', queryRequest);
    const selectedEt = host.getTime();
    expect(await task.call('setTime', { when: 50 })).toMatchObject({ code: 'refused' });
    expect(await task.call('frameObject', { object: 'Titan' })).toMatchObject({ code: 'refused' });
    expect(await task.call('setPlaying', { on: true })).toMatchObject({ code: 'refused' });
    expect(host.getTime()).toBe(selectedEt);
    task.finish();
    const next = tools.begin(); expect(await next.call('setTime', { when: 50 })).toMatchObject({ ok: true });
    next.finish(); tools.dispose();
  });
  it('reuses unchanged owned queries and profiles, while preserving edited and authored items', async () => {
    const host = fixture(), queries = new Map<string, ScriptEventQuery>();
    const profiles = new Map<string, import('./contracts.js').ScriptProfileDefinition>();
    host.upsertEventQuery = d => { queries.set(d.id, d); return true; };
    host.getEventQueryInfo = (id: string = '') => ({ status: 'available', definition: queries.get(id ?? '') ?? null, coverage: host.getEventSearchOptions!().coverage, provenance: null, error: null });
    host.upsertProfile = d => { profiles.set(d.id, d); return true; };
    host.getProfile = id => ({ scene: 1, status: 'available', definition: profiles.get(id) ?? null, resolved: null, timeline: { present: true, traceVisible: true, samples: 3, missing: 0, pending: 0, gaps: [], window }, limitations: [] });
    host.runEventQuery = async query => ({ scene: 1, query, status: 'failed', progress: null, error: { code: 'search-failed', message: 'SPICE(UNKNOWNFRAME)' }, selected: null });
    host.sampleProfileData = () => samples;
    queries.set('authored', { id: 'authored', label: 'My analysis', enabled: true, visible: true, query: { id: 'authored', kind: 'closest-approach', bodies: { observer: 'Cassini', target: 'Titan' }, window, step: 10, abcorr: 'NONE', params: {} } });
    for (let i=0; i<5; i++) await findClosestApproach(host, intervalRequest);
    expect(queries.size).toBe(2); expect(profiles.size).toBe(1);
    const query = [...queries.values()].find(q => q.id !== 'authored')!;
    queries.set(query.id, { ...query, label: 'My edited query' });
    const profile = [...profiles.values()][0]; profiles.set(profile.id, { ...profile, visible: false });
    await findClosestApproach(host, intervalRequest);
    expect(queries.size).toBe(3); expect(profiles.size).toBe(2);
    expect(queries.get(query.id)?.label).toBe('My edited query'); expect(profiles.get(profile.id)?.visible).toBe(false);
    expect(queries.get('authored')?.label).toBe('My analysis');
  });
  it('resolves UTC endpoints using the shared calendar parser and rejects omitted phase bounds', async () => {
    const host = fixture();
    expect(await findClosestApproach(host, { ...request, windowMode: 'interval', start: '2000-01-01T11:58:55.816Z', end: '2000-01-01T12:00:35.816Z' })).toMatchObject({ status: 'computed', windows: [{ start: 0, end: 100 }] });
    expect(await findClosestApproach(host, { ...request, windowMode: 'interval' })).toMatchObject({ status: 'unavailable', reason: 'invalid-window' });
  });
  it('compares all assessed windows while bounding configuration and work', async () => {
    const host = fixture([window, { start: 200, end: 300 }]);
    expect(await findClosestApproach(host, request)).toMatchObject({ status: 'computed', candidates: 4 });
    expect(host.upsertEventQuery).toHaveBeenCalledTimes(2);
    const budget = fixture(Array.from({ length: 5 }, (_,i) => ({ start: i*50, end: i*50+20 })));
    expect(await findClosestApproach(budget, request)).toMatchObject({ status: 'unavailable', reason: 'work-budget' });
    expect(budget.upsertEventQuery).not.toHaveBeenCalled();
  });
  it('distinguishes unknown coverage from evidence of absent coverage', async () => {
    const host = fixture(), options = host.getEventSearchOptions!();
    host.getEventSearchOptions = () => ({ ...options, coverage: { status: 'unknown', exact: false, windows: [], problems: [], caveats: [] } });
    expect(await findClosestApproach(host, request)).toMatchObject({ status: 'unavailable', reason: 'coverage-unassessed' });
    expect(host.upsertEventQuery).not.toHaveBeenCalled();
  });
  it('searches each covered piece of an explicit interval and discloses the internal gap, but never clips an uncovered end (#381)', async () => {
    const host = fixture([window, { start: 200, end: 300 }]);
    const pieces = await findClosestApproach(host, { ...request, windowMode: 'interval', start: 50, end: 250 });
    expect(pieces).toMatchObject({ status: 'computed', windows: [{ start: 50, end: 100 }, { start: 200, end: 250 }] });
    expect(pieces.limitations.join(' ')).toMatch(/1 coverage gap \(100 s at ET 100\); each covered piece was searched and nothing inside a gap is known/);
    const uncovered = fixture([window, { start: 200, end: 300 }]);
    expect(await findClosestApproach(uncovered, { ...request, windowMode: 'interval', start: 150, end: 250 })).toMatchObject({ status: 'unavailable', reason: 'missing-coverage' });
    expect(uncovered.upsertEventQuery).not.toHaveBeenCalled();
  });
  it('returns structured frame failure, labels the sampled alternative and does not certify it, and does not certify navigation', async () => {
    const host = fixture();
    host.runEventQuery = vi.fn(async (query: string): Promise<ScriptEventSearch> => ({ scene: 1, query, status: 'failed', progress: null, error: { code: 'search-failed', message: '-226000 is not a recognized id-code for a reference frame /private/secret' }, selected: null }));
    host.sampleProfileData = vi.fn(() => samples);
    const result = await findClosestApproach(host, intervalRequest);
    expect(result).toMatchObject({ status: 'sampled', sampledEpochSelected: true, reason: 'missing-dependency', computedEventVerified: false, presentation: null, samples });
    expect(JSON.stringify(result)).not.toContain('/private/secret');
    expect(host.getTime()).toBe(50);
    expect(host.presentEventResult).not.toHaveBeenCalled();
  });
  it('keeps a prior selected event from satisfying a newly failed computed-event goal', async () => {
    const host = fixture();
    await findClosestApproach(host, request);
    const old = host.getEventVisualization().selected;
    host.runEventQuery = async query => ({ scene: 1, query, status: 'failed', progress: null, error: { code: 'search-failed', message: 'SPICE(UNKNOWNFRAME)' }, selected: old });
    host.sampleProfileData = () => ({ ...samples, samples: Array.from({ length: 32 }, (_,i) => ({ et: i, utc: `2000-01-01T12:00:${String(i).padStart(2,'0')}.000Z`, value: 2.47+i })) });
    const tools = createAgentTools(host, { allowAuthoring: true });
    const response = await tools.call('findClosestApproach', request);
    expect(response).toMatchObject({ ok: true, data: { status: 'sampled', computedEventVerified: false }, outcome: { report: { status: 'unmet' } } });
    expect(JSON.parse(resultText(response, 6000))).not.toHaveProperty('code', 'result-too-large');
    const bound = adopt([{ p: 'eventSelected', pick: 'closest', stated: true }], response.outcome!.expected, 'action').held;
    expect(bound[0].query).not.toBe(old!.query);
    expect(tools.verify!(bound).status).toBe('unmet');
    expect(host.getEventVisualization().selected).toEqual(old);
    tools.dispose();
  });
  it('uses the native framing adapter at the returned sampled epoch without creating an event', async () => {
    const host = fixture();
    host.runEventQuery = async query => ({ scene: 1, query, status: 'failed', progress: null, error: { code: 'search-failed', message: 'SPICE(UNKNOWNFRAME)' }, selected: null });
    host.sampleProfileData = () => samples;
    const framePair = vi.fn(() => { expect(host.getTime()).toBe(samples.minimum!.et); return true; });
    expect(await findClosestApproach(host, intervalRequest, {}, framePair)).toMatchObject({ status: 'sampled', computedEventVerified: false, presentation: null, sampledView: { et: samples.minimum!.et } });
    expect(framePair).toHaveBeenCalledWith('Titan','Cassini');
    expect(host.getEventVisualization().selected).toBeNull();
  });
  it('does not sample after other failures or claim a successful partial presentation', async () => {
    const host = fixture();
    host.runEventQuery = async query => ({ scene: 1, query, status: 'failed', progress: null, error: { code: 'search-failed', message: 'bad query' }, selected: null });
    host.sampleProfileData = vi.fn(() => samples);
    expect(await findClosestApproach(host, request)).toMatchObject({ status: 'unavailable', reason: 'search-failed' });
    expect(host.sampleProfileData).not.toHaveBeenCalled();
    const partial = fixture();
    partial.presentEventResult = async reference => ({ status: 'partial', reference, anchor: 'middle', observation: partial.getEventVisualization() });
    expect(await findClosestApproach(partial, request)).toMatchObject({ status: 'unavailable', computedEventVerified: false, reason: 'presentation-incomplete' });
  });
  it.each(['camera', 'time', 'scene', 'cancel'] as const)('respects %s takeover before any presentation', async kind => {
    const host = fixture(), signal = { aborted: false, addEventListener() {}, removeEventListener() {} };
    const run = host.runEventQuery.bind(host);
    host.runEventQuery = async query => {
      if (kind === 'camera') host.emit('cameraInput', {});
      if (kind === 'time') host.emit('time', { et: 17, cause: 'viewer' });
      if (kind === 'scene') host.emit('load', { objects: [] });
      if (kind === 'cancel') signal.aborted = true;
      return run(query);
    };
    expect(await findClosestApproach(host, request, { signal })).toMatchObject({ status: 'interrupted', computedEventVerified: false });
    expect(host.presentEventResult).not.toHaveBeenCalled();
  });
  it('publishes actual event facts through the shared tool, inside the provider budget', async () => {
    const host = fixture(), tools = createAgentTools(host, { allowAuthoring: true });
    const result = await tools.call('findClosestApproach', request);
    expect(result).toMatchObject({ ok: true, data: { status: 'computed', computedEventVerified: true }, facts: expect.arrayContaining([expect.objectContaining({ kind: 'event-result', rangeKm: 5 })]) });
    expect(JSON.parse(resultText(result, 6000))).not.toHaveProperty('code', 'result-too-large');
    tools.dispose();
  });
});

describe('numeric grounding from sampled facts without computed events', () => {
  const facts: ResultFact[] = [{ kind: 'sampled-range', observer: 'A', target: 'B', startUtc: '2014-11-12T00:00:00Z', endUtc: '2014-11-13T00:00:00Z', count: 32, missing: 0, minimumKm: 2.472798, minimumUtc: '2014-11-12T15:34:03Z', minimumEt: 1, eventSearchUnavailable: true }];
  it('rejects fabricated distances, dates and precise times and accepts rounded values', () => {
    expect(checkAnswer('32 samples, 0 missing; sampled minimum 2.47 km at 2014-11-12 15:34 UTC.', facts)).toEqual([]);
    expect(checkAnswer('0 missing. Minimum 999 km at 2014-11-12T19:00:00Z.', facts)).toEqual([expect.stringMatching(/matches no distance/), expect.stringMatching(/matches no epoch/)]);
    expect(checkAnswer('0 missing. Minimum 1 AU.', facts)).toEqual([expect.stringMatching(/matches no distance/)]);
    expect(checkAnswer('0 missing. Minimum -5 km at ET 9999.', facts)).toEqual([expect.stringMatching(/matches no distance/), expect.stringMatching(/matches no sampled epoch/)]);
    expect(checkAnswer('0 missing. Minimum 2470 metres at ET 1.', facts)).toEqual([]);
    expect(checkAnswer('0 missing. Minimum 0 km on 2099-01-01.', facts)).toEqual([expect.stringMatching(/matches no distance/), expect.stringMatching(/matches no date/)]);
  });
  it('distinguishes overall decreases from claimed steady trends when samples rebound', () => {
    const history: ResultFact[] = [{ ...facts[0], eventSearchUnavailable: false, samples: [{ km: 9, et: 0, utc: '2014-11-12T00:00:00Z' }, { km: 2.472798, et: 1, utc: '2014-11-12T15:34:03Z' }, { km: 2.6, et: 2, utc: '2014-11-13T00:00:00Z' }] } as ResultFact];
    expect(checkAnswer('Range fell steadily across the sampled window.', history)).toEqual([expect.stringMatching(/reversal/)]);
    expect(checkAnswer('Range decreased overall, then rose after the sampled minimum.', history)).toEqual([]);
    expect(checkAnswer('Range did not fall monotonically.', history)).toEqual([]);
  });
  it('does not certify physical transition timing from center-range samples', () => {
    const history: ResultFact[] = [{ ...facts[0], eventSearchUnavailable: false } as ResultFact];
    expect(checkAnswer('The true separation lies between these samples.', history)).toEqual([expect.stringMatching(/physical transition/)]);
    expect(checkAnswer('The sampled increase is consistent with separation; the exact release is unresolved.', history)).toEqual([]);
    expect(checkAnswer('These samples cannot confirm the true separation time.', history)).toEqual([]);
  });
  it('does not mistake a missing frame disclaimer for disclosure of sampled gaps', () => {
    expect(checkAnswer('Missing SPICE frame. Sampled minimum 2.47 km.', facts)).toEqual([expect.stringMatching(/missing-data limit/)]);
    expect(checkAnswer('Missing SPICE frame. Sampled minimum 2.47 km, no gaps.', facts)).toEqual([]);
  });
  it('grounds ordinary sampled readbacks too, without requiring a failed event search', () => {
    expect(checkAnswer('999 km', [{ ...facts[0], eventSearchUnavailable: false } as ResultFact])).toEqual([expect.stringMatching(/matches no distance/)]);
  });
});

describe('configured existence timing is grounded independently of physical release', () => {
  const facts: ResultFact[] = [{ kind: 'scene-existence', object: 'Probe', startEt: 300, startUtc: '2014-11-12T08:35:15Z', observedEt: 99, secondsBeforeStart: 201 }];
  it('rejects a false relative start time and accepts rounded or exact intervals', () => {
    expect(checkAnswer('The scene configures existence to start about 1 s later.', facts)).toEqual([expect.stringMatching(/ET difference/)]);
    expect(checkAnswer('Its scene existence starts about 3 minutes later.', facts)).toEqual([]);
    expect(checkAnswer('Its scene existence starts 3 minutes and 21 seconds later.', facts)).toEqual([]);
    expect(checkAnswer('Its configured scene existence starts 201 seconds later.', facts)).toEqual([]);
  });
});

it('checks a compute-only approach against its saved native search, without a false camera failure', async () => {
  const host = fixture(), tools = createAgentTools(host, { allowAuthoring: true });
  const before = { et: host.getTime(), playing: host.isPlaying() };
  const result = await tools.call('findClosestApproach', { ...request, present: false });
  expect(result).toMatchObject({ ok: true, outcome: { expected: [{ p: 'eventRun' }], unobservable: null, report: { status: 'met' } } });
  expect(host.presentEventResult).not.toHaveBeenCalled();
  expect({ et: host.getTime(), playing: host.isPlaying() }).toEqual(before);
  tools.dispose();
});

it('requires actual sampled gaps to be disclosed even without a prior Event Finder failure', () => {
  const facts: ResultFact[] = [{ kind: 'sampled-range', observer: 'Probe', target: 'Body', startUtc: '2004-06-30T07:12:12Z', endUtc: '2004-07-02T16:45:48Z', count: 32, missing: 6,
    minimumKm: 104291, minimumUtc: '2004-07-01T01:46:16Z', minimumEt: 1, eventSearchUnavailable: false }];
  expect(checkAnswer('The native profile shows closing then opening.', facts)).toEqual([expect.stringMatching(/6 missing samples/)]);
  expect(checkAnswer('The native profile shows closing then opening; 6 missing samples out of 32.', facts)).toEqual([]);
});

it('accepts truthful gap wording and times of missing samples, while rejecting invented gap times', () => {
  const range: Extract<ResultFact, { kind: 'sampled-range' }> = { kind: 'sampled-range', observer: 'Probe', target: 'Body', startUtc: '2004-06-30T07:12:12Z', endUtc: '2004-07-02T16:45:48Z', count: 32, missing: 6,
    minimumKm: 104291, minimumUtc: '2004-07-01T01:46:16Z', minimumEt: 1, eventSearchUnavailable: false };
  const facts: ResultFact[] = [range, { kind: 'sampled-profile', observer: 'Probe', target: 'Body', quantity: 'range', unit: 'km',
    startUtc: range.startUtc, endUtc: range.endUtc, count: 32, missing: 6, samples: [{ value: null, utc: '2004-07-02T13:02:59Z', et: 2 }] }];
  expect(checkAnswer('Six missing samples, including a gap at 2004-07-02 13:03 UTC.', facts)).toEqual([]);
  expect(checkAnswer('6/32 missing samples, including a gap at 2004-07-02 13:03 UTC.', facts)).toEqual([]);
  expect(checkAnswer('Six missing samples, including a gap at 2004-07-02 13:10 UTC.', facts)).toEqual([expect.stringMatching(/matches no epoch/)]);
});

it('retains a paired history comparison in the safe fallback rather than replacing it with only a minimum', async () => {
  const { factSummary } = await import('./answer-check.js');
  const facts: ResultFact[] = [
    { kind: 'sampled-range', observer: 'Probe', target: 'Body', startUtc: '2004-06-30T00:00:00Z', endUtc: '2004-07-02T00:00:00Z', count: 3, missing: 0,
      minimumKm: 100, minimumUtc: '2004-07-01T00:00:00Z', minimumEt: 1, eventSearchUnavailable: false,
      samples: [{ km: 700, utc: '2004-06-30T00:00:00Z', et: 0 }, { km: 100, utc: '2004-07-01T00:00:00Z', et: 1 }, { km: 1200, utc: '2004-07-02T00:00:00Z', et: 2 }] },
    { kind: 'sampled-profile', observer: 'Probe', target: 'Body', quantity: 'range-rate', unit: 'km/s', startUtc: '2004-06-30T00:00:00Z', endUtc: '2004-07-02T00:00:00Z', count: 3, missing: 0,
      samples: [{ value: -11, utc: '2004-06-30T00:00:00Z', et: 0 }, { value: 0, utc: '2004-07-01T00:00:00Z', et: 1 }, { value: 7, utc: '2004-07-02T00:00:00Z', et: 2 }] },
  ];
  const answer = factSummary(facts);
  expect(answer).toContain('-11 and 7 km/s');
  expect(answer).toContain('negative means closing, positive means opening');
  expect(answer).toContain('700 km through a sampled minimum of 100 km to 1200 km');
  expect(answer).toContain('do not certify a physical event or surface clearance');
});

describe('Ask scientific scope before navigation', () => {
  const tool = (name: string, input: unknown): AgentResponse['content'][number] => ({ type: 'tool_use', id: name, name, input });
  const reply = (text: string): AgentResponse => ({ stop: 'end', content: [{ type: 'text', text }] });
  const batch = (...content: AgentResponse['content']): AgentResponse => ({ stop: 'tool_use', content });
  const model = (...replies: AgentResponse[]) => ({ send: vi.fn(async () => replies.shift() ?? reply('This is the confirmed mission-phase answer.')) });
  const clipper = { observer: 'Europa Clipper', target: 'Jupiter', extremum: 'farthest' };
  const goal = (scope: Record<string, unknown>, present = true) => tool('checkGoal', {
    require: present ? [{ p: 'eventSelected', pick: 'farthest' }] : [],
    scientificScope: { observer: 'Cassini', target: 'Titan', extremum: 'farthest', relation: 'after', label: 'landing', present, ...scope },
  });

  it('refuses the unrestricted search and the unapproved encounter substitution in the exact Clipper correction', async () => {
    const host = fixture(), call = vi.spyOn(host, 'findClosestApproach');
    host.listObjects = () => ['Europa Clipper', 'Jupiter', 'Europa'];
    const tools = createCapabilityTools(host, { allowAuthoring: true, surface: 'fixed' });
    const before = host.getTime();
    const first = await runAgent({ tools,
      prompt: 'show me when clipper was furthest away from jupiter after initial orbit insertion',
      transport: model(batch(goal({ ...clipper, label: 'initial orbit insertion' }), tool('findClosestApproach', { ...clipper, windowMode: 'coverage' }))),
    });
    const second = await runAgent({ tools, history: first.messages, goals: first.goals,
      prompt: 'that is not right, i said after orbit insertion around jupiter, this is before clipper entered orbit',
      transport: model(batch(goal({ ...clipper, label: 'initial orbit insertion' })), reply('After using the first observed flyby, the answer is 18,978,700 km.')),
    });
    const again = await runAgent({ tools, history: second.messages,
      prompt: 'Then show it to me again.',
      transport: model(batch(goal({ ...clipper, label: 'initial orbit insertion' }), tool('invokeCapability', { id: 'time.setTime', input: { time: 50 } }))),
    });
    for (const run of [first, second, again]) {
      expect(run.result.eventScope).toMatchObject({ status: 'unresolved', intent: { extremum: 'farthest', pair: ['Europa Clipper', 'Jupiter'], relation: 'after' } });
      expect(run.answer).toMatch(/couldn't establish the timing for .*orbit insertion/i);
      expect(run.answer).not.toMatch(/18,978,700|confirmed mission-phase/);
      expect(run.goals).toEqual([]);
    }
    expect(call).not.toHaveBeenCalled();
    expect(host.presentEventResult).not.toHaveBeenCalled();
    expect(host.getTime()).toBe(before);
    tools.dispose();
  });

  it('binds a different phase to the active catalog evidence and verifies native bounds and selection', async () => {
    const host = fixture();
    host.listObjects = () => ['Cassini', 'Titan', 'Saturn'];
    const activity: ScriptActivity = { id: 'separation', name: 'Probe separation', kind: 'phase', vehicle: 'Cassini', body: 'Titan',
      start: 60, end: 70, temporality: 'interval', provenance: { source: 'Reviewed activity record', authority: 'observed', timing: 'exact', version: '1', limitations: 'Fixture' } };
    host.listActivities = () => [{ ...activity, provenance: { ...activity.provenance, authority: 'estimated' } }];
    const tools = createCapabilityTools(host, { allowAuthoring: true, surface: 'fixed', metadata: { publicValue: value => value === activity.provenance.source } });
    const prompt = 'show me when Cassini was farthest from Titan before probe separation';
    const op = (start: number, end: number, target = 'Titan', extremum = 'farthest') => tool('invokeCapability', { id: 'events.findClosestApproach',
      input: { observer: 'Cassini', target, windowMode: 'interval', start, end, extremum, present: true } });
    const unresolved = await runAgent({ tools, prompt, transport: model(batch(goal({ relation: 'before', label: 'probe separation', activity: 'separation' }), op(0, 60))) });
    expect(unresolved.result.eventScope?.status).toBe('unresolved');
    expect(host.upsertEventQuery).not.toHaveBeenCalled();
    host.listActivities = () => [activity];
    const resolved = await runAgent({ tools, prompt, transport: model(
      batch(goal({ relation: 'before', label: 'probe separation', activity: 'separation' }), op(0, 55)), batch(op(0, 60, 'Saturn')), batch(op(0, 60, 'Titan', 'closest')),
      batch(op(0, 60)), reply('The answer was after separation.'),
    ) });
    expect(vi.mocked(host.upsertEventQuery!).mock.calls).toHaveLength(1);
    const saved = vi.mocked(host.upsertEventQuery!).mock.calls[0][0];
    expect(saved.query.window).toEqual({ start: 0, end: 60 });
    expect(resolved.result.eventScope).toMatchObject({ status: 'matched', bounds: { start: { kind: 'loaded-coverage', et: 0 }, end: { kind: 'sourced-phase', et: 60, activity: 'separation', source: activity.provenance.source } },
      result: { query: saved.id, id: 'closest', et: 50, km: 5, selectedAtEpoch: true } });
    expect(host.getEventVisualization!().selected).toMatchObject({ query: saved.id, id: 'closest' });
    expect(host.getTime()).toBe(50);
    expect(resolved.answer).toMatch(/loaded activity record.*probe separation.*searched from.*through/s);
    expect(resolved.answer).toContain('**5 km**');
    expect(resolved.answer).not.toContain('after separation');
    tools.dispose();
  });

  it('uses both edges of a sourced phase for during and leaves the clock alone for a read-only question', async () => {
    const host = fixture();
    const source = 'Reviewed cruise report';
    host.listActivities = () => [{ id: 'cruise', name: 'Cruise', kind: 'phase', vehicle: 'Cassini', body: 'Titan',
      start: 20, end: 80, temporality: 'interval', provenance: { source, authority: 'observed', timing: 'exact', version: '1', limitations: 'Fixture' } }];
    const tools = createCapabilityTools(host, { surface: 'fixed', allowAuthoring: true, metadata: { publicValue: value => value === source } });
    const before = host.getTime();
    const run = await runAgent({ tools, prompt: 'When was Cassini farthest from Titan during cruise?',
      transport: model(batch(goal({ relation: 'during', label: 'cruise', activity: 'cruise' }, false), tool('findClosestApproach', { ...intervalRequest, start: 20, end: 80, extremum: 'farthest', present: false }))),
    });
    expect(run.result.eventScope).toMatchObject({ status: 'matched', bounds: {
      start: { kind: 'sourced-phase', et: 20 }, end: { kind: 'sourced-phase', et: 80 },
    }, result: { selectedAtEpoch: false, windows: [{ start: 20, end: 80 }] } });
    expect(vi.mocked(host.upsertEventQuery!).mock.calls[0][0].query.window).toEqual({ start: 20, end: 80 });
    expect(host.getTime()).toBe(before);
    expect(host.presentEventResult).not.toHaveBeenCalled();
    tools.dispose();
  });

  it('distinguishes an explicitly approved alternative date from a sourced phase', async () => {
    const host = fixture();
    const tools = createCapabilityTools(host, { surface: 'fixed', allowAuthoring: true });
    const first = await runAgent({ tools, prompt: 'show me when Cassini was farthest from Titan after landing', transport: model(batch(goal({})), reply('I will substitute a date.')) });
    const second = await runAgent({ tools, history: first.messages, prompt: 'Use 2000-01-01 at 11:58:55.816 UTC as a proxy instead.', transport: model(
      batch(goal({ utc: ['2000-01-01T11:58:55.816Z'], acceptedAlternative: true }), tool('findClosestApproach', { ...intervalRequest, extremum: 'farthest' })), reply('This proves when it landed.'),
    ) });
    expect(second.result.eventScope).toMatchObject({ status: 'matched', bounds: { start: { kind: 'accepted-proxy', et: 0 } } });
    expect(second.answer).toContain('The result applies to that alternative interval.');
    expect(second.answer).not.toContain('proves');
    tools.dispose();
  });
  it('takes scope from a declaration in another language and reuses it only by explicit reference', async () => {
    const host = fixture();
    host.listObjects = () => ['Cassini', 'Titan', 'Saturn'];
    const tools = createCapabilityTools(host, { surface: 'fixed', allowAuthoring: true });
    const original = await runAgent({ tools, prompt: '¿Cuándo estuvo Casini más lejos de Titán entre estas fechas?',
      transport: model(batch(goal({ relation: 'during', label: 'intervalo indicado', utc: ['2000-01-01T11:58:55.816', '2000-01-01T12:00:35.816Z'] }), tool('findClosestApproach', { ...intervalRequest, end: etFromCalendarString('2000-01-01T12:00:35.816Z'), extremum: 'farthest' }))),
    });
    expect(original.result.eventScope).toMatchObject({ status: 'matched' });
    expect(original.answer).toContain('5 km');
    const altitude = await runAgent({ tools, history: original.messages, goals: original.goals, prompt: 'What about its current altitude?',
      transport: model(reply('Current altitude is unavailable.')),
    });
    expect(altitude.result.eventScope).toBeUndefined();
    expect(altitude.answer).toBe('Current altitude is unavailable.');
    const scope = original.result.eventScope;
    if (scope?.status !== 'matched') throw new Error('Expected matched interval');
    // Reuse both native bounds, with a different pair and the opposite extremum.
    const different = await runAgent({ tools, history: original.messages, prompt: 'Same interval, but find minimum distance to Saturn without moving.',
      transport: model(batch(goal({ relation: 'during', label: 'same interval', reuseQuery: scope.result.query, target: 'Saturn', extremum: 'closest' }, false),
        tool('findClosestApproach', { ...intervalRequest, target: 'Saturn', start: scope.bounds.start.et, end: scope.bounds.end.et, present: false }))),
    });
    expect(different.result.eventScope).toMatchObject({ status: 'matched', bounds: scope.bounds, intent: { pair: ['Cassini', 'Saturn'], extremum: 'closest' } });
    expect(different.answer).toMatch(/closest computed approach.*Saturn/s);

    const priorScene = host.getScene()!;
    host.getScene = () => ({ ...priorScene, id: priorScene.id + 1 });
    const reloaded = await runAgent({ tools, history: original.messages, prompt: 'Reuse that interval.',
      transport: model(batch(goal({ reuseQuery: scope.result.query }, false)), reply('The old interval is still checked.')),
    });
    expect(reloaded.result.eventScope?.status).toBe('unresolved');
    tools.dispose();
  });

  it('uses a live computed boundary only for an explicit declaration and refuses a stale revision', async () => {
    const host = fixture();
    const tools = createCapabilityTools(host, { surface: 'fixed', allowAuthoring: true });
    const original = await tools.call('findClosestApproach', { ...intervalRequest, present: false });
    if (!original.ok) throw new Error(original.error);
    const reference = (original.data as { result: { items: { reference: ScriptEventReference }[] } }).result.items[0].reference;
    const prompt = 'When was it farthest after the computed closest approach?';
    const stale = await runAgent({ tools, prompt, transport: model(
      batch(goal({ label: 'the computed closest approach', event: { ...reference, revision: reference.revision + 1 } }, false)),
      reply('An incorrect date.'),
    ) });
    expect(stale.result.eventScope?.status).toBe('unresolved');
    expect(host.upsertEventQuery).toHaveBeenCalledOnce();

    const resolved = await runAgent({ tools, prompt, transport: model(
      batch(goal({ label: 'the computed closest approach', event: reference }, false),
        tool('findClosestApproach', { ...intervalRequest, start: 50, extremum: 'farthest', present: false })),
    ) });
    expect(resolved.result.eventScope).toMatchObject({ status: 'matched', bounds: { start: { kind: 'computed-event', et: 50, reference } } });
    expect(resolved.answer).toContain('I used the computed event');
    expect(host.upsertEventQuery).toHaveBeenCalledTimes(2);
    tools.dispose();
  });

});
