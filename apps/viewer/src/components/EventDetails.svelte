<script lang="ts">
  /**
   * The detail of one event result: its state, who takes part in which role,
   * its measurements and, for an interval, when it starts and ends and how
   * long it lasts. One component for every place a selected event is
   * inspected — the Event Finder's selected row and the global selected-event
   * inspector — so they cannot drift apart.
   *
   * The headline metric is the caller's (it leads the row or the inspector),
   * so it is left out here rather than repeated.
   */
  import type { GeometryEvent } from '@cosmolabe/core';
  import { eventDuration, eventEnd, eventStart, isIntervalEvent } from '@cosmolabe/core';
  import { etToUtcString } from '../lib/viewer-state.svelte';
  import { EVENT_KINDS, ef, selectEvent } from '../lib/event-finder.svelte';
  import { formatSeconds, formatCoordinates, headlineMetric } from '../lib/event-query';
  import EventMetricValue from './EventMetricValue.svelte';
  import { configuredEventQueries } from '../lib/event-finder.svelte';
  import { showReference } from '../lib/spatial-measurements.svelte';
  import { parseSurfaceSite, type SurfacePointEndpoint } from '@cosmolabe/core';

  interface Props {
    event: GeometryEvent;
    /** Include the start (the Event Finder's row already leads with it). */
    showStart?: boolean;
    /** Include the end (off where the caller already shows the span). */
    showEnd?: boolean;
    /** The occultation's 3D geometry legend. */
    legend?: boolean;
  }

  let { event, showStart = false, showEnd = true, legend = false }: Props = $props();

  const roles = $derived(EVENT_KINDS.find((k) => k.kind === event.kind)?.roles ?? []);
  const roleLabel = (role: string) => roles.find((spec) => spec.role === role)?.label ?? role;
  const headline = $derived(headlineMetric(event));
  // Duration has its own row below; the headline leads elsewhere.
  const metrics = $derived((event.metrics ?? []).filter((m) => m.key !== 'duration' && m.key !== headline?.key));
  const utc = (et: number) => etToUtcString(et).replace(' UTC', '');

  const boundaryLabel = (b: NonNullable<GeometryEvent['trajectoryInterval']>['startBoundary'], side: 'start' | 'end') =>
    b.kind === 'crossing' ? `refined crossing (within ${Number(b.bracketSeconds).toPrecision(2)} s)`
      : b.kind === 'window-edge' ? 'search edge — already past the threshold, not a crossing'
        : b.kind === 'data-gap' ? b.gap === 'unevaluated'
          ? side === 'start' ? 'height unavailable before this — first epoch evaluated, not a crossing' : 'height unavailable after this — last epoch evaluated, not a crossing'
          : side === 'start' ? 'source data starts — first epoch with data, not a crossing' : 'source data stops — last epoch with data, not a crossing'
          : b.kind === 'budget' ? 'numerical limit — last verified epoch, not a crossing' : 'reaches the threshold exactly';
  // Surface-site results (#217): the site → target segment, drawn with the
  // existing Reference Geometry direction so it follows the selected epoch.
  const site = $derived.by((): SurfacePointEndpoint | null => {
    if (!event.kind.startsWith('site-')) return null;
    const value = configuredEventQueries().find(q => q.id === event.queryId)?.query.params?.site;
    const parsed = parseSurfaceSite(value);
    return parsed.ok ? parsed.site : null;
  });
  function showSiteSegment(e: Event) {
    e.stopPropagation();
    if (site && event.bodies.target) showReference({ kind: 'direction', from: site, to: event.bodies.target });
  }

  function seekEnd(e: Event) {
    e.stopPropagation();
    selectEvent(event, 'end');
  }
</script>

<div class="event-details flex flex-col gap-0.5">
  {#if event.trajectoryAnalysis}
    {@const result = event.trajectoryAnalysis}
    <dl class="measurement-rows">
      <dt>Location</dt><dd>{formatCoordinates(result.location.latitudeDeg, result.location.longitudeDeg)}</dd>
      <dt>Reference</dt><dd>{event.metrics?.[0]?.label} · {result.body}</dd>
      <dt>Source</dt><dd>{result.source.classification === 'synthetic' ? 'Synthetic trajectory' : result.source.description?.split(/[,.!?\n]/)[0] || 'Trajectory classification unknown'}</dd>
      {#if result.completeness}
        <dt>Temporal coverage</dt><dd>{result.completeness.temporal}{result.completeness.endpointReconciliations.length ? ' at source epoch encoding precision' : ''}; {result.completeness.unavailableSamples} unavailable samples</dd>
        <dt>Numerical search</dt><dd>{result.completeness.numerical === 'budget-limited' ? 'Local allowance reached — could miss a higher value' : 'Sampled and locally refined'}</dd>
      {:else}
      <dt>Coverage</dt><dd class:incomplete={result.coverage === 'partial'}>{result.coverage === 'partial' ? 'Incomplete — candidate only' : 'Sampled — not a certified global extremum'}</dd>
      {/if}
    </dl>
    <details class="calculation-details ui-helper">
      <summary onclick={(e) => e.stopPropagation()} onkeydown={(e) => e.stopPropagation()}>Calculation &amp; sources</summary>
      <dl class="measurement-rows">
        {#each result.completeness?.endpointReconciliations ?? [] as endpoint}
          <dt>Endpoint representation</dt><dd>ET {endpoint.requestedEt} and source ET {endpoint.sourceEt} encode the same binary64 Julian date; samples remain inside source coverage.</dd>
        {/each}
        <dt>Frame</dt><dd>{result.frame}</dd>
        {#if result.source.description}
          <dt>Source notes</dt><dd>{result.source.description}</dd>
        {/if}
        <dt>Convention</dt><dd>{result.location.convention} · {result.heightConvention} height</dd>
        <dt>Datum</dt><dd>{result.datum.kind}: {result.datum.kind === 'sphere' ? result.datum.radiusKm : result.datum.radiiKm.join(' × ')} km</dd>
        <dt>Classification</dt><dd>{result.source.classification}</dd>
        <dt>Trajectory</dt><dd>{result.source.id ?? 'identity unknown'}; revision {result.source.revision ?? 'unknown'}</dd>
        {#if result.terrain}
          <dt>Terrain</dt><dd>{result.terrain.id} · {result.terrain.revision}</dd>
          <dt>Source uncertainty</dt><dd>{result.terrain.sourceUncertaintyKm == null ? 'Unknown' : `${result.terrain.sourceUncertaintyKm} km`}</dd>
        {/if}
        <dt>Sampling</dt><dd>Step {result.method.stepSeconds} s; refinement {result.method.timeToleranceSeconds} s</dd>
        <dt>Numerical error</dt><dd>Global height error unknown; separate from source uncertainty</dd>
        <dt>Limits</dt><dd>{result.method.limits}</dd>
      </dl>
    </details>
  {/if}
  {#if event.trajectoryInterval}
    {@const span = event.trajectoryInterval}
    <!-- The row already shows time, duration, extreme and partial status;
         here only how each end was established, then methodology. -->
    <dl class="measurement-rows">
      <dt>Condition</dt><dd>{span.kind === 'touch' ? 'reaches' : span.condition} {span.thresholdKm} km · {span.metric === 'heightAbovePhysicalTerrain' ? 'physical terrain clearance' : span.metric === 'heightAboveReferenceEllipsoid' ? 'height above the reference ellipsoid' : 'radial height above the reference sphere'} · {span.body}</dd>
      {#if span.kind === 'interval'}
        <dt>Start</dt><dd>{boundaryLabel(span.startBoundary, 'start')}</dd>
        <dt>End</dt><dd>{boundaryLabel(span.endBoundary, 'end')}</dd>
      {/if}
    </dl>
    <details class="calculation-details ui-helper">
      <summary onclick={(e) => e.stopPropagation()} onkeydown={(e) => e.stopPropagation()}>Calculation &amp; sources</summary>
      <dl class="measurement-rows">
        <dt>Frame</dt><dd>{span.frame}</dd>
        <dt>Datum</dt><dd>{span.datum.kind}: {span.datum.kind === 'sphere' ? span.datum.radiusKm : span.datum.radiiKm.join(' × ')} km · {span.heightConvention} height</dd>
        <dt>Trajectory</dt><dd>{span.source.id ?? 'identity unknown'}; revision {span.source.revision ?? 'unknown'}; {span.source.classification}</dd>
        {#if span.terrain}<dt>Terrain</dt><dd>{span.terrain.id} · {span.terrain.revision}</dd>{/if}
        {#if span.completeness}<dt>Temporal coverage</dt><dd>{span.completeness.temporal}; {span.completeness.unavailableSamples} unavailable samples</dd>{/if}
        <dt>Sampling</dt><dd>Step {span.method.stepSeconds} s; refinement {span.method.timeToleranceSeconds} s</dd>
        <dt>Limits</dt><dd>{span.method.limits}</dd>
      </dl>
    </details>
  {/if}
  {#if event.state}
    <div class="ui-data-row">
      <span class="ui-label">State</span>
      <span class="ui-readout capitalize">{event.state}</span>
    </div>
  {/if}
  {#if legend && event.kind === 'occultation' && ef.activeId === event.id && ef.activeQueryId === event.queryId}
    <div class="geometry-legend ui-helper" aria-label="3D geometry legend">
      <span><i class="legend-line sightline"></i>{event.bodies.back?.toLowerCase() === 'sun' ? 'Observer sightline' : 'Background line of sight'}</span>
      {#if event.bodies.back?.toLowerCase() === 'sun'}
        <span><i class="legend-fill inner-shadow"></i>Umbra / antumbra boundary</span>
        <span><i class="legend-line penumbra"></i>Penumbra boundary</span>
        <small>End rings are shadow cross-sections at the {event.bodies.observer} plane; volumes are to scale.</small>
      {:else}
        <span><i class="legend-line tangent-guide"></i>Tangent guides</span>
        <span><i class="legend-fill inner-shadow"></i>Occulted region</span>
        <small>Guides converge at {event.bodies.observer}; shading begins where they touch the {event.bodies.front} limb.</small>
      {/if}
    </div>
  {:else if legend && event.kind === 'occultation'}
    <div class="geometry-standby ui-helper">
      3D geometry follows the event under the playhead.
    </div>
  {/if}
  {#if !event.trajectoryAnalysis && !event.trajectoryInterval}
  {#each Object.entries(event.bodies).filter(([role]) => !(site && role === 'observer')) as [role, body]}
    <div class="ui-data-row">
      <span class="ui-label">{roleLabel(role)}</span>
      <span class="ui-readout">{body}</span>
    </div>
  {/each}
  {/if}
  {#if !event.metrics?.length}
    <!-- A closest approach with no range is a thin answer; say the
         measurement is missing rather than showing a blank. -->
    <div class="ui-helper">
      No measurements — this SPICE provider cannot report distances.
    </div>
  {/if}
  {#each metrics as metric}
    <div class="ui-data-row">
      <span class="ui-label">{metric.label}</span>
      <EventMetricValue {event} {metric} />
    </div>
  {/each}
  {#if isIntervalEvent(event)}
    {#if showStart}
      <div class="ui-data-row">
        <span class="ui-label">Starts</span>
        <span class="ui-readout">{utc(eventStart(event))}</span>
      </div>
    {/if}
    {#if showEnd}
    <div class="ui-data-row">
      <span class="ui-label">Ends</span>
      <span
        class="ctrl-link ui-readout"
        role="button"
        tabindex="0"
        title="Go to the end"
        onclick={seekEnd}
        onkeydown={(key) => {
          if (key.key === 'Enter' || key.key === ' ') {
            key.preventDefault();
            seekEnd(key);
          }
        }}
      >
        {utc(eventEnd(event))}
      </span>
    </div>
    {/if}
    {#if !event.trajectoryInterval}
    <div class="ui-data-row">
      <span class="ui-label">Duration</span>
      <span class="ui-readout">{formatSeconds(eventDuration(event))}</span>
    </div>
    {/if}
  {:else if showStart}
    <div class="ui-data-row">
      <span class="ui-label">Time</span>
      <span class="ui-readout">{utc(eventStart(event))}</span>
    </div>
  {/if}
  {#if site}
    <div class="ui-data-row">
      <span class="ui-label">Site</span>
      <span class="ui-readout">{site.point.bodyName} {formatCoordinates(site.point.latDeg, site.point.lonDeg)}</span>
    </div>
    <button type="button" class="ui-control mt-1 self-start rounded border border-border bg-surface-3 px-1.5 py-0.5" data-testid="event-site-segment" onclick={showSiteSegment}
      title="Adds a saved direction measurement from the site to the target and opens Measure; at the selected event's time it is the event-time segment. Not a visibility test.">Save site → {event.bodies.target} segment</button>
  {/if}
</div>

<style>
  .measurement-rows { display: grid; grid-template-columns: minmax(0, 90px) minmax(0, 1fr); gap: 5px 10px; margin: 8px 0; line-height: 1.5; }
  .measurement-rows dt { color: var(--color-text-muted); }
  .measurement-rows dd { margin: 0; color: var(--color-text-secondary); overflow-wrap: anywhere; }
  .measurement-rows dd.incomplete { color: var(--color-warning); }
  .calculation-details summary { cursor: pointer; color: var(--color-text-secondary); }

  .geometry-standby {
    margin: 3px 0 2px;
    padding: 4px 6px;
    border-left: 1px solid color-mix(in srgb, var(--color-event-accent) 52%, transparent);
  }
  .geometry-legend {
    display: flex;
    flex-wrap: wrap;
    gap: 3px 10px;
    margin: 3px 0 2px;
    padding: 5px 6px;
    border-radius: 3px;
    background: color-mix(in srgb, var(--color-surface-3) 58%, transparent);
  }
  .geometry-legend span {
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }
  .geometry-legend small {
    flex-basis: 100%;
    color: var(--color-text-faint);
    font-size: inherit;
    line-height: 1.3;
  }
  .legend-line,
  .legend-fill {
    display: inline-block;
    width: 12px;
    height: 2px;
    border-radius: 1px;
  }
  .legend-line.sightline { background: #7cc7e8; }
  .legend-line.penumbra { background: #e0a84c; }
  .legend-line.tangent-guide { background: #8c72d8; }
  .legend-fill.inner-shadow {
    height: 7px;
    border: 1px solid #8c72d8;
    background: color-mix(in srgb, #8c72d8 22%, transparent);
  }
  .ctrl-link {
    color: var(--color-text-muted);
    cursor: pointer;
    transition: color 0.1s;
  }
  .ctrl-link:hover {
    color: var(--color-text-primary);
  }
</style>
