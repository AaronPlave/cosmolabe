/**
 * Bring GitHub in line with the current facts. Events only say where to look:
 * every run reads everything again, so events may repeat, race or be missed.
 */
import { readFileSync } from 'node:fs';
import { hasAssessment, parseBaseline } from './baseline.mjs';
import { readAttestations } from './attestations.mjs';
import { evaluate } from './evaluate.mjs';
import { collectPullRequest, writeComment, writeStatus } from './github.mjs';
import { closingReferences, isCovered, parsePullRequest } from './pull-request.mjs';
import { BASELINE_MARKER, renderBaseline, renderError, renderReport, renderUncovered, REPORT_MARKER } from './report.mjs';

const MAX_PASSES = 4;

/** Policy comes from the checked-out default branch; the switch from repository variables. */
export function loadSettings(env = process.env, file = new URL('../../.github/pr-acceptance.json', import.meta.url)) {
  const policy = JSON.parse(readFileSync(file, 'utf8'));
  for (const key of ['maintainers', 'agentAccounts', 'agents', 'protectedPaths']) {
    if (!Array.isArray(policy[key]) || !policy[key].length) throw new Error(`pr-acceptance.json: ${key} must be a list with entries`);
  }
  const mode = env.PR_ACCEPTANCE_MODE || 'advisory';
  if (!['off', 'advisory', 'enforce'].includes(mode)) throw new Error('PR_ACCEPTANCE_MODE must be off, advisory or enforce');
  const first = env.PR_ACCEPTANCE_FIRST_PR || '';
  if (first && !/^[1-9]\d*$/.test(first)) throw new Error('PR_ACCEPTANCE_FIRST_PR must be a PR number');
  if (mode === 'enforce' && !first) throw new Error('PR_ACCEPTANCE_MODE is enforce, but PR_ACCEPTANCE_FIRST_PR does not say where enforcement starts');
  return { policy, mode, firstPr: first ? Number(first) : null };
}

/** Replace whatever this head's status says with "could not check". */
export async function reportFailure(client, number, error, mode) {
  const { head } = await client.get(`/pulls/${number}`);
  await writeStatus(client, { number, head: head.sha }, renderError(error, mode));
}

export async function reconcilePullRequest(client, number, settings, branch = 'main') {
  const { policy, mode, firstPr } = settings;
  let result = { number, writes: 0, state: 'skipped' };
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    const pr = await client.get(`/pulls/${number}`);
    if (pr.state !== 'open' || pr.base.ref !== branch) return result;
    if (!isCovered(pr, firstPr)) {
      if (mode === 'enforce') await writeStatus(client, { number, head: pr.head.sha }, renderUncovered(firstPr));
      return { ...result, state: 'not covered' };
    }
    let decision;
    let facts;
    try {
      facts = await collectPullRequest(client, number, policy);
      decision = evaluate(facts, policy);
    } catch (error) {
      // Never leave an earlier pass standing on facts that could not be read.
      await reportFailure(client, number, error, mode);
      throw error;
    }
    const report = renderReport(decision, { mode, repository: client.repository, branch });
    // The status decides; a comment that cannot be posted must not change it.
    let comment = { wrote: false };
    let failure = null;
    try {
      comment = await writeComment(client, number, facts.prComments, REPORT_MARKER, report.summary);
    } catch (error) { failure = error; }
    const wrote = await writeStatus(client, { number, head: decision.head, url: comment.url }, report);
    if (failure) throw failure;
    result = { ...result, state: decision.state, decision };
    if (!wrote && !comment.wrote) return result;
    // Something may have changed, or another run may have written, between the
    // read and the write. Look again until a pass has nothing to write.
    result = { ...result, writes: result.writes + 1 };
  }
  return result;
}

/** Tell the maintainer on an assessed issue what there is to approve. */
export async function reconcileIssue(client, number, settings) {
  const issue = await client.get(`/issues/${number}`);
  if (issue.pull_request || issue.state !== 'open' || settings.mode === 'off' || !hasAssessment(issue)) return false;
  const comments = await client.list(`/issues/${number}/comments`);
  const baseline = parseBaseline(issue);
  const approval = readAttestations(comments, settings.policy).accepted.findLast(({ verb }) => verb === 'approve');
  const { wrote } = await writeComment(client, number, comments, BASELINE_MARKER,
    renderBaseline(baseline, approval?.baseline === baseline.digest ? approval : null));
  return wrote;
}

const linkedTo = (pr, number, repository) => parsePullRequest(pr.body).issue === number
  || closingReferences(pr.body, repository).includes(number);

/** Which PRs and issues an event can affect. */
export async function targetsFor(client, eventName, payload, branch = 'main') {
  const open = () => client.list(`/pulls?state=open&base=${encodeURIComponent(branch)}`);
  const all = async () => (await open()).map(({ number }) => number);
  const linked = async (numbers) => (await open()).filter((pr) => numbers.some((number) => linkedTo(pr, number, client.repository))).map((pr) => pr.number);
  switch (eventName) {
    case 'pull_request_target': {
      const { number, head } = payload.pull_request;
      if (payload.action !== 'closed') return { prs: [number], issues: [] };
      // Another PR on the same head was blocked by this one.
      return { prs: (await open()).filter((pr) => pr.head.sha === head.sha && pr.number !== number).map((pr) => pr.number), issues: [] };
    }
    case 'issue_comment': return payload.issue.pull_request
      ? { prs: [payload.issue.number], issues: [] }
      : { prs: await linked([payload.issue.number]), issues: [payload.issue.number] };
    case 'issues': {
      const { number } = payload.issue;
      const related = [number];
      if (['closed', 'reopened'].includes(payload.action)) {
        // Its state also matters to the issues it blocks and to its parent.
        related.push(...(await client.list(`/issues/${number}/dependencies/blocking`)).map((issue) => issue.number));
        const parent = await client.get(`/issues/${number}/parent`).catch((error) => {
          if (/HTTP 404/.test(error.message)) return null;
          throw error;
        });
        if (parent) related.push(parent.number);
      }
      return { prs: await linked(related), issues: [number] };
    }
    case 'workflow_run': return { prs: (await open()).filter((pr) => pr.head.sha === payload.workflow_run.head_sha).map((pr) => pr.number), issues: [] };
    case 'workflow_dispatch': {
      const number = payload.inputs?.pr_number;
      if (number && !/^[1-9]\d*$/.test(number)) throw new Error('pr_number must be a PR number');
      return { prs: number ? [Number(number)] : await all(), issues: [] };
    }
    case 'schedule': return { prs: await all(), issues: [] };
    default: throw new Error(`Unexpected event ${eventName}`);
  }
}
