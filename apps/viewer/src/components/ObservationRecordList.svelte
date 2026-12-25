<script lang="ts">
  import { ListFilter } from 'lucide-svelte';
  import ObservationThumbnail from './ObservationThumbnail.svelte';
  import * as Popover from '$lib/components/ui/popover';
  import type { Snippet } from 'svelte';
  import type { ObservationArchiveProvider } from '../embed-api';
  import { vs } from '../lib/viewer-state.svelte';
  import {
    loadedObservations, matchesObservation, observationKey, observationUtc, parseObservationUtc, type LoadedObservation,
  } from '../lib/observation-control.svelte';
  import { isAutomaticSource } from '../lib/observation-archives';

  interface Props {
    compact?: boolean;
    active?: boolean;
    initialTarget?: string;
    onChoose: (row: LoadedObservation) => void;
    onPreview: (row: LoadedObservation | null) => void;
    rowControls?: Snippet<[LoadedObservation]>;
    rowDetails?: Snippet<[LoadedObservation]>;
    listActions?: Snippet;
    photoProvider?: (productId: string | null) => ObservationArchiveProvider['photo'];
  }
  let { compact = false, active = true, initialTarget = '', onChoose, onPreview, rowControls, rowDetails, listActions, photoProvider }: Props = $props();
  let query = $state('');
  let target = $derived(initialTarget);
  let instrument = $state('');
  let from = $state('');
  let through = $state('');
  let page = $state(0);
  const pageSize = 25;
  // What automatic discovery placed is listed on its own; a selected one still shows its details here.
  const loaded = $derived(loadedObservations());
  const rows = $derived(loaded.filter(row => !isAutomaticSource(row.record.runtimeSource)));
  const targets = $derived([...new Set(rows.map(row => row.record.target))].sort());
  const instruments = $derived([...new Set(rows.flatMap(row => row.record.instrument ?? []))].sort());
  const fromEt = $derived(parseObservationUtc(from));
  const throughEt = $derived(parseObservationUtc(through));
  const searchRows = $derived(rows.map(row => {
    const r = row.record;
    return { row, search: [r.label, r.productId, r.target, r.intendedTarget, r.spacecraft, r.instrument, r.campaign, r.source].join(' ').toLowerCase() };
  }));
  const words = $derived(query.trim().toLowerCase().split(/\s+/).filter(Boolean));
  const matches = $derived.by(() => {
    const min = fromEt ?? -Infinity;
    const max = throughEt ?? Infinity;
    return searchRows.filter(({ row: { record }, search }) => {
      if ((target && record.target !== target) || (instrument && record.instrument !== instrument) ||
          record.endEt < min || record.startEt > max) return false;
      const missing = words.filter(word => !search.includes(word));
      if (!missing.length) return true;
      if (!missing.every(word => /^[\d:t.-]+z?$/.test(word))) return false;
      const utc = observationUtc(record.acquisitionEt ?? record.startEt).toLowerCase();
      return missing.every(word => utc.includes(word.replace('t', ' ').replace(/z$/, '')));
    });
  });
  const selectedRow = $derived(loaded.find(row => row.selections.some(part => matchesObservation(vs.selectedObservation, part))));
  const filtersActive = $derived(!!(target || instrument || from || through));
  const dateFormat = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  function dateLabel(et: number): string {
    const day = observationUtc(et).slice(0, 10);
    const time = Date.parse(day);
    return Number.isFinite(time) ? dateFormat.format(time) : day;
  }
  const pageCount = $derived(Math.max(1, Math.ceil(matches.length / pageSize)));
  const current = $derived(Math.min(page, pageCount - 1));
  const displayed = $derived(matches.slice(current * pageSize, (current + 1) * pageSize));
</script>

<div class="flex shrink-0 items-center gap-1">
  <input class="obs-input" aria-label={compact ? 'Search loaded observations' : 'Search observations in scene'} placeholder="Search observations"
    bind:value={query} oninput={() => page = 0} />
  {#if !compact}
    <Popover.Root>
      <Popover.Trigger class="grid size-8 shrink-0 place-items-center rounded hover:bg-surface-3"
        aria-label={filtersActive ? 'Filter observations (active)' : 'Filter observations'}
        title={filtersActive ? 'Filters active' : 'Filter observations'}>
        <ListFilter size={16} class={filtersActive ? 'text-accent' : 'text-text-secondary'} />
      </Popover.Trigger>
      <Popover.Content role="dialog" aria-label="Filter observations" align="end" class="ui-body w-64 max-w-[calc(100cqw-24px)]">
        <label class="ui-helper text-text-secondary">Target
          <select class="obs-input" aria-label="Filter target" bind:value={target} onchange={() => page = 0}>
            <option value="">All targets</option>
            {#each targets as name (name)}<option value={name}>{name}</option>{/each}
          </select>
        </label>
        <label class="ui-helper text-text-secondary">Instrument
          <select class="obs-input" aria-label="Filter instrument" bind:value={instrument} onchange={() => page = 0}>
            <option value="">All instruments</option>
            {#each instruments as name (name)}<option value={name}>{name}</option>{/each}
          </select>
        </label>
        <label class="ui-helper text-text-secondary">From (UTC)
          <input class="obs-input font-mono" class:invalid={!!from.trim() && fromEt === null} aria-invalid={!!from.trim() && fromEt === null}
            placeholder="2009-11-21 02:00:00" bind:value={from} oninput={() => page = 0} />
        </label>
        <label class="ui-helper text-text-secondary">Through (UTC)
          <input class="obs-input font-mono" class:invalid={!!through.trim() && throughEt === null} aria-invalid={!!through.trim() && throughEt === null}
            placeholder="2009-11-21 03:00:00" bind:value={through} oninput={() => page = 0} />
        </label>
        <p class="ui-helper text-text-secondary">Both times inclusive; a date alone means 00:00 UTC. Unreadable times are ignored.</p>
        {#if filtersActive}
          <button class="ui-control self-start underline" onclick={() => { target = ''; instrument = ''; from = ''; through = ''; page = 0; }}>Clear filters</button>
        {/if}
      </Popover.Content>
    </Popover.Root>
    {@render listActions?.()}
  {/if}
</div>
{#if compact || matches.length !== rows.length}
  <p class="ui-helper shrink-0 text-text-secondary" aria-live="polite">{matches.length} of {rows.length} observations</p>
{/if}
{#if !displayed.length}
  <p class="ui-body">{rows.length ? 'No observations match these filters.' : 'This scene has no loaded observation records.'}</p>
{:else}
  {#if pageCount > 1}
    <nav class="flex shrink-0 items-center justify-between" aria-label="Observation pages">
      <button class="obs-page" disabled={current === 0} onclick={() => page = current - 1}>Previous</button>
      <span class="ui-meta">Page {current + 1} of {pageCount}</span>
      <button class="obs-page" disabled={current + 1 >= pageCount} onclick={() => page = current + 1}>Next</button>
    </nav>
  {/if}
  <ul class:compact class="records" aria-label={compact ? 'Loaded observations' : 'Observations in scene'}>
    {#each displayed as { row } (observationKey(row.record.ref))}
      {@const selected = row.selections.some(component => matchesObservation(vs.selectedObservation, component))}
      {@const suffix = / · \d+$/.exec(row.record.label)?.[0]}
      {@const hovered = row.selections.some(component => matchesObservation(vs.observationPreview ?? vs.observationHover?.observation, component))}
      <li class="entry" class:selected class:hovered>
        <button class="record ui-body" aria-pressed={selected} title={row.record.label}
          onclick={() => onChoose(row)} onpointerenter={() => onPreview(row)} onpointerleave={() => onPreview(null)}
          onfocus={() => onPreview(row)} onblur={() => onPreview(null)}>
          {#if !compact}
            <ObservationThumbnail url={row.record.previewUrl} productId={row.record.productId} photo={active ? photoProvider?.(row.record.productId) : undefined} />
          {/if}
          <span class="min-w-0">
            <span class="flex min-w-0 font-medium">
              <span class="label">{suffix ? row.record.label.slice(0, -suffix.length) : row.record.label}</span>
              {#if suffix}<span class="shrink-0 whitespace-pre">{suffix}</span>{/if}
            </span>
            <span class="label block ui-helper text-text-secondary">
              {#if compact}{row.record.target} · {observationUtc(row.record.acquisitionEt ?? row.record.startEt)}
              {:else}{row.record.target} · {dateLabel(row.record.acquisitionEt ?? row.record.startEt)}{row.record.instrument ? ` · ${row.record.instrument}` : ''}{/if}
            </span>
          </span>
        </button>
        {@render rowControls?.(row)}
      </li>
    {/each}
  </ul>

{/if}
{#if selectedRow}{@render rowDetails?.(selectedRow)}{/if}

<style>
  .obs-input.invalid { border-color: var(--color-warning); }
  .obs-input { width: 100%; min-width: 0; color: var(--color-text-primary); background: var(--color-surface-2); border: 1px solid var(--color-border); border-radius: 4px; padding: 4px 6px; font-size: 12px; }
  .records { min-height: 0; min-width: 0; overflow-x: hidden; overflow-y: auto; overscroll-behavior: contain; }
  .records:not(.compact) { flex: 1 1 0; scrollbar-gutter: stable; }
  .records.compact { max-height: min(30cqh, 215px); }
  .entry { display: flex; align-items: center; padding-right: 3px; border-radius: 4px; }
  .records:not(.compact) .entry + .entry { border-top: 1px solid var(--color-border); }
  .entry:hover, .entry.hovered { background: var(--color-surface-2); }
  .entry.selected { background: var(--color-surface-3); }
  .entry.selected .font-medium { color: var(--color-accent); }
  .record { display: flex; align-items: center; gap: 8px; text-align: left; flex: 1; min-width: 0; padding: 4px; border-radius: 4px; }
  .compact .record { padding: 6px; }
  @container observations (max-height: 265px) {
    .records:not(.compact) { flex: none; overflow: visible; }
  }
  .label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .obs-page { font-size: 12px; padding: 2px 6px; }
  .obs-page:disabled { opacity: .4; }
</style>
