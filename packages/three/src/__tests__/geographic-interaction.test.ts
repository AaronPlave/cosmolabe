import { describe, expect, it, vi } from 'vitest';
import { UniverseRenderer } from '../UniverseRenderer.js';
import type { SceneHit } from '../SceneHit.js';

const feature = { layerId: 'science', featureId: 'string:target', bodyName: 'Mars' };
function harness(featureCount = 0) {
  const state = {
    previewObservation: vi.fn(),
    placeNames: { pick: vi.fn(() => null as typeof feature | null) },
    geographicVectors: { featureCount, pick: vi.fn(() => null as typeof feature | null), setHovered: vi.fn(), setSelected: vi.fn() },
    hoveredGeographicFeature: null, _hoveredBody: null, _hoveredSceneEvent: null, _lastPointer: { x: 40, y: 50 },
    pointerTool: null, _probeActive: false, universe: { time: 123, state: { set: vi.fn() } }, lastSpatialPickMs: -Infinity, bodyMeshes: new Map([['Mars', {body:{name:'Mars'}}], ['Moon', {body:{name:'Moon'}}]]), plugins: [],
    spatialInteraction: { picking: () => false, beforePick: () => false, onHover: vi.fn(), onSelect: vi.fn(), preview: vi.fn() },
    spatialRelationships: { pick: vi.fn(() => null as string | null) },
    pickSceneEvent: vi.fn(() => null as { marker: { id: string; queryId: string }; et: number } | null),
    _discoverLabel: vi.fn(() => null as string | null), _discoverEntity: vi.fn(() => ({ kind: 'entity', bodyName: 'Mars', via: 'mesh' }) as Extract<SceneHit, { kind: 'entity' }> | null),
    _discoverSurface: vi.fn(() => null),
    events: { emit: vi.fn() }, trajectoryLines: new Map([['Mars', { body: { name: 'Mars' }, setEmphasis: vi.fn() }]]),
    labelManager: { setLabelHighlighted: vi.fn() },
    renderer: { domElement: { style: { cursor: '' }, getBoundingClientRect: () => ({ width: 800, height: 600, left: 0, top: 0 }) } },
  };
  const renderer = Object.assign(Object.create(UniverseRenderer.prototype), state) as UniverseRenderer;
  const internal = renderer as unknown as { updateObjectHover(): void; _selectAt(x: number, y: number): boolean; _onDblClick(event: MouseEvent): void };
  return { renderer, internal, state };
}

describe('geographic and rendered-surface picking integration', () => {
  it('selects a geographic name through the shared geographic feature channel without a surface cast', () => {
    const h = harness(0);
    h.state.placeNames.pick.mockReturnValue(feature);
    expect(h.renderer.pickScene(40, 50, 'select')).toEqual({ kind: 'geographic-feature', ...feature });
    expect(h.state._discoverSurface).not.toHaveBeenCalled();
  });
  it('can select an exposure through its own target label while keeping geographic and probe intent', () => {
    const h = harness();
    const observation = { name: 'Survey', target: 'Mars', sensor: 'Camera', exposure: { groupIndex: 1, sampleIndex: 0, et: 122 } };
    const hit = { kind: 'entity', bodyName: 'Survey', via: 'mesh', observation } as const;
    h.state._discoverLabel.mockReturnValue('Mars');
    h.state._discoverEntity.mockReturnValue(hit);
    expect(h.renderer.pickScene(40, 50, 'select')).toEqual(hit);
    h.internal._selectAt(40, 50);
    expect(h.state.events.emit).toHaveBeenCalledWith('body:click', { bodyName: 'Survey', et: 123, screenX: 40, screenY: 50, observation });
    expect(h.renderer.pickScene(40, 50, 'probe')).toBeNull();
    h.state.placeNames.pick.mockReturnValue(feature);
    expect(h.renderer.pickScene(40, 50, 'select')).toEqual({ kind: 'geographic-feature', ...feature });
  });

  it.each([false,true])('preserves body exclusion and renderedOnly=%s together', renderedOnly => {
    const h = harness(1);
    expect(h.renderer.pickScene(40,50,'select',{bodyMeshes:false,renderedOnly})).toBeNull();
    expect(h.state._discoverSurface).toHaveBeenCalledWith(-0.9,5/6,!renderedOnly);
    expect(h.state.geographicVectors.pick).toHaveBeenCalledOnce();
    expect(h.state._discoverEntity).not.toHaveBeenCalled();
  });
});

describe('geographic hover and body fallback', () => {
  it('preserves observation footprint hover while suppressing ordinary mesh hover', () => {
    const h = harness();
    const observation = { name: 'Survey', target: 'Mars', sensor: 'Camera' };
    h.state._discoverEntity.mockReturnValue({kind: 'entity', bodyName: 'Survey', via: 'mesh', observation});
    h.internal.updateObjectHover();
    expect(h.state.previewObservation).toHaveBeenCalledWith(observation);
    expect(h.state.renderer.domElement.style.cursor).toBe('pointer');
  });
  it('ignores an already queued hover callback during camera manipulation', () => {
    const h = harness();
    Object.assign(h.renderer, {_activePickPointers: new Set([1])});
    h.internal.updateObjectHover();
    expect(h.state._discoverEntity).not.toHaveBeenCalled();
    expect(h.state.events.emit).not.toHaveBeenCalled();
  });

  it.each([0, 1])('does not hover globe meshes with %s vector batches', count => {
    const h = harness(count);
    h.internal.updateObjectHover();
    expect(h.state.events.emit).not.toHaveBeenCalledWith('body:hovered', { bodyName: 'Mars' });
    expect(h.state.renderer.domElement.style.cursor).toBe('');
  });

  it.each(['measurement', 'event', 'label', 'geographic'] as const)('keeps %s hover above body mesh fallback', kind => {
    const h = harness(1);
    if (kind === 'measurement') h.state.spatialRelationships.pick.mockReturnValue('measurement');
    if (kind === 'event') h.state.pickSceneEvent.mockReturnValue({ marker: { id: 'event', queryId: 'query' }, et: 123 });
    if (kind === 'label') h.state._discoverLabel.mockReturnValue('Moon');
    if (kind === 'geographic') h.state.geographicVectors.pick.mockReturnValue(feature);
    h.internal.updateObjectHover();
    if (kind !== 'label') expect(h.state._discoverEntity).not.toHaveBeenCalled();
    expect(h.state.renderer.domElement.style.cursor).toBe('pointer');
    if (kind === 'geographic') expect(h.state.geographicVectors.setHovered).toHaveBeenCalledWith(feature);
  });
});

describe('geographic selection lifetime', () => {
  it('emits empty-space deselection only for an ordinary completed scene pick', () => {
    const h = harness();
    vi.spyOn(h.renderer, 'pickScene').mockReturnValue(null);
    h.internal._selectAt(40, 50);
    expect(h.state.events.emit).toHaveBeenCalledWith('scene:click', {});
    h.state.events.emit.mockClear();
    Object.assign(h.renderer, {_probeActive: true});
    h.internal._selectAt(40, 50);
    expect(h.state.events.emit).not.toHaveBeenCalledWith('scene:click', {});
  });

  it.each([null, { kind: 'event', eventId: 'event', queryId: 'query', et: 123 },
    { kind: 'entity', bodyName: 'Mars', via: 'mesh' }, { kind: 'entity', bodyName: 'Moon', via: 'label' }] as (SceneHit | null)[])('clears geographic highlight when selecting %j', hit => {
    const h = harness(1);
    const pick = vi.spyOn(h.renderer, 'pickScene').mockReturnValue({ kind: 'geographic-feature', ...feature });
    h.internal._selectAt(40, 50);
    expect(h.state.geographicVectors.setSelected).toHaveBeenLastCalledWith(feature);
    pick.mockReturnValue(hit);
    h.internal._selectAt(40, 50);
    expect(h.state.geographicVectors.setSelected).toHaveBeenLastCalledWith(null);
  });

  it('replaces the selected feature and clears it when selecting a measurement', () => {
    const h = harness(1);
    const next = { ...feature, featureId: 'string:next' };
    vi.spyOn(h.renderer, 'pickScene').mockReturnValueOnce({ kind: 'geographic-feature', ...feature })
      .mockReturnValueOnce({ kind: 'geographic-feature', ...next });
    h.internal._selectAt(40, 50); h.internal._selectAt(41, 50);
    expect(h.state.geographicVectors.setSelected.mock.calls).toEqual([[feature], [next]]);
    h.state.spatialRelationships.pick.mockReturnValue('measurement');
    h.internal._selectAt(42, 50);
    expect(h.state.geographicVectors.setSelected).toHaveBeenLastCalledWith(null);
    expect(h.state.spatialInteraction.onSelect).toHaveBeenCalledWith('measurement');
  });

  it.each(['pointer-tool', 'measurement-tool', 'probe'] as const)('preserves selected geography during %s gestures', kind => {
    const h = harness(1);
    vi.spyOn(h.renderer, 'pickScene').mockReturnValue(null);
    if (kind === 'pointer-tool') Object.assign(h.renderer, { pointerTool: { pick: vi.fn() } });
    if (kind === 'measurement-tool') h.state.spatialInteraction.beforePick = () => true;
    if (kind === 'probe') Object.assign(h.renderer, { _probeActive: true });
    h.internal._selectAt(40, 50);
    expect(h.state.geographicVectors.setSelected).not.toHaveBeenCalled();
  });
});

describe('geographic double-click navigation routing', () => {
  const event=() => ({clientX:40,clientY:50,preventDefault:vi.fn(),stopImmediatePropagation:vi.fn()}) as unknown as MouseEvent;
  it.each(['Mars','Moon'])('emits a place event for a visible %s name without picking the body', bodyName => {
    const h=harness();h.state.placeNames.pick.mockReturnValue({...feature,bodyName});
    h.internal._onDblClick(event());
    expect(h.state.events.emit).toHaveBeenCalledExactlyOnceWith('geographic:dblclick',{...feature,bodyName});
    expect(h.state._discoverEntity).not.toHaveBeenCalled();
  });
  it('retains unlabelled body behavior', () => {
    const h=harness();h.internal._onDblClick(event());
    expect(h.state.events.emit).toHaveBeenCalledWith('body:dblclick',{bodyName:'Mars',et:123,screenX:40,screenY:50});
  });
  it.each(['probe','drawing','measurement','recent measurement','event'])('does not fly during %s gestures', mode => {
    const h=harness();h.state.placeNames.pick.mockReturnValue(feature);
    if(mode==='probe') Object.assign(h.renderer,{_probeActive:true});
    if(mode==='drawing') Object.assign(h.renderer,{pointerTool:{pick:vi.fn()}});
    if(mode==='measurement') h.state.spatialRelationships.pick.mockReturnValue('length');
    if(mode==='recent measurement') Object.assign(h.renderer,{lastSpatialPickMs:performance.now()});
    if(mode==='event') h.state.pickSceneEvent.mockReturnValue({marker:{id:'event',queryId:'query'},et:123});
    h.internal._onDblClick(event());expect(h.state.events.emit).not.toHaveBeenCalled();
  });
});

describe('independent body emphasis owners', () => {
  it('preserves selection and host emphasis through pointer hover cleanup', () => {
    const lines = new Map(['Earth', 'Mars'].map(name => [name, {body: {name}, setEmphasis: vi.fn()}]));
    const labels = {setLabelPinned: vi.fn(), setPersistentHighlights: vi.fn(), setLabelHighlighted: vi.fn()};
    const renderer = Object.assign(Object.create(UniverseRenderer.prototype), {
      trajectoryLines: lines, labelManager: labels, _highlightedBodyNames: new Set(),
      renderer: {domElement: {style: {cursor: ''}}}, events: {emit: vi.fn()},
    }) as UniverseRenderer;
    const pointer = renderer as unknown as {_applyHover(name: string | null): void};
    renderer.setLabelPinned('Earth', true);
    renderer.setSelectedBody('Earth');
    renderer.setSelectedBody('Mars');
    pointer._applyHover(null);
    for (const line of lines.values()) expect(line.setEmphasis).toHaveBeenLastCalledWith('highlight');
    renderer.setLabelPinned('Earth', false);
    pointer._applyHover('Earth');
    expect(lines.get('Mars')!.setEmphasis).toHaveBeenLastCalledWith('highlight');
    pointer._applyHover(null);
    expect(lines.get('Earth')!.setEmphasis).toHaveBeenLastCalledWith('rest');
    expect(lines.get('Mars')!.setEmphasis).toHaveBeenLastCalledWith('highlight');
    const listener = vi.mocked(renderer.events.emit);
    listener.mockClear();
    renderer.setHoveredBody('Earth');
    pointer._applyHover('Mars');
    pointer._applyHover(null);
    expect(listener.mock.calls).toEqual([['body:hovered', {bodyName: 'Earth'}]]);
    expect(lines.get('Earth')!.setEmphasis).toHaveBeenLastCalledWith('highlight');
    renderer.setHoveredBody(null);
    expect(listener).toHaveBeenLastCalledWith('body:hovered', {bodyName: null});
    renderer.setSelectedBody(null);
    for (const line of lines.values()) expect(line.setEmphasis).toHaveBeenLastCalledWith('rest');
  });
});
