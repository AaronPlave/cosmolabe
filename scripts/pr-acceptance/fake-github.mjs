/** An in-memory GitHub for the tests: enough REST to run the real code path. */
import { readFileSync } from 'node:fs';
import { createClient } from './github.mjs';
import { loadSettings } from './reconcile.mjs';

const read = (name) => readFileSync(new URL(`../../docs/examples/acceptance/${name}`, import.meta.url), 'utf8');
export const EXAMPLE = { issue: read('issue.md'), pr: read('pull-request.md'), review: read('review.md') };
export const HEAD = 'a'.repeat(40);
export const NEXT_HEAD = 'b'.repeat(40);
export const { policy } = loadSettings({});
export const ADVISORY = { policy, mode: 'advisory', firstPr: 1 };
export const ENFORCE = { policy, mode: 'enforce', firstPr: 1 };

const APPS = { claude: { slug: 'claude' }, chatgpt: { slug: 'chatgpt-codex-connector' }, unlisted: { slug: 'helpful-reviewer' } };
const REPO = 'AaronPlave/cosmolabe';

export function ciRun(overrides = {}, jobs = {}, head = HEAD) {
  const all = Object.fromEntries([...policy.ci.required, policy.ci.selector, ...policy.ci.targeted].map((name) => [name, 'success']));
  return {
    id: 1, run_number: 1, name: 'CI', path: policy.ci.workflow, event: 'pull_request', head_sha: head,
    status: 'completed', conclusion: 'success', ...overrides,
    jobs: Object.entries({ ...all, ...jobs }).filter(([, result]) => result !== null).map(([name, result]) => (
      result === 'running' ? { name, status: 'in_progress', conclusion: null } : { name, status: 'completed', conclusion: result })),
  };
}

export class FakeGitHub {
  constructor({ body = EXAMPLE.pr, issueBody = EXAMPLE.issue } = {}) {
    this.clock = 0;
    this.nextId = 100;
    this.writes = [];
    this.failing = null;
    this.issues = new Map();
    this.comments = new Map();
    this.prs = new Map();
    this.runs = [ciRun()];
    this.statuses = [];
    this.sidebar = [];
    this.reviews = [];
    this.blockers = [];
    this.app = { id: 12, slug: 'gatekeeper' };
    this.installation = { id: 7, repository_selection: 'selected', suspended_at: null, permissions: { metadata: 'read', statuses: 'write' } };
    /** Answers for repository settings, by path. */
    this.settings = {};
    this.addIssue(900, { body: issueBody });
    this.addPr(950, { body });
  }

  addIssue(number, fields = {}) {
    this.issues.set(number, { number, title: 'Light time', state: 'open', body: '', labels: [], user: { login: 'AaronPlave' }, performed_via_github_app: APPS.chatgpt, sub_issues_summary: { total: 0, completed: 0 }, ...fields });
    this.comments.set(number, []);
  }

  addPr(number, { app = 'claude', files = [{ filename: 'packages/core/src/light-time.ts', status: 'modified', changes: 20, patch: '@@' }], commits = [{ commit: { message: 'Add light time', author: { email: 'noreply@anthropic.com' }, committer: { email: 'noreply@anthropic.com' } } }], ...fields } = {}) {
    this.addIssue(number, { pull_request: {}, performed_via_github_app: APPS[app] ?? null, title: 'Add light time' });
    this.prs.set(number, { number, title: 'Add light time', state: 'open', draft: false, body: '', head: { sha: HEAD, ref: 'issue-900-light-time' }, base: { ref: 'main' }, files, commits, ...fields });
  }

  get pr() { return this.prs.get(950); }
  get issue() { return this.issues.get(900); }

  comment(number, body, { app = null, login = 'AaronPlave', type = 'User', edited = false } = {}) {
    this.clock += 1;
    const at = new Date(Date.UTC(2026, 0, 1, 0, 0, this.clock)).toISOString();
    this.nextId += 1;
    const entry = { id: this.nextId, body, user: { login, type }, created_at: at, updated_at: edited ? `${at}x` : at, performed_via_github_app: APPS[app] ?? null, html_url: `https://github.com/${REPO}/issues/${number}#issuecomment-${this.nextId}` };
    this.comments.get(number).push(entry);
    return entry;
  }

  report(number = 950) { return this.comments.get(number).find(({ user }) => user.type === 'Bot')?.body ?? ''; }
  status(head = this.pr.head.sha) { return this.statuses.find((status) => status.sha === head); }

  route(method, path, body, by = 'github-actions[bot]') {
    const url = new URL(`https://x${path}`);
    const [, collection, id, child, grandchild] = url.pathname.split('/');
    const n = Number(id);
    if (url.pathname in this.settings) return this.settings[url.pathname];
    const head = url.searchParams.get('head_sha');
    if (method !== 'GET') this.writes.push(`${method} ${path}`);
    if (collection === 'statuses') {
      this.statuses.unshift({ sha: id, creator: { login: by }, ...body });
      return {};
    }
    if (collection === 'commits' && child === 'pulls') return [...this.prs.values()].filter((pr) => pr.head.sha === id || pr.merge_commit_sha === id);
    if (collection === 'installation') return this.installation;
    if (collection === 'commits') return this.statuses.filter((status) => status.sha === id);
    if (collection === 'actions' && grandchild === 'jobs') return { jobs: this.runs.find((run) => run.id === Number(child)).jobs };
    if (collection === 'actions') return { workflow_runs: this.runs.filter((run) => run.head_sha === head) };
    if (collection === 'pulls' && !id) return [...this.prs.values()].filter((pr) => pr.state === 'open' && pr.base.ref === url.searchParams.get('base'));
    if (collection === 'pulls') {
      const pr = this.prs.get(n);
      if (child === 'reviews') return this.reviews;
      return child ? pr[child] : { ...pr, changed_files: pr.changed_files ?? pr.files.length, commits: pr.commits.length };
    }
    if (collection === 'issues' && id === 'comments') {
      const entry = [...this.comments.values()].flat().find((item) => item.id === Number(child));
      if (method === 'DELETE') for (const [key, list] of this.comments) this.comments.set(key, list.filter((item) => item !== entry));
      return Object.assign(entry, body);
    }
    if (collection === 'issues' && child === 'comments') {
      if (method === 'POST') return this.comment(n, body.body, { login: 'github-actions[bot]', type: 'Bot' });
      return this.comments.get(n);
    }
    if (collection === 'issues' && child === 'dependencies') return grandchild === 'blocking' ? this.blocking?.[n] ?? [] : this.blockers;
    if (collection === 'issues' && child === 'parent') return this.parents?.[n] ?? null;
    if (collection === 'issues') return this.issues.get(n) ?? null;
    throw new Error(`No fake for ${method} ${path}`);
  }

  client() {
    return createClient({
      token: 't', repository: REPO, pause: async () => {},
      fetch: async (url, { method, body, headers }) => {
        const path = url.replace(`https://api.github.com/repos/${REPO}`, '');
        if (this.failing && method === 'GET' && path.includes(this.failing)) return new Response('unavailable', { status: 502 });
        if (url.endsWith('/graphql')) {
          const nodes = this.sidebar.map((number) => ({ number, repository: { nameWithOwner: REPO } }));
          return new Response(JSON.stringify({ data: { repository: { pullRequest: { closingIssuesReferences: { totalCount: nodes.length, nodes } } } } }));
        }
        if (url === 'https://api.github.com/app') return this.app ? new Response(JSON.stringify(this.app)) : new Response('Bad credentials', { status: 401 });
        if (url.endsWith('/access_tokens')) return new Response(JSON.stringify({ token: 'app-token' }));
        if (this.failingWrites && method !== 'GET' && path.includes(this.failingWrites)) return new Response('no', { status: 403 });
        await this.onRequest?.(method, path);
        const page = new URL(`https://x${path}`).searchParams.get('page');
        let data = this.route(method, path, body && JSON.parse(body), headers.Authorization === 'Bearer app-token' ? 'gatekeeper[bot]' : undefined);
        if (data === null) return new Response('{}', { status: 404 });
        // Serve lists in pages, as GitHub does.
        const slice = (list) => list.slice((page - 1) * 100, page * 100);
        if (method === 'GET' && Array.isArray(data)) data = slice(data);
        else if (page && !Array.isArray(data)) data = Object.fromEntries(Object.entries(data).map(([key, list]) => [key, slice(list)]));
        return new Response(JSON.stringify(data), { status: 200 });
      },
    });
  }
}
