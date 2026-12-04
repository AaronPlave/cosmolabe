import type { AskTurn } from './ask.svelte';

interface TurnPresentation {
  readonly viewerUpdate: string | null;
  readonly limitation: string | null;
  readonly diagnostics: readonly string[];
}

export function plainFailure(slot: string, detail: string): string {
  const [kind, name] = slot.split(':');
  switch (kind) {
    case 'view': return `${name} is not in view (${detail})`;
    case 'legible': return `${name} is too small to make out`;
    case 'range': return `${name} is not at the requested distance (${detail})`;
    case 'clock': return `The clock is not at the requested time (${detail})`;
    case 'playing': return `Playback did not stay ${detail.includes('paused') ? 'running' : 'paused'}`;
    case 'event': return `The result shown is not the one asked for (${detail})`;
    case 'eventEpoch': return 'The clock is not at the selected result';
    case 'eventFramed': return /not drawn/.test(detail) ? `Shown at the right time, but ${detail.split(', ').filter(d => /not drawn/.test(d)).join(', ')}` : `The result's objects are not both in view (${detail})`;
    case 'eventDrawn': return 'The selected result is not drawn yet';
    case 'eventRun': return `The search did not run as asked (${detail})`;
    case 'tracked': return `The camera is ${detail}, not following the requested object`;
    case 'selected': return `The selection is wrong: ${detail}`;
    default: return detail;
  }
}

export function presentTurn(turn: AskTurn): TurnPresentation {
  const r = turn.result;
  if (turn.status === 'running' || !r) return { viewerUpdate: null, limitation: null, diagnostics: [] };
  const checks = r.report?.checks ?? [];
  const diagnostics = [
    ...checks.map(c => `${c.slot}: ${c.ok === null ? 'unobserved' : c.ok ? 'ok' : 'unmet'} · ${c.detail}`),
    ...r.unobservable.map(u => `Not observable · ${u}`),
    ...r.changes,
    ...(r.escalated ? [`Answered by the escalation model: ${r.escalated}`] : []),
    ...r.answerIssues.map(i => `Answer contradicted facts · ${i}`),
  ];

  const scope = r.eventScope;
  if (scope && scope.status !== 'matched') return { viewerUpdate: null, limitation: null, diagnostics };

  const selected = checks.some(c => c.slot === 'event' && c.ok);
  const atEpoch = checks.some(c => c.slot === 'clock' && c.ok);
  const paused = checks.some(c => c.slot === 'playing' && c.ok && c.detail === 'paused');
  const resultShown = scope ? scope.result.selectedAtEpoch : selected && atEpoch && paused;
  const viewerUpdate = turn.status === 'done' && resultShown ? 'Viewer paused at the result'
    : turn.status === 'done' && r.status === 'verified' && !scope ? 'Viewer updated' : null;

  const failed = checks.find(c => c.ok === false && !c.soft);
  const incomplete = checks.find(c => c.ok === false && c.soft);
  const scopeNavigation = scope?.intent.present && !resultShown ? 'The viewer could not confirm navigation to this result.' : null;
  const limitation = scopeNavigation ?? (failed ? plainFailure(failed.slot, failed.detail)
    : incomplete ? plainFailure(incomplete.slot, incomplete.detail) : null);

  return { viewerUpdate, limitation, diagnostics };
}
