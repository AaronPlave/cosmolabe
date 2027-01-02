<script lang="ts">
  import { tick } from 'svelte';
  import { EyeOff, Image, Pin } from 'lucide-svelte';
  import Button from '$lib/components/ui/button/button.svelte';
  import ObservationThumbnail from './ObservationThumbnail.svelte';
  import type { ObservationArchiveProvider } from '../embed-api';
  import { AUTO_LIMITS, type AutoRow, type AutoSnapshot } from '../lib/observation-auto-discovery';
  import {
    autoDiscovery, autoDiscoverySnapshot, autoObservationFocus, dismissAutoObservation, focusAutoObservation, jumpToAutoObservation, keepAutoObservation,
    restoreAutoObservations, setAutoDiscovery, updateAutoDiscovery,
  } from '../lib/observation-auto.svelte';
  import { loadedObservations, observationControl, observationUtc } from '../lib/observation-control.svelte';
  import { formatArchiveTime } from '../lib/observation-format';
  import { inspectObservationPhoto, vs } from '../lib/viewer-state.svelte';

  let { providers }: { providers: readonly ObservationArchiveProvider[] } = $props();
  const provider = $derived(providers.find(p => p.id === autoDiscovery.provider) ?? providers[0]);
  const snapshot = $derived(autoDiscoverySnapshot());

  function statusText(s: AutoSnapshot): string {
    switch (s.status) {
      case 'too-fast': return `Playback is too fast to search the archive. Slow to ${AUTO_LIMITS.maxRate}× or less, or pause.`;
      case 'backoff': return `The archive request failed and will be tried again. ${s.message ?? ''}`;
      case 'outside': return 'The clock is outside the times this scene can search.';
      case 'searching': return 'Searching near the clock…';
      case 'checking': return 'Checking exposures near the clock…';
      case 'ahead': return 'Up to date near the clock. Searching more of the timeline…';
      default: return s.rows.length ? 'Up to date near the clock.' : 'No archived exposures near the clock.';
    }
  }

  const phases: Record<AutoRow['phase'], string> = {
    upcoming: 'Upcoming', open: 'Shutter open', held: 'Held after exposure', past: 'Passed',
  };
  const results: Record<Exclude<AutoRow['result'], 'image'>, string> = {
    footprint: 'Footprint only', photo: 'Photo only', checking: 'Checking…', pending: 'Not checked', failed: 'Check failed',
  };
  /** What is on screen comes from the renderer; until then, what the archive has. */
  function stateOf(row: AutoRow): string {
    if (row.result === 'image') return row.shown ? 'Visible' : row.label ?? 'Image available';
    return row.result === 'footprint' && row.shown ? 'Footprint visible' : results[row.result];
  }

  function photoOf(row: AutoRow) {
    return provider?.photo?.matches(row.id) ? provider.photo : undefined;
  }

  function choose(row: AutoRow) {
    focusAutoObservation(row.id);
    const loaded = row.name && loadedObservations().find(entry => entry.record.ref.observation === row.name);
    if (loaded) observationControl.selectObservation(loaded.record.ref);
    else showPhoto(row);
  }

  let list = $state<HTMLUListElement>();
  /** Its row moves as its place in the sequence does, so bring it back into view. Nothing else scrolls the list. */
  async function jump(id: string) {
    if (!jumpToAutoObservation(id)) return;
    await tick();
    list?.querySelector(`[data-auto-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest' });
  }

  const targetOf = ({ record, surfaceTarget }: AutoRow) => surfaceTarget
    ? `${surfaceTarget} (intended: ${record.target ?? 'unknown'})` : record.target ?? 'Unknown target';

  function showPhoto({ id, record, surfaceTarget }: AutoRow) {
    const photo = provider?.photo;
    inspectObservationPhoto(null, {
      label: id, productId: id, url: record.browseUrl, sourceUrl: record.sourceUrl, photo: photo?.matches(id) ? photo : undefined,
      subtitle: [surfaceTarget ?? record.target, record.detector ?? record.instrument ?? provider?.name,
        formatArchiveTime(record.startTime, record.timeSystem)].filter(Boolean).join(' · '),
    });
  }
</script>

<div class="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1">
  <label class="ui-body flex items-center gap-2">
    <input type="checkbox" checked={autoDiscovery.enabled} onchange={e => setAutoDiscovery(e.currentTarget.checked)} />
    Automatic discovery
  </label>
  <label class="ui-body flex items-center gap-2" title="Keeps an exposure shorter than about 6 s of playback on screen for that long. The recorded shutter times do not change.">
    <input type="checkbox" checked={autoDiscovery.hold} onchange={e => { autoDiscovery.hold = e.currentTarget.checked; updateAutoDiscovery(); }} />
    Hold brief images
  </label>
  {#if providers.length > 1}
    <select class="field" aria-label="Automatic archive" value={provider?.id} onchange={e => { autoDiscovery.provider = e.currentTarget.value; updateAutoDiscovery(); }}>
      {#each providers as p (p.id)}<option value={p.id}>{p.name}</option>{/each}
    </select>
  {/if}
</div>
{#if !autoDiscovery.enabled}
  <p class="ui-helper text-text-secondary">Searches {provider?.name}{provider?.archiveName ? ` in ${provider.archiveName}` : ''} near the clock and shows
    exposures as playback reaches them. The clock and camera stay yours. Nothing stays in the scene unless you keep it.</p>
{:else if snapshot}
  <p class="ui-helper shrink-0 text-text-secondary" class:text-warning={snapshot.status === 'backoff'} role="status" data-auto-status={snapshot.status}>{statusText(snapshot)}</p>
  {#if snapshot.truncated}<p class="ui-helper shrink-0 text-text-secondary">More exposures exist here than are listed. Use Discover to see them all.</p>{/if}
  <ul class="rows" aria-label="Automatic observations" bind:this={list}>
    {#each snapshot.rows as row, i (row.id)}
      {@const selected = !!row.name && vs.selectedObservation?.name === row.name}
      <li class="entry" class:selected class:focused={row.id === autoObservationFocus()} class:first-past={row.phase !== 'upcoming' && snapshot.rows[i - 1]?.phase === 'upcoming'}
        data-auto-id={row.id} data-auto-phase={row.phase} data-auto-result={row.result} data-auto-shown={row.shown} data-auto-image={row.image}>
        <button class="record ui-body" aria-pressed={selected} title={row.name ? row.id : `View photo of ${row.id}`} onclick={() => choose(row)}>
          <ObservationThumbnail url={row.thumbnail} productId={row.id} photo={photoOf(row)} />
          <span class="min-w-0 flex-1">
            <span class="label font-medium" class:drawn={row.shown}>{row.id}</span>
            <span class="label ui-helper text-text-secondary">{targetOf(row)} · {phases[row.phase]}</span>
            <span class="label ui-helper text-text-secondary" title={row.reason}>{stateOf(row)}{row.reason ? ` · ${row.reason}` : ''}</span>
          </span>
        </button>
        <button class="jump ui-helper" aria-label={`Jump to ${row.id} at ${observationUtc(row.epochEt)}`} title={`Jump to ${observationUtc(row.epochEt)}`}
          onclick={() => jump(row.id)}>{observationUtc(row.epochEt).slice(11, 19)}</button>
        {#if row.name}
          <button class="icon-action" aria-label={`Keep ${row.id} in scene`} title="Keep in scene" onclick={() => keepAutoObservation(row.id)}><Pin size={16} /></button>
        {:else}
          <button class="icon-action" aria-label={`View photo of ${row.id}`} title="View photo" onclick={() => showPhoto(row)}><Image size={16} /></button>
        {/if}
        <button class="icon-action" aria-label={`Hide ${row.id}`} title="Hide in this scene" onclick={() => dismissAutoObservation(row.id)}><EyeOff size={16} /></button>
      </li>
    {/each}
  </ul>
  {#if snapshot.dismissed}
    <Button class="shrink-0 self-start" size="sm" variant="ghost" onclick={restoreAutoObservations}>Restore {snapshot.dismissed} hidden</Button>
  {/if}
{:else}
  <p class="ui-helper text-text-secondary" role="status">Waiting for the scene.</p>
{/if}

<style>
  .rows { flex: 1 1 0; min-height: 0; min-width: 0; overflow-x: hidden; overflow-y: auto; overscroll-behavior: contain; scrollbar-gutter: stable; }
  .entry { display: flex; align-items: center; border-radius: 4px; }
  .entry + .entry { border-top: 1px solid var(--color-border); }
  .entry:hover { background: var(--color-surface-2); }
  .entry.selected, .entry.focused { background: var(--color-surface-3); }
  .entry.focused { box-shadow: inset 2px 0 0 var(--color-accent); }
  .entry.first-past { border-top: 2px solid var(--color-text-secondary); }
  .jump { flex: none; padding: 4px; border-radius: 4px; color: var(--color-accent); font-variant-numeric: tabular-nums; }
  .jump:hover { text-decoration: underline; background: var(--color-surface-3); }
  .record { display: flex; align-items: center; gap: 8px; flex: 1; min-width: 0; padding: 4px; text-align: left; border-radius: 4px; }
  .label { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .drawn { color: var(--color-accent); }
  .icon-action { display: grid; flex: none; width: 32px; height: 32px; place-items: center; border-radius: 4px; color: var(--color-text-secondary); }
  .icon-action:hover, .icon-action:focus-visible { background: var(--color-surface-2); color: var(--color-text-primary); }
  .field { color: var(--color-text-primary); border: 1px solid var(--color-border); border-radius: 4px; }
  @container observations (max-height: 265px) {
    .rows { flex: none; overflow: visible; }
  }
</style>
