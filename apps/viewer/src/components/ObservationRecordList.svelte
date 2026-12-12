<script lang="ts">
  import { etFromCalendarString } from '@cosmolabe/core';
  import { getSpice } from '../lib/loader';
  import { vs } from '../lib/viewer-state.svelte';
  import {
    loadedObservations, matchesObservation, observationKey, observationUtc, type LoadedObservation,
  } from '../lib/observation-control.svelte';

  interface Props {
    compact?: boolean;
    initialTarget?: string;
    onChoose: (row: LoadedObservation) => void;
    onPreview: (row: LoadedObservation | null) => void;
  }
  let { compact = false, initialTarget = '', onChoose, onPreview }: Props = $props();
  let query = $state('');
  let target = $derived(initialTarget);
  let instrument = $state('');
  let from = $state('');
  let through = $state('');
  let page = $state(0);
  const pageSize = 25;
  const rows = $derived(loadedObservations());
  const targets = $derived([...new Set(rows.map(row => row.record.target))].sort());
  const instruments = $derived([...new Set(rows.flatMap(row => row.record.instrument ?? []))].sort());
  function dayEt(date: string): number {
    try {
      return getSpice()?.str2et(`${date}T00:00:00Z`) ?? etFromCalendarString(`${date}T00:00:00Z`);
    } catch { return etFromCalendarString(`${date}T00:00:00Z`); }
  }
  const searchRows = $derived(rows.map(row => {
    const r = row.record;
    return { row, search: [r.label, r.productId, r.target, r.spacecraft, r.instrument, r.campaign, r.source].join(' ').toLowerCase() };
  }));
  const words = $derived(query.trim().toLowerCase().split(/\s+/).filter(Boolean));
  const endDay = $derived(through ? new Date(Date.parse(`${through}T00:00:00Z`) + 86400000).toISOString().slice(0, 10) : '');
  const matches = $derived.by(() => {
    const min = from ? dayEt(from) : -Infinity;
    const max = endDay ? dayEt(endDay) : Infinity;
    return searchRows.filter(({ row: { record }, search }) => {
      if ((target && record.target !== target) || (instrument && record.instrument !== instrument) ||
          record.endEt < min || record.startEt >= max) return false;
      const missing = words.filter(word => !search.includes(word));
      if (!missing.length) return true;
      if (!missing.every(word => /^[\d:t.-]+z?$/.test(word))) return false;
      const utc = observationUtc(record.acquisitionEt ?? record.startEt).toLowerCase();
      return missing.every(word => utc.includes(word.replace('t', ' ').replace(/z$/, '')));
    });
  });
  const pageCount = $derived(Math.max(1, Math.ceil(matches.length / pageSize)));
  const current = $derived(Math.min(page, pageCount - 1));
  const displayed = $derived(matches.slice(current * pageSize, (current + 1) * pageSize));
  const recorded = $derived(rows.filter(row => row.record.acquisitionEt !== null).length);
</script>

<input class="obs-input" aria-label="Search loaded observations" placeholder="Search product, target, campaign or time"
  bind:value={query} oninput={() => page = 0} />
{#if !compact}
  <div class="grid grid-cols-2 gap-1">
    <select class="obs-input" aria-label="Filter target" bind:value={target} onchange={() => page = 0}>
      <option value="">All targets</option>
      {#each targets as name (name)}<option value={name}>{name}</option>{/each}
    </select>
    <select class="obs-input" aria-label="Filter instrument" bind:value={instrument} onchange={() => page = 0}>
      <option value="">All instruments</option>
      {#each instruments as name (name)}<option value={name}>{name}</option>{/each}
    </select>
    <label class="ui-meta">From (UTC)
      <input type="date" class="obs-input" bind:value={from} oninput={() => page = 0} />
    </label>
    <label class="ui-meta">Through (UTC)
      <input type="date" class="obs-input" bind:value={through} oninput={() => page = 0} />
    </label>
  </div>
{/if}
<p class="ui-meta" aria-live="polite">
  {matches.length} of {rows.length} records{#if !compact && recorded !== rows.length} · {recorded} timed acquisitions{/if}
</p>
{#if !displayed.length}
  <p class="ui-body">{rows.length ? 'No observations match these filters.' : 'This scene has no loaded observation records.'}</p>
{:else}
  <ul class="records" aria-label="Loaded observations">
    {#each displayed as { row } (observationKey(row.record.ref))}
      {@const selected = row.selections.some(component => matchesObservation(vs.selectedObservation, component))}
      {@const hovered = row.selections.some(component => matchesObservation(vs.observationPreview ?? vs.observationHover?.observation, component))}
      <li>
        <button class="record" class:selected class:hovered aria-pressed={selected} title={row.record.label}
          onclick={() => onChoose(row)} onpointerenter={() => onPreview(row)} onpointerleave={() => onPreview(null)}
          onfocus={() => onPreview(row)} onblur={() => onPreview(null)}>
          <span class="label">{row.record.label}</span>
          <span class="ui-meta label">{row.record.target} · {observationUtc(row.record.acquisitionEt ?? row.record.startEt)}</span>
        </button>
      </li>
    {/each}
  </ul>
  {#if pageCount > 1}
    <nav class="flex items-center justify-between" aria-label="Observation pages">
      <button class="obs-page" disabled={current === 0} onclick={() => page = current - 1}>Previous</button>
      <span class="ui-meta">Page {current + 1} of {pageCount}</span>
      <button class="obs-page" disabled={current + 1 >= pageCount} onclick={() => page = current + 1}>Next</button>
    </nav>
  {/if}
{/if}

<style>
  .obs-input { width: 100%; min-width: 0; color: var(--color-text-primary); background: var(--color-surface-2); border: 1px solid var(--color-border); border-radius: 4px; padding: 4px 6px; font-size: 12px; }
  .records { max-height: min(30cqh, 215px); overflow-y: auto; overscroll-behavior: contain; }
  .record { display: grid; text-align: left; width: 100%; padding: 4px 6px; border-radius: 4px; font-size: 12px; }
  .record:hover, .record.hovered { background: var(--color-surface-3); }
  .record.selected { color: var(--color-accent); background: var(--color-surface-3); }
  .label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .obs-page { font-size: 12px; padding: 2px 6px; }
  .obs-page:disabled { opacity: .4; }
</style>
