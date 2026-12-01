<script lang="ts">
  /**
   * The embedding host's tool, drawn from its data (host-extension.svelte.ts)
   * in the workspace's own panel chrome: rows, notes, fields, toggles, lists
   * and actions. Using any of them calls the host back; `draw` actions start
   * the workspace's own drawing tool instead.
   */
  import { Button } from '$lib/components/ui/button';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import InstrumentPanel from './shell/InstrumentPanel.svelte';
  import { disabledReason, hostExt, runHostAction } from '../lib/host-extension.svelte';
  import { setDrawTool } from '../lib/geographic-editing.svelte';
  import { minimizePanel } from '../lib/shell.svelte';
  import type { HostAction } from '../embed-api';

  interface Props { onClose: () => void }
  let { onClose }: Props = $props();

  const tool = $derived(hostExt.tool);
  const fieldClass = 'ui-control min-w-0 w-full bg-surface-3 text-text-primary border border-border rounded px-2 py-1 outline-none font-mono';

  function use(action: HostAction) {
    if (disabledReason(action)) return;
    if (action.draw) {
      // The scene is where the shape goes: the panel steps out of the way (its state is kept).
      minimizePanel('host');
      setDrawTool(action.draw, action.body ?? null);
    }
    else runHostAction(action.id, { kind: 'tool' });
  }

  /** `datetime-local` takes no zone: values are shown and returned as UTC without the Z. */
  const toLocal = (v: string) => v.replace(/Z$/, '').slice(0, 19);
</script>

{#snippet actionButton(action: HostAction, size: 'sm' | 'xs' = 'sm')}
  <Button
    variant={action.primary ? 'default' : 'secondary'}
    {size}
    class="ui-control"
    disabled={!!disabledReason(action)}
    title={disabledReason(action) ?? action.hint ?? ''}
    onclick={() => use(action)}
  >{action.label}</Button>
{/snippet}

{#if tool}
  <InstrumentPanel key="host" title={tool.label} width={320} {onClose}>
    {#each tool.sections as section, i (i)}
      <section class="section">
        {#if section.title}<div class="ui-section-label">{section.title}</div>{/if}
        {#each section.rows ?? [] as [k, v] (k)}
          <div class="row"><span class="k">{k}</span><span class="v" title={v}>{v}</span></div>
        {/each}
        {#each section.fields ?? [] as field (field.id)}
          <label class="grid gap-1 mt-1">
            <span class="text-text-secondary">{field.label}</span>
            <input
              class={fieldClass}
              type={field.type === 'datetime' ? 'datetime-local' : field.type}
              step={field.type === 'datetime' ? 1 : 'any'}
              value={field.type === 'datetime' ? toLocal(field.value) : field.value}
              disabled={field.disabled}
              title={field.hint ?? ''}
              onchange={(e) => runHostAction(field.id, { kind: 'tool' }, field.type === 'datetime' ? `${e.currentTarget.value}Z` : e.currentTarget.value)}
            />
          </label>
        {/each}
        {#each section.toggles ?? [] as toggle (toggle.id)}
          <label class="toggle" title={toggle.hint ?? ''}>
            <Checkbox class="h-3.5 w-3.5" checked={toggle.checked} onCheckedChange={(v) => runHostAction(toggle.id, { kind: 'tool' }, v === true)} />
            <span>{toggle.label}</span>
          </label>
        {/each}
        {#each section.items ?? [] as item (item.id)}
          <div class="item" data-tone={item.tone ?? ''}>
            <div class="item-head">
              <span class="item-label">{item.label}</span>
              {#each item.actions ?? [] as action (action.id)}{@render actionButton(action, 'xs')}{/each}
            </div>
            {#if item.detail}<div class="detail">{item.detail}</div>{/if}
          </div>
        {/each}
        {#each section.notes ?? [] as note, j (j)}
          <div class="note" data-tone={note.tone}>{note.text}</div>
        {/each}
        {#if section.actions?.length}
          <div class="actions">
            {#each section.actions as action (action.id)}{@render actionButton(action)}{/each}
          </div>
        {/if}
      </section>
    {/each}
  </InstrumentPanel>
{/if}

<style>
  .section + .section { margin-top: 0.75rem; padding-top: 0.5rem; border-top: 1px solid var(--color-border); }
  .row { display: flex; justify-content: space-between; gap: 1rem; line-height: 1.625; }
  .k { color: var(--color-text-secondary); white-space: nowrap; }
  .v { font-family: var(--font-mono, ui-monospace, monospace); color: var(--color-text-primary); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: right; }
  .note { margin-top: 0.35rem; font-size: 11px; line-height: 1.4; color: var(--color-text-secondary); }
  .note[data-tone='warning'] { color: #e5b45c; }
  .note[data-tone='error'] { color: #ef7a7e; }
  .note[data-tone='success'] { color: #6fcf97; }
  .actions { display: flex; flex-wrap: wrap; gap: 0.375rem; margin-top: 0.5rem; }
  .toggle { display: flex; align-items: center; gap: 0.5rem; margin-top: 0.35rem; cursor: pointer; color: var(--color-text-primary); }
  .item { margin-top: 0.35rem; }
  .item-head { display: flex; align-items: center; gap: 0.375rem; }
  .item-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-text-primary); }
  .detail { font-size: 11px; color: var(--color-text-secondary); }
  .item[data-tone='success'] .detail { color: #6fcf97; }
  .item[data-tone='warning'] .detail { color: #e5b45c; }
  .item[data-tone='error'] .detail { color: #ef7a7e; }
</style>
