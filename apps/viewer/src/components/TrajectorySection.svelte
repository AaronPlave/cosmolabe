<script lang="ts">
  import { vs, getRenderer } from '../lib/viewer-state.svelte';
  import { setTrajectoryDurations, trajectoryStreamingLimit } from '../lib/loader';

  // How much of the selected object's trajectory is drawn around the clock:
  // the catalog's durations, overridden per object at runtime and reset to
  // them; and whether its line and its mission overview are shown.
  let { bodyName }: { bodyName: string } = $props();

  const UNITS = { h: 3600, d: 86400, yr: 365.25 * 86400 } as const;
  type Unit = keyof typeof UNITS;

  let rev = $state(0);
  const info = $derived.by(() => {
    void rev;
    void vs.bodies;
    void vs.et;
    const r = getRenderer();
    if (!r) return null;
    const d = r.trajectoryDurations(bodyName);
    const overview = r.hasTrajectoryOverview(bodyName);
    if (!d && !overview) return null;
    return {
      durations: d,
      colors: r.trajectoryColors(bodyName),
      visible: r.isTrajectoryVisible(bodyName),
      overview,
      overviewVisible: overview ? r.trajectoryOverviewVisible(bodyName) : false,
    };
  });

  const pickUnit = (s: number): Unit => (s >= 2 * UNITS.yr ? 'yr' : s >= 2 * UNITS.d ? 'd' : 'h');
  let unit = $state<Unit>('d');
  let initializedUnit = $state(false);
  $effect(() => {
    if (!initializedUnit && info?.durations) {
      unit = pickUnit(Math.max(info.durations.past, info.durations.future));
      initializedUnit = true;
    }
  });

  const fmt = (s: number) => String(Number((s / UNITS[unit]).toPrecision(12)));
  const human = (s: number) => {
    const u = pickUnit(s);
    const v = s / UNITS[u];
    return `${Number.isInteger(v) ? v : v.toFixed(1)} ${u}`;
  };
  const drawnExtent = $derived.by(() => {
    if (!vs.kernelBuffer || !info?.durations?.overridden || info.visible === false) return null;
    // Geometry is written on render, including while the displayed time is held.
    void vs.frameTick;
    const drawn = getRenderer()?.trajectoryDrawnExtents(bodyName);
    return drawn ? `${human(drawn.past)} past · ${human(drawn.future)} future` : null;
  });

  function apply(which: 'past' | 'future', text: string) {
    const d = info?.durations;
    const v = Number(text);
    if (!d || !Number.isFinite(v) || v < 0) {
      rev++;
      return;
    }
    const next = { past: d.past, future: d.future, [which]: v * UNITS[unit] };
    if (!(next.past + next.future > 0)) {
      rev++;
      return;
    }
    setTrajectoryDurations(bodyName, next);
    rev++;
  }

  function reset() {
    setTrajectoryDurations(bodyName, null);
    getRenderer()?.resetTrajectoryColors(bodyName);
    rev++;
  }

  function toggleLine(e: Event) {
    getRenderer()?.setTrajectoryVisible(bodyName, (e.currentTarget as HTMLInputElement).checked);
    rev++;
  }

  function toggleOverview(e: Event) {
    getRenderer()?.setTrajectoryOverviewVisible(bodyName, (e.currentTarget as HTMLInputElement).checked);
    rev++;
  }

  const streamedLimit = $derived(vs.kernelBuffer ? trajectoryStreamingLimit() : null);
  const outsideBudget = $derived(streamedLimit != null && info?.durations &&
    Math.max(info.durations.past, info.durations.future) > streamedLimit);
</script>

{#if info}
  <div class="mt-2 pt-2 border-t border-border" data-trajectory-section>
    <div class="ui-section-label mb-1 flex items-center justify-between">
      <span>Trajectory</span>
      {#if info.durations?.overridden || info.colors?.overridden}
        <button class="reset" onclick={reset} title="Restore catalog durations and colors">Reset</button>
      {/if}
    </div>
    <div class="flex flex-col gap-0.5">
      {#if info.durations}
        <label class="ui-data-row">
          <span class="ui-label">Show line</span>
          <input type="checkbox" checked={info.visible !== false} onchange={toggleLine} data-trajectory-line />
        </label>
        {#each [['past', 'Past'], ['future', 'Future']] as const as [key, label] (key)}
          <div class="ui-data-row">
            <span class="ui-label">{label}</span>
            <span class="flex items-center gap-1">
              {#if info.colors}
                <input type="color" class="trajectory-color" value={info.colors[key]} aria-label="{label} trajectory color"
                  oninput={(e) => { getRenderer()?.setTrajectoryColor(bodyName, key, e.currentTarget.value); rev++; }} />
              {/if}
              <input
                class="dur"
                type="number"
                min="0"
                step="any"
                value={fmt(info.durations[key])}
                onchange={(e) => apply(key, (e.currentTarget as HTMLInputElement).value)}
                aria-label="{label} trajectory duration in {unit}"
                data-trajectory-duration={key}
              />
              {#if key === 'past'}
                <select class="unit" bind:value={unit} aria-label="Duration unit">
                  {#each Object.keys(UNITS) as u (u)}<option value={u}>{u}</option>{/each}
                </select>
              {:else}
                <span class="unit-echo">{unit}</span>
              {/if}
            </span>
          </div>
        {/each}
        {#if drawnExtent}
          <p class="hint" data-trajectory-drawn>
            Drawn extent · {drawnExtent}.
            {#if vs.kernelRequestedEt != null}
              Showing the last ready time.
            {:else}
              Kernel availability and coverage can shorten or split the line.
            {/if}
          </p>
        {/if}
        {#if !info.durations.overridden}
          <p class="hint">Catalog default. Changes apply to this object until reset.</p>
        {/if}
      {/if}
      {#if info.overview}
        <label class="ui-data-row">
          <span class="ui-label" title="A precomputed, display-only path of the whole mission. It fades near the camera and gives way to the live trail.">Mission overview</span>
          <input type="checkbox" checked={info.overviewVisible} onchange={toggleOverview} data-trajectory-overview />
        </label>
      {/if}
      {#if outsideBudget && streamedLimit != null}
        <p class="hint warn">Trajectory settings can extend the kernel buffer up to {human(streamedLimit)} per side.</p>
      {:else if streamedLimit != null && info.durations}
        <p class="hint">Streamed detail can extend up to {human(streamedLimit)} each way.</p>
      {/if}
    </div>
  </div>
{/if}

<style>
  .trajectory-color { width: 1.3rem; height: 1rem; cursor: pointer; }
  .dur {
    width: 4.5rem;
    border-radius: 3px;
    background: var(--color-control);
    padding: 1px 4px;
    color: var(--color-text-primary);
    font-family: var(--font-mono, monospace);
    font-size: var(--text-metadata);
    text-align: right;
  }
  .unit {
    border-radius: 3px;
    background: var(--color-control);
    color: var(--color-text-secondary);
    font-size: var(--text-metadata);
  }
  .unit-echo {
    min-width: 1.9rem;
    color: var(--color-text-muted);
    font-size: var(--text-metadata);
  }
  .reset {
    border-radius: 3px;
    padding: 0 6px;
    color: var(--color-text-secondary);
    font-size: var(--text-metadata);
    text-transform: none;
  }
  .reset:hover {
    color: var(--color-text-primary);
  }
  .hint {
    margin-top: 2px;
    color: var(--color-text-muted);
    font-size: var(--text-metadata);
  }
  .hint.warn {
    color: var(--color-warning, #e0b050);
  }
</style>
