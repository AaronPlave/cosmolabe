/** Events, repeats, races, failures, and the files the gate depends on. */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { DIMENSIONS, parseBaseline, SCIENCE_FIELDS } from './baseline.mjs';
import { ADVISORY, ciRun, ENFORCE, EXAMPLE, FakeGitHub, HEAD, NEXT_HEAD, policy } from './fake-github.mjs';
import { CHECK_NAME } from './github.mjs';
import { cleanBody, sections } from './markdown.mjs';
import { parsePullRequest } from './pull-request.mjs';
import { loadSettings, reconcileIssue, reconcilePullRequest, reportFailure, targetsFor } from './reconcile.mjs';

const repoFile = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const run = (hub, settings = ENFORCE) => reconcilePullRequest(hub.client(), 950, settings);
const approveLine = (hub) => `/acceptance approve ${parseBaseline(hub.issue).digest}`;
/** Post what the report asks for, the way a reviewer would. */
function reviewFromReport(hub) {
  const line = hub.report().match(/^\/acceptance review <accept or changes> (\S+ \S+)$/m)[1].split(' ');
  hub.comment(950, EXAMPLE.review.replace('{{head}}', line[0]).replace('{{target}}', line[1]), { app: 'chatgpt' });
}

describe('reconciling a PR', () => {
  test('follows a PR from draft to ready, using only what the report says', async () => {
    const hub = new FakeGitHub();
    hub.pr.draft = true;
    hub.runs = [ciRun({ status: 'in_progress', conclusion: null }, { 'Fast PR CI': 'running' })];
    await run(hub);
    assert.equal(hub.status().state, 'pending');
    hub.pr.draft = false;
    hub.runs = [ciRun()];
    await run(hub);
    hub.comment(900, hub.report().match(/`(\/acceptance approve \w+)`/)[1]);
    await run(hub);
    reviewFromReport(hub);
    await run(hub);
    assert.equal(hub.status().state, 'success');
    assert.equal(hub.comments.get(950).filter(({ user }) => user.type === 'Bot').length, 1);
  });

  test('running again changes nothing', async () => {
    const hub = new FakeGitHub();
    await run(hub);
    hub.writes = [];
    assert.equal((await run(hub)).writes, 0);
    assert.deepEqual(hub.writes, []);
  });

  test('every kind of change moves a passing PR off green', async () => {
    const passing = async () => {
      const hub = new FakeGitHub();
      hub.comment(900, approveLine(hub));
      await run(hub);
      reviewFromReport(hub);
      await run(hub);
      assert.equal(hub.status().state, 'success');
      return hub;
    };
    for (const change of [
      (hub) => { hub.pr.body = hub.pr.body.replace('| pass |', '| pending |'); },
      (hub) => { hub.issue.body = hub.issue.body.replace('at 50 epochs', 'at 5 epochs'); },
      (hub) => { hub.pr.draft = true; },
      (hub) => { hub.issues.get(950).labels = [{ name: 'needs:human' }]; },
      (hub) => { hub.runs = [ciRun({ status: 'in_progress', conclusion: null }, { 'Fast PR CI': 'running' })]; },
      (hub) => { hub.comments.set(900, hub.comments.get(900).filter(({ body }) => !body.startsWith('/acceptance'))); },
      (hub) => { hub.comments.get(950).at(-1).updated_at = 'edited'; },
      (hub) => { hub.reviews = [{ user: { login: 'helper' }, state: 'CHANGES_REQUESTED', author_association: 'MEMBER' }]; },
      (hub) => { hub.blockers = [{ number: 5, state: 'open' }]; },
    ]) {
      const hub = await passing();
      change(hub);
      await run(hub);
      assert.notEqual(hub.status().state, 'success', String(change));
    }
    const pushed = await passing();
    pushed.pr.head.sha = NEXT_HEAD;
    assert.equal(pushed.status(NEXT_HEAD), undefined);
    await run(pushed);
    assert.equal(pushed.status(NEXT_HEAD).state, 'failure');
  });

  test('a change during the run is picked up before the run ends', async () => {
    const hub = new FakeGitHub();
    hub.onRequest = (method, path) => {
      if (method !== 'POST' || !path.startsWith('/statuses/')) return;
      hub.pr.draft = true;
      hub.onRequest = null;
    };
    await run(hub);
    assert.match(hub.report(), /still a draft/);
  });

  test('a second report comment and a rival status are cleaned up', async () => {
    const hub = new FakeGitHub();
    await run(hub);
    hub.comment(950, hub.report(), { login: 'github-actions[bot]', type: 'Bot' });
    hub.statuses.unshift({ sha: HEAD, context: CHECK_NAME, state: 'success', creator: { login: 'AaronPlave' } });
    await run(hub);
    assert.equal(hub.comments.get(950).filter(({ user }) => user.type === 'Bot').length, 1);
    assert.equal(hub.status().state, 'pending');
    assert.equal(hub.status().target_url, hub.comments.get(950)[0].html_url);
  });

  test('a report that cannot be posted does not change the result, but fails the run', async () => {
    const hub = new FakeGitHub();
    hub.failingWrites = '/comments';
    await assert.rejects(run(hub), /HTTP 403/);
    assert.equal(hub.status().state, 'pending');
    assert.match(hub.status().description, /2 waiting/);
  });

  test('incomplete data replaces an earlier pass and fails the run', async () => {
    for (const path of ['/pulls/950/files', '/issues/900/comments', '/actions/runs', '/dependencies/']) {
      const hub = new FakeGitHub();
      await run(hub);
      hub.status().state = 'success';
      hub.failing = path;
      await assert.rejects(run(hub), /HTTP 502/);
      assert.equal(hub.status().state, 'error', path);
      assert.match(hub.status().description, /Could not check/);
    }
    const truncated = new FakeGitHub();
    truncated.pr.changed_files = 3001;
    await assert.rejects(run(truncated), /1 of 3001 changed files/);
  });

  test('a server error is retried', async () => {
    const hub = new FakeGitHub();
    hub.failing = '/pulls/950/files';
    let seen = 0;
    const client = hub.client();
    const get = client.list;
    client.list = async (...args) => {
      if (args[0] === '/pulls/950/files') { seen += 1; hub.failing = null; }
      return get(...args);
    };
    await reconcilePullRequest(client, 950, ENFORCE);
    assert.ok(seen > 0);
  });

  test('PRs from before the cutover are left alone, or pass once enforcement is on', async () => {
    const hub = new FakeGitHub({ body: 'An older PR.' });
    await run(hub, { ...ADVISORY, firstPr: 960 });
    await run(hub, { ...ADVISORY, firstPr: null });
    assert.deepEqual(hub.writes, []);
    await run(hub, { ...ENFORCE, firstPr: 960 });
    assert.equal(hub.status().state, 'success');
    assert.equal(hub.report(), '');
    hub.pr.body = '## Work type\n\n- Type: lightweight\n';
    await run(hub, { ...ENFORCE, firstPr: 960 });
    assert.equal(hub.status().state, 'failure');
    await run(new FakeGitHub({ body: 'A new PR without the template.' }), ENFORCE);
  });

  test('closed PRs and other base branches are skipped', async () => {
    for (const change of [{ state: 'closed' }, { base: { ref: 'fix/361' } }]) {
      const hub = new FakeGitHub();
      Object.assign(hub.pr, change);
      await run(hub);
      assert.deepEqual(hub.writes, []);
    }
  });

  test('a report never mentions anyone', async () => {
    const hub = new FakeGitHub({ issueBody: EXAMPLE.issue.replace('A2: For', 'A2: @someone for') });
    hub.pr.body = hub.pr.body.replace(/^\| A2 .*\n/m, '');
    await run(hub);
    assert.match(hub.report(), /someone/);
    assert.doesNotMatch(hub.report(), /@someone/);
  });
});

describe('the issue baseline comment', () => {
  test('offers an approval, then records it, and leaves other issues alone', async () => {
    const hub = new FakeGitHub();
    const client = hub.client();
    assert.equal(await reconcileIssue(client, 900, ADVISORY), true);
    assert.equal(await reconcileIssue(client, 900, ADVISORY), false);
    hub.comment(900, hub.report(900).match(/^\/acceptance approve \w+$/m)[0]);
    await reconcileIssue(client, 900, ADVISORY);
    assert.match(hub.report(900), /baseline approved/);
    hub.addIssue(901, { body: 'A bug report.' });
    assert.equal(await reconcileIssue(client, 901, ADVISORY), false);
  });
});

describe('events', () => {
  const targets = (hub, name, payload) => targetsFor(hub.client(), name, payload);

  test('each event finds the PRs and issues it can affect', async () => {
    const hub = new FakeGitHub();
    hub.addPr(951, { head: { sha: NEXT_HEAD, ref: 'other' }, body: 'Fixes #901' });
    hub.addPr(952, { state: 'closed' });
    hub.addPr(953, { base: { ref: 'fix/361' } });
    hub.blocking = { 5: [{ number: 900 }], 6: [] };
    hub.parents = { 6: { number: 901 } };
    for (const [name, payload, prs, issues] of [
      ['pull_request_target', { pull_request: { number: 950 } }, [950], []],
      ['issue_comment', { issue: { number: 950, pull_request: {} } }, [950], []],
      ['issue_comment', { issue: { number: 900 } }, [950], [900]],
      ['issues', { action: 'edited', issue: { number: 901 } }, [951], [901]],
      ['issues', { action: 'opened', issue: { number: 5 } }, [], [5]],
      ['issues', { action: 'reopened', issue: { number: 5 } }, [950], [5]],
      ['issues', { action: 'closed', issue: { number: 6 } }, [951], [6]],
      ['pull_request_target', { action: 'closed', pull_request: { number: 952, head: { sha: HEAD } } }, [950], []],
      ['workflow_run', { workflow_run: { head_sha: HEAD } }, [950], []],
      ['workflow_run', { workflow_run: { head_sha: 'c'.repeat(40) } }, [], []],
      ['workflow_dispatch', { inputs: { pr_number: '951' } }, [951], []],
      ['workflow_dispatch', { inputs: { pr_number: '' } }, [950, 951], []],
      ['schedule', {}, [950, 951], []],
    ]) assert.deepEqual(await targets(hub, name, payload), { prs, issues }, name);
    await assert.rejects(targets(hub, 'workflow_dispatch', { inputs: { pr_number: '1/../2' } }));
  });

  test('lists longer than a page are read whole', async () => {
    const hub = new FakeGitHub();
    for (let i = 0; i < 250; i += 1) hub.comment(900, 'Discussion');
    hub.comment(900, approveLine(hub));
    const { decision } = await run(hub);
    assert.ok(!decision.findings.some(({ code }) => code.startsWith('baseline')));
  });
});

describe('settings', () => {
  test('the switch defaults to advisory, and a bad value is an error', () => {
    assert.equal(loadSettings({}).mode, 'advisory');
    assert.deepEqual({ ...loadSettings({ PR_ACCEPTANCE_MODE: 'enforce', PR_ACCEPTANCE_FIRST_PR: '500' }), policy: null }, { policy: null, mode: 'enforce', firstPr: 500 });
    for (const env of [{ PR_ACCEPTANCE_MODE: 'enforced' }, { PR_ACCEPTANCE_MODE: 'enforce' }, { PR_ACCEPTANCE_FIRST_PR: '#5' }]) assert.throws(() => loadSettings(env));
  });

  test('a bad configuration does not leave a pass standing', async () => {
    const hub = new FakeGitHub();
    await run(hub);
    hub.status().state = 'success';
    await reportFailure(hub.client(), 950, new Error('PR_ACCEPTANCE_MODE must be …'), 'enforce');
    assert.equal(hub.status().state, 'error');
  });
});

describe('the files the gate depends on', () => {
  const workflow = repoFile('.github/workflows/pr-acceptance.yml');
  const others = readdirSync(new URL('../../.github/workflows/', import.meta.url)).filter((name) => name !== 'pr-acceptance.yml')
    .map((name) => repoFile(`.github/workflows/${name}`));

  test('the privileged workflow only ever runs default-branch code', () => {
    // What it runs is what the maintainer must review, imports included.
    const isProtected = (path) => policy.protectedPaths.some((entry) => (entry.endsWith('/') ? path.startsWith(entry) : path === entry));
    for (const name of readdirSync(new URL('.', import.meta.url))) {
      for (const [, target] of readFileSync(new URL(name, import.meta.url), 'utf8').matchAll(/from '(\.[^']+)'/g)) {
        const path = new URL(target, `file:///scripts/pr-acceptance/${name}`).pathname.slice(1);
        assert.ok(isProtected(path), path);
        assert.ok(path.startsWith('scripts/pr-acceptance/') || workflow.includes(path), `${path} is not checked out`);
      }
    }
    const triggers = workflow.slice(workflow.indexOf('\non:'), workflow.indexOf('\npermissions:'));
    assert.doesNotMatch(triggers, /^ {2}(?:pull_request|pull_request_review|push):/m);
    assert.deepEqual([...workflow.matchAll(/^ +ref: (.+)$/gm)].map(([, ref]) => ref), ['${{ github.event.repository.default_branch }}']);
    assert.equal(workflow.match(/uses: actions\/checkout/g).length, 1);
    assert.doesNotMatch(workflow, /secrets\.|contents: write|pull-requests: write|checks: write/);
    // Event text reaches the script through the event file, never through a shell line.
    for (const [, command] of workflow.matchAll(/^ +run: (.+)$/gm)) assert.doesNotMatch(command, /\$\{\{/);
  });

  test('it wakes for every workflow that runs on pull requests or reviews', () => {
    const listed = [...workflow.slice(workflow.indexOf('workflows:'), workflow.indexOf('types: [in_progress')).matchAll(/^ +- (.+)$/gm)].map(([, name]) => name);
    const expected = others.filter((text) => /^ {2}pull_request(?:_review)?:/m.test(text)).map((text) => text.match(/^name: (.+)$/m)[1]);
    assert.deepEqual(listed.sort(), expected.sort());
  });

  test('the review wake-up has no permissions and runs nothing from the PR', () => {
    const wake = repoFile('.github/workflows/pr-acceptance-review-wake.yml');
    assert.match(wake, /^permissions: \{\}$/m);
    assert.doesNotMatch(wake, /uses:|permissions:\n/);
  });

  test('the CI jobs in the policy exist, and nothing else uses the check’s name', () => {
    const names = [...repoFile(policy.ci.workflow).matchAll(/^ {4}name: (.+)$/gm)].map(([, name]) => name);
    assert.deepEqual(names.sort(), [...policy.ci.required, policy.ci.selector, ...policy.ci.targeted].sort());
    for (const text of others) assert.doesNotMatch(text, new RegExp(`^ {4}name: ${CHECK_NAME}$`, 'm'));
    const [rule] = JSON.parse(repoFile('.github/rulesets/pr-acceptance.json')).rules;
    assert.deepEqual(rule.parameters.required_status_checks.map(({ context }) => context), [CHECK_NAME]);
  });

  test('the templates have the sections and fields the gate reads, and do not pass unfilled', () => {
    const template = repoFile('.github/PULL_REQUEST_TEMPLATE.md');
    const parsed = parsePullRequest(template);
    assert.equal(parsed.type, null);
    assert.equal(parsed.reason, null);
    assert.equal(parsed.testPlan, null);
    assert.deepEqual(parsed.missingColumns, []);
    assert.equal(parsePullRequest(template.replace('- Type:', '- Type: significant').replace('- Implementation issue:', '- Implementation issue: Closes #12')).issue, 12);

    const issue = repoFile('.github/ISSUE_TEMPLATE/significant-work.md').replace(/^---[\s\S]*?\n---\n/, '');
    const { problems } = parseBaseline({ number: 1, body: issue });
    for (const code of ['sections', 'criteria', 'relationships']) assert.ok(problems.some((problem) => problem.code === `baseline.${code}`), code);
    const { found } = sections(cleanBody(issue));
    for (const name of DIMENSIONS) assert.ok(found.get('assessment').includes(`- ${name}:`), name);
    for (const name of SCIENCE_FIELDS) assert.ok(found.get('scientific basis').includes(`- ${name}:`), name);
  });
});
