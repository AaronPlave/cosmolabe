<script lang="ts">
  /**
   * A fixed surface site for an Event Finder query (#217 phase 2, #471
   * review): picked on the surface, the pinned Point Probe point, or precise
   * coordinates on a body's reference shape. The value is a portable
   * `SurfacePointEndpoint`, stored as JSON; the shown site is its stored
   * anchor, marked in the scene while this search is open.
   */
  import { formatLatitude, formatLongitude } from '@cosmolabe/three';
  import { bodySurfaceCoordinates, surfacePointEndpoint, surfaceSiteFromCoordinates, parseSurfaceSite, type SurfacePoint, type SurfacePointEndpoint } from '@cosmolabe/core';
  import { Crosshair, MapPin, Keyboard, Maximize, ScanSearch, Eye, EyeOff } from 'lucide-svelte';
  import { onDestroy } from 'svelte';
  import { vs } from '../lib/viewer-state.svelte';
  import { getUniverse } from '../lib/loader';
  import { sitePicking, startSitePick, cancelSitePick, showSiteMarker, frameSite, inspectSite } from '../lib/site-picking.svelte';

  interface Props { id: string; value: string | undefined; onchange: (json: string) => void }
  let { id, value, onchange }: Props = $props();

  const site = $derived.by((): SurfacePointEndpoint | null => {
    if (!value) return null;
    try { const parsed = parseSurfaceSite(JSON.parse(value)); return parsed.ok ? parsed.site : null; } catch { return null; }
  });

  // The site's marker follows the stored site while this field is open:
  // set, restored from a saved or shared search, or edited. No probe needed.
  $effect(() => { void vs.sceneLoaded; void sitePicking.markerHidden; showSiteMarker(site); });
  onDestroy(() => { cancelSitePick(); showSiteMarker(null); });

  let entering = $state(false);
  let bodyName = $state('');
  let lat = $state('0');
  let lon = $state('0');
  let height = $state('0');
  /** What the coordinate fields were prefilled with: unedited, the stored full-precision site is kept. */
  let prefill: { body: string; lat: string; lon: string; height: string } | null = null;
  let error = $state<string | null>(null);

  const surfaceBodies = $derived.by(() => {
    void vs.bodies;
    const universe = getUniverse();
    return universe ? universe.getAllBodies().filter(b => bodySurfaceCoordinates(b)).map(b => b.name) : [];
  });
  const latitudeKind = $derived.by(() => {
    const body = getUniverse()?.getBody(bodyName);
    return body ? bodySurfaceCoordinates(body)?.latitudeType ?? null : null;
  });

  const SOURCE_TEXT: Record<SurfacePoint['source'], string> = {
    terrain: 'terrain', 'surface-overlay': 'surface overlay', ellipsoid: 'reference shape', mesh: 'shape model', dsk: 'DSK plates',
  };
  const provenance = $derived.by(() => {
    if (!site) return '';
    const p = site.point;
    const from = p.placement === 'semantic' && p.source === 'ellipsoid' ? 'Entered coordinates' : `Picked on ${SOURCE_TEXT[p.source]}`;
    const datum = p.hit.datum ? (p.hit.datum.verticalDatum === 'areoid' ? 'areoid' : p.hit.datum.referenceShape.kind === 'sphere' ? 'reference sphere' : 'reference ellipsoid') : null;
    return `${from} · ${p.latitudeKind} lat, east lon · ${p.frame ?? 'body-fixed'}${datum ? ` · height above ${datum}` : ''}`;
  });
  const heightText = $derived(site?.point.hit.heightKm == null ? 'height n/a' : `${site.point.hit.heightKm >= 0 ? '+' : '−'}${Math.abs(site.point.hit.heightKm).toFixed(3)} km`);

  function setFromPoint(point: SurfacePoint, source: 'picked' | 'pinned') {
    onchange(JSON.stringify(surfacePointEndpoint(point, `${point.bodyName} ${source === 'picked' ? 'site' : 'probe point'}`)));
    entering = false;
  }

  function pick() {
    if (sitePicking.active) { cancelSitePick(); return; }
    error = null;
    startSitePick(point => setFromPoint(point, 'picked'));
  }

  function usePin() {
    if (vs.probePin) setFromPoint(vs.probePin, 'pinned');
  }

  function startEntry() {
    if (entering) { entering = false; return; }
    entering = true;
    error = null;
    bodyName = site?.point.bodyName ?? vs.probePin?.bodyName ?? surfaceBodies[0] ?? '';
    // Readable prefill; the stored value keeps full precision unless a field is edited.
    lat = site ? site.point.latDeg.toFixed(6) : '0';
    lon = site ? site.point.lonDeg.toFixed(6) : '0';
    height = site ? (site.point.hit.heightKm ?? 0).toFixed(3) : '0';
    prefill = site ? { body: bodyName, lat, lon, height } : null;
  }

  function applyEntry() {
    if (site && prefill && prefill.body === bodyName && prefill.lat === lat && prefill.lon === lon && prefill.height === height) { entering = false; return; }
    const body = getUniverse()?.getBody(bodyName);
    const made = body && surfaceSiteFromCoordinates(body, Number(lat), Number(lon), Number(height), `${bodyName} site`);
    if (!made) { error = 'Enter latitude −90…90, longitude and height (km) on a body with a reference shape.'; return; }
    onchange(JSON.stringify(made));
    entering = false;
  }
</script>

<div class="min-w-0 flex-1" {id} data-testid="event-site">
  {#if site}
    <div class="ui-meta truncate text-text-primary tabular-nums" data-testid="event-site-summary" title={provenance}>
      {site.point.bodyName} {formatLatitude(site.point.latDeg, 4)} {formatLongitude(site.point.lonDeg, 4)} · {heightText}
    </div>
    <div class="ui-meta truncate" data-testid="event-site-provenance" title={provenance}>{provenance}</div>
  {:else}
    <div class="ui-meta">No site chosen</div>
  {/if}
  <div class="mt-1 flex flex-wrap gap-1">
    <button type="button" class="site-btn" class:on={sitePicking.active} onclick={pick} data-testid="event-site-pick"
      title={sitePicking.active ? 'Cancel the pick (Esc)' : 'Click a point on a surface to use as the site'}>
      <Crosshair size={11} /> {sitePicking.active ? 'Click the surface… (cancel)' : 'Pick on surface'}
    </button>
    {#if vs.probePin && !sitePicking.active}
      <button type="button" class="site-btn" onclick={usePin} title="Use the pinned Point Probe point">
        <MapPin size={11} /> Use pinned point
      </button>
    {/if}
    <button type="button" class="site-btn" class:on={entering} onclick={startEntry} data-testid="event-site-coordinates"><Keyboard size={11} /> Coordinates</button>
  </div>
  {#if site}
    <div class="mt-1 flex flex-wrap gap-1">
      <button type="button" class="site-btn" onclick={() => frameSite(site!)} data-testid="event-site-frame" title="Fly to a local view of the site"><Maximize size={11} /> Frame</button>
      <button type="button" class="site-btn" onclick={() => inspectSite(site!)} data-testid="event-site-inspect" title="Open this exact stored site in Point Probe (pinned as stored, not re-picked)"><ScanSearch size={11} /> Inspect</button>
      <button type="button" class="site-btn" onclick={() => sitePicking.markerHidden = !sitePicking.markerHidden} aria-pressed={!sitePicking.markerHidden} data-testid="event-site-marker"
        title={sitePicking.markerHidden ? 'Show the site marker in the scene' : 'Hide the site marker in the scene'}>
        {#if sitePicking.markerHidden}<EyeOff size={11} /> Marker hidden{:else}<Eye size={11} /> Marker{/if}
      </button>
    </div>
    {#if sitePicking.markerProblem}<p class="ui-meta mt-0.5" role="status" data-testid="event-site-marker-problem">Not marked in the scene: {sitePicking.markerProblem}</p>{/if}
  {/if}
  {#if entering}
    <div class="mt-1.5 grid grid-cols-[auto_1fr] items-center gap-x-1.5 gap-y-1">
      <label for={`${id}-body`} class="ui-meta">Body</label>
      <select id={`${id}-body`} class="ui-control bg-surface-3 border border-border rounded px-1" bind:value={bodyName}>
        {#each surfaceBodies as name (name)}<option value={name}>{name}</option>{/each}
      </select>
      <label for={`${id}-lat`} class="ui-meta">Lat °N</label>
      <input id={`${id}-lat`} type="number" step="any" class="ui-control bg-surface-3 border border-border rounded px-1 font-mono" bind:value={lat} />
      <label for={`${id}-lon`} class="ui-meta">Lon °E</label>
      <input id={`${id}-lon`} type="number" step="any" class="ui-control bg-surface-3 border border-border rounded px-1 font-mono" bind:value={lon} />
      <label for={`${id}-h`} class="ui-meta">Height km</label>
      <input id={`${id}-h`} type="number" step="any" class="ui-control bg-surface-3 border border-border rounded px-1 font-mono" bind:value={height} />
    </div>
    {#if latitudeKind}<p class="ui-meta mt-0.5">{latitudeKind === 'geodetic' ? 'Geodetic' : 'Planetocentric'} latitude, east-positive longitude, height above the reference shape.</p>{/if}
    {#if error}<p class="ui-meta mt-0.5 text-red-400" role="alert">{error}</p>{/if}
    <button type="button" class="site-btn mt-1" onclick={applyEntry} data-testid="event-site-set">Set site</button>
  {/if}
</div>

<style>
  .site-btn {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    border: 1px solid var(--color-border);
    background: var(--color-surface-3);
    border-radius: 4px;
    padding: 1px 6px;
    font-size: 11px;
    line-height: 18px;
    color: var(--color-text-secondary);
    cursor: pointer;
  }
  .site-btn:hover { color: var(--color-text-primary); }
  .site-btn.on { border-color: var(--color-accent, #7cc8f0); color: var(--color-text-primary); }
</style>
