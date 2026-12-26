/** Read the facts from GitHub, completely or not at all, and write the result. */
import { createSign } from 'node:crypto';
import { parseIssueRelationships } from '../ingest-issue-relationships.mjs';
import { closingReferences, parsePullRequest } from './pull-request.mjs';
import { latestRuns } from './ci.mjs';

export const CHECK_NAME = 'PR acceptance';
const MAX_CLOSING = 20;
const API = 'https://api.github.com';
const ACTIONS_BOT = 'github-actions[bot]';
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

export function createClient({ token, repository, fetch = globalThis.fetch, pause = wait }) {
  const base = `${API}/repos/${repository}`;
  async function request(method, path, body, { root = base, bearer = token } = {}) {
    for (let attempt = 1; ; attempt += 1) {
      let response;
      try {
        response = await fetch(root + path, {
          method,
          headers: {
            Accept: 'application/vnd.github+json', Authorization: `Bearer ${bearer}`,
            'X-GitHub-Api-Version': '2022-11-28', ...(body && { 'Content-Type': 'application/json' }),
          },
          ...(body && { body: JSON.stringify(body) }),
        });
      } catch (error) {
        if (method !== 'GET' || attempt === 3) throw new Error(`${method} ${path}: ${error.cause?.message ?? error.message}`);
        await pause(attempt * 1000);
        continue;
      }
      if (response.ok) return response.status === 204 ? null : response.json();
      const retry = response.status === 429 || response.status >= 500;
      if (!retry || method !== 'GET' || attempt === 3) {
        throw new Error(`${method} ${path}: HTTP ${response.status} ${(await response.text()).slice(0, 200)}`);
      }
      await pause(attempt * 1000);
    }
  }
  /** Every page of a collection. `key` names the array in a wrapped response. */
  async function list(path, key) {
    const all = [];
    for (let page = 1; ; page += 1) {
      const data = await request('GET', `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
      const batch = key ? data?.[key] : data;
      if (!Array.isArray(batch)) throw new Error(`GET ${path}: expected a list`);
      all.push(...batch);
      if (batch.length < 100) {
        if (key && data.total_count > all.length) throw new Error(`GET ${path}: got ${all.length} of ${data.total_count}`);
        return all;
      }
    }
  }
  /** Issues linked to a PR by hand or by its text. REST does not list them. */
  async function closingIssues(number) {
    const [owner, name] = repository.split('/');
    const query = `query($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) { pullRequest(number: $number) {
        closingIssuesReferences(first: 100) { totalCount nodes { number repository { nameWithOwner } } } } } }`;
    const { data } = await request('POST', '/graphql', { query, variables: { owner, name, number } }, { root: API });
    const links = data?.repository?.pullRequest?.closingIssuesReferences;
    if (!links) throw new Error('GraphQL: no linked issues in the response');
    return links.totalCount > 100 ? Array(links.totalCount).fill(0)
      : links.nodes.filter((node) => node.repository.nameWithOwner.toLowerCase() === repository.toLowerCase()).map((node) => node.number);
  }
  return { repository, closingIssues, publisher: { login: ACTIONS_BOT }, get: (path) => request('GET', path), request, list };
}

/**
 * Publish statuses as a GitHub App instead of as Actions. Any workflow in the
 * repository can post a status as Actions; only the holder of this key can post
 * one as the App, and branch rules can insist on the App.
 */
export async function asPublisher(client, { appId, key, now = Date.now() }) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const seconds = Math.floor(now / 1000);
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: seconds - 60, exp: seconds + 540, iss: appId })}`;
  const bearer = `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(key).toString('base64url')}`;
  const app = await client.request('GET', '/app', undefined, { root: API, bearer });
  const installation = await client.request('GET', '/installation', undefined, { bearer });
  const { token } = await client.request('POST', `/app/installations/${installation.id}/access_tokens`,
    { repositories: [client.repository.split('/')[1]], permissions: { statuses: 'write' } }, { root: API, bearer });
  return { ...client, publisher: { login: `${app.slug}[bot]`, bearer: token, app, installation } };
}

export function declaredBlockers(issue) {
  try {
    return parseIssueRelationships(issue.body, issue.number).blockedBy;
  } catch {
    return []; // A missing or malformed section is reported as a problem of the baseline.
  }
}

export const openPullRequests = (client, branch) => client.list(`/pulls?state=open&base=${encodeURIComponent(branch)}`);
export const sharingHead = (pr, open) => open.filter((other) => other.number !== pr.number && other.head.sha === pr.head.sha);

/** `lenient` is for a dry run with a token that cannot use GraphQL. */
export async function collectPullRequest(client, number, policy, { lenient = false } = {}) {
  const [pr, prIssue] = await Promise.all([client.get(`/pulls/${number}`), client.get(`/issues/${number}`)]);
  const head = pr.head.sha;
  let linksUnread = false;
  const [files, commits, prComments, reviews, runs, openPrs, linked] = await Promise.all([
    client.list(`/pulls/${number}/files`),
    client.list(`/pulls/${number}/commits`),
    client.list(`/issues/${number}/comments`),
    client.list(`/pulls/${number}/reviews`),
    client.list(`/actions/runs?head_sha=${head}&event=pull_request`, 'workflow_runs'),
    openPullRequests(client, pr.base.ref),
    client.closingIssues(number).catch((error) => {
      if (!lenient) throw error;
      linksUnread = true;
      return [];
    }),
  ]);
  // GitHub stops listing at 3000 files and 250 commits.
  if (files.length !== pr.changed_files) throw new Error(`Read ${files.length} of ${pr.changed_files} changed files`);
  if (commits.length !== pr.commits) throw new Error(`Read ${commits.length} of ${pr.commits} commits`);

  const run = latestRuns(runs, head).get(policy.ci.workflow);
  const jobs = run ? await client.list(`/actions/runs/${run.id}/jobs?filter=latest`, 'jobs') : [];

  const work = parsePullRequest(pr.body);
  const optional = async (path) => {
    try {
      return await client.get(path);
    } catch (error) {
      if (/HTTP (?:404|410)/.test(error.message)) return null;
      throw error;
    }
  };
  const issue = work.issue ? await optional(`/issues/${work.issue}`) : null;
  const [issueComments, linkedBlockers] = issue && !issue.pull_request ? await Promise.all([
    client.list(`/issues/${work.issue}/comments`),
    client.list(`/issues/${work.issue}/dependencies/blocked_by`),
  ]) : [[], []];

  // The issue's text is linked in the sidebar by a separate workflow, which may
  // not have run or may have failed. Either place is enough to declare a blocker.
  const blockers = linkedBlockers.map((entry) => ({ number: entry.number, state: entry.state, native: true }));
  for (const n of declaredBlockers(issue)) {
    if (blockers.some((entry) => entry.number === n)) continue;
    blockers.push({ number: n, state: (await optional(`/issues/${n}`))?.state ?? 'unknown', native: false });
  }

  const closing = [...new Set([
    ...linked,
    ...closingReferences(pr.body, client.repository),
    ...[pr.title, ...commits.map(({ commit }) => commit.message)].flatMap((text) => closingReferences(text, client.repository, { markdown: false })),
  ])].sort((a, b) => a - b);
  // Each one costs requests, and the PR's text decides how many there are.
  const tooManyClosing = closing.length > MAX_CLOSING ? closing.length : 0;
  const closedIssues = tooManyClosing ? [] : (await Promise.all(closing.map(async (n) => {
    const entry = n === issue?.number ? issue : await optional(`/issues/${n}`);
    if (!entry || entry.pull_request || entry.state !== 'open') return null;
    return { issue: entry, comments: n === issue?.number ? issueComments : await client.list(`/issues/${n}/comments`) };
  }))).filter(Boolean);

  return {
    pr: { ...pr, labels: prIssue.labels }, prIssue, issue, issueComments, blockers, closing, closedIssues, tooManyClosing, linksUnread,
    prComments, reviews, commits, files, runs, jobs,
    sameHead: sharingHead(pr, openPrs).map((other) => other.number),
  };
}

const listStatuses = async (client, head) => (await client.list(`/commits/${head}/statuses`))
  .filter(({ context }) => context === CHECK_NAME);
export const newestStatus = async (client, head) => (await listStatuses(client, head))[0] ?? null;

/**
 * Who may still have a pass on this commit. A ruleset that expects one source
 * need not care what another source said later, so the newest status of each
 * publisher is looked at, and not only the newest of all.
 */
export async function passesFrom(client, head) {
  const newest = new Map();
  for (const status of await listStatuses(client, head)) {
    const login = status.creator?.login ?? null;
    if (!newest.has(login)) newest.set(login, status);
  }
  return [...newest].filter(([, { state }]) => state === 'success').map(([login]) => login);
}

/**
 * Set the commit status that branch rules require. Returns whether it wrote.
 *
 * This is a status and not a check run because a workflow token may no longer
 * change the conclusion of an existing Actions check run. The newest status for
 * a context is the one shown, so a rival's is simply replaced. A pass from the
 * publisher App can only be replaced by the App: see `passesFrom`.
 */
export async function writeStatus(client, { number, head, url }, result) {
  const flat = result.title.replace(/\s+/g, ' ');
  const body = {
    context: CHECK_NAME, state: result.state,
    description: flat.length > 140 ? `${flat.slice(0, 139)}…` : flat,
    target_url: url ?? `https://github.com/${client.repository}/pull/${number}`,
  };
  // Not being able to read the old status is no reason to leave it standing.
  const newest = await newestStatus(client, head).catch(() => null);
  if (newest?.creator?.login === client.publisher.login && newest.state === body.state
    && newest.description === body.description && newest.target_url === body.target_url) return false;
  await client.request('POST', `/statuses/${head}`, body, { bearer: client.publisher.bearer });
  return true;
}

/** Keep one bot comment current. An update notifies nobody. */
export async function writeComment(client, number, comments, marker, text) {
  const body = `${marker}\n${text}`;
  const [mine, ...extra] = comments.filter((comment) => comment.user?.login === ACTIONS_BOT && comment.body?.startsWith(marker));
  // Two first runs can each post one.
  for (const { id } of extra) await client.request('DELETE', `/issues/comments/${id}`);
  if (mine?.body.replace(/\r\n/g, '\n').trim() === body.trim()) return { wrote: extra.length > 0, url: mine.html_url };
  const { html_url: url } = mine
    ? await client.request('PATCH', `/issues/comments/${mine.id}`, { body })
    : await client.request('POST', `/issues/${number}/comments`, { body });
  return { wrote: true, url };
}
