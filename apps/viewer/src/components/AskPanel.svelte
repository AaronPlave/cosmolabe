<script lang="ts">
  import { tick } from 'svelte';
  import { Check, X, Loader2, Square, CornerDownLeft, Trash2, Ban, ChevronRight, ChevronDown, Send } from 'lucide-svelte';
  import { toolDef } from '../lib/shell.svelte';
  import {
    ask, askHelp, askApproval, answerAskApproval, submitAsk, stopAsk, clearAsk, resumeAskService, endNote, type AskStep, type AskTurn,
  } from '../lib/ask/ask.svelte';
  import { presentTurn } from '../lib/ask/result';
  import { actionMetadata, actionStatus, approvalPresentation } from '../lib/ask/presentation';
  import type { AskExample, AskHelp } from '@cosmolabe/control';
  import { etToUtcString, vs } from '../lib/viewer-state.svelte';
  import { parseAnswer, type AnswerBlock, type AnswerSpan } from '../lib/ask/answer-text';
  import InstrumentPanel from './shell/InstrumentPanel.svelte';

  interface Props {
    onClose: () => void;
  }

  let { onClose }: Props = $props();

  let prompt = $state('');
  let help = $state<AskHelp | null>(null);
  let composer = $state<HTMLTextAreaElement | null>(null);
  $effect(() => { void vs.selectedBodyName; void vs.trackedBodyName; void vs.sceneLoaded; help = null; });
  function chooseExample(example: AskExample) {
    if (ask.running) return;
    help = null;
    void submitAsk(example.prompt);
  }
  let transcript = $state<HTMLElement | null>(null);
  let fittedHeight = 0;
  let resizedHeight = 0;
  function fitComposer() {
    if (!composer) return;
    const current = Number.parseFloat(composer.style.height);
    if (fittedHeight && Number.isFinite(current) && Math.abs(current - fittedHeight) > 2) resizedHeight = current;
    composer.style.height = 'auto';
    fittedHeight = Math.max(resizedHeight, Math.min(192, composer.scrollHeight));
    composer.style.height = `${fittedHeight}px`;
    composer.style.overflowY = composer.scrollHeight > fittedHeight ? 'auto' : 'hidden';
  }
  $effect(() => { void prompt; void tick().then(fitComposer); });

  // Follow the newest step as it lands.
  $effect(() => {
    void ask.turns.length;
    void ask.turns.at(-1)?.steps.length;
    const latest = ask.turns.at(-1);
    void latest?.reply;
    void latest?.status;
    void tick().then(() => {
      if (!transcript) return;
      const answer = latest?.status !== 'running' ? transcript.querySelector('.ask-turn:last-child .ask-answer') : null;
      const visibleHeight = transcript.clientHeight;
      const top = answer && answer.getBoundingClientRect().height > visibleHeight - 48
        ? transcript.scrollTop + answer.getBoundingClientRect().top - transcript.getBoundingClientRect().top
        : transcript.scrollHeight;
      transcript.scrollTo({ top });
    });
  });

  function send() {
    const text = prompt.trim();
    if (!text) return;
    prompt = '';
    void submitAsk(text);
  }

  function onKeydown(e: KeyboardEvent) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    }
  }

  // Typing here must not drive the scene's keyboard shortcuts; Escape still
  // reaches the shell, which dismisses the panel.
  function containKeys(e: KeyboardEvent) {
    if (e.key !== 'Escape') e.stopPropagation();
  }

  const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

  /**
   * What a step did, in words: "Flew to Mars". Only the arguments a person
   * would say are used; a place ref or layer id is not one of them.
   */
  const LABELS: Record<string, (i: Record<string, unknown>) => string> = {
    describeScene: () => 'Checked the scene',
    listCapabilities: () => 'Found available actions',
    describeCapabilities: () => 'Checked action requirements',
    getOperationResult: () => 'Checked an action result',
    resolve: (i) => `Looked up “${text(i.query) ?? '…'}”`,
    searchPlaces: (i) => `Searched places for “${text(i.query) ?? '…'}”`,
    listActivities: () => 'Listed mission activities',
    getActivity: () => 'Checked activity details',
    getSurfaceData: (i) => `Checked surface datasets on ${text(i.object) ?? 'a body'}`,
    getImagery: (i) => `Checked imagery on ${text(i.object) ?? 'a body'}`,
    select: (i) => `Selected ${text(i.object) ?? 'an object'}`,
    deselect: () => 'Cleared the selection',
    flyTo: (i) => `Flew to ${text(i.object) ?? 'an object'}`,
    jumpTo: (i) => `Jumped to ${text(i.object) ?? 'an object'}`,
    frameObject: (i) => `Framed ${text(i.object) ?? 'the tracked object'}`,
    track: (i) => `Tracked ${text(i.object) ?? 'an object'}`,
    untrack: () => 'Stopped tracking',
    pointAtObject: (i) => `Pointed the camera at ${text(i.object) ?? 'an object'}`,
    clearLookAt: () => 'Stopped pointing the camera',
    gotoPlace: () => 'Went to the place',
    gotoCoordinates: (i) => `Went to coordinates on ${text(i.object) ?? 'a body'}`,
    viewpoint: (i) => `Moved to the ${text(i.name) ?? 'saved'} viewpoint`,
    setFrame: () => 'Changed the camera frame',
    circleCenterRight: (i) => `Swung the view right ${i.degrees ?? ''}°`,
    circleCenterLeft: (i) => `Swung the view left ${i.degrees ?? ''}°`,
    circleCenterUp: (i) => `Swung the view up ${i.degrees ?? ''}°`,
    circleCenterDown: (i) => `Swung the view down ${i.degrees ?? ''}°`,
    composeView: (i) => `Rotated around ${text(i.anchor) ?? 'the tracked object'} to show ${text(i.target) ?? 'the target'}`,
    getViewComposition: () => 'Checked what is in view',
    checkGoal: () => 'Checked the result in the viewer',
    dolly: () => 'Moved the camera',
    stopFlight: () => 'Stopped the flight',
    setTime: () => 'Set the time',
    setTimeRate: () => 'Changed the playback rate',
    setPlaying: (i) => (i.on === false ? 'Paused playback' : 'Started playback'),
    selectActivity: () => 'Selected the activity',
    seekActivity: () => 'Moved the clock to the activity',
    navigateActivity: (i) => `Selected the ${text(i.direction) ?? 'next'} activity`,
    setObjectVisible: (i) => `${i.visible === false ? 'Hid' : 'Showed'} ${text(i.object) ?? 'an object'}`,
    showTrajectory: (i) => `${i.visible === false ? 'Hid' : 'Showed'} the trajectory of ${text(i.object) ?? 'an object'}`,
    showLabel: (i) => `${i.visible === false ? 'Hid' : 'Showed'} the label of ${text(i.object) ?? 'an object'}`,
    setLayer: () => 'Changed a display layer',
    showImagery: (i) => `${i.visible === false ? 'Hid' : 'Showed'} an imagery layer on ${text(i.object) ?? 'a body'}`,
    setImageryOpacity: (i) => `Changed imagery opacity on ${text(i.object) ?? 'a body'}`,
    setImageryInterpolation: (i) => `Changed imagery interpolation on ${text(i.object) ?? 'a body'}`,
    showBodyGrid: (i) => `${i.visible === false ? 'Hid' : 'Showed'} the grid on ${text(i.object) ?? 'a body'}`,
  };

  function stepLabel(step: AskStep): string {
    const input = step.input && typeof step.input === 'object' ? (step.input as Record<string, unknown>) : {};
    if (step.name === 'invokeCapability') {
      const name = typeof input.id === 'string' ? input.id.split('.').at(-1)! : '';
      const args = input.input && typeof input.input === 'object' ? input.input as Record<string, unknown> : {};
      return LABELS[name]?.(args) ?? actionMetadata(step).label;
    }
    return LABELS[step.name]?.(input) ?? actionMetadata(step).label;
  }

  /** The whole raw trace, untruncated: every tool call with its input and full host result, and the model's narration. */
  function trace(turn: AskTurn): string {
    return JSON.stringify({ prompt: turn.prompt, steps: turn.steps.map((s) => ({ tool: s.name, input: s.input, result: s.result })), notes: turn.notes, result: turn.result, stats: turn.stats }, null, 1);
  }
  let copied = $state<number | null>(null);
  async function copyTrace(turn: AskTurn) {
    try { await navigator.clipboard.writeText(trace(turn)); copied = turn.id; } catch { copied = null; }
  }
</script>

{#snippet spans(list: readonly AnswerSpan[])}{#each list as span}{#if span.bold}<strong class="font-semibold text-text-primary">{span.text}</strong>{:else if span.code}<code class="font-mono text-[11px] text-text-primary">{span.text}</code>{:else}{span.text}{/if}{/each}{/snippet}

{#snippet answerBlocks(blocks: readonly AnswerBlock[])}
  {#each blocks as block}
    {#if block.kind === 'details'}
      <p class="text-text-secondary">{@render spans(block.summary)}</p>
      {@render answerBlocks(block.blocks)}
    {:else if block.kind === 'ul'}
      <ul class="flex list-disc flex-col gap-0.5 pl-4">
        {#each block.items as item}<li>{@render spans(item)}</li>{/each}
      </ul>
    {:else}
      <p class="whitespace-pre-wrap">{@render spans(block.spans)}</p>
    {/if}
  {/each}
{/snippet}

<InstrumentPanel key="ask" title="Ask Cosmolabe" initialHeightVh={65} width={toolDef('ask').width} {onClose} fill>
  {#snippet actions()}
    {#if import.meta.env.DEV}
      <span class="ui-meta px-1 text-text-faint" data-ask-mode={ask.toolMode} data-ask-catalog="shared-capability-v1" title="Shared capability catalog: Fixed uses a compact direct schema shortlist; Discovery uses registry tools">{ask.toolMode === 'discovery' ? 'Discovery' : 'Fixed'}</span>
    {/if}
    {#if ask.turns.length > 0}
      <button
        class="ui-meta flex items-center gap-1 rounded px-1.5 py-0.5 text-text-secondary hover:bg-hover hover:text-text-primary"
        onclick={clearAsk}
        title="Forget this conversation"
      >
        <Trash2 size={11} /> Clear
      </button>
    {/if}
  {/snippet}

  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="ask flex min-h-0 flex-1 flex-col" onkeydown={containKeys}>
    {#if ask.turns.length > 0}
    <ol bind:this={transcript} class="ask-log flex flex-col gap-5 px-4 pb-3 pt-4" aria-live="polite">
      {#each ask.turns as turn (turn.id)}
        {#if turn.fresh}
          <li class="ask-divider ui-helper flex items-center gap-2 text-text-faint" role="separator" title={turn.fresh}>
            <span class="h-px flex-1 bg-border"></span>
            <span>Earlier requests aren't remembered</span>
            <span class="h-px flex-1 bg-border"></span>
          </li>
        {/if}
        {@const shown = presentTurn(turn)}
        <li class="ask-turn flex min-w-0 flex-col gap-2.5">
          <p class="ask-copy ask-prompt ml-auto max-w-[90%] self-end rounded-xl rounded-br-sm border border-border bg-surface-3 px-3 py-2 whitespace-pre-wrap text-text-primary">{turn.prompt}</p>
          {#if turn.status === 'running'}
            <p class="ask-status ask-caption flex items-center gap-2 text-text-secondary" role="status">
              {#if !askApproval.pending}<Loader2 size={13} class="animate-spin shrink-0" />{/if}
              {actionStatus(turn, !!askApproval.pending)}
            </p>
          {/if}
          {#if turn.reply}
            <div class="ask-answer ask-copy flex w-full flex-col gap-2 text-text-primary">
              {@render answerBlocks(parseAnswer(turn.reply))}
            </div>
          {/if}
          {#if shown.limitation && turn.status === 'done'}
            <p class="ask-copy ask-limitation text-text-secondary">{shown.limitation}</p>
          {/if}
          {#if shown.viewerUpdate}
            <p class="ask-status ask-caption flex items-center gap-1.5 text-text-secondary"><Check size={12} class="shrink-0 text-accent" />{shown.viewerUpdate}</p>
          {/if}
          {#if endNote(turn, stepLabel)}
            {@const note = endNote(turn, stepLabel)!}
            <p class="ask-status ask-copy {note.tone === 'error' ? 'text-error' : 'text-warning'}" role={note.tone === 'error' ? 'alert' : 'status'}>{note.text}</p>
          {/if}
          {#if turn.steps.length > 0 || turn.result?.facts.length || turn.result?.eventScope || turn.stats}
            <details class="ask-actions">
              <summary class="ask-caption flex cursor-pointer select-none items-center gap-1.5 text-text-secondary hover:text-text-primary">
                <ChevronRight size={12} class="ask-chevron shrink-0" />
                Details
              </summary>
              {#if turn.stats}
                <p class="ask-caption mt-2 text-text-secondary">{turn.stats.rounds} model {turn.stats.rounds === 1 ? 'round' : 'rounds'}{#if turn.stats.rawTokens !== null} · {turn.stats.rawTokens.toLocaleString()} tokens{/if}</p>
              {/if}
              <ul class="mt-1 flex flex-col gap-0.5">
                {#each turn.steps.filter(s => !actionMetadata(s).diagnostic) as step (step.id)}
                  <li class="flex items-start gap-1.5">
                    <span class="mt-0.5 shrink-0">
                      {#if !step.result}<Loader2 size={11} class="animate-spin text-text-muted" />
                      {:else if step.result.receipt?.status === 'partial'}<Ban size={11} class="text-warning" />
                      {:else if step.result.ok}<Check size={11} class="text-success" />
                      {:else if step.result.code === 'superseded' || step.result.code === 'cancelled'}<Ban size={11} class="text-text-muted" />
                      {:else}<X size={11} class="text-error" />{/if}
                    </span>
                    <span class="ui-helper min-w-0 flex-1 whitespace-normal">
                      <span class="text-text-secondary">{stepLabel(step)}</span>
                    </span>
                  </li>
                {/each}
              </ul>
              {#if shown.diagnostics.length}
                <ul class="mt-1 flex flex-col gap-0.5" aria-label="Viewer checks">
                  {#each shown.diagnostics as line}<li class="ui-helper whitespace-normal text-text-faint">{line}</li>{/each}
                </ul>
              {/if}
              {#if turn.result?.eventScope || turn.result?.facts.length}
                <details class="ask-details mt-2">
                  <summary class="ask-caption cursor-pointer text-text-secondary">Source evidence</summary>
                  <pre class="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-all text-xs">{JSON.stringify({ scope: turn.result?.eventScope, facts: turn.result?.facts }, null, 2)}</pre>
                </details>
              {/if}
              {#if turn.steps.length || turn.notes.length}
                <details class="ask-details mt-2">
                  <summary class="ask-caption cursor-pointer text-text-secondary">Action trace</summary>
                  <button class="ask-caption mt-1 rounded px-1.5 py-0.5 text-text-secondary hover:bg-hover hover:text-text-primary" onclick={() => copyTrace(turn)}>{copied === turn.id ? 'Copied full trace' : 'Copy full trace'}</button>
                  {#each turn.steps as step, i (step.id)}
                    <details class="ask-details mt-1">
                      <summary class="ask-caption cursor-pointer text-text-secondary">{i + 1}. {stepLabel(step)}</summary>
                      <pre class="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-all text-xs">{JSON.stringify({ tool: step.name, input: step.input, result: step.result }, null, 2)}</pre>
                    </details>
                  {/each}
                  {#if turn.notes.length}<pre class="mt-1 whitespace-pre-wrap break-words text-xs">{turn.notes.join('\n\n')}</pre>{/if}
                </details>
              {/if}
            </details>
          {/if}
        </li>
      {/each}
    </ol>
    {/if}

    {#if ask.serviceBlocked && ask.turns.at(-1)?.status !== 'error'}<p class="ui-helper mx-3 mb-2 text-warning" role="status">{ask.serviceBlocked}</p>{/if}
    {#if ask.serviceBlocked && ['budget_exhausted', 'cost_budget_exhausted'].includes(ask.turns.at(-1)?.errorCode ?? '')}
      <button class="ask-btn mx-3 mb-2 self-start" onclick={resumeAskService}>Resume after proxy reset</button>
    {/if}
    {#if askApproval.pending}
      {@const approval = approvalPresentation(askApproval.pending, etToUtcString)}
      <div class="mx-3 mb-2 rounded border border-border p-2" role="group" aria-label="Approve Ask action">
        <p class="ui-body">{approval.title}</p>
        <p class="ui-helper whitespace-normal">{approval.description}</p>
        <details class="mt-1"><summary class="ui-helper cursor-pointer">Exact parameters</summary><pre class="max-h-40 overflow-auto whitespace-pre-wrap text-[10px]">{approval.exact}</pre></details>
        <div class="mt-2 flex gap-2">
          <button class="ask-btn" onclick={() => answerAskApproval(true)}>Approve once</button>
          <button class="ask-btn" onclick={() => answerAskApproval(false)}>Decline</button>
        </div>
      </div>
    {/if}

    <div class="shrink-0 px-3 pt-2">
      <button class="inline-flex items-center gap-1.5 rounded bg-surface-3 px-2 py-1.5 text-xs text-text-primary hover:bg-hover"
        title={help ? `${help.categories.join(' · ')}. ${help.authority}` : 'Questions for this scene'} aria-expanded={help !== null} disabled={ask.running}
        onclick={() => { help = help === null ? askHelp() : null; }}>
        Try a question <ChevronDown size={12} class={help !== null ? 'rotate-180' : ''} />
      </button>
      {#if help !== null}
        <div class="mt-2 flex max-h-64 flex-col gap-1.5 overflow-y-auto" aria-label="Scene examples">
          <p class="text-xs text-text-secondary" aria-label="Ask capabilities">{help.categories.join(' · ')}</p>
          {#each help.examples as example}
            <button class="ask-starter flex items-center justify-between gap-3 rounded px-2.5 py-2 text-left text-xs text-text-primary"
              title={example.evidence} aria-label={`Ask: ${example.label}`} disabled={ask.running} onclick={() => chooseExample(example)}>
              <span>{example.label}</span><Send size={14} class="shrink-0 text-accent" />
            </button>
          {:else}
            <p class="ui-helper">Select an object for suggestions.</p>
          {/each}
        </div>
      {/if}
    </div>

    <div class="flex shrink-0 items-end gap-2 px-3 pb-3 pt-2">
      <textarea
        bind:this={composer}
        bind:value={prompt}
        onkeydown={onKeydown}
        rows="2"
        placeholder="Ask Cosmolabe…"
        aria-label="Request"
        title="A model interprets the request; the viewer's catalog and data remain the source of truth."
        class="ui-control min-w-0 flex-1 resize-y rounded border border-border bg-surface-3 px-1.5 py-1 text-text-primary outline-none focus-visible:border-accent"
      ></textarea>
      {#if ask.running}
        <button class="ask-btn" onclick={stopAsk} aria-label="Stop request" title="Stop: a flight in progress stops where it is">
          <Square size={11} /> Stop
        </button>
      {:else}
        <button class="ask-btn" onclick={send} disabled={prompt.trim() === '' || !!ask.serviceBlocked} aria-label="Send request" title="Send (Enter)">
          <CornerDownLeft size={12} />
        </button>
      {/if}
    </div>
  </div>
</InstrumentPanel>

<style>
  /* The log takes the room there is: it grows with the conversation up to the
     panel's height, then scrolls, and the input stays at the bottom. */
  .ask-log {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
  }
  .ask-copy {
    font-size: 14px;
    line-height: 1.55;
    overflow-wrap: anywhere;
  }
  .ask-caption {
    font-size: 12px;
    line-height: 1.45;
    overflow-wrap: anywhere;
  }
  .ask-starter { background: color-mix(in srgb, var(--color-accent) 16%, var(--color-surface-3)); }
  .ask-starter:hover { background: color-mix(in srgb, var(--color-accent) 28%, var(--color-surface-3)); }
  .ask-starter:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 2px; }
  .ask-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 4px;
    border-radius: 4px;
    border: 1px solid var(--color-border);
    background: var(--color-surface-3);
    padding: 5px 8px;
    font-size: 11px;
    color: var(--color-text-primary);
    transition: background-color 120ms;
  }
  .ask-btn:hover:not(:disabled) { background: var(--color-hover); }
  .ask-btn:disabled { cursor: not-allowed; opacity: 0.5; }
  .ask-divider { font-size: 10px; }
  .ask-actions > summary :global(.ask-chevron) { transition: transform 120ms; }
  .ask-actions[open] > summary :global(.ask-chevron) { transform: rotate(90deg); }
  /* Disclosures are keyboard-operable, so they show where focus is. */
  .ask-actions > summary:focus-visible,
  .ask-details > summary:focus-visible {
    outline: 1px solid var(--color-accent);
    outline-offset: 2px;
    border-radius: 2px;
  }
</style>
