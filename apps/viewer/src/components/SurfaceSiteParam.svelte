<script lang="ts">
  /**
   * A fixed surface site for an Event Finder query (#217 phase 2): the pinned
   * Point Probe point, or precise coordinates on a body's reference shape.
   * The value is a portable `SurfacePointEndpoint`, stored as JSON.
   */
  import { formatLatitude, formatLongitude } from '@cosmolabe/three';
  import { bodySurfaceCoordinates, surfacePointEndpoint, surfaceSiteFromCoordinates, parseSurfaceSite, type SurfacePointEndpoint } from '@cosmolabe/core';
  import { vs } from '../lib/viewer-state.svelte';
  import { getUniverse } from '../lib/loader';

  interface Props { id: string; value: string | undefined; onchange: (json: string) => void }
  let { id, value, onchange }: Props = $props();

  const site = $derived.by((): SurfacePointEndpoint | null => {
    if (!value) return null;
    try { const parsed = parseSurfaceSite(JSON.parse(value)); return parsed.ok ? parsed.site : null; } catch { return null; }
  });
  let entering = $state(false);
  let bodyName = $state('');
  let lat = $state('0');
  let lon = $state('0');
  let height = $state('0');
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

  function usePin() {
    const pin = vs.probePin;
    if (!pin) return;
    onchange(JSON.stringify(surfacePointEndpoint(pin, `${pin.bodyName} probe point`)));
    entering = false;
  }

  function startEntry() {
    entering = true;
    error = null;
    bodyName = site?.point.bodyName ?? vs.probePin?.bodyName ?? surfaceBodies[0] ?? '';
    if (site) { lat = String(site.point.latDeg); lon = String(site.point.lonDeg); height = String(site.point.hit.heightKm ?? 0); }
  }

  function applyEntry() {
    const body = getUniverse()?.getBody(bodyName);
    const made = body && surfaceSiteFromCoordinates(body, Number(lat), Number(lon), Number(height));
    if (!made) { error = 'Enter latitude −90…90, longitude and height (km) on a body with a reference shape.'; return; }
    onchange(JSON.stringify(made));
    entering = false;
  }
</script>

<div class="min-w-0 flex-1" {id} data-testid="event-site">
  {#if site}
    <div class="ui-meta truncate text-text-primary" title={`${site.point.bodyName} · ${site.point.frame ?? ''} · ${site.point.latitudeKind} latitude`}>
      {site.point.bodyName} {formatLatitude(site.point.latDeg, 4)} {formatLongitude(site.point.lonDeg, 4)}
    </div>
  {:else}
    <div class="ui-meta">No site chosen</div>
  {/if}
  <div class="mt-1 flex gap-1">
    <button type="button" class="ui-control rounded border border-border bg-surface-3 px-1.5 py-0.5 disabled:opacity-50" disabled={!vs.probePin} onclick={usePin}
      title={vs.probePin ? 'Use the pinned Point Probe point' : 'Pin a point with Point Probe first'}>Use pinned point</button>
    <button type="button" class="ui-control rounded border border-border bg-surface-3 px-1.5 py-0.5" onclick={startEntry}>Coordinates…</button>
  </div>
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
    <button type="button" class="ui-control mt-1 rounded border border-border bg-surface-3 px-1.5 py-0.5" onclick={applyEntry}>Set site</button>
  {/if}
</div>
