<script lang="ts">
  import { ChevronDown } from 'lucide-svelte';
  import { Button } from '$lib/components/ui/button';
  import { vs, getRenderer } from '../lib/viewer-state.svelte';
  import { setTrajectoryDurations, trajectoryStreamingLimit } from '../lib/loader';

  // How much of the selected object's trajectory is drawn around the clock:
  // the catalog's durations, overridden per object at runtime and reset to
  // them; and whether its line and its mission overview are shown.
  let { bodyName }: { bodyName: string } = $props();

  const UNITS = { h: 3600, d: 86400, yr: 365.25 * 86400 } as const;
  type Unit = keyof typeof UNITS;
  type Side = 'past' | 'future';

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
  let units = $state<Record<Side, Unit>>({ past: 'd', future: 'd' });
  let initializedUnit = $state(false);
  $effect(() => {
    if (!initializedUnit && info?.durations) {
      const unit = pickUnit(Math.max(info.durations.past, info.durations.future));
      units = { past: unit, future: unit };
      initializedUnit = true;
    }
  });

  // Shown to four decimals in the chosen unit, so a duration of 7,199.99 s
  // reads 2 h, not 1.99999722; the stored duration is not changed until the
  // value is edited. A tiny non-zero value keeps two significant digits.
  const fmt = (s: number, unit: Unit) => {
    const v = s / UNITS[unit];
    const rounded = Number(v.toFixed(4));
    return String(rounded === 0 && v !== 0 ? Number(v.toPrecision(2)) : rounded);
  };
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

  function apply(which: Side, input: HTMLInputElement) {
    const d = info?.durations;
    if (!d) return;
    const seconds = input.valueAsNumber * UNITS[units[which]];
    const next = { past: d.past, future: d.future, [which]: seconds };
    const total = next.past + next.future;
    if (!Number.isFinite(total) || seconds < 0 || total <= 0) {
      input.value = fmt(d[which], units[which]);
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
    <div class="mb-1 flex min-h-6 items-center justify-between">
      <span class="ui-section-label">Trajectory</span>
      {#if info.durations?.overridden || info.colors?.overridden}
        <Button variant="ghost" size="xs" class="text-text-muted" onclick={reset} title="Restore catalog durations and colors">Reset</Button>
      {/if}
    </div>
    <div class="flex flex-col gap-0.5">
      {#if info.durations}
        <label class="ui-data-row items-center">
          <span class="ui-label">Show line</span>
          <input type="checkbox" checked={info.visible !== false} onchange={toggleLine} data-trajectory-line />
        </label>
        <div class="trajectory-fields">
          {#each [['past', 'Past'], ['future', 'Future']] as const as [key, label] (key)}
            <span class="ui-label">{label}</span>
            {#if info.colors}
              <input type="color" class="trajectory-color" value={info.colors[key]} aria-label="{label} trajectory color" title="{label} trajectory color"
                oninput={(e) => { getRenderer()?.setTrajectoryColor(bodyName, key, e.currentTarget.value); rev++; }} />
            {:else}
              <span></span>
            {/if}
            <div class="duration-field">
              <input
                class="duration-value ui-readout"
                type="number"
                min="0"
                step="any"
                value={fmt(info.durations[key], units[key])}
                title={`${info.durations[key]} s`}
                onchange={(e) => apply(key, e.currentTarget)}
                aria-label="{label} trajectory duration in {units[key]}"
                data-trajectory-duration={key}
              />
              <div class="duration-suffix">
                <select class="duration-unit ui-meta" bind:value={units[key]} aria-label="{label} trajectory duration unit">
                  {#each Object.keys(UNITS) as u (u)}<option value={u}>{u}</option>{/each}
                </select>
                <ChevronDown class="pointer-events-none absolute right-1 top-1/2 -translate-y-1/2" size={10} aria-hidden="true" />
              </div>
            </div>
          {/each}
        </div>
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
        <label class="ui-data-row items-center">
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
  .trajectory-fields {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto minmax(0, 8rem);
    align-items: center;
    gap: var(--space-ui-1) var(--space-ui-2);
  }
  .trajectory-color,
  .duration-field {
    height: var(--size-control);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-surface-3);
  }
  .trajectory-color {
    appearance: none;
    width: var(--size-control);
    padding: 4px;
    cursor: pointer;
  }
  .trajectory-color::-webkit-color-swatch-wrapper { padding: 0; }
  .trajectory-color::-webkit-color-swatch { border: 1px solid var(--color-border-strong); border-radius: 3px; }
  .trajectory-color::-moz-color-swatch { border: 1px solid var(--color-border-strong); border-radius: 3px; }
  .duration-field {
    display: flex;
    align-items: stretch;
  }
  .duration-value {
    appearance: textfield;
    min-width: 0;
    flex: 1;
    padding-inline: 0.375rem;
    text-align: right;
  }
  .duration-value::-webkit-inner-spin-button,
  .duration-value::-webkit-outer-spin-button {
    appearance: none;
    margin: 0;
  }
  .duration-suffix {
    position: relative;
    flex: 0 0 2.75rem;
    border-inline-start: 1px solid var(--color-border);
    color: var(--color-text-secondary);
  }
  .duration-unit {
    appearance: none;
    width: 100%;
    height: 100%;
    padding-inline: var(--space-ui-1) var(--space-ui-4);
    color: inherit;
    cursor: pointer;
  }
  .trajectory-color:hover,
  .duration-field:hover {
    border-color: var(--color-border-strong);
  }
  .trajectory-color:focus-visible,
  .duration-field :focus-visible {
    outline: 1px solid var(--color-ring);
    outline-offset: -1px;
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
