#!/usr/bin/env node
/**
 * node scripts/pr-acceptance/cli.mjs pr 488      what the gate would say (reads only)
 * node scripts/pr-acceptance/cli.mjs issue 492   an issue's baseline and approval line
 * node scripts/pr-acceptance/cli.mjs setup --publisher-key app.pem
 *                                                is it safe to enforce? (reads only; needs an administrator)
 * node scripts/pr-acceptance/cli.mjs event       reconcile; used by the workflow
 *
 * Try a draft before posting it: `--pr-body draft.md`, `--issue-body issue.md`.
 * Needs GITHUB_TOKEN. GITHUB_REPOSITORY defaults to this repository.
 */
import { appendFileSync, readFileSync } from 'node:fs';
import { parseBaseline } from './baseline.mjs';
import { evaluate } from './evaluate.mjs';
import { collectPullRequest, createClient } from './github.mjs';
import { auditMerge, connect, loadSettings, reconcileIssue, reconcilePullRequest, targetsFor, withdrawPasses } from './reconcile.mjs';
import { renderBaseline, renderReport } from './report.mjs';
import { checkSetup, collectSetup } from './setup.mjs';

/** The same client, with draft bodies in place of the ones on GitHub. */
function withDrafts(client, options) {
  const draft = { '/pulls/': options['--pr-body'], '/issues/': options['--issue-body'] };
  return {
    ...client,
    async get(path) {
      const data = await client.get(path);
      const file = draft[path.match(/^\/(?:pulls|issues)\/(?=\d+$)/)?.[0]];
      return file && !(path.startsWith('/issues/') && data.pull_request) ? { ...data, body: readFileSync(file, 'utf8') } : data;
    },
  };
}

function parseOptions(args, allowed) {
  const options = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!allowed.includes(args[i]) || !args[i + 1]) throw new Error(`Unknown or incomplete option ${args[i]}`);
    options[args[i]] = args[i + 1];
  }
  return options;
}

async function main([command, argument, ...rest]) {
  const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repository = 'AaronPlave/cosmolabe' } = process.env;
  if (!token) throw new Error('GITHUB_TOKEN is not set');
  let client = createClient({ token, repository });

  if (command === 'pr' || command === 'issue') {
    if (!/^[1-9]\d*$/.test(argument ?? '')) throw new Error(`Usage: cli.mjs ${command} <number>`);
    const settings = loadSettings();
    client = withDrafts(client, parseOptions(rest, ['--pr-body', '--issue-body']));
    if (command === 'issue') {
      console.log(renderBaseline(parseBaseline(await client.get(`/issues/${argument}`)), null));
      return;
    }
    const facts = await collectPullRequest(client, Number(argument), settings.policy, { lenient: true });
    console.log(renderReport(evaluate(facts, settings.policy), { ...settings, repository, branch: facts.pr.base.ref }).summary);
    return;
  }
  if (command === 'setup') {
    const options = parseOptions([argument, ...rest].filter(Boolean), ['--publisher-key']);
    const file = options['--publisher-key'];
    const results = checkSetup(await collectSetup(client, { publisherKey: file ? readFileSync(file, 'utf8') : null }));
    for (const { ok, message } of results) console.log(`${ok ? 'ok     ' : 'NOT YET'}  ${message}`);
    if (!results.every(({ ok }) => ok)) process.exitCode = 1;
    return;
  }
  if (command !== 'event') throw new Error('Usage: cli.mjs pr <number> | issue <number> | setup | event');

  if (process.env.PR_ACCEPTANCE_MODE === 'off') return console.log('PR_ACCEPTANCE_MODE is off.');
  const payload = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const connection = await connect(client);
  const { settings, problem } = connection;
  client = connection.client;
  let targets;
  try {
    targets = await targetsFor(client, process.env.GITHUB_EVENT_NAME, payload);
  } catch (error) {
    throw new Error(`Could not find out which PRs this event affects: ${error.message}. ${problem ? `${problem.message}. ` : ''}An earlier pass on them may still count: do not merge until a PR acceptance run with a blank PR number succeeds.`);
  }
  const { prs, issues, merged } = targets;
  if (problem) {
    const enforcing = !['', 'advisory'].includes(process.env.PR_ACCEPTANCE_MODE ?? '');
    throw new Error(enforcing ? await withdrawPasses(client, prs, problem) : problem.message);
  }
  const lines = [];
  const attempt = async (name, run) => {
    try {
      lines.push(`${name}: ${await run()}`);
    } catch (error) {
      lines.push(`${name}: ${error.message}`);
      process.exitCode = 1;
    }
  };
  for (const number of issues) await attempt(`Issue #${number}`, async () => (await reconcileIssue(client, number, settings) ? 'updated' : 'unchanged'));
  for (const number of prs) {
    await attempt(`PR #${number}`, async () => {
      const { state, writes } = await reconcilePullRequest(client, number, settings, { withdraw: process.env.GITHUB_EVENT_NAME !== 'schedule' });
      return `${state}, ${writes ? 'updated' : 'unchanged'}`;
    });
  }
  for (const number of merged) await attempt(`Merged PR #${number}`, () => auditMerge(client, number, settings));
  const text = lines.join('\n') || 'Nothing to check.';
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.map((entry) => `- ${entry}`).join('\n')}\n`);
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${error.message}\n`);
  process.exitCode = 1;
});
