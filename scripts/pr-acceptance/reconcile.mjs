/**
 * Bring GitHub in line with the current facts. Events only say where to look:
 * every run reads everything again, so events may repeat, race or be missed.
 */
import { readFileSync } from 'node:fs';
import { hasAssessment, parseBaseline } from './baseline.mjs';
import { readAttestations } from './attestations.mjs';
import { evaluate } from './evaluate.mjs';
import {
  asPublisher, collectPullRequest, declaredBlockers, newestStatus, openPullRequests, passesFrom, sharingHead, writeComment, writeStatus,
} from './github.mjs';
import { closingReferences, isCovered, parsePullRequest } from './pull-request.mjs';
import { BASELINE_MARKER, renderBaseline, renderError, renderReport, renderShared, renderUncovered, RECHECKING, REPORT_MARKER } from './report.mjs';

const MAX_PASSES = 4;
/** The sweep that only looks at PRs that pass. Any other schedule looks at all of them. */
export const PASSING_SWEEP = '41 * * * *';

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
  const { PR_ACCEPTANCE_APP_ID: appId, PR_ACCEPTANCE_APP_KEY: key } = env;
  if (Boolean(appId) !== Boolean(key)) throw new Error('PR_ACCEPTANCE_APP_ID and PR_ACCEPTANCE_APP_KEY must be set together');
  if (mode === 'enforce' && !appId) throw new Error('PR_ACCEPTANCE_MODE is enforce, but no publisher App is set up, so any workflow could post a pass');
  return { policy, mode, firstPr: first ? Number(first) : null, app: appId ? { appId, key } : null };
}

/** Replace whatever this head's status says with "could not check". */
export async function reportFailure(client, number, error, mode, head) {
  const sha = head ?? (await client.get(`/pulls/${number}`)).head.sha;
  try {
    await writeStatus(client, { number, head: sha }, renderError(error, mode));
  } catch (refused) {
    throw new Error(`${error.message}. The status could not be replaced either (${refused.message}). ${standing([number])}`);
  }
}

/** What the maintainer has to know when a pass could not be taken back. */
const standing = (numbers) => `An earlier pass may still count on ${numbers.map((n) => `#${n}`).join(', ')}: do not merge ${numbers.length === 1 ? 'it' : 'them'} until a PR acceptance run succeeds.`;

/**
 * The settings, and a client that publishes as the App. A problem is returned and
 * not thrown, with the App still in use if its key works, because only the App
 * can take back a pass that it published.
 */
export async function connect(client, env = process.env) {
  const { PR_ACCEPTANCE_APP_ID: appId, PR_ACCEPTANCE_APP_KEY: key } = env;
  let settings = null;
  let problem = null;
  try {
    settings = loadSettings(env);
  } catch (error) { problem = error; }
  if (appId && key) {
    try {
      return { client: await asPublisher(client, { appId, key }), settings, problem };
    } catch (error) { problem ??= new Error(`The publisher App cannot be used: ${error.message}`); }
  }
  return { client, settings, problem };
}

/**
 * The gate cannot run. Replace the status of these PRs, and return what to tell
 * the maintainer. Without the App, its own earlier passes stay: Actions can only
 * add a status of its own, which a ruleset that expects the App ignores.
 */
export async function withdrawPasses(client, numbers, problem) {
  const left = [];
  for (const number of numbers) {
    try {
      const { head } = await client.get(`/pulls/${number}`);
      await reportFailure(client, number, problem, 'enforce', head.sha);
      const passes = client.publisher.bearer ? [] : await passesFrom(client, head.sha);
      if (passes.length) left.push(number);
    } catch { left.push(number); }
  }
  return left.length ? `${problem.message}. ${standing(left)}` : problem.message;
}

/** Whether the publisher's own result, or one that another publisher put on top of it, is a pass. */
const mayPass = async (client, head) => (await newestStatus(client, head))?.state === 'success'
  || (await passesFrom(client, head)).includes(client.publisher.login);

/**
 * Bring one PR's status and report up to date.
 *
 * `withdraw` takes back an earlier pass before anything is read, so that what
 * stands while this runs, or after it dies, is not a pass.
 */
export async function reconcilePullRequest(client, number, settings, { branch = 'main', withdraw = true } = {}) {
  const { policy, mode, firstPr } = settings;
  let result = { number, writes: 0, state: 'skipped' };
  let withdrawn = null;
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    const pr = await client.get(`/pulls/${number}`);
    const head = pr.head.sha;
    if (pr.state !== 'open' || pr.base.ref !== branch) return result;
    const covered = isCovered(pr, firstPr);
    if (!covered && mode !== 'enforce') return { ...result, state: 'not covered' };
    let wrote = false;
    let failure = null;
    try {
      if (covered && withdraw && mode === 'enforce' && withdrawn !== head && await mayPass(client, head)) {
        await writeStatus(client, { number, head }, RECHECKING);
      }
      withdrawn = head;
      let outcome;
      let url;
      let sharing;
      if (covered) {
        const facts = await collectPullRequest(client, number, policy);
        // The head moved since it was read. Its new status starts empty.
        if (facts.pr.head.sha !== head) continue;
        const decision = evaluate(facts, policy);
        const report = renderReport(decision, { mode, repository: client.repository, branch });
        result = { ...result, state: decision.state, decision };
        // The status decides; a comment that cannot be posted must not change it.
        try {
          ({ wrote, url } = await writeComment(client, number, facts.prComments, REPORT_MARKER, report.summary));
        } catch (error) { failure = error; }
        outcome = report;
        sharing = facts.sameHead;
      } else {
        const others = sharingHead(pr, await openPullRequests(client, branch));
        outcome = renderUncovered(firstPr);
        result = { ...result, state: 'not covered' };
        sharing = others.some((other) => isCovered(other, firstPr)) ? others.map((other) => other.number) : [];
      }
      // A status belongs to a commit. PRs that share one must agree on it, or the
      // one that is checked last would decide for the others.
      if (sharing.length) {
        const all = [number, ...sharing].sort((a, b) => a - b);
        outcome = renderShared(all, mode);
        url = `https://github.com/${client.repository}/pull/${all[0]}`;
      }
      wrote = await writeStatus(client, { number, head, url }, outcome) || wrote;
    } catch (error) {
      // Never leave an earlier pass standing on facts that could not be read.
      await reportFailure(client, number, error, mode, head);
      throw error;
    }
    if (failure) throw failure;
    if (!wrote) return result;
    // Something may have changed, or another run may have written, between the
    // read and the write. Look again until a pass has nothing to write.
    result = { ...result, writes: result.writes + 1 };
  }
  return result;
}

/**
 * Look back at a PR that was just merged. GitHub cannot check a PR and merge it
 * in one step here, so a last-second edit is caught afterwards, in the open.
 */
export async function auditMerge(client, number, settings, branch = 'main') {
  const pr = await client.get(`/pulls/${number}`);
  if (settings.mode !== 'enforce' || !pr.merged_at || pr.base.ref !== branch || !isCovered(pr, settings.firstPr)) return 'not audited';
  const facts = await collectPullRequest(client, number, settings.policy);
  const decision = evaluate(facts, settings.policy, { merged: true });
  if (decision.state === 'ready') return 'merged with a valid acceptance';
  const report = renderReport(decision, { ...settings, repository: client.repository, branch, merged: true });
  await writeComment(client, number, facts.prComments, REPORT_MARKER, report.summary);
  throw new Error(`merged without a valid acceptance (${report.title})`);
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

/** Which open PRs and issues an event can affect, and which merged PRs to audit. */
export async function targetsFor(client, eventName, payload, branch = 'main') {
  const open = await openPullRequests(client, branch);
  const numbers = (prs) => prs.map(({ number }) => number);
  const linked = (issues) => numbers(open.filter((pr) => issues.some((number) => linkedTo(pr, number, client.repository))));
  const found = (prs, { issues = [], merged = [] } = {}) => ({ prs: [...new Set(prs)], issues, merged });
  switch (eventName) {
    case 'issue_comment': {
      const { number, pull_request: isPr } = payload.issue;
      return isPr ? found([number]) : found(linked([number]), { issues: [number] });
    }
    case 'issues': {
      const { number } = payload.issue;
      if (!['closed', 'reopened'].includes(payload.action)) return found(linked([number]), { issues: [number] });
      // Its state also matters to the issues it blocks, linked or only declared, and to its parent.
      const related = [number, ...numbers(await client.list(`/issues/${number}/dependencies/blocking`))];
      const parent = await client.get(`/issues/${number}/parent`).catch((error) => {
        if (/HTTP 404/.test(error.message)) return null;
        throw error;
      });
      if (parent) related.push(parent.number);
      const implemented = [...new Set(open.map((pr) => parsePullRequest(pr.body).issue).filter(Boolean))];
      for (const n of implemented) {
        const issue = await client.get(`/issues/${n}`).catch(() => null);
        if (issue && declaredBlockers(issue).includes(number)) related.push(n);
      }
      return found(linked(related), { issues: [number] });
    }
    case 'workflow_run': {
      // The wake-up names the head it replaced, whose other PRs may now be free.
      // A PR controls that text, so it can only add a commit to look at.
      const heads = [payload.workflow_run.head_sha, ...(payload.workflow_run.display_title?.match(/\b[0-9a-f]{40}\b/g) ?? [])];
      return found(numbers(open.filter((pr) => heads.includes(pr.head.sha))));
    }
    case 'push': return found([], {
      merged: numbers((await client.list(`/commits/${payload.after}/pulls`)).filter((pr) => pr.merged_at && pr.base.ref === branch)),
    });
    case 'workflow_dispatch': {
      const number = payload.inputs?.pr_number;
      if (number && !/^[1-9]\d*$/.test(number)) throw new Error('pr_number must be a PR number');
      return found(number ? [Number(number)] : numbers(open));
    }
    case 'schedule': {
      if (payload.schedule !== PASSING_SWEEP) return found(numbers(open));
      const passing = [];
      for (const pr of open) if (await mayPass(client, pr.head.sha)) passing.push(pr);
      return found(numbers(passing));
    }
    default: throw new Error(`Unexpected event ${eventName}`);
  }
}
