import { afterEach, describe, expect, it, vi } from 'vitest';
import { Body, FixedPointTrajectory, FixedRotation, InterpolatedStatesTrajectory, Universe, parseXyzv, type MissionActivity } from '@cosmolabe/core';
import type { ScriptExtremaRequest } from '@cosmolabe/control';
const runtime = vi.hoisted(() => ({ universe: null as Universe | null, renderer: null as unknown, streamed: null as unknown }));
vi.mock('../viewer-state.svelte', async original => ({ ...await original<typeof import('../viewer-state.svelte')>(), getSceneUniverse:()=>runtime.universe, getRenderer:()=>runtime.renderer }));
vi.mock('../loader', async original => ({ ...await original<typeof import('../loader')>(), getUniverse:()=>runtime.universe, getStreamedAnalysis:()=>runtime.streamed as ReturnType<typeof import('../loader')['getStreamedAnalysis']> }));
import { analyzeTrajectoryExtrema, findViewerTrajectoryExtrema, streamedAnalysisProvider, getTrajectoryAnalysisOptions, runTrajectoryEventQuery, trajectoryCandidates, trajectorySourceWindow } from '../trajectory-analysis.svelte';
import { resolveExtremaTask } from '../trajectory-task';
import { ef, openConfiguredQuery, resetForScene, runSearch } from '../event-finder.svelte';
import { analysis, eventResultCompleteness } from '../analysis.svelte';

afterEach(()=>{ runtime.renderer=null; runtime.streamed=null; resetForScene(); runtime.universe=null; });
function scene(count=3, states?:{et:number;position:[number,number,number];velocity:[number,number,number]}[]) {
  const u=new Universe();
  u.addBody(new Body({name:'Moon',radii:[10,10,10],trajectory:new FixedPointTrajectory([0,0,0]),rotation:new FixedRotation([1,0,0,0],'ECLIPJ2000','IAU_MOON')}));
  u.addBody(new Body({name:'hopper',parentName:'Moon',description:'Estimated reconstruction, not telemetry',trajectory:new InterpolatedStatesTrajectory(states ?? [
    {et:0,position:[11,0,0],velocity:[0,0,0]},{et:10,position:[13,0,0],velocity:[0,0,0]},
    {et:20,position:[12,0,0],velocity:[0,0,0]},{et:30,position:[12,0,0],velocity:[0,0,0]},
  ],{frame:'IAU_MOON'})}));
  const activities:MissionActivity[]=Array.from({length:count},(_,i)=>({version:1,id:`flight:${i}`,name:`Flight ${i}`,kind:'flight',vehicle:'hopper',body:'Moon',temporality:'interval',start:i*10,end:(i+1)*10,provenance:{source:'fixture',version:'v1',authority:'estimated',timing:'estimated',limitations:'test'}}));
  u.activities.replace('fixture',activities);runtime.universe=u;
  runtime.renderer={getBodyMesh:()=>undefined,setEventResults:()=>{},setEventPreview:()=>{}};
  return u;
}
const request:ScriptExtremaRequest={objects:['hopper'],metric:'reference-sphere-height',extremum:'maximum',scope:{kind:'activities',activityKind:'flight'}};
describe('native routine extrema resolution',()=>{
  it('asks one datum question without running or choosing an AGL substitute',async()=>{
    scene();
    const result=await analyzeTrajectoryExtrema({...request,metric:'elevation'});
    expect(result).toMatchObject({status:'clarification',reason:'ambiguous-metric',started:false,query:null,scope:{requested:3},winnerId:null});
    expect(result.options.bodies[0].metrics).toContainEqual(expect.objectContaining({metric:'terrain-clearance',available:false}));
  });
  it('resolves the full unpaged collection and uses existing sampled/refined results',async()=>{
    scene();
    const r=await analyzeTrajectoryExtrema(request);
    expect(r).toMatchObject({status:'complete',started:true,query:{frame:'IAU_MOON',reference:{kind:'sphere',radiusKm:10},sampling:'adaptive',maxEvaluations:200000},scope:{requested:3,completed:3,activityIds:['flight:0','flight:1','flight:2']}});
    expect(r.response?.results).toHaveLength(3);
    const winner=r.response!.results.find(v=>v.id===r.winnerId)!;
    expect(winner.value).toBeCloseTo(3);expect(winner.et).toBeCloseTo(10);
    expect(winner.source.description).toContain('Estimated');
    expect(winner.method.heightErrorBoundKm).toBeNull();
  });
  it('reports real collection work without equating finished intervals with completeness',async()=>{
    scene(4);
    const progress: {completedIntervals:number;totalIntervals:number;evaluations:number}[]=[];
    const r=await analyzeTrajectoryExtrema(request,{onProgress:(_f,work)=>{if(work)progress.push(work);}});
    expect(progress[0]).toEqual({completedIntervals:0,totalIntervals:4,evaluations:0});
    expect(progress.at(-1)?.completedIntervals).toBe(4);
    expect(progress.at(-1)?.evaluations).toBe(r.response!.results.reduce((n,r)=>n+r.method.evaluations,0));
    expect(progress.every((p,i)=>!i || p.evaluations>=progress[i-1].evaluations && p.completedIntervals>=progress[i-1].completedIntervals)).toBe(true);
    expect(r.winnerId).toBeNull();
  });
  it('keeps missing intervals partial and refuses a collection winner',async()=>{
    scene(4); // Fourth interval extends beyond trajectory coverage.
    const r=await analyzeTrajectoryExtrema(request);
    expect(r.status).toBe('partial');expect(r.scope.requested).toBe(4);
    expect(r.scope.completed).toBeLessThan(4);expect(r.winnerId).toBeNull();
  });
  it('does not silently truncate more than 128 activities or ignore an unmatched explicit ID',async()=>{
    scene(129);
    expect(await analyzeTrajectoryExtrema(request)).toMatchObject({reason:'work-budget',started:false,scope:{requested:129}});
    expect(await analyzeTrajectoryExtrema({...request,scope:{kind:'activities',ids:['flight:0','missing']}})).toMatchObject({reason:'invalid-scope',started:false});
  });
  it('separates compatible operation with absent states from unsupported physical data',async()=>{
    const u=scene();
    u.activities.replace('fixture',u.activities.list().map(a=>({...a,start:100,end:110})));
    expect(await analyzeTrajectoryExtrema(request)).toMatchObject({reason:'data-unavailable',started:false});
    expect(await analyzeTrajectoryExtrema({...request,metric:'terrain-clearance'})).toMatchObject({reason:'data-unavailable',started:false});
  });
  it('excludes parked/disabled activities and never derives scope from current timeline',async()=>{
    const u=scene();
    u.activities.replace('fixture',u.activities.list().map((a,i)=>({...a,...(i===1?{kind:'landing'}:i===2?{enabled:false}:{})})));
    const r=await analyzeTrajectoryExtrema(request);
    expect(r.scope.activityIds).toEqual(['flight:0']);expect(r.scope.requested).toBe(1);
    const explicit=await findViewerTrajectoryExtrema({...r.query!,scope:{kind:'activities',activityKind:'flight',window:{start:0,end:9}}});
    expect(explicit.results.map(r=>[r.activityId,r.window])).toEqual([['flight:0',{start:0,end:9}]]);
  });
  it('rejects malformed windows and honors cancellation before execution',async()=>{
    scene();
    expect(await analyzeTrajectoryExtrema({...request,scope:{kind:'windows',windows:[]}})).toMatchObject({reason:'invalid-scope',started:false});
    expect(await analyzeTrajectoryExtrema(request,{signal:{aborted:true}})).toMatchObject({status:'cancelled',started:false,winnerId:null});
  });
  it('does not guess a central body for mixed-body activity comparisons',()=>{
    const u=scene();
    u.addBody(new Body({name:'Mars',radii:[20,20,20],trajectory:new FixedPointTrajectory([0,0,0])}));
    u.activities.replace('fixture',u.activities.list().map((a,i)=>({...a,body:i===1?'Mars':'Moon'})));
    expect(resolveExtremaTask(u,request,getTrajectoryAnalysisOptions(),()=>({reference:{kind:'sphere',radiusKm:10}}))).toMatchObject({reason:'ambiguous-body',started:false});
  });
  it('evaluates a dense collection beyond a single solver budget without hiding endpoint gaps',async()=>{
    const u=scene(72);
    // More than 200,000 mandatory subdivisions across the collection. Each
    // source segment remains represented; increasing model retries is no help.
    const records=Array.from({length:57601},(_,i)=>({et:i/80,position:[11+i/57600,0,0] as [number,number,number],velocity:[1/720,0,0] as [number,number,number]}));
    u.addBody(new Body({name:'hopper',parentName:'Moon',trajectory:new InterpolatedStatesTrajectory(records,{frame:'IAU_MOON'})}));
    const r=await analyzeTrajectoryExtrema(request);
    expect(r.status).toBe('complete');expect(r.scope.completed).toBe(72);expect(r.response?.results).toHaveLength(72);
    expect(r.response!.results.reduce((n,r)=>n+r.method.evaluations,0)).toBeLessThanOrEqual(1000000);
    expect(r.response!.results.find(v=>v.id===r.winnerId)?.value).toBeCloseTo(2);
    const canonical=(response:NonNullable<typeof r.response>)=>response.results.map(({id:_,...value})=>value).sort((a,b)=>a.activityId!.localeCompare(b.activityId!));
    const expert=await findViewerTrajectoryExtrema(r.query!);
    const native=await runTrajectoryEventQuery({id:'native',kind:'trajectory-extremum',bodies:{center:'Moon',observer:'hopper'},window:{start:0,end:720},step:.1,params:{metric:'radialHeightAboveReferenceSphere',extremum:'maximum',scope:'activities',activityKind:'flight',timeToleranceSeconds:.005,sampling:'adaptive'}},{});
    expect(canonical(expert)).toEqual(canonical(r.response!));
    expect(canonical(native)).toEqual(canonical(r.response!));
  },30000);
  it('reruns the original typed scope from the native form until the user edits it',async()=>{
    scene();
    const r=await analyzeTrajectoryExtrema({...request,scope:{kind:'activities',ids:['flight:1']}});
    const item=analysis.items.find(item=>item.type==='event-query')!;
    openConfiguredQuery(item.id);
    await runSearch();
    expect(item.query.trajectoryAnalysis).toEqual(r.query);
    expect(ef.fault).toBeNull();
    expect(analysis.eventResults[item.id].map(e=>e.trajectoryAnalysis?.activityId)).toEqual(['flight:1']);
    ef.form!.params.scope='window';
    await runSearch();
    expect(item.query.trajectoryAnalysis).toBeUndefined();
    expect(analysis.eventResults[item.id].map(e=>e.trajectoryAnalysis?.activityId)).toEqual([null]);
  });
  it('retains disjoint windows and the explicit numerical cap on configured reruns',async()=>{
    const u=scene();
    const ready=resolveExtremaTask(u,{...request,scope:{kind:'windows',windows:[{start:0,end:2},{start:18,end:20}]}},getTrajectoryAnalysisOptions(),()=>({reference:{kind:'sphere',radiusKm:10}}));
    const query={...ready.query!,maxEvaluations:1000};
    const original=await findViewerTrajectoryExtrema(query);
    const item=analysis.items.find(item=>item.type==='event-query')!;
    openConfiguredQuery(item.id);
    await runSearch();
    expect(ef.fault).toBeNull();
    expect(item.query.trajectoryAnalysis).toEqual(query);
    expect(analysis.eventResults[item.id].map(e=>e.trajectoryAnalysis!.window)).toEqual([{start:0,end:2},{start:18,end:20}]);
    expect(analysis.eventResults[item.id].map(e=>e.trajectoryAnalysis!.method.evaluations)).toEqual(original.results.map(r=>r.method.evaluations));
  });
  it('publishes source-encoding reconciliation separately from numerical and sampled completeness',async()=>{
    const u=scene(1),start=672089519.3,end=672089558.4;
    const records=parseXyzv([start,end].map(t=>`${(t/86400+2451545).toFixed(12)} 12 0 0 0 0 0`).join('\n'));
    u.addBody(new Body({name:'hopper',parentName:'Moon',trajectory:new InterpolatedStatesTrajectory(records,{frame:'IAU_MOON'})}));
    u.activities.replace('fixture',u.activities.list().map(a=>({...a,start,end})));
    const r=await analyzeTrajectoryExtrema(request);
    expect(r).toMatchObject({status:'complete',scope:{evaluated:1,completed:1},coverage:{completeIntervals:1,incompleteIntervals:0,maximumGapSeconds:0,endpointReconciledIntervals:1,unavailableSampleIntervals:0},numerical:{completeIntervals:1,budgetLimitedIntervals:0}});
    expect(r.winnerId).toBeTruthy();
    expect(r.response!.results[0].completeness?.endpointReconciliations.length).toBeGreaterThan(0);
  });
  it('reports actual tiny endpoint gaps and all available candidates separately from a winner',async()=>{
    const u=scene(1);
    u.addBody(new Body({name:'hopper',parentName:'Moon',trajectory:new InterpolatedStatesTrajectory([
      {et:.00002,position:[11,0,0],velocity:[0,0,0]},{et:9.99998,position:[12,0,0],velocity:[0,0,0]},
    ],{frame:'IAU_MOON'})}));
    const r=await analyzeTrajectoryExtrema(request);
    expect(r).toMatchObject({status:'partial',winnerId:null,scope:{requested:1,completed:0},coverage:{assessed:true,incompleteIntervals:1}});
    expect(r.coverage.maximumGapSeconds).toBeCloseTo(.00002,8);expect(r.candidateId).toBeTruthy();
    expect(r.response?.results).toHaveLength(1);expect(r.response!.results[0].window).toEqual({start:0,end:10});
  });
  it('probes known covered pieces inside a broad requested window rather than rejecting their unsampled envelope',async()=>{
    const u=scene(1);
    u.addBody(new Body({name:'hopper',parentName:'Moon',trajectory:new InterpolatedStatesTrajectory([
      {et:20,position:[11,0,0],velocity:[0,0,0]},{et:30,position:[12,0,0],velocity:[0,0,0]},
    ],{frame:'IAU_MOON'})}));
    const r=await analyzeTrajectoryExtrema({...request,scope:{kind:'windows',windows:[{start:0,end:100}]}});
    expect(r).toMatchObject({started:true,status:'partial',winnerId:null,scope:{requested:1,completed:0}});
    expect(r.candidateId).toBeTruthy();expect(r.response?.results[0].et).toBeGreaterThanOrEqual(20);
  });
});
describe('local height extrema and threshold spans (#338)',()=>{
  // Heights: 1 km at 0 s, a 3 km crest at 10 s, then 2 km through 30 s.
  it('returns spans per activity, clipped at activity edges rather than bridged across them',async()=>{
    scene();
    const r=await analyzeTrajectoryExtrema({...request,find:'above',thresholdKm:2.5});
    expect(r).toMatchObject({status:'complete',started:true,winnerId:null,candidateId:null,query:{find:'above',thresholdKm:2.5,extremum:'maximum'},scope:{requested:3,evaluated:3,completed:3,matches:2}});
    const spans=r.response!.intervals!;
    expect(spans.map(s=>[s.activityId,s.startBoundary.kind,s.endBoundary.kind])).toEqual([['flight:0','crossing','window-edge'],['flight:1','window-edge','crossing']]);
    expect(spans[0].end).toBe(10);expect(spans[1].start).toBe(10);
    expect(spans[0].extreme?.value).toBeCloseTo(3,6);
    // Searched scope is counted per interval, including flight:2, which matched nothing.
    expect(r.message).toMatch(/2 spans above 2.5 km \(0 partial\) and 0 exact touches in 3\/3 searched intervals; 3 searched completely/);
    // The direct result is a configured query whose events are ordinary interval events.
    const item=analysis.items.find(item=>item.type==='event-query')!;
    expect(item.query.params).toMatchObject({extremum:'above',thresholdKm:2.5});
    expect(analysis.eventResults[item.id].map(e=>[e.temporality,e.trajectoryInterval?.activityId])).toEqual([['interval','flight:0'],['interval','flight:1']]);
  });
  it('reruns the same typed span query from the native form and from its parameters',async()=>{
    scene();
    const r=await analyzeTrajectoryExtrema({...request,find:'below',extremum:'minimum',thresholdKm:1.5});
    const item=analysis.items.find(item=>item.type==='event-query')!;
    openConfiguredQuery(item.id);
    await runSearch();
    expect(ef.fault).toBeNull();
    expect(item.query.trajectoryAnalysis).toEqual(r.query);
    expect(analysis.eventResults[item.id].map(e=>e.trajectoryInterval?.condition)).toEqual(['below']);
    const native=await runTrajectoryEventQuery({id:'native',kind:'trajectory-extremum',bodies:{center:'Moon',observer:'hopper'},window:{start:0,end:30},step:.1,params:{metric:'radialHeightAboveReferenceSphere',extremum:'below',thresholdKm:1.5,scope:'window',timeToleranceSeconds:.005,sampling:'adaptive'}},{});
    expect(native.intervals!.map(s=>[s.start,s.startBoundary.kind,s.condition])).toEqual([[0,'window-edge','below']]);
    expect(native.intervals![0].end).toBeCloseTo(r.response!.intervals![0].end,3);
  });
  it('lists every local peak in time order through the native form and the routine operation',async()=>{
    scene();
    const native=await runTrajectoryEventQuery({id:'native',kind:'trajectory-extremum',bodies:{center:'Moon',observer:'hopper'},window:{start:0,end:30},step:.1,params:{metric:'radialHeightAboveReferenceSphere',extremum:'local-maximum',candidateThresholdKm:2.5,scope:'window',timeToleranceSeconds:.005,sampling:'adaptive'}},{});
    expect(native.results.map(r=>[r.candidate,Math.round(r.et)])).toEqual([['local',10]]);
    const routine=await analyzeTrajectoryExtrema({...request,find:'local',scope:{kind:'windows',windows:[{start:0,end:30}]}});
    expect(routine).toMatchObject({status:'complete',winnerId:null,query:{find:'local'}});
    // The flat 2 km stretch is not a run of peaks, even with arithmetic noise in its heights.
    expect(routine.response!.results.map(r=>Math.round(r.et))).toEqual([10]);
  });
  it('checks thousands of results\' shared source guard once per pass, not once per result (#338 browser profile)',async()=>{
    // A sawtooth with 1,500 crests: every crest is a raw local peak.
    const u=scene(1,Array.from({length:3001},(_,i)=>({et:i,position:[i%2?12:11,0,0] as [number,number,number],velocity:[0,0,0] as [number,number,number]})));
    u.activities.replace('fixture',[{version:1,id:'flight:0',name:'Flight 0',kind:'flight',vehicle:'hopper',body:'Moon',temporality:'interval',start:0,end:3000,provenance:{source:'fixture',version:'v1',authority:'estimated',timing:'estimated',limitations:'test'}}]);
    const r=await analyzeTrajectoryExtrema({...request,find:'local',minProminenceKm:0,scope:{kind:'windows',windows:[{start:0,end:3000}]}});
    const item=analysis.items.find(item=>item.type==='event-query')!;
    const events=analysis.eventResults[item.id];
    expect(r.response!.results.length).toBeGreaterThan(1400);
    expect(events.length).toBe(r.response!.results.length);
    const { currentEventResultRun, analysisContext } = await import('../analysis.svelte');
    const bodies=vi.spyOn(u,'getAllBodies');
    expect(currentEventResultRun(item.id)).not.toBeNull();
    // The run-wide check (scene, sources, enabled) is shared by every result.
    expect(bodies.mock.calls.length).toBe(1);
    bodies.mockClear();
    const started=performance.now();
    for (let tick=0;tick<20;tick++) analysisContext();
    expect(performance.now()-started).toBeLessThan(500);
    expect(bodies.mock.calls.length).toBeLessThanOrEqual(20);
    // Each result's own guard still refuses a result that is no longer listed.
    const { analysisResultGuards } = await import('../trajectory-analysis-identity');
    const last=events.at(-1)!;
    expect(analysisResultGuards.get(`${item.id}/${last.id}`)?.()).toBe(true);
    const { setEventResults } = await import('../analysis.svelte');
    setEventResults(item.id, events.slice(0,-1), true);
    expect(analysisResultGuards.get(`${item.id}/${last.id}`)?.()).toBe(false);
    expect(analysisResultGuards.get(`${item.id}/${events[0].id}`)?.()).toBe(true);
    // A source change still makes the whole run stale.
    u.addBody(new Body({name:'relay',parentName:'Moon',trajectory:new FixedPointTrajectory([20,0,0])}));
    expect(currentEventResultRun(item.id)).toBeNull();
    expect(analysisResultGuards.get(`${item.id}/${events[0].id}`)?.()).toBe(false);
    // Deleting the search releases every result's guard at once, not at the next analysis.
    const { removeConfiguredQuery } = await import('../event-finder.svelte');
    removeConfiguredQuery(item.id);
    expect([...analysisResultGuards.keys()].filter(key => key.startsWith(`${item.id}/`))).toEqual([]);
  });
  it('reports a search cancelled mid-run as cancelled, never as missing data',async()=>{
    scene(1,Array.from({length:3001},(_,i)=>({et:i,position:[i%2?12:11,0,0] as [number,number,number],velocity:[0,0,0] as [number,number,number]})));
    const stop=new AbortController();
    let aborted=false;
    const r=await analyzeTrajectoryExtrema({...request,find:'local',minProminenceKm:0,scope:{kind:'windows',windows:[{start:0,end:3000}]}},
      {signal:stop.signal,onProgress:()=>{ if(!aborted){ aborted=true; stop.abort(); } }});
    expect(r).toMatchObject({status:'cancelled',started:true,reason:null,winnerId:null});
    expect(r.message).toMatch(/cancelled before it finished/);
    expect(r.response!.results).toEqual([]);
  });
  it('refuses inconsistent threshold requests before running',async()=>{
    scene();
    for (const bad of [{find:'above' as const},{find:'below' as const,thresholdKm:1},{thresholdKm:1},{find:'local' as const,thresholdKm:Number.NaN}])
      expect(await analyzeTrajectoryExtrema({...request,...bad})).toMatchObject({status:'unavailable',reason:'invalid-threshold',started:false,query:null});
  });
});

/** A streamed scene whose playback pool would throw if read: every height answer must come from the worker. */
async function streamedScene(opts:{lifetime?:{existsFrom:number;existsUntil:number};facts?:boolean;playback?:[number,number]}={}){
  const { SpiceTrajectory } = await import('@cosmolabe/core');
  const { StreamedAnalysisPlan } = await import('../streamed-analysis');
  const { KERNEL_MANIFEST_SCHEMA, parseKernelManifest } = await import('../kernel-residency');
  const DAY=86400, MB=1024*1024;
  // Height 1 + day/10 km above a 10 km sphere; the kernels have no data from day 15.0 to 15.01 (shorter than a 1 h step).
  const height=(et:number)=>1+et/DAY/10, g0=15*DAY, g1=15.01*DAY, gap=(et:number)=>et>g0&&et<g1;
  const kernels=[{order:0,name:'naif.tls',url:'naif.tls',kind:'LSK',residency:'baseline',bytes:1},
    ...Array.from({length:4},(_,i)=>({order:i+1,name:`s${i}.bsp`,url:`s${i}.bsp`,kind:'SPK',residency:'temporal',bytes:100*MB,coverage:[[i*10*DAY,(i+1)*10*DAY]],
      ...(opts.facts ? {spk:[{body:-999,center:301,frame:1,windows:[[i*10*DAY,Math.min((i+1)*10*DAY,g0)],[Math.max(i*10*DAY,g1),(i+1)*10*DAY]].filter(([a,b])=>a<=b)}]} : {})}))];
  const plan=new StreamedAnalysisPlan(parseKernelManifest({schema:KERNEL_MANIFEST_SCHEMA,catalog:'c.json',kernels} as never),'http://x/m.json',{budgetBytes:250*MB});
  const scopes:string[]=[];
  const search=({scope}:{scope:import('../streamed-analysis').StreamedScope})=>{ scopes.push(scope.key); const inside=(et:number)=>et>=scope.window.start&&et<=scope.window.end&&!gap(et);
    return { states:async(_t:string,_o:string,ets:readonly number[])=>{ const out=new Float64Array(ets.length*6).fill(NaN); ets.forEach((et,i)=>{ if (inside(et)) { out[i*6]=10+height(et); out[i*6+1]=0; out[i*6+2]=0; } }); return out; },
      rotations:async(_f:string,_t:string,ets:readonly number[])=>{ const out=new Float64Array(ets.length*9).fill(0); ets.forEach((_,i)=>{ out[i*9]=out[i*9+4]=out[i*9+8]=1; }); return out; },
      spkCoverage:async()=>[[scope.window.start,g0],[g1,scope.window.end]].map(([a,b])=>[Math.max(a,scope.window.start),Math.min(b,scope.window.end)]).filter(([a,b])=>a<=b).flat(),
      finish:()=>{}, cancel:()=>{} }; };
  const u=new Universe();
  // With playback set, the playback pool holds only that span, as a SPICE
  // trajectory's own start and end then report; nothing else may be read.
  const playback=opts.playback;
  const resident=new Proxy({},{get:(_,key)=>key==='spkcov'&&playback?()=>[{start:playback[0],end:playback[1]}]:()=>{throw new Error('playback pool must not be read');}}) as never;
  u.addBody(new Body({name:'Moon',naifId:301,radii:[10,10,10],trajectory:new SpiceTrajectory(resident,'MOON','SUN','J2000'),rotation:new FixedRotation([1,0,0,0],'ECLIPJ2000','IAU_MOON')}));
  u.addBody(new Body({name:'probe',naifId:-999,parentName:'Moon',classification:'spacecraft',trajectory:new SpiceTrajectory(resident,'-999','MOON','J2000'),...opts.lifetime}));
  u.activities.replace('fixture',[{version:1,id:'orbit:1',name:'Orbit 1',kind:'flight',vehicle:'probe',body:'Moon',temporality:'interval',start:5*DAY,end:35*DAY,provenance:{source:'fixture',version:'v1',authority:'estimated',timing:'estimated',limitations:'fixture'}} as unknown as MissionActivity]);
  runtime.universe=u;runtime.renderer={getBodyMesh:()=>undefined,setEventResults:()=>{},setEventPreview:()=>{}};
  runtime.streamed={plan,search:{search},profiles:{}};
  return {u,DAY,g0,g1,scopes,plan};
}
describe('streamed catalogs read height states from the manifest working sets (#338)',()=>{
  it('routes SPICE vehicles through the analysis worker, never the playback pool, with the same answer',async()=>{
    const { SpiceTrajectory } = await import('@cosmolabe/core');
    const { StreamedAnalysisPlan } = await import('../streamed-analysis');
    const { KERNEL_MANIFEST_SCHEMA, parseKernelManifest } = await import('../kernel-residency');
    const DAY=86400, MB=1024*1024;
    const kernels=[{order:0,name:'naif.tls',url:'naif.tls',kind:'LSK',residency:'baseline',bytes:1},
      ...Array.from({length:4},(_,i)=>({order:i+1,name:`s${i}.bsp`,url:`s${i}.bsp`,kind:'SPK',residency:'temporal',bytes:100*MB,coverage:[[i*10*DAY,(i+1)*10*DAY]]}))];
    const plan=new StreamedAnalysisPlan(parseKernelManifest({schema:KERNEL_MANIFEST_SCHEMA,catalog:'c.json',kernels} as never),'http://x/m.json',{budgetBytes:250*MB});
    // Height 1 + day-of-mission/10 km above a 10 km sphere; days 15 to 16 are a gap.
    const height=(et:number)=>1+et/DAY/10, gap=(et:number)=>et>15*DAY&&et<16*DAY;
    const scopes:string[]=[];
    const search=({scope}:{scope:import('../streamed-analysis').StreamedScope})=>{ scopes.push(scope.key); const inside=(et:number)=>et>=scope.window.start&&et<=scope.window.end&&!gap(et);
      return { states:async(_t:string,_o:string,ets:readonly number[])=>{ const out=new Float64Array(ets.length*6).fill(NaN); ets.forEach((et,i)=>{ if (inside(et)) out[i*6]=10+height(et); out[i*6+1]=inside(et)?0:NaN; out[i*6+2]=inside(et)?0:NaN; }); return out; },
        rotations:async(_f:string,_t:string,ets:readonly number[])=>{ const out=new Float64Array(ets.length*9).fill(0); ets.forEach((_,i)=>{ out[i*9]=out[i*9+4]=out[i*9+8]=1; }); return out; },
        spkCoverage:async()=>null,
        finish:()=>{}, cancel:()=>{} }; };
    const u=new Universe();
    // The resident SPICE instance would throw if it were ever asked: playback has nothing loaded here.
    const resident=new Proxy({},{get:()=>()=>{throw new Error('playback pool must not be read');}}) as never;
    u.addBody(new Body({name:'Moon',radii:[10,10,10],trajectory:new SpiceTrajectory(resident,'MOON','SUN','J2000'),rotation:new FixedRotation([1,0,0,0],'ECLIPJ2000','IAU_MOON')}));
    u.addBody(new Body({name:'probe',parentName:'Moon',trajectory:new SpiceTrajectory(resident,'-999','MOON','J2000')}));
    runtime.universe=u;runtime.renderer={getBodyMesh:()=>undefined,setEventResults:()=>{},setEventPreview:()=>{}};
    runtime.streamed={plan,search:{search},profiles:{}};
    const query={objects:['probe'],body:'Moon',frame:'IAU_MOON',metric:'radialHeightAboveReferenceSphere' as const,extremum:'maximum' as const,find:'above' as const,thresholdKm:2.2,
      reference:{kind:'sphere' as const,radiusKm:10},scope:{kind:'windows' as const,windows:[{start:5*DAY,end:35*DAY}]},stepSeconds:3600,sampling:'fixed' as const,timeToleranceSeconds:.01};
    const r=await findViewerTrajectoryExtrema(query);
    expect(new Set(scopes).size).toBeGreaterThan(1);
    // Above 2.2 km from day 12 on, split by the day-15 gap: partial at the gap, verified crossing and window edge elsewhere.
    expect(r.intervals!.map(s=>[s.startBoundary.kind,s.endBoundary.kind,s.coverage])).toEqual([['crossing','data-gap','partial'],['data-gap','window-edge','partial']]);
    expect(r.intervals![0].start/DAY).toBeCloseTo(12,3);
    expect(r.intervals![1].start/DAY).toBeCloseTo(16,1);
  });
});

describe('streamed discovery, preflight and coverage never read the playback pool (#338 re-review)',()=>{
  it('runs the native all-vehicle search, splitting at a known sub-step gap and clipping to object lifetime',async()=>{
    const {DAY,g0,g1,scopes}=await streamedScene({lifetime:{existsFrom:6*86400,existsUntil:30*86400}});
    const r=await runTrajectoryEventQuery({id:'native',kind:'trajectory-extremum',bodies:{center:'Moon'},window:{start:5*DAY,end:35*DAY},step:3600,
      params:{metric:'radialHeightAboveReferenceSphere',extremum:'above',thresholdKm:2.2,scope:'window',timeToleranceSeconds:.01,sampling:'fixed'}},{});
    expect(new Set(scopes).size).toBeGreaterThan(1);
    expect(r.intervals!.map(s=>[s.object,s.startBoundary.kind,s.endBoundary.kind])).toEqual([['probe','crossing','data-gap'],['probe','data-gap','data-gap']]);
    // The 864 s gap is never bridged, though a 1 h grid need not sample inside it.
    expect(r.intervals![0].end).toBe(g0);expect(r.intervals![1].start).toBe(g1);
    // Lifetime ends at day 30: the span stops there instead of running to the window edge.
    expect(r.intervals![1].end).toBe(30*DAY);
    expect(r.intervals![0].source).toMatchObject({id:'-999',description:expect.stringContaining('manifest')});
  });
  it('plans each working set from the search\'s frame closure and refuses one over the memory limit before loading',async()=>{
    const {plan}=await streamedScene();
    const seen:import('../streamed-analysis').StreamedScope[]=[];
    const search=(runtime.streamed as {search:{search:(a:{scope:import('../streamed-analysis').StreamedScope})=>unknown}}).search.search;
    (runtime.streamed as {search:{search:unknown}}).search.search=(a:{scope:import('../streamed-analysis').StreamedScope})=>{ seen.push(a.scope); return search(a); };
    await analyzeTrajectoryExtrema({objects:['probe'],metric:'reference-sphere-height',extremum:'maximum',scope:{kind:'activities',activityKind:'flight'}});
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(s=>s.deps?.bodies.includes(-999) && s.deps.bodies.includes(301) && s.deps.frames?.includes('IAU_MOON'))).toBe(true);
    // A memory limit no single chunk fits: refused as a budget fault, nothing searched.
    (plan as unknown as {budgetBytes:number}).budgetBytes=50*1024*1024;
    seen.length=0;
    const refused=await runTrajectoryEventQuery({id:'native',kind:'trajectory-extremum',bodies:{center:'Moon',observer:'probe'},window:{start:5*86400,end:35*86400},step:3600,
      params:{metric:'radialHeightAboveReferenceSphere',extremum:'maximum',scope:'window',timeToleranceSeconds:.01,sampling:'fixed'}},{});
    expect(refused).toMatchObject({status:'unavailable',faults:[{code:'budget',message:expect.stringContaining('analysis budget')}]});
    expect(seen).toEqual([]);
  });
  it('preflights and runs the routine operation from worker coverage',async()=>{
    await streamedScene();
    const r=await analyzeTrajectoryExtrema({objects:['probe'],metric:'reference-sphere-height',extremum:'maximum',find:'above',thresholdKm:2.2,scope:{kind:'activities',activityKind:'flight'}});
    expect(r).toMatchObject({started:true,status:'partial',scope:{requested:1,evaluated:1,matches:2}});
    expect(r.response!.intervals!.map(s=>s.endBoundary.kind)).toEqual(['data-gap','window-edge']);
  });
  it('restores a run\'s collection-level warnings when its search is reopened, and drops them with a new run',async()=>{
    await streamedScene();
    await analyzeTrajectoryExtrema({objects:['probe'],metric:'reference-sphere-height',extremum:'maximum',find:'above',thresholdKm:2.2,scope:{kind:'activities',activityKind:'flight'}});
    const item=analysis.items.find(item=>item.type==='event-query')!;
    openConfiguredQuery(item.id);
    expect(eventResultCompleteness(item.id)?.gaps.length).toBeGreaterThan(0);
    const { setEventResults } = await import('../analysis.svelte');
    setEventResults(item.id, analysis.eventResults[item.id]);
    openConfiguredQuery(item.id);
    expect(eventResultCompleteness(item.id)).toEqual({complete:true,gaps:[]});
  });
  it('restores neither stale rows nor their warnings when a search is reopened after its sources change',async()=>{
    const {u}=await streamedScene();
    await analyzeTrajectoryExtrema({objects:['probe'],metric:'reference-sphere-height',extremum:'maximum',find:'above',thresholdKm:2.2,scope:{kind:'activities',activityKind:'flight'}});
    const item=analysis.items.find(item=>item.type==='event-query')!;
    openConfiguredQuery(item.id);
    expect(ef.events.length).toBeGreaterThan(0);
    expect(eventResultCompleteness(item.id)?.gaps.length).toBeGreaterThan(0);
    expect(ef.searched).toBe(true);
    // A new source body invalidates the run's results.
    u.addBody(new Body({name:'relay',naifId:-998,parentName:'Moon',classification:'spacecraft',trajectory:u.getBody('probe')!.trajectory}));
    openConfiguredQuery(item.id);
    expect(ef.events).toEqual([]);
    expect(eventResultCompleteness(item.id)).toBeNull();
    expect(ef.hint).toBeNull();
    expect(ef.searched).toBe(false);
  });
  it('answers an over-budget routine search with the budget refusal, never by reading the playback pool',async()=>{
    const {plan,scopes}=await streamedScene();
    (plan as unknown as {budgetBytes:number}).budgetBytes=50*1024*1024;
    const r=await analyzeTrajectoryExtrema({objects:['probe'],metric:'reference-sphere-height',extremum:'maximum',scope:{kind:'activities',activityKind:'flight'}});
    expect(r).toMatchObject({started:false,status:'unavailable',reason:'work-budget',message:expect.stringContaining('analysis budget'),response:null});
    expect(scopes).toEqual([]);
  });
  it('cancels a routine search before its working sets load, and while they load',async()=>{
    const {scopes}=await streamedScene();
    const request={objects:['probe'],metric:'reference-sphere-height' as const,extremum:'maximum' as const,scope:{kind:'activities' as const,activityKind:'flight'}};
    const before=new AbortController(); before.abort();
    expect(await analyzeTrajectoryExtrema(request,{signal:before.signal})).toMatchObject({status:'cancelled',started:false});
    expect(scopes).toEqual([]);
    const during=new AbortController();
    const search=(runtime.streamed as {search:{search:(a:unknown)=>unknown}}).search.search;
    (runtime.streamed as {search:{search:unknown}}).search.search=(a:unknown)=>{ during.abort(); return search(a); };
    expect(await analyzeTrajectoryExtrema(request,{signal:during.signal})).toMatchObject({status:'cancelled',started:false,response:null});
    expect(scopes.length).toBe(1);
  });
  it('never starts or publishes a routine search in a catalog switched in while its preflight waits',async()=>{
    await streamedScene();
    const request={objects:['probe'],metric:'reference-sphere-height' as const,extremum:'maximum' as const,find:'above' as const,thresholdKm:2.2,scope:{kind:'activities' as const,activityKind:'flight'}};
    // Hold the original catalog's coverage request open.
    let requested!:()=>void, cancelled=false;
    const asked=new Promise<void>(resolve=>{ requested=resolve; });
    const search=(runtime.streamed as {search:{search:(a:unknown)=>Record<string,unknown>}}).search.search;
    (runtime.streamed as {search:{search:unknown}}).search.search=(a:unknown)=>({...search(a),
      spkCoverage:()=>{ requested(); return new Promise(()=>{}); },cancel:()=>{ cancelled=true; }});
    const pending=analyzeTrajectoryExtrema(request);
    await asked;
    // Switch to another catalog with the same body and vehicle names.
    const next=await streamedScene();
    const { emit } = await import('../viewer-state.svelte');
    emit('unload',{}); emit('load',[]);
    const r=await Promise.race([pending,new Promise(resolve=>setTimeout(()=>resolve('still waiting'),2000))]);
    expect(r).toMatchObject({status:'stale',started:false,response:null,query:null});
    expect(cancelled).toBe(true);
    expect(next.scopes).toEqual([]);
    expect(analysis.items.filter(item=>item.type==='event-query')).toEqual([]);
  });
  it('lets a newer search win over an older routine search still in preflight, without aborting the newer solver',async()=>{
    await streamedScene();
    const above=(thresholdKm:number)=>({objects:['probe'],metric:'reference-sphere-height' as const,extremum:'maximum' as const,find:'above' as const,thresholdKm,scope:{kind:'activities' as const,activityKind:'flight'}});
    // A's first coverage request is held open; B's solver is held while it reads states.
    let releaseA!:()=>void, releaseB!:()=>void, aAsked!:()=>void, bReading!:()=>void, holdB=false, coverageCalls=0;
    const aRequested=new Promise<void>(resolve=>{ aAsked=resolve; }), bStarted=new Promise<void>(resolve=>{ bReading=resolve; });
    const aGate=new Promise<void>(resolve=>{ releaseA=resolve; }), bGate=new Promise<void>(resolve=>{ releaseB=resolve; });
    const search=(runtime.streamed as {search:{search:(a:unknown)=>Record<string,(...args:unknown[])=>Promise<unknown>>}}).search.search;
    (runtime.streamed as {search:{search:unknown}}).search.search=(a:unknown)=>{ const s=search(a);
      return {...s,
        spkCoverage:async(...args:unknown[])=>{ if (++coverageCalls===1) { aAsked(); await aGate; } return s.spkCoverage(...args); },
        states:async(...args:unknown[])=>{ if (holdB) { bReading(); await bGate; } return s.states(...args); }}; };
    const a=analyzeTrajectoryExtrema(above(2.2));
    await aRequested;
    holdB=true;
    const b=analyzeTrajectoryExtrema(above(2.6));
    // B superseded A at once: A never starts, even before its coverage returns.
    expect(await a).toMatchObject({status:'cancelled',started:false,response:null,message:expect.stringContaining('newer')});
    await bStarted;
    releaseA();
    await new Promise(resolve=>setTimeout(resolve,20));
    holdB=false; releaseB();
    const rb=await b;
    expect(rb).toMatchObject({started:true,status:'partial'});
    const items=analysis.items.filter(item=>item.type==='event-query');
    expect(items.map(item=>(item as {query:{params?:Record<string,unknown>}}).query.params?.thresholdKm)).toEqual([2.6]);
    expect(analysis.eventResults[items[0].id]?.length).toBeGreaterThan(0);
  });
  it('never counts unknown SPK coverage as completely searched or awards a full-scope winner',async()=>{
    await streamedScene();
    const search=(runtime.streamed as {search:{search:(a:unknown)=>Record<string,unknown>}}).search.search;
    (runtime.streamed as {search:{search:unknown}}).search.search=(a:unknown)=>({...search(a),spkCoverage:async()=>null});
    const best=await analyzeTrajectoryExtrema({objects:['probe'],metric:'reference-sphere-height',extremum:'maximum',scope:{kind:'activities',activityKind:'flight'}});
    // The sampled candidate stays available; it is not a winner and the interval is not complete.
    expect(best).toMatchObject({started:true,status:'partial',reason:'data-unavailable',winnerId:null,scope:{requested:1,completed:0},message:expect.stringContaining('unknown source coverage')});
    expect(best.candidateId).toBe(best.response!.results[0].id);
    expect(best.response!.results[0]).toMatchObject({coverage:'partial',completeness:{temporal:'unknown',numerical:'complete'}});
    const peaks=await analyzeTrajectoryExtrema({objects:['probe'],metric:'reference-sphere-height',extremum:'maximum',find:'above',thresholdKm:2.2,scope:{kind:'activities',activityKind:'flight'}});
    expect(peaks).toMatchObject({status:'partial',reason:'data-unavailable',winnerId:null,scope:{evaluated:1,completed:0},message:expect.stringContaining('unknown source coverage')});
    expect(peaks.response!.intervals!.every(s=>s.partialReasons?.includes('unknown-coverage'))).toBe(true);
  });
  it('delegates a non-worker object\'s coverage status to the resident provider in a mixed streamed scene',async()=>{
    const {u,DAY}=await streamedScene();
    const { SpiceTrajectory, CompositeTrajectory } = await import('@cosmolabe/core');
    // A catalog arc after a SPICE arc: not one SPICE name, so it stays off the worker. The
    // resident scene has no SPICE instance, so its SPICE arc's coverage cannot be read.
    const resident=new Proxy({},{get:()=>()=>{throw new Error('playback pool must not be read');}}) as never;
    u.addBody(new Body({name:'hopper',naifId:-998,parentName:'Moon',classification:'spacecraft',trajectory:new CompositeTrajectory([
      {trajectory:new SpiceTrajectory(resident,'-998','MOON','J2000'),startTime:0,endTime:20*DAY},
      {trajectory:new FixedPointTrajectory([12,0,0]),startTime:20*DAY,endTime:40*DAY}])}));
    u.addBody(new Body({name:'rock',parentName:'Moon',trajectory:new FixedPointTrajectory([12,0,0])}));
    const provider=(await streamedAnalysisProvider(u,()=>u,{start:5*DAY,end:35*DAY},['probe','hopper','rock'],'Moon'))!;
    expect(provider.coverageUnknown!('hopper')).toBe(true);
    expect(provider.coverageUnknown!('rock')).toBe(false);
    expect(provider.coverageUnknown!('probe')).toBe(false);
  });
  it('keeps a known catalog lifetime gap partial when the SPK coverage is unknown',async()=>{
    const {DAY}=await streamedScene({lifetime:{existsFrom:10*86400,existsUntil:30*86400}});
    const search=(runtime.streamed as {search:{search:(a:unknown)=>Record<string,unknown>}}).search.search;
    (runtime.streamed as {search:{search:unknown}}).search.search=(a:unknown)=>({...search(a),spkCoverage:async()=>null});
    const r=await analyzeTrajectoryExtrema({objects:['probe'],metric:'reference-sphere-height',extremum:'maximum',scope:{kind:'activities',activityKind:'flight'}});
    expect(r).toMatchObject({started:true,status:'partial',winnerId:null,coverage:{incompleteIntervals:1}});
    expect(r.response!.results[0]).toMatchObject({coverage:'partial',completeness:{temporal:'partial'}});
    expect(r.response!.results[0].et).toBeLessThanOrEqual(30*DAY);
  });
  it('answers the same streamed search wherever the playback clock has left the playback pool (#338 browser evidence)',async()=>{
    const DAY=86400;
    for (const playback of [[0,10],[30,40]] as const) {
      resetForScene();
      const {u,g0,g1}=await streamedScene({playback:[playback[0]*DAY,playback[1]*DAY]});
      // Playback reports only its own span for the probe's SPICE trajectory.
      expect(u.getBody('probe')!.trajectory.endTime).toBe(playback[1]*DAY);
      const inside=await analyzeTrajectoryExtrema({objects:['probe'],metric:'reference-sphere-height',extremum:'maximum',find:'above',thresholdKm:0,scope:{kind:'windows',windows:[{start:20*DAY,end:30*DAY}]}});
      expect(inside.status).toBe('complete');
      expect(inside.response!.intervals!.map(s=>[s.start/DAY,s.end/DAY,s.startBoundary.kind,s.endBoundary.kind])).toEqual([[20,30,'window-edge','window-edge']]);
      // A window across the edge of what playback holds splits only at the kernels' own gap.
      const across=await analyzeTrajectoryExtrema({objects:['probe'],metric:'reference-sphere-height',extremum:'maximum',find:'above',thresholdKm:0,scope:{kind:'windows',windows:[{start:8*DAY,end:22*DAY}]}});
      const spans=across.response!.intervals!;
      expect(spans.map(s=>[s.startBoundary.kind,s.endBoundary.kind])).toEqual([['window-edge','data-gap'],['data-gap','window-edge']]);
      expect(spans[0].start).toBe(8*DAY);expect(spans[1].end).toBe(22*DAY);
      expect(spans[0].end).toBeLessThanOrEqual(g0);expect(spans[0].end).toBeGreaterThan(g0-3601);
      expect(spans[1].start).toBeGreaterThanOrEqual(g1);expect(spans[1].start).toBeLessThan(g1+3601);
    }
  });
  it('discovers vehicles and suggests windows without the playback pool',async()=>{
    const {u,DAY,plan}=await streamedScene({lifetime:{existsFrom:6*86400,existsUntil:30*86400}});
    expect(trajectoryCandidates(u,'Moon')).toEqual(['probe']);
    // No per-object manifest facts: the position-kernel envelope, clipped to the object's lifetime.
    expect(plan.span).toEqual({start:0,end:40*DAY});
    expect(trajectorySourceWindow('Moon')).toEqual({start:6*DAY,end:30*DAY});
    // With per-object facts, a window the object's kernels never cover finds no candidate.
    const facts=await streamedScene({facts:true});
    expect(trajectoryCandidates(facts.u,'Moon',{start:15.001*DAY,end:15.009*DAY})).toEqual([]);
    expect(trajectoryCandidates(facts.u,'Moon',{start:20*DAY,end:21*DAY})).toEqual(['probe']);
  });
});
