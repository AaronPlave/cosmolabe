/** Turn a decision into the commit status and the one report comment. */
export const REPORT_MARKER = '<!-- pr-acceptance:report -->';
export const BASELINE_MARKER = '<!-- pr-acceptance:baseline -->';
const GUIDE = 'docs/development-workflow.md';
const LIMIT = 60000;

// A report repeats text from issues and PRs. It must not notify anyone.
const quiet = (text) => text.replace(/@(?=[A-Za-z0-9])/g, '@\u200b');
const line = ({ message, fix, code }) => `- ${message}${fix ? ` ${fix}` : ''} (\`${code}\`)`;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function reviewForm({ head, target, baseline }) {
  const lines = [`/acceptance review <accept or changes> ${head}${target ? ` ${target}` : ''}`];
  if (baseline) lines.push(`Criteria: ${baseline.criteria.map(({ id }) => `${id} <result>`).join(', ')}`);
  lines.push('Blockers: <None, or what must change>', 'Evidence gaps: <None, or what could not be checked>', 'Human test: <the few steps left for a person>');
  return ['```text', ...lines, '```'];
}

export function renderReport(decision, { mode, repository, branch }) {
  const { findings, waived, notices, review, state } = decision;
  const blocks = findings.filter(({ level }) => level === 'block');
  const waits = findings.filter(({ level }) => level === 'wait');
  const counts = [blocks.length && `${blocks.length} to fix`, waits.length && `${waits.length} waiting`].filter(Boolean).join(', ');
  const title = state === 'ready' ? 'Ready for the maintainer to accept' : counts;
  const out = [`**PR acceptance: ${title}**`];
  if (mode === 'advisory') out.push('', 'Advisory: this does not stop a merge yet.');
  if (blocks.length) out.push('', '**To fix**', '', ...blocks.map(line));
  if (waits.length) out.push('', '**Waiting for**', '', ...waits.map(line));
  if (waived.length) {
    out.push('', '**Exceptions given by the maintainer**', '',
      ...waived.map((item) => `- ${item.message} ${item.by}: "${item.reason}" ${item.url} (\`${item.code}\`)`));
  }
  if (notices.length) out.push('', '**Notes**', '', ...notices.map((note) => `- ${note}`));
  if (review) out.push('', `Reviewed by ${review.by.name} on this head: ${review.url}`);
  if (findings.some(({ code }) => /^review\.(?:missing|stale|independent|criteria|incomplete|changes)$/.test(code))) {
    out.push('', 'To review, post a new comment with this form filled in:', '', ...reviewForm(decision));
  }
  if (decision.canWaive.length) {
    out.push('', `The maintainer can allow an exception for this head only: \`/acceptance except ${decision.canWaive[0]} ${decision.head} <reason>\``);
  }
  out.push('', `Head \`${decision.head}\`${decision.baseline ? `, baseline \`${decision.baseline.digest}\` of #${decision.issue}, review target \`${decision.target}\`` : ''}. This checks structure, freshness and who signed, not whether the evidence is right. [How it works](https://github.com/${repository}/blob/${branch}/${GUIDE})`);
  let summary = quiet(out.join('\n'));
  if (summary.length > LIMIT) summary = `${summary.slice(0, LIMIT)}\n\n(cut here)`;
  return {
    title: mode === 'advisory' && state !== 'ready' ? `Advisory: ${title}` : title,
    summary,
    // Advisory never shows a red cross, and never a green tick that was not earned.
    state: state === 'ready' ? 'success' : state === 'waiting' || mode === 'advisory' ? 'pending' : 'failure',
  };
}

export const renderUncovered = (firstPr) => ({
  title: `Not covered: opened before the check started at #${firstPr}`, state: 'success',
});

export const renderError = (error, mode) => ({
  title: `Could not check this PR: ${String(error.message ?? error)}`, state: mode === 'advisory' ? 'pending' : 'error',
});

export function renderBaseline(baseline, approved) {
  const out = [];
  if (baseline.problems.length) {
    out.push('**Acceptance baseline: not ready to approve**', '', ...baseline.problems.map(({ message }) => `- ${message}`));
  } else if (approved) out.push(`**Acceptance baseline approved:** ${approved.url}`);
  else {
    out.push('**Acceptance baseline: ready for the maintainer to approve**', '',
      `It has ${plural(baseline.criteria.length, 'criterion').replace('criterions', 'criteria')}. To agree to this outcome, scope, acceptance and assessment, post:`, '',
      '```text', `/acceptance approve ${baseline.digest}`,
      ...(baseline.directionRequired ? [`/acceptance approve-direction ${baseline.digest}`] : []), '```');
  }
  out.push('', `Baseline \`${baseline.digest}\`. Editing any of those sections gives a new value and needs a new approval.`);
  return quiet(out.join('\n'));
}
