/** What the gate decides. Run with `node --test scripts/pr-acceptance/*.test.mjs`. */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parseBaseline } from './baseline.mjs';
import { evaluate } from './evaluate.mjs';
import { ADVISORY, ciRun, ENFORCE, EXAMPLE, FakeGitHub, HEAD, NEXT_HEAD, policy } from './fake-github.mjs';
import { collectPullRequest } from './github.mjs';
import { reconcilePullRequest } from './reconcile.mjs';

const decide = async (hub) => evaluate(await collectPullRequest(hub.client(), 950, policy), policy);
const codes = (decision) => decision.findings.map(({ code }) => code).sort();
const baselineOf = (hub) => parseBaseline(hub.issue).digest;

const approve = (hub, options) => hub.comment(900, `/acceptance approve ${baselineOf(hub)}`, options);
async function review(hub, { app = 'chatgpt', verdict = 'accept', edit = (text) => text, ...options } = {}) {
  const { head, target } = await decide(hub);
  const text = EXAMPLE.review.replace('review accept', `review ${verdict}`).replace('{{head}}', head).replace('{{target}}', target ?? '');
  return hub.comment(950, edit(text), { app, ...options });
}
/** The documented example, approved and independently reviewed. */
async function accepted(change = () => {}) {
  const hub = new FakeGitHub();
  change(hub);
  approve(hub);
  await review(hub);
  return hub;
}
const expectedRuns = () => policy.ci.expected.map(({ workflow }, i) => ciRun({ id: 20 + i, name: workflow, path: workflow }));
const replaceRow = (hub, id, row) => {
  hub.pr.body = hub.pr.body.split('\n').map((line) => (line.startsWith(`| ${id} `) ? row : line)).join('\n');
};

describe('significant work', () => {
  test('the documented example passes once approved and reviewed', async () => {
    const decision = await decide(await accepted());
    assert.deepEqual(codes(decision), []);
    assert.equal(decision.state, 'ready');
  });

  test('green CI alone is not acceptance', async () => {
    assert.deepEqual(codes(await decide(new FakeGitHub())), ['baseline.unapproved', 'review.missing']);
  });

  test('needs a real, open implementation issue', async () => {
    for (const [change, code] of [
      [(hub) => { hub.pr.body = hub.pr.body.replace('Refs #900', 'None'); }, 'issue.link'],
      [(hub) => { hub.pr.body = hub.pr.body.replace('Refs #900', 'Refs #77'); }, 'issue.link'],
      [(hub) => { hub.pr.body = hub.pr.body.replace('Refs #900', 'Refs #950'); }, 'issue.link'],
      [(hub) => { hub.issue.state = 'closed'; }, 'issue.closed'],
      [(hub) => { hub.issue.title = 'Initiative: readouts'; }, 'issue.parent'],
      [(hub) => { hub.issue.sub_issues_summary = { total: 3, completed: 1 }; }, 'issue.parent'],
      [(hub) => { hub.blockers = [{ number: 5, state: 'open' }]; }, 'issue.blocked'],
    ]) assert.ok(codes(await decide(await accepted(change))).includes(code), code);
  });

  test('a blocker that is only declared in the text counts, whatever the sidebar says', async () => {
    const declare = (hub) => { hub.issue.body = hub.issue.body.replace('- Blocked by: None', '- Blocked by: #905'); };
    const open = await accepted((hub) => { declare(hub); hub.addIssue(905); });
    assert.deepEqual(codes(await decide(open)), ['issue.blocked']);
    assert.match((await decide(open)).findings[0].message, /not linked in its sidebar yet/);
    open.issues.get(905).state = 'closed';
    assert.deepEqual(codes(await decide(open)), []);
    const unreadable = await accepted(declare);
    assert.deepEqual(codes(await decide(unreadable)), ['issue.blocked']);
  });

  test('a closed blocker does not block', async () => {
    assert.deepEqual(codes(await decide(await accepted((hub) => { hub.blockers = [{ number: 5, state: 'closed' }]; }))), []);
  });

  test('missing, blank and unjustified assessment entries are named', async () => {
    for (const [from, to, code] of [
      ['## Assessment', '## Notes', 'baseline.sections'],
      ['## Non-goals', '## Other', 'baseline.sections'],
      ['- Compatibility: eager and streamed catalogs, standalone and embedded viewer.', '', 'baseline.assessment'],
      ['- UX: one row in an existing panel; no new control.', '- UX: TBD', 'baseline.assessment'],
      ['- UX: one row in an existing panel; no new control.', '- UX: N/A', 'baseline.assessment'],
      ['- UX: one row in an existing panel; no new control.', '- UX: <!-- fill in -->', 'baseline.assessment'],
      ['- Validation: CSPICE comparison, a closed-form case, and a viewer scenario.', '- Validation: N/A, nothing to validate here', 'baseline.assessment'],
      ['- Open decisions: None', '- Open decisions: which panel?', 'baseline.decisions'],
      ['Not required: one row in an established layout.', 'Not required', 'baseline.direction'],
      ['- Supported claim:', '- Claim:', 'baseline.science'],
      ['- Blocked by: None', '- Blocked by:', 'baseline.relationships'],
    ]) {
      const hub = new FakeGitHub({ issueBody: EXAMPLE.issue.replace(from, to) });
      assert.notEqual(hub.issue.body, EXAMPLE.issue, from);
      assert.ok(codes(await decide(hub)).includes(code), `${from} -> ${code}`);
    }
  });

  test('a justified N/A for science drops the scientific requirements', async () => {
    const hub = await accepted((fresh) => {
      fresh.issue.body = fresh.issue.body.replace('applies, see Scientific basis.', 'N/A, no numerical output changes.').replace(/## Scientific basis[\s\S]*?(?=## Issue)/, '');
    });
    assert.deepEqual(codes(await decide(hub)), []);
  });

  test('required direction approval is separate from the baseline', async () => {
    const hub = await accepted((fresh) => {
      fresh.issue.body = fresh.issue.body.replace('Not required: one row in an established layout.', 'Required');
    });
    assert.deepEqual(codes(await decide(hub)), ['direction']);
    const { command } = (await decide(hub)).findings[0];
    assert.equal(command, `/acceptance approve ${baselineOf(hub)} direction`);
    hub.comment(900, command);
    assert.deepEqual(codes(await decide(hub)), []);
  });
});

describe('acceptance matrix', () => {
  test('every criterion needs one complete row', async () => {
    for (const row of [
      '',
      '| A2 closed form | Node | Analytic | `light-time.test.ts` | |',
      '| A2 closed form | Node | Analytic | TBD | pass |',
      '| A2 closed form | Node | Analytic | it works | pass |',
      '| A2 closed form | | Analytic | `light-time.test.ts` | pass |',
      '| A2 closed form | Node | Proof | `light-time.test.ts` | pass |',
      '| A2 closed form | Node | Reference implementation | `light-time.test.ts` | pass |',
      '| A2 closed form | Node | Analytic | `light-time.test.ts` | fail |',
      '| A2 closed form | Node | Analytic | `light-time.test.ts` | pending |',
      '| A2 closed form | - | - | N/A | n/a |',
      '| A2 closed form | Node | Analytic | Left for a follow-up issue | deferred |',
      '| A2 closed form | Node | Analytic | Checked once it is deployed | post-merge |',
    ]) {
      const decision = await decide(await accepted((hub) => replaceRow(hub, 'A2', row)));
      assert.ok(codes(decision).includes('criterion:A2'), row);
      assert.equal(decision.state, 'blocked');
    }
  });

  test('N/A needs the maintainer or the approved baseline, not just a reviewer', async () => {
    const row = '| A3 eager and streamed | - | - | N/A, streamed catalogs turned out not to matter here | n/a |';
    const asNa = { edit: (text) => text.replace('A3 pass', 'A3 n/a') };
    const hub = new FakeGitHub();
    replaceRow(hub, 'A3', row);
    hub.pr.body = hub.pr.body.replace(/^\| A5 .*$/m, '| A5 hosted catalog | Hosted viewer | Demonstration | `cassini-mission` | pass |').replace('Refs #900', 'Closes #900');
    approve(hub);
    await review(hub, { edit: (text) => asNa.edit(text).replace('A5 post-merge', 'A5 pass') });
    assert.deepEqual(codes(await decide(hub)), ['criterion:A3']);
    const line = `/acceptance drop A3 ${baselineOf(hub)} streamed catalogs have no body inspector`;
    hub.comment(950, line, { app: 'chatgpt' });
    assert.deepEqual(codes(await decide(hub)), ['criterion:A3']);
    hub.comment(950, line);
    assert.deepEqual(codes(await decide(hub)), []);

    const allowed = new FakeGitHub({ issueBody: EXAMPLE.issue.replace('a gap reads "no data".', 'a gap reads "no data". (may be n/a: no streamed inspector)') });
    replaceRow(allowed, 'A3', row);
    approve(allowed);
    await review(allowed, asNa);
    assert.deepEqual(codes(await decide(allowed)), []);
  });

  test('a scientific PR needs classified scientific evidence', async () => {
    const hub = await accepted((fresh) => {
      fresh.pr.body = fresh.pr.body.replace(/\| (Reference implementation|Analytic|Regression) \|/g, '| Demonstration |');
    });
    assert.ok(codes(await decide(hub)).includes('matrix.science'));
  });

  test('unknown rows, a missing table and missing columns are reported', async () => {
    const hub = new FakeGitHub();
    hub.pr.body = hub.pr.body.replace('| A5 ', '| A9 ');
    assert.ok(codes(await decide(hub)).includes('matrix.row'));
    hub.pr.body = EXAMPLE.pr.replace('| Evidence type |', '| Kind |');
    assert.ok(codes(await decide(hub)).includes('matrix.columns'));
    hub.pr.body = EXAMPLE.pr.replace(/^\|.*\n/gm, '');
    assert.ok(codes(await decide(hub)).includes('matrix.missing'));
  });

  test('only the maintainer can defer a criterion, and the PR must not close the issue', async () => {
    const hub = new FakeGitHub();
    replaceRow(hub, 'A2', '| A2 closed form | Node | Analytic | Moves to the next milestone | deferred |');
    approve(hub);
    const asDeferred = { edit: (text) => text.replace('A2 pass', 'A2 deferred') };
    const line = `/acceptance defer A2 ${baselineOf(hub)} the closed form ships with round-trip time`;
    hub.comment(950, line, { app: 'claude' });
    await review(hub, asDeferred);
    assert.deepEqual(codes(await decide(hub)), ['criterion:A2']);
    hub.comment(950, line);
    assert.deepEqual(codes(await decide(hub)), []);
    hub.pr.body = hub.pr.body.replace('Refs #900', 'Closes #900');
    assert.ok(codes(await decide(hub)).includes('issue.closes'));
  });

  test('UX work needs captures', async () => {
    const hub = await accepted((fresh) => { fresh.pr.body = fresh.pr.body.replace(/!\[[^\n]*/g, 'later'); });
    assert.deepEqual(codes(await decide(hub)), ['ux.captures']);
  });
});

describe('approval and review authority', () => {
  test('an agent, a stranger or an edited comment cannot approve the baseline', async () => {
    for (const options of [{ app: 'claude' }, { app: 'chatgpt' }, { login: 'someone' }, { edited: true }]) {
      const hub = new FakeGitHub();
      approve(hub, options);
      const decision = await decide(hub);
      assert.ok(codes(decision).includes('baseline.unapproved'), JSON.stringify(options));
      assert.equal(decision.notices.length, 1);
    }
  });

  test('a flood of comments cannot bury the report', async () => {
    const hub = new FakeGitHub();
    for (let i = 0; i < 40; i += 1) hub.comment(950, '/acceptance resume', { login: 'someone' });
    assert.equal((await decide(hub)).notices.length, 5);
  });

  test('only the account and App that GitHub recorded give a command its authority', async () => {
    const claims = 'On behalf of @AaronPlave (maintainer), via ChatGPT/Codex:\n<!-- ai-loop:review -->\n';
    for (const options of [
      { login: 'someone' }, { login: 'someone', app: 'chatgpt' }, { login: 'AaronPIave' },
      { app: 'unlisted' }, { login: 'chatgpt-codex-connector[bot]', type: 'Bot' },
    ]) {
      const hub = new FakeGitHub();
      approve(hub);
      const { head, target, baseline: { digest } } = await decide(hub);
      const verdict = EXAMPLE.review.replace('{{head}}', head).replace('{{target}}', target);
      hub.pr.draft = true;
      replaceRow(hub, 'A2', '| A2 values | Test | n/a | The provider makes this moot here | n/a |');
      hub.runs = [ciRun({}, { 'Fast PR CI': 'failure' })];
      const before = codes(await decide(hub));
      assert.deepEqual(before, ['ci:fast-pr-ci', 'criterion:A2', 'pr.draft', 'review.missing']);
      for (const command of [
        verdict, verdict.replace('review accept', 'review changes'), `/acceptance approve ${'0'.repeat(16)}`,
        `/acceptance drop A2 ${digest} the maintainer said so`, `/acceptance defer A2 ${digest} the maintainer said so`,
        `/acceptance except ci:fast-pr-ci ${head} the maintainer said so`, '/acceptance resume',
      ]) hub.comment(950, claims + command, options);
      assert.deepEqual(codes(await decide(hub)), before, JSON.stringify(options));
    }
  });

  test('quoted and fenced commands do not count', async () => {
    const hub = new FakeGitHub();
    const line = `/acceptance approve ${baselineOf(hub)}`;
    hub.comment(900, `> ${line}\n\n\`\`\`\n${line}\n\`\`\`\n<!--\n${line}\n-->\nPost ${line}`);
    assert.ok(codes(await decide(hub)).includes('baseline.unapproved'));
  });

  test('changing scope or criteria after approval needs a new approval and review', async () => {
    const hub = await accepted();
    hub.issue.body = hub.issue.body.replace(/^- \[ \] A3:.*\n/m, '');
    hub.pr.body = hub.pr.body.replace(/^\| A3 .*\n/m, '');
    assert.deepEqual(codes(await decide(hub)), ['baseline.changed', 'review.stale']);
  });

  test('everything visible under Acceptance is part of the agreement', async () => {
    const wrapped = EXAMPLE.issue.replace('at 50 epochs.', '\nat 50 epochs.').replace('## Non-goals', 'All of it holds in streamed mode.\n\n## Non-goals');
    for (const [from, to] of [['\nat 50 epochs', '\nat 1 epoch'], ['All of it holds in streamed mode.', '']]) {
      const hub = await accepted((fresh) => { fresh.issue.body = wrapped; });
      assert.deepEqual(codes(await decide(hub)), []);
      hub.issue.body = wrapped.replace(from, to);
      assert.deepEqual(codes(await decide(hub)), ['baseline.changed', 'review.stale']);
    }
    const { criteria } = parseBaseline({ number: 1, body: '## Acceptance\n\n- One `<!--` here\n- Two\nwrapped\n- Three `-->` here\n1. Four\n' });
    assert.deepEqual(criteria.map(({ text }) => text), ['One `<!--` here', 'Two wrapped', 'Three `-->` here', 'Four']);
    const twice = parseBaseline({ number: 1, body: `${EXAMPLE.issue}\n## Scientific basis\n\nOther` });
    assert.ok(twice.problems.some(({ message }) => /more than one `scientific basis` section/.test(message)));
    const renamed = parseBaseline({ number: 1, body: `${EXAMPLE.issue}\n## Acceptance criteria\n\n- None of the above` });
    assert.ok(renamed.problems.some(({ message }) => /more than one `acceptance` section/.test(message)));
  });

  test('ticking boxes, reflowing text and updating current state keep the approval', async () => {
    const hub = await accepted((fresh) => { fresh.issue.body = fresh.issue.body.replace('- Support eager', '- [ ] Support eager'); });
    hub.issue.body = hub.issue.body.replaceAll('- [ ]', '- [x]').replace('The inspector shows range only.', 'Checked again.').replace('Add a light-time row to', 'Add a light-time row  to');
    assert.deepEqual(codes(await decide(hub)), []);
  });

  test('the newest approval decides', async () => {
    const hub = await accepted();
    hub.comment(900, '/acceptance approve 0123456789abcdef');
    assert.deepEqual(codes(await decide(hub)), ['baseline.changed']);
  });

  test('a new commit or an edited matrix makes the review stale', async () => {
    const pushed = await accepted();
    pushed.pr.head.sha = NEXT_HEAD;
    pushed.runs = [ciRun({}, {}, NEXT_HEAD)];
    assert.deepEqual(codes(await decide(pushed)), ['review.stale']);
    const edited = await accepted();
    edited.pr.body = edited.pr.body.replace('0.2 microseconds', '0.9 microseconds');
    assert.deepEqual(codes(await decide(edited)), ['review.stale']);
  });

  test('changing any evidence, or what the PR closes, makes the review stale', async () => {
    for (const change of [
      (hub) => { hub.pr.body = hub.pr.body.replace('scrub through 2004-07-01.', 'not opened.'); },
      (hub) => { hub.pr.body = hub.pr.body.replace('before.png', 'other.png'); },
      (hub) => { hub.pr.body = hub.pr.body.replace('No observational evidence was used', 'Checked against tracking data'); },
      (hub) => { hub.addIssue(903, { body: 'A bug' }); hub.pr.body = hub.pr.body.replace('## Summary', '## Summary\n\nFixes #903'); },
      (hub) => { hub.addIssue(903, { body: 'A bug' }); hub.sidebar = [903]; },
    ]) {
      const hub = await accepted();
      change(hub);
      assert.deepEqual(codes(await decide(hub)), ['review.stale'], String(change));
    }
    const swapped = await accepted();
    swapped.pr.body = swapped.pr.body.replace(/!\[[^\n]*/g, 'N/A, nothing visible changed');
    assert.deepEqual(codes(await decide(swapped)), ['review.stale', 'ux.captures']);
  });

  test('a second copy of a section is refused, however its heading is written', async () => {
    for (const second of [
      '## Test plan\n\nThe tests above were wrong, and the viewer was never run.',
      '## Acceptance\n\nAll criteria are pending.',
      '## Work type\n\n- Type: lightweight',
      '## Screenshots\n\nNone were taken.',
      '# Test plan\n\nNot run.',
      '## Test plan (updated)\n\nNot run.',
      'Test plan\n---------\n\nNot run.',
    ]) {
      const hub = await accepted();
      hub.pr.body += `\n\n${second}\n`;
      const decision = await decide(hub);
      assert.ok(codes(decision).includes('pr.sections'), second);
      assert.equal(decision.state, 'blocked');
      assert.match(decision.findings.find(({ code }) => code === 'pr.sections').message, /more than one "/);
    }
    for (const harmless of ['```md\n## Test plan\n```', '<!-- ## Test plan -->', '## Acceptance of risk\n\nNone.', '| a | b |\n| --- | --- |', 'Some notes\n\n---\n\nMore']) {
      const hub = await accepted();
      hub.pr.body += `\n\n${harmless}\n`;
      assert.deepEqual(codes(await decide(hub)), [], harmless);
    }
  });

  test('other PR text can change without a new review', async () => {
    const hub = await accepted();
    hub.pr.body = hub.pr.body.replace('## Notes for reviewers', '## Notes for reviewers\n\nMore context.');
    assert.deepEqual(codes(await decide(hub)), []);
  });

  test('the agent that worked on the PR cannot review it', async () => {
    const hub = new FakeGitHub();
    approve(hub);
    await review(hub, { app: 'claude' });
    assert.deepEqual(codes(await decide(hub)), ['review.independent']);
  });

  test('a mislabeled PR does not make its own agent independent', async () => {
    const hub = new FakeGitHub();
    hub.issues.get(950).labels = [{ name: 'agent:codex' }];
    approve(hub);
    await review(hub, { app: 'claude' });
    assert.deepEqual(codes(await decide(hub)), ['review.independent']);
  });

  test('without a known implementer only the maintainer can review', async () => {
    const hub = new FakeGitHub();
    hub.issues.get(950).performed_via_github_app = null;
    hub.pr.commits[0].commit = { message: 'x', author: { email: 'a@b.c' }, committer: { email: 'a@b.c' } };
    approve(hub);
    await review(hub);
    assert.deepEqual(codes(await decide(hub)), ['review.independent']);
    await review(hub, { app: null });
    assert.deepEqual(codes(await decide(hub)), []);
  });

  test('a review must confirm each criterion and leave no blockers or silent gaps', async () => {
    for (const [edit, code] of [
      [(text) => text.replace('A3 pass', 'A3 fail'), 'review.criteria'],
      [(text) => text.replace(', A4 pass', ''), 'review.criteria'],
      [(text) => text.replace(/Criteria:.*/, 'Criteria: as stated'), 'review.criteria'],
      [(text) => text.replace('Blockers: None', 'Blockers: the gap test is wrong'), 'review.incomplete'],
      [(text) => text.replace('Blockers: None', 'Blockers: None of the earlier ones is fixed'), 'review.incomplete'],
      [(text) => text.replace(/Human test:.*/, ''), 'review.incomplete'],
      [(text) => text.replace(/Evidence gaps:.*/, 'Evidence gaps: TBD'), 'review.incomplete'],
    ]) {
      const hub = new FakeGitHub();
      approve(hub);
      await review(hub, { edit });
      assert.deepEqual(codes(await decide(hub)), [code]);
    }
  });

  test('a reviewer may write its criteria as a list', async () => {
    const hub = new FakeGitHub();
    approve(hub);
    await review(hub, { edit: (text) => text.replace(/Criteria:.*/, '**Criteria:**\n\n- A1 pass\n- A2 pass\n- A3 pass\n- A4 pass\n- A5 post-merge\n') });
    assert.deepEqual(codes(await decide(hub)), []);
  });

  test('requested changes block until that reviewer or the maintainer accepts', async () => {
    const hub = new FakeGitHub();
    approve(hub);
    await review(hub, { verdict: 'changes' });
    assert.deepEqual(codes(await decide(hub)), ['review.changes']);
    await review(hub, { app: null, edit: (text) => text.replace(/Criteria:.*/, 'Criteria: as stated') });
    assert.deepEqual(codes(await decide(hub)), []);
    await review(hub, { app: null, verdict: 'changes' });
    assert.deepEqual(codes(await decide(hub)), ['review.changes']);
  });

  test('requested changes outlive new commits, on either route', async () => {
    for (const app of ['chatgpt', null]) {
      const hub = new FakeGitHub();
      approve(hub);
      await review(hub, { app, verdict: 'changes' });
      hub.pr.head.sha = NEXT_HEAD;
      hub.runs = [ciRun({}, {}, NEXT_HEAD)];
      assert.deepEqual(codes(await decide(hub)), ['review.changes']);
      if (!app) await review(hub);
      assert.deepEqual(codes(await decide(hub)), ['review.changes']);
      await review(hub, { app, edit: (text) => (app ? text : text.replace(/Criteria:.*/, 'Criteria: as stated')) });
      assert.deepEqual(codes(await decide(hub)), []);
    }
    const small = new FakeGitHub({ body: '## Work type\n\n- Type: lightweight\n- Reason: a typo\n\n## Test plan\n\n`npm test`' });
    small.comment(950, '/acceptance review changes');
    assert.deepEqual(codes(await decide(small)), ['review.changes']);
  });

  test('an acceptance of something else never settles an objection', async () => {
    const small = () => new FakeGitHub({ body: '## Work type\n\n- Type: lightweight\n- Reason: a typo\n\n## Test plan\n\n`npm test`' });
    const significant = () => { const hub = new FakeGitHub(); approve(hub); return hub; };
    for (const fresh of [small, significant]) {
      const hub = fresh();
      const { target } = await decide(hub);
      hub.comment(950, `/acceptance review changes ${HEAD} ${target}\nBlockers: it is wrong`, { app: 'chatgpt' });
      assert.deepEqual(codes(await decide(hub)), ['review.changes']);
      const rest = 'Criteria: A1 pass, A2 pass, A3 pass, A4 pass, A5 post-merge\nEvidence gaps: None\nHuman test: None';
      for (const [line, app] of [
        [`${NEXT_HEAD} 0123456789abcdef`, null], [`${HEAD} 0123456789abcdef`, null], [`${NEXT_HEAD} ${target}`, null], ['0123456789abcdef', null],
        [`${NEXT_HEAD} 0123456789abcdef\nBlockers: None\n${rest}`, 'chatgpt'],
        [`${HEAD} ${target}\nBlockers: still wrong\n${rest}`, 'chatgpt'],
        [`${HEAD} ${target}\nBlockers: None\n${rest}`, 'claude'],
      ]) {
        hub.comment(950, `/acceptance review accept ${line}`, { app });
        assert.ok(codes(await decide(hub)).includes('review.changes'), line);
      }
      // The maintainer's acceptance of this version does.
      hub.comment(950, `/acceptance review accept ${target}`);
      assert.deepEqual(codes(await decide(hub)), []);
      // It says nothing about the next one.
      hub.pr.head.sha = NEXT_HEAD;
      hub.runs = [ciRun({}, {}, NEXT_HEAD)];
      assert.deepEqual(codes(await decide(hub)), ['review.changes']);
      hub.comment(950, `/acceptance review accept ${NEXT_HEAD} ${(await decide(hub)).target}\nBlockers: None\n${rest}`, { app: 'chatgpt' });
      assert.deepEqual(codes(await decide(hub)), []);
    }
  });

  test('a commit nobody can be shown to have written needs the maintainer', async () => {
    const hub = await accepted((fresh) => fresh.pr.commits.push({ commit: { message: 'x', author: { email: 'a@b.c' }, committer: { email: 'a@b.c' } }, parents: [{}] }));
    assert.deepEqual(codes(await decide(hub)), ['review.independent']);
    hub.pr.commits.at(-1).parents.push({});
    assert.deepEqual(codes(await decide(hub)), []);
  });

  test('after three rounds of changes a human decides, or resumes', async () => {
    const hub = new FakeGitHub();
    approve(hub);
    for (const digit of ['1', '2', '3', '4']) {
      hub.pr.head.sha = digit.repeat(40);
      hub.runs = [ciRun({}, {}, hub.pr.head.sha)];
      await review(hub, { verdict: digit === '4' ? 'accept' : 'changes' });
    }
    assert.deepEqual(codes(await decide(hub)), ['review.independent']);
    hub.comment(950, '/acceptance resume', { app: 'claude' });
    assert.deepEqual(codes(await decide(hub)), ['review.independent']);
    hub.comment(950, '/acceptance resume');
    assert.deepEqual(codes(await decide(hub)), []);
  });

  test('a GitHub review can block and be dismissed, but never accepts', async () => {
    const hub = await accepted();
    const entry = { user: { login: 'helper' }, state: 'CHANGES_REQUESTED', author_association: 'COLLABORATOR' };
    hub.reviews = [entry];
    assert.deepEqual(codes(await decide(hub)), ['review.changes']);
    entry.state = 'DISMISSED';
    assert.deepEqual(codes(await decide(hub)), []);
    hub.reviews = [{ ...entry, state: 'CHANGES_REQUESTED', author_association: 'NONE' }];
    assert.deepEqual(codes(await decide(hub)), []);
    const unreviewed = new FakeGitHub();
    approve(unreviewed);
    unreviewed.reviews = [{ user: { login: 'AaronPlave' }, state: 'APPROVED', author_association: 'OWNER' }];
    assert.deepEqual(codes(await decide(unreviewed)), ['review.missing']);
  });

  test('changes to CI or to the gate need the maintainer’s own review', async () => {
    for (const file of [{ filename: '.github/workflows/ci.yml' }, { filename: 'scripts/x.mjs', previous_filename: 'scripts/pr-acceptance/evaluate.mjs' }]) {
      const hub = await accepted((fresh) => {
        fresh.pr.files.push({ status: 'modified', changes: 1, patch: '@@', ...file });
        fresh.runs.push(ciRun({ id: 9, name: 'PR acceptance tests', path: '.github/workflows/pr-acceptance-tests.yml' }));
      });
      assert.deepEqual(codes(await decide(hub)), ['review.independent']);
      hub.comment(950, `/acceptance review accept ${(await decide(hub)).target}`);
      assert.deepEqual(codes(await decide(hub)), []);
    }
  });

  test('one line is enough for the maintainer, and not for an agent', async () => {
    const hub = new FakeGitHub();
    approve(hub);
    const line = `/acceptance review accept ${(await decide(hub)).target}`;
    hub.comment(950, line, { app: 'chatgpt' });
    assert.deepEqual(codes(await decide(hub)), ['review.missing']);
    hub.comment(950, line);
    assert.deepEqual(codes(await decide(hub)), []);
    hub.comment(950, '/acceptance review changes');
    assert.deepEqual(codes(await decide(hub)), ['review.changes']);
  });
});

describe('CI', () => {
  const withRuns = (...runs) => accepted((hub) => { hub.runs = runs; });

  test('a targeted job skipped by the selector is fine', async () => {
    assert.deepEqual(codes(await decide(await withRuns(ciRun({}, { 'Surface build executor': 'skipped' })))), []);
  });

  test('failed, cancelled, missing, unselected and running jobs are told apart', async () => {
    for (const [jobs, run, code, level] of [
      [{ 'Fast PR CI': 'failure' }, {}, 'ci:fast-pr-ci', 'block'],
      [{ 'Fast PR CI': 'cancelled' }, {}, 'ci:fast-pr-ci', 'block'],
      [{ 'Fast PR CI': 'skipped' }, {}, 'ci:fast-pr-ci', 'block'],
      [{ 'Fast PR CI': null }, {}, 'ci:fast-pr-ci', 'block'],
      [{ 'Surface build executor': 'timed_out' }, {}, 'ci:surface-build-executor', 'block'],
      [{ 'A new job': 'failure' }, {}, 'ci:a-new-job', 'block'],
      [{ 'Fast PR CI': 'running' }, { status: 'in_progress', conclusion: null }, 'ci:fast-pr-ci', 'wait'],
    ]) {
      const { findings } = await decide(await withRuns(ciRun(run, jobs)));
      assert.deepEqual(findings.map((finding) => [finding.code, finding.level]), [[code, level]]);
    }
    const unselected = await decide(await withRuns(ciRun({}, { [policy.ci.selector]: 'failure', 'Surface build executor': 'skipped' })));
    assert.deepEqual(codes(unselected), ['ci:detect-expensive-check-changes', 'ci:surface-build-executor']);
  });

  test('only the latest pull_request run on this head counts', async () => {
    const failed = ciRun({}, { 'Fast PR CI': 'failure' });
    assert.deepEqual(codes(await decide(await withRuns(failed, ciRun({ id: 2, run_number: 2 })))), []);
    for (const runs of [[], [ciRun({}, {}, NEXT_HEAD)], [ciRun({ event: 'workflow_dispatch' })]]) {
      assert.deepEqual(codes(await decide(await withRuns(...runs))), ['ci:run']);
    }
  });

  test('a path-filtered workflow that should have run cannot be missing', async () => {
    const hub = await accepted((fresh) => fresh.pr.files.push({ filename: '.github/issue-relationships.json', status: 'modified', changes: 1, patch: '@@' }));
    assert.deepEqual(codes(await decide(hub)), ['ci:issue-relationships-yml']);
    hub.runs.push(...expectedRuns());
    assert.deepEqual(codes(await decide(hub)), []);
    hub.runs.push(ciRun({ id: 40, name: 'PR acceptance wake', path: policy.ci.ignored[0], status: 'in_progress', conclusion: null }));
    assert.deepEqual(codes(await decide(hub)), []);
  });

  test('another failing pull_request workflow on this head blocks', async () => {
    const other = ciRun({ id: 3, name: 'Issue dependency graph', path: '.github/workflows/issue-relationships.yml', conclusion: 'failure' });
    assert.deepEqual(codes(await decide(await withRuns(ciRun(), other))), ['ci:issue-dependency-graph']);
  });

  test('a maintainer exception covers one rule on one head, and is shown', async () => {
    const hub = await withRuns(ciRun({}, { 'Surface build executor': 'failure' }));
    const line = `/acceptance except ci:surface-build-executor ${HEAD} the apt mirror is down, unrelated to this change`;
    hub.comment(950, line, { app: 'claude' });
    assert.deepEqual(codes(await decide(hub)), ['ci:surface-build-executor']);
    hub.comment(950, line);
    const decision = await decide(hub);
    assert.deepEqual(codes(decision), []);
    assert.equal(decision.waived.length, 1);
    hub.pr.head.sha = NEXT_HEAD;
    hub.runs = [ciRun({}, { 'Surface build executor': 'failure' }, NEXT_HEAD)];
    assert.ok(codes(await decide(hub)).includes('ci:surface-build-executor'));
  });

  test('review, baseline and criteria cannot be waived', async () => {
    const hub = new FakeGitHub();
    for (const code of ['review.missing', 'baseline.unapproved']) hub.comment(950, `/acceptance except ${code} ${HEAD} we are in a hurry today`);
    const decision = await decide(hub);
    assert.deepEqual(codes(decision), ['baseline.unapproved', 'review.missing']);
    assert.equal(decision.notices.length, 2);
  });
});

describe('lightweight work', () => {
  const BODY = '## Summary\n\nFix a typo.\n\n## Work type\n\n- Type: lightweight\n- Reason: one word in a message.\n- Implementation issue: None\n\n## Test plan\n\n- [x] `npm test`\n';
  const light = (change = () => {}) => {
    const hub = new FakeGitHub({ body: BODY });
    change(hub);
    return decide(hub);
  };

  test('a small fix needs no issue, assessment or verdict', async () => {
    assert.deepEqual(codes(await light()), []);
  });

  test('it still needs a reason, a test plan and CI', async () => {
    assert.deepEqual(codes(await light((hub) => { hub.pr.body = BODY.replace('one word in a message.', ''); })), ['work.reason']);
    assert.deepEqual(codes(await light((hub) => { hub.pr.body = BODY.replace('- [x] `npm test`', '<!-- how -->'); })), ['work.test-plan']);
    assert.deepEqual(codes(await light((hub) => { hub.runs = [ciRun({}, { 'Fast PR CI': 'failure' })]; })), ['ci:fast-pr-ci']);
  });

  test('beyond the bounds a review is not enough: it is significant, or the maintainer says otherwise', async () => {
    for (const files of [
      [{ filename: 'packages/core/src/a.ts', status: 'modified', changes: 10000, patch: '@@' }],
      Array.from({ length: 13 }, (_, i) => ({ filename: `packages/core/src/${i}.ts`, status: 'modified', changes: 1, patch: '@@' })),
      [{ filename: 'apps/viewer/model.glb', status: 'added', changes: 0 }],
    ]) {
      const hub = new FakeGitHub({ body: BODY });
      hub.pr.files = files;
      assert.deepEqual(codes(await decide(hub)), ['review.missing', 'work.size']);
      const { target } = await decide(hub);
      hub.comment(950, `/acceptance review accept ${HEAD} ${target}\nBlockers: None\nEvidence gaps: None\nHuman test: none needed beyond CI`, { app: 'chatgpt' });
      assert.deepEqual(codes(await decide(hub)), ['work.size']);
      const line = `/acceptance except work.size ${HEAD} a mechanical rename across files`;
      hub.comment(950, line, { app: 'chatgpt' });
      assert.deepEqual(codes(await decide(hub)), ['work.size']);
      hub.comment(950, line);
      assert.deepEqual(codes(await decide(hub)), []);
    }
    const documented = await light((hub) => { hub.pr.files = [{ filename: 'docs/guide.md', status: 'modified', changes: 900, patch: '@@' }]; });
    assert.deepEqual(codes(documented), []);
  });

  test('closing an issue that lists criteria without an assessment is pointed out', async () => {
    const { findings, notices } = await light((hub) => {
      hub.addIssue(902, { body: '## Acceptance\n\n- One thing\n- Another' });
      hub.pr.body = BODY.replace('Fix a typo.', 'Fixes #902.');
    });
    assert.deepEqual(findings, []);
    assert.match(notices[0], /closes #902, which lists 2 acceptance criteria/);
  });

  test('directory names do not hide size, and nested agent instructions are protected', async () => {
    for (const filename of ['packages/core/src/fixtures/engine.ts', 'packages/core/src/docs/e.ts', 'apps/viewer/CLAUDE.md', 'package.json', 'scripts/ingest-issue-relationships.mjs']) {
      assert.deepEqual(codes(await light((hub) => { hub.pr.files = [{ filename, status: 'modified', changes: filename.endsWith('.ts') ? 5000 : 1, patch: '@@' }]; hub.runs.push(...expectedRuns()); })), filename.endsWith('.ts') ? ['review.missing', 'work.size'] : ['review.missing'], filename);
    }
  });

  test('it cannot hide that it closes an assessed issue', async () => {
    for (const change of [
      (hub) => { hub.pr.body += '\n```\nopen fence'; hub.pr.commits[0].commit.message = 'Typo\n\nCloses #900'; },
      (hub) => { hub.pr.commits[0].commit.message = 'Typo\n\n`Closes #900`'; },
      (hub) => { hub.pr.body += '\n```npm test```\n\nCloses #900'; },
      (hub) => { hub.pr.body += '\nSee <!-- this\n\nCloses #900'; },
      (hub) => { hub.sidebar = [900]; },
      (hub) => { hub.pr.body += '\nCloses #900'; hub.issue.body = hub.issue.body.replace('## Assessment', '## Notes'); approve(hub); },
      (hub) => { hub.pr.body += '\nCloses #900'; hub.issue.body = hub.issue.body.replace('## Assessment', '## Notes'); hub.comment(900, '<!-- pr-acceptance:baseline -->', { login: 'github-actions[bot]', type: 'Bot' }); },
    ]) assert.deepEqual(codes(await light(change)), ['issue.closes'], String(change));
    const flood = new FakeGitHub({ body: `${BODY}${Array.from({ length: 3000 }, (_, i) => `fix #${i + 1}`).join('\n')}` });
    let requests = 0;
    flood.onRequest = () => { requests += 1; };
    assert.deepEqual(codes(await decide(flood)), ['issue.closes']);
    assert.ok(requests < 20, `${requests} requests`);
  });

  test('it cannot close an assessed issue, in its text or in a commit message', async () => {
    assert.deepEqual(codes(await light((hub) => { hub.pr.body = BODY.replace('Fix a typo.', 'Fixes #900.'); })), ['issue.closes']);
    assert.deepEqual(codes(await light((hub) => { hub.pr.commits[0].commit.message = 'Typo\n\nCloses #900'; })), ['issue.closes']);
    assert.deepEqual(codes(await light((hub) => { hub.pr.body = BODY.replace('Fix a typo.', 'See `Closes #900` in #900.'); })), []);
  });
});

describe('states that must not pass', () => {
  test('no work type, a draft, a blocking label or a shared head', async () => {
    for (const [change, code] of [
      [(hub) => { hub.pr.body = 'Hello'; }, 'work.type'],
      [(hub) => { hub.pr.body = hub.pr.body.replace('- Type: significant', '- Type: <!-- lightweight or significant -->'); }, 'work.type'],
      [(hub) => { hub.pr.draft = true; }, 'pr.draft'],
      [(hub) => { hub.issues.get(950).labels = [{ name: 'review:direction' }]; }, 'label:review:direction'],
      [(hub) => { hub.addPr(951); }, 'pr.shared-head'],
    ]) assert.ok(codes(await decide(await accepted(change))).includes(code), code);
  });

  test('conclusions: advisory never blocks, enforcement always does', async () => {
    const hub = new FakeGitHub();
    await reconcilePullRequest(hub.client(), 950, ADVISORY);
    assert.equal(hub.status().state, 'pending');
    assert.match(hub.status().description, /^Advisory: 2 waiting/);
    await reconcilePullRequest(hub.client(), 950, ENFORCE);
    assert.equal(hub.status().state, 'pending');
    assert.equal(hub.status().description, '2 waiting');
    replaceRow(hub, 'A1', '| A1 | Node | Regression | `x.test.ts` | fail |');
    await reconcilePullRequest(hub.client(), 950, ENFORCE);
    assert.equal(hub.status().state, 'failure');
  });
});
